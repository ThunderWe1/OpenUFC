"""Shared library storage for Laser Measurement Platform acquisitions."""

from __future__ import annotations

import csv
import json
import math
import os
import shutil
import struct
import tempfile
import time
import threading
from weakref import WeakSet
from functools import lru_cache
from itertools import groupby
from uuid import uuid4
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Iterable

import numpy as np

from laser_platform.ufc.allan import AllanResult, default_m_values, frequency_file_adev, non_overlapping_adev, one_second_m_value


MAGIC = b"LMP2"
HEADER_SIZE = 64 * 1024
PAYLOAD_OFFSET = len(MAGIC) + HEADER_SIZE
UFC_SAMPLE_DTYPE = np.dtype("<f8")
SCALAR_RECORD_DTYPE = np.dtype("<f8")
SCALAR_LAYOUT_KIND = "elapsed_value_f64"
_open_writers = WeakSet()
_header_lock = threading.RLock()


class LmpWriter:
    """Append-only writer for one `.lmp` acquisition file."""

    def __init__(
        self,
        library_dir: Path,
        app_type: str,
        display_name: str,
        instrument_id: str,
        resource: str,
        unit: str,
        sample_layout: dict[str, Any],
        settings: dict[str, Any],
        *, device_id="", record_id=None, alias="", verified=False,
    ) -> None:
        self.library_dir = Path(library_dir).expanduser().resolve()
        self.library_dir.mkdir(parents=True, exist_ok=True)
        self.metadata = {
            "schema_version": 2,
            "record_id": record_id or uuid4().hex,
            "device_id": device_id,
            "alias": alias,
            "verified": verified,
            "format": "lmp",
            "app_type": app_type,
            "display_name": str(display_name or "").strip(),
            "started_at": datetime.now(timezone.utc).isoformat(),
            "ended_at": None,
            "instrument_id": instrument_id,
            "resource": resource,
            "sample_count": 0,
            "unit": unit,
            "sample_layout": sample_layout,
            "settings": settings,
        }
        if app_type == "ufc":
            self.metadata["ufc_segment_starts"] = [0]
        else:
            self.metadata["scalar_segment_starts"] = [0]
        _validate_metadata(self.metadata)
        with _header_lock:
            self.path = self._unique_path(app_type)
            self.metadata["file_name"] = self.path.name
            header = _encode_header(self.metadata)
            with self.path.open("xb") as handle:
                handle.write(MAGIC)
                handle.write(header)
            _open_writers.add(self)
        self._file = self.path.open("r+b")
        self._file.seek(PAYLOAD_OFFSET)
        self._sample_count = 0
        self._last_metadata_write = 0.0

    @property
    def sample_count(self) -> int:
        return self._sample_count

    def append_ufc_frequency(self, values: np.ndarray | Iterable[float]) -> None:
        data = np.asarray(values, dtype=np.float64)
        if data.size == 0:
            return
        invalid = int(data.size - np.isfinite(data).sum())
        if invalid:
            self.metadata["invalid_samples"] = self.metadata.get("invalid_samples", 0) + invalid
        self._file.write(data.astype(UFC_SAMPLE_DTYPE, copy=False).tobytes())
        self._file.flush()
        self._sample_count += int(data.size)
        self.metadata["sample_count"] = self._sample_count
        self._write_metadata()

    def mark_ufc_segment_start(self) -> None:
        """Persist a discontinuity before appending any following readings."""
        starts = self.metadata["ufc_segment_starts"]
        if self._sample_count > starts[-1]:
            starts.append(self._sample_count)
            if len(starts) > 4000:
                try:
                    _encode_header(self.metadata, reserve=4096)
                except ValueError as exc:
                    starts.pop()
                    raise RuntimeError("Segment index almost full. Start a new recording.") from exc
        self._write_metadata(force=True)

    def mark_scalar_segment_start(self) -> None:
        starts = self.metadata.setdefault("scalar_segment_starts", [0])
        if self._sample_count > starts[-1]:
            starts.append(self._sample_count)
            try:
                _encode_header(self.metadata, reserve=4096)
            except ValueError as exc:
                starts.pop()
                raise RuntimeError("Segment index almost full. Start a new recording.") from exc
            self._write_metadata(force=True)

    def append_elapsed_value_sample(self, elapsed_s: float, value: float) -> None:
        data = np.asarray([float(elapsed_s), float(value)], dtype=np.float64)
        self._file.write(data.astype(SCALAR_RECORD_DTYPE, copy=False).tobytes())
        self._file.flush()
        self._sample_count += 1
        self.metadata["sample_count"] = self._sample_count
        self._write_metadata()

    def close(self, ended_at: str | None = None) -> None:
        try:
            if not self._file.closed:
                with self._file:
                    self._file.flush()
                    os.fsync(self._file.fileno())
            self.metadata["sample_count"] = self._sample_count
            self.metadata["ended_at"] = ended_at or datetime.now(timezone.utc).isoformat()
            self._write_metadata(force=True)
        finally:
            with _header_lock:
                _open_writers.discard(self)

    def _write_metadata(self, force: bool = False) -> None:
        now = time.monotonic()
        if not force and now - self._last_metadata_write < 2.0:
            return
        write_metadata(self.path, self.metadata)
        self._last_metadata_write = now
        if not self._file.closed and shutil.disk_usage(self.library_dir).free < 16 * 1024 * 1024:
            raise OSError("Less than 16 MiB free. Recording stopped to preserve the file.")

    def _unique_path(self, abbreviation: str) -> Path:
        stamp = datetime.now().strftime("%Y%m%d_%H%M%S")
        candidate = self.library_dir / f"{abbreviation}_{stamp}.lmp"
        if not candidate.exists():
            return candidate
        for index in range(1, 1000):
            candidate = self.library_dir / f"{abbreviation}_{stamp}_{index:03d}.lmp"
            if not candidate.exists():
                return candidate
        raise RuntimeError("could not create a unique library file")


def _encode_header(metadata: dict[str, Any], reserve: int = 0) -> bytes:
    starts = metadata.get("ufc_segment_starts", [])
    if len(starts) > 1_000_000:
        raise ValueError("Too many frequency segments")
    if len(starts) > 4000:
        # Regular million-sample blocks can otherwise fill the header in ~33 hours.
        deltas = (b - a for a, b in zip(starts, starts[1:]))
        runs = [[step, sum(1 for _ in group)] for step, group in groupby(deltas)]
        if len(runs) < len(starts) // 2:
            metadata = {**metadata, "ufc_segment_starts": {"runs": runs}}
    raw = json.dumps(metadata, ensure_ascii=False, allow_nan=False, separators=(",", ":")).encode("utf-8")
    if len(raw) + reserve > HEADER_SIZE:
        raise ValueError("LMP metadata exceeds the fixed 64 KiB header")
    return raw + (b"\0" * (HEADER_SIZE - len(raw)))


def write_metadata(path: Path, metadata: dict[str, Any]) -> None:
    path = Path(path)
    with _header_lock, path.open("r+b") as handle:
        if handle.read(len(MAGIC)) != MAGIC:
            raise ValueError("invalid LMP file magic")
        handle.seek(len(MAGIC))
        handle.write(_encode_header(metadata))
        handle.flush()
        os.fsync(handle.fileno())


def _validate_metadata(metadata: dict[str, Any]) -> None:
    try:
        if (metadata["schema_version"] != 2 or metadata["format"] != "lmp"
                or not isinstance(metadata["record_id"], str) or not metadata["record_id"]):
            raise ValueError("unsupported LMP format version")
        app_type = metadata["app_type"]
        if app_type not in {"ufc", "dmm", "opm", "wlm"}:
            raise ValueError("unsupported LMP instrument type")
        layout, settings = metadata["sample_layout"], metadata["settings"]
        expected_kind, expected_size = ("ufc_frequency_f64", 8) if app_type == "ufc" else (SCALAR_LAYOUT_KIND, 16)
        if layout["kind"] != expected_kind or layout["record_size"] != expected_size or layout["dtype"] != "<f8":
            raise ValueError("invalid LMP sample layout")
        semantics = ("adev_semantic",) if app_type == "ufc" else ("adev_semantic", "value_semantic")
        for key in semantics:
            if not isinstance(layout[key], str) or not layout[key].strip():
                raise ValueError(f"LMP sample layout requires {key}")
        if not all(isinstance(metadata[key], str) for key in ("instrument_id", "started_at", "resource")):
            raise ValueError("Invalid recording details")
        if not isinstance(metadata["unit"], str) or not metadata["unit"]:
            raise ValueError("LMP recording requires a measurement unit")
        numeric_keys = ("sample_rate_hz", "optical_frequency_hz") if app_type == "ufc" else (
            ("interval_ms",) if app_type == "dmm" else ("sample_rate_hz",)
        )
        for key in numeric_keys:
            value = settings[key]
            if type(value) not in (int, float) or not math.isfinite(value) or value <= 0:
                raise ValueError(f"LMP {key} must be a finite positive number")
        if app_type == "ufc":
            if "ufc_segment_starts" not in metadata:
                raise ValueError("Missing segment index")
            for key in ("divide_adev_by_optical_frequency", "divide_adev_by_sqrt2"):
                if type(settings[key]) is not bool:
                    raise ValueError(f"LMP {key} must be boolean")
        for key in ("ufc_segment_starts", "scalar_segment_starts"):
            starts = metadata.get(key, [0])
            if (not isinstance(starts, list) or not starts or starts[0] != 0
                    or any(type(start) is not int for start in starts)
                    or any(right <= left for left, right in zip(starts, starts[1:]))):
                raise ValueError("LMP segment starts must be increasing sample offsets beginning at zero")
        if app_type == "dmm" and not isinstance(settings["measurement_function"], str):
            raise ValueError("LMP DMM recording requires a measurement function")
    except (KeyError, TypeError) as exc:
        raise ValueError(f"invalid LMP metadata; current-format fields are required: {exc}") from exc


def read_metadata(path: Path) -> dict[str, Any]:
    path = Path(path)
    with _header_lock, path.open("rb") as handle:
        if handle.read(len(MAGIC)) != MAGIC:
            raise ValueError("invalid LMP file magic")
        raw = handle.read(HEADER_SIZE)
    payload = raw.split(b"\0", 1)[0]
    if not payload:
        raise ValueError("missing LMP metadata")
    metadata = json.loads(payload.decode("utf-8"))
    if not isinstance(metadata, dict):
        raise ValueError("invalid LMP metadata")
    starts = metadata.get("ufc_segment_starts")
    if isinstance(starts, dict):
        if not isinstance(starts.get("runs"), list):
            raise ValueError("Invalid segment index")
        offsets = [0]
        for step, length in starts["runs"]:
            if (type(step) is not int or type(length) is not int or min(step, length) < 1
                    or len(offsets) + length > 1_000_000
                    or offsets[-1] + step * length > (path.stat().st_size - PAYLOAD_OFFSET) // 8):
                raise ValueError("Invalid segment run")
            offsets.extend(range(offsets[-1] + step, offsets[-1] + step * (length + 1), step))
        metadata["ufc_segment_starts"] = offsets
    _validate_metadata(metadata)
    if metadata.get("ufc_segment_starts", metadata.get("scalar_segment_starts", [0]))[-1] > sample_count_from_size(path, metadata):
        raise ValueError("LMP segment starts exceed the recorded sample count")
    return metadata


def sample_count_from_size(path: Path, metadata: dict[str, Any]) -> int:
    path = Path(path)
    if not path.exists():
        return 0
    payload_size = max(0, path.stat().st_size - PAYLOAD_OFFSET)
    record_size = int(metadata["sample_layout"]["record_size"])
    if record_size <= 0:
        raise ValueError("LMP sample record size must be greater than zero")
    return payload_size // record_size


def recording_health(metadata: dict[str, Any], active: bool = False) -> str:
    if active:
        return "Recording"
    if metadata.get("recording_error") or metadata.get("acquisition_error") or metadata.get("stop_drain", {}).get("complete") is False:
        return "Incomplete"
    return "Complete" if metadata.get("ended_at") and not metadata.get("interrupted") else "Interrupted"


def list_library_files(library_dir: Path) -> dict[str, Any]:
    library_dir = Path(library_dir).expanduser().resolve()
    active = set(open_recordings())
    items: list[dict[str, Any]] = []
    warnings: list[str] = []
    if library_dir.exists():
        for path in library_dir.iterdir():
            if path.is_symlink() or path.suffix.lower() != ".lmp" or not path.is_file():
                continue
            try:
                metadata = read_metadata(path)
                count = sample_count_from_size(path, metadata)
                stat = path.stat()
                if metadata["ended_at"] and (count != metadata["sample_count"] or
                        stat.st_size != PAYLOAD_OFFSET + count * metadata["sample_layout"]["record_size"]):
                    metadata["recording_error"] = "Unexpected file length"
            except Exception as exc:
                warnings.append(f"Could not read {path.name}: {exc}")
                continue
            recording = path in active
            items.append(
                {
                    "file": path.name,
                    "record_id": metadata["record_id"],
                    "alias": metadata.get("alias", ""),
                    "verified": metadata.get("verified", False),
                    "display_name": metadata.get("display_name", ""),
                    "app_type": metadata.get("app_type", ""),
                    "started_at": metadata.get("started_at"),
                    "ended_at": metadata.get("ended_at"),
                    "instrument_id": metadata.get("instrument_id", ""),
                    "resource": metadata.get("resource", ""),
                    "unit": metadata.get("unit", ""),
                    "sample_count": int(count),
                    "size_bytes": int(stat.st_size),
                    "modified_at": datetime.fromtimestamp(stat.st_mtime, timezone.utc).isoformat(),
                    "active": recording,
                    "health": recording_health(metadata, recording),
                }
            )
    items.sort(key=lambda item: item.get("started_at") or "", reverse=True)
    return {"library_dir": str(library_dir), "items": items, "warnings": warnings}


def waveform(path: Path, start=0, end=None, budget=1600) -> dict:
    """Read [start, end) as time/value pairs, retaining gaps in the envelope."""
    # A new segment header is committed before the first value in the segment.
    size = max(0, path.stat().st_size - PAYLOAD_OFFSET)
    meta = read_metadata(path)
    count = size // meta["sample_layout"]["record_size"]
    first = min(count, max(0, int(start)))
    last = count if end is None else min(int(end), count)
    if first > last:
        raise ValueError("Invalid interval")
    n = last - first
    budget = min(8192, max(64, int(budget)))
    result = {"first": first, "end": last, "count": count, "raw": n <= budget, "points": [], "indices": []}
    if not n:
        return result
    counter = meta["app_type"] == "ufc"
    stride = 8 if counter else 16
    data = np.memmap(path, dtype="<f8", mode="r", offset=PAYLOAD_OFFSET + stride * first,
                     shape=(n, stride // 8))
    if counter:
        rate = meta["settings"]["sample_rate_hz"]
        breaks = meta["ufc_segment_starts"]
    else:
        breaks = meta.get("scalar_segment_starts", [0])
        if n <= 2_000_000 and n > 2:
            _, relative = _scalar_timing(data[:, 0], {**meta, "scalar_segment_starts": [0]})
            breaks = sorted(set(breaks).union(first + i for i in relative[1:]))
    boundaries = [b - first for b in breaks if first < b < last]
    values = data[:, -1]
    indices = {0, n - 1}
    if len(boundaries) * 2 <= budget:
        for split in boundaries:
            indices.update((split - 1, split))
    if n <= budget:
        indices.update(range(n))
    else:
        width = math.ceil(n / (budget // 2))
        # Release mappings between blocks. A one-hour, 50 kHz overview must not
        # turn the whole 1.44 GB recording into a resident array.
        block = width * max(1, 1_000_000 // width)
        for base in range(0, n, width):
            offset = base % block
            if not offset:
                mapped = np.memmap(path, dtype="<f8", mode="r",
                                   offset=PAYLOAD_OFFSET + stride * (first + base),
                                   shape=(min(n - base, block), stride // 8))
            samples = mapped[offset:offset + width, -1]
            good = np.isfinite(samples)
            if good.all():
                indices.update((base + int(samples.argmin()), base + int(samples.argmax())))
            else:
                indices.add(base + int(good.argmin()))
                if good.any():
                    valid = np.where(good, samples, np.nan)
                    indices.update((base + int(np.nanargmin(valid)), base + int(np.nanargmax(valid))))
    points = result["points"]
    sample_indices = result["indices"]
    cursor = 0
    for i in sorted(indices):
        if cursor < len(boundaries) and i >= boundaries[cursor]:
            points.append(None)
            sample_indices.append(None)
            while cursor < len(boundaries) and i >= boundaries[cursor]:
                cursor += 1
        x = (first + i) / rate if counter else float(data[i, 0])
        y = float(values[i])
        points.append([x, y if math.isfinite(y) else None])
        sample_indices.append(first + i)
    return result


def analysis(path: Path, interval=None):
    meta = read_metadata(path)
    meta["sample_count"] = sample_count_from_size(path, meta)
    return _adev_preview(path, meta, interval=interval)


def library_frequency_noise(library_dir: Path, file_name: str, **parameters) -> dict[str, Any]:
    from laser_platform.ufc.spectrum import frequency_noise_psd

    path = _library_file_path(library_dir, file_name)
    # Snapshot the length before reading metadata: any boundary within this
    # prefix was persisted before its samples, even while acquisition continues.
    count = max(0, path.stat().st_size - PAYLOAD_OFFSET) // UFC_SAMPLE_DTYPE.itemsize
    metadata = read_metadata(path)
    if metadata["sample_layout"]["kind"] != "ufc_frequency_f64":
        raise ValueError("Frequency noise requires frequency-counter measurements")
    start = max(0, count - 65536)
    with path.open("rb") as handle:
        handle.seek(PAYLOAD_OFFSET + start * UFC_SAMPLE_DTYPE.itemsize)
        values = np.frombuffer(handle.read((count - start) * UFC_SAMPLE_DTYPE.itemsize), dtype=UFC_SAMPLE_DTYPE)
    result = frequency_noise_psd(
        values, float(metadata["settings"]["sample_rate_hz"]),
        segment_starts=[int(i) - start for i in metadata["ufc_segment_starts"] if start < int(i) < count],
        **parameters,
    )
    return {**result, "total_samples": count, "sample_limit": 65536}


def open_recordings():
    with _header_lock:
        return tuple(writer.path for writer in _open_writers)


def _inactive_file(library_dir, file_name):
    path = _library_file_path(library_dir, file_name)
    if any(path.samefile(active) for active in open_recordings()):
        raise RuntimeError("Stop recording before changing or exporting this file")
    return path


def rename_library_item(library_dir: Path, file_name: str, display_name: str) -> dict[str, Any]:
    path = _inactive_file(library_dir, file_name)
    metadata = read_metadata(path)
    metadata["display_name"] = str(display_name or "").strip()
    write_metadata(path, metadata)
    return {"ok": True, "file": path.name, "display_name": metadata["display_name"]}


def delete_library_item(library_dir: Path, file_name: str) -> dict[str, Any]:
    path = _inactive_file(library_dir, file_name)
    trash = path.parent / ".trash"
    trash.mkdir(exist_ok=True)
    path.rename(trash / f"{path.stem}-{uuid4().hex}.lmp")
    return {"ok": True, "file": path.name}


def export_library_series(library_dir: Path, file_name: str, series: str, csv_path: Path, interval=None) -> dict[str, Any]:
    source = _inactive_file(library_dir, file_name)
    output = Path(csv_path).expanduser()
    if output.suffix.lower() != ".csv" or ":" in output.name or output.is_symlink():
        raise ValueError("Choose a regular .csv file. CSV output must not overwrite a recording")
    if output.exists():
        with output.open("rb") as handle:
            if handle.read(len(MAGIC)) == MAGIC:
                raise ValueError("CSV output must not overwrite a recording")
    export = {"waveform": _export_waveform_csv, "adev": _export_adev_csv}.get(series)
    if not export:
        raise ValueError("series must be 'waveform' or 'adev'")
    metadata = read_metadata(source)
    count = sample_count_from_size(source, metadata)
    output.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.NamedTemporaryFile(dir=output.parent, delete=False) as handle:
        temporary = Path(handle.name)
    try:
        export(source, metadata, count, temporary, **({"interval": interval} if interval else {}))
        os.replace(temporary, output)
    finally:
        temporary.unlink(missing_ok=True)
    return {"ok": True, "csv_path": str(output)}


def _library_file_path(library_dir: Path, file_name: str) -> Path:
    library_dir = Path(library_dir).expanduser()
    name = Path(str(file_name)).name
    if name != str(file_name):
        raise FileNotFoundError("Library item must be a filename")
    if not name.lower().endswith(".lmp"):
        raise ValueError("library item must be a .lmp file")
    path = (library_dir / name).resolve()
    root = library_dir.resolve()
    if path.parent != root or path.name != name or (library_dir / name).is_symlink():
        raise ValueError("invalid library item path")
    if not path.exists():
        raise FileNotFoundError(f"library item not found: {name}")
    return path


def _scalar_timing(elapsed, metadata):
    intervals = np.diff(elapsed)
    starts = metadata.get("scalar_segment_starts", [0])
    if not intervals.size:
        return 1.0, starts
    # A reconnect or cadence change must never form an Allan pair.
    if metadata["app_type"] == "dmm":
        step = metadata["settings"]["interval_ms"] / 1000
    else:
        step = float(np.median(intervals))
    if not math.isfinite(step) or step <= 0:
        raise ValueError("Invalid scalar sample times")
    breaks = np.flatnonzero(~np.isfinite(intervals) | (np.abs(intervals - step) > step / 2)) + 1
    starts = np.union1d(starts, breaks).tolist()
    starts = [i for i in starts if i < len(elapsed)]
    intervals[np.asarray(starts[1:], dtype=int) - 1] = np.nan
    valid = intervals[np.isfinite(intervals)]
    return 1 / (float(valid.mean()) if valid.size else step), starts


def _resolve_interval(count: int, interval) -> tuple[int, int]:
    if interval is None:
        return 0, count
    if not isinstance(interval, (list, tuple)) or len(interval) != 2:
        raise ValueError("Selection is outside the recording")
    begin, end = interval
    if not (type(begin) is int and type(end) is int and 0 <= begin <= end <= count):
        raise ValueError("Selection is outside the recording")
    return begin, end


def _adev_preview(path: Path, metadata: dict[str, Any], interval=None) -> dict[str, Any]:
    count = metadata["sample_count"]
    begin, end = _resolve_interval(count, interval)
    result = _cached_adev(path, path.stat().st_mtime_ns, count, begin, end)
    exact = result.adev[np.isclose(result.tau_s, 1.0, rtol=1e-9, atol=0)]
    if end > begin:
        if metadata["app_type"] == "ufc":
            rate = metadata["settings"]["sample_rate_hz"]
            start_time = float(begin / rate)
            end_time = float((end - 1) / rate)
        else:
            with path.open("rb") as handle:
                handle.seek(PAYLOAD_OFFSET + begin * 16)
                start_time = float(struct.unpack("<d", handle.read(8))[0])
                handle.seek(PAYLOAD_OFFSET + (end - 1) * 16)
                end_time = float(struct.unpack("<d", handle.read(8))[0])
    else:
        start_time = end_time = None
    return {
        "unit": _adev_unit(metadata),
        "points": _adev_points(result),
        "adev_1s": float(exact[0]) if exact.size else None,
        "start": begin,
        "end": end,
        "count": end - begin,
        "start_time": start_time,
        "end_time": end_time,
    }


@lru_cache(maxsize=16)
def _cached_adev(path: Path, modified_ns: int, count: int, begin: int = 0, end: int | None = None) -> AllanResult:
    stop = count if end is None else end
    return _calculate_adev(path, read_metadata(path), count, begin, stop)


def _calculate_adev(path: Path, metadata: dict[str, Any], count: int, begin: int = 0, end: int | None = None) -> AllanResult:
    stop = count if end is None else end
    n = stop - begin
    if n < 4:
        return non_overlapping_adev([], 1)
    if metadata["app_type"] == "ufc":
        settings = metadata["settings"]
        rate = settings["sample_rate_hz"]
        factors = default_m_values(n)
        second = one_second_m_value(n, rate)
        rel_starts = [s - begin for s in metadata.get("ufc_segment_starts", [0]) if begin < s < stop]
        return frequency_file_adev(
            path, n, rate,
            optical_frequency_hz=settings["optical_frequency_hz"],
            m_values=np.union1d(factors, [second]) if second else factors,
            dtype=UFC_SAMPLE_DTYPE, offset=PAYLOAD_OFFSET + begin * UFC_SAMPLE_DTYPE.itemsize,
            divide_by_optical_frequency=settings["divide_adev_by_optical_frequency"],
            divide_by_sqrt2=settings["divide_adev_by_sqrt2"],
            segment_starts=rel_starts,
        )
    data = np.memmap(path, dtype=SCALAR_RECORD_DTYPE, mode="r", offset=PAYLOAD_OFFSET + begin * 16, shape=(n, 2))
    try:
        rel_starts = [0, *(s - begin for s in metadata.get("scalar_segment_starts", [0]) if begin < s < stop)]
        rate, starts = _scalar_timing(data[:, 0], {**metadata, "scalar_segment_starts": rel_starts})
        return non_overlapping_adev(data[:, 1], rate, segment_starts=starts)
    finally:
        del data


def _export_waveform_csv(path, metadata, count, output_path, interval=None):
    begin, end = _resolve_interval(count, interval)
    counter = metadata["app_type"] == "ufc"
    stride = 8 if counter else 16
    starts = metadata["ufc_segment_starts"] if counter else metadata.get("scalar_segment_starts", [0])
    time_label = {"ufc": "nominal_time_s", "dmm": "nominal_elapsed_s"}.get(metadata["app_type"], "elapsed_s")
    label = "frequency_hz" if counter else metadata["sample_layout"]["value_semantic"]
    if label == "value":
        label += "_" + metadata["unit"]
    with output_path.open("w", newline="", encoding="utf-8") as handle:
        writer = csv.writer(handle)
        writer.writerow(["sample_index", time_label, label, "segment_index"])
        for base in range(begin, end, 100_000):
            size = min(end - base, 100_000)
            data = np.memmap(path, dtype="<f8", mode="r", offset=PAYLOAD_OFFSET + base * stride,
                             shape=(size, stride // 8))
            idx = np.arange(base, base + size)
            times = idx / metadata["settings"]["sample_rate_hz"] if counter else data[:, 0]
            segments = np.searchsorted(starts, idx, side="right") - 1
            writer.writerows(zip(idx.tolist(), times.tolist(), data[:, -1].tolist(), segments.tolist()))


def _export_adev_csv(path: Path, metadata: dict[str, Any], count: int, output_path: Path, interval=None) -> None:
    begin, end = _resolve_interval(count, interval)
    result = _cached_adev(path, path.stat().st_mtime_ns, count, begin, end)
    with output_path.open("w", newline="", encoding="utf-8") as handle:
        writer = csv.writer(handle)
        layout = metadata["sample_layout"]
        adev_heading = str(layout["adev_semantic"]).strip()
        if not adev_heading:
            raise ValueError("LMP sample layout requires an ADEV semantic")
        names = ["tau_s", adev_heading, "m", "pairs"]
        columns = [result.tau_s, result.adev, result.m, result.pairs]
        if metadata["app_type"] == "ufc":
            for key in ("divide_adev_by_optical_frequency", "optical_frequency_hz", "divide_adev_by_sqrt2"):
                names.append(key)
                columns.append([float(metadata["settings"][key])] * len(result.m))
        writer.writerow(names)
        writer.writerows(zip(*columns))


def _adev_points(result: AllanResult) -> list[dict[str, float]]:
    points: list[dict[str, float]] = []
    for tau, adev, m in zip(result.tau_s, result.adev, result.m):
        if tau > 0 and math.isfinite(adev) and adev >= 0 and (int(m) & (int(m) - 1)) == 0:
            points.append({"x": float(tau), "y": float(adev)})
    return points


def _adev_unit(metadata: dict[str, Any]) -> str:
    if metadata["app_type"] == "ufc" and metadata["settings"]["divide_adev_by_optical_frequency"]:
        return "ADEV"
    unit = metadata.get("unit", "")
    return f"ADEV ({unit})" if unit else "ADEV"
