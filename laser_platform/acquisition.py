"""One owner per physical instrument, from identity check to durable close."""
import math
import threading
import time
from collections import deque
from contextlib import suppress
from pathlib import Path
from datetime import datetime, timezone
from uuid import uuid4

import numpy as np

from . import config, library
from .identity import verify
from .dmm.visa import DmmBatchReadError, VisaInstrumentClient
from .opm.models import OPM_SAFE_SAMPLE_RATE_HZ, PowerMeterConfig
from .opm.tlpmx import TlpmxPowerMeterClient
from .stats import RollingStats
from .ufc.instrument import CounterConfig, Keysight53230A
from .ufc.recording import FrequencyRecorder
from .wlm.bristol import BristolWavelengthMeterClient
from .wlm.models import WavelengthMeterConfig, WLM_USB_RESOURCE, safe_wlm_sample_rate_hz


RECONNECT_SECONDS = 300
ACTIVE = {"Starting", "Recording", "Reconnecting", "Saving"}


def wavelength_config(resource):
    if resource == WLM_USB_RESOURCE:
        return WavelengthMeterConfig()
    return WavelengthMeterConfig("ethernet", resource)


class Disconnected(Exception):
    """Only an instrument I/O failure may trigger reconnection."""


class Run:
    def __init__(self, device, directory, name):
        self.device = device
        self.directory = Path(directory)
        self.name = name
        self.id = uuid4().hex
        self.kind = device["type"]
        self.address = device["resource"]
        self.settings = device["settings"].copy()
        config.validate(device, self.settings)
        self.thread = threading.Thread(target=self.run, name=f"{self.kind}-{self.id[:6]}")
        self.stop = threading.Event()
        self.status = "Starting"
        self.message = ""
        self.received_at = None
        self.lifecycle = threading.Lock()
        self.writer = self.recorder = self.sensor = None
        self.started = self.deadline = self.finished = None
        self.trace = deque(maxlen=300)
        self.count = self.received = 0
        self.unit = ""
        self.rate = 0
        self.stats = RollingStats()
        self.boundary = True
        self.error = ""
        self.final = {}

    def snapshot(self):
        now = time.monotonic()
        elapsed = (self.finished or now) - self.started if self.started is not None else 0
        return dict(id=self.id, name=self.name, status=self.status, message=self.message,
                    count=self.count, unit=self.unit, rate=self.rate, error=self.error,
                    file=self.writer.path.name if self.writer else None, settings=self.settings.copy(),
                    received_at=self.received_at, stats=self.stats.snapshot().to_dict(), trend=list(self.trace), elapsed=round(elapsed, 2),
                    remaining=max(0, math.ceil(self.deadline - now)) if self.deadline else None)

    def cancel(self):
        self.stop.set()
        with self.lifecycle:
            if self.status in ACTIVE:
                self.status = "Saving"

    def expired(self):
        return self.stop.is_set() or (self.deadline is not None and time.monotonic() >= self.deadline)

    def connect(self):
        s = self.settings
        if self.kind == "ufc":
            self.client = Keysight53230A()
            self.params = CounterConfig(self.address, int(s["channel"]), s["sample_rate_hz"])
            raw = self.client.connect(self.params)
            s.update(optical_frequency_hz=config.optical_frequency(s),
                     expected_frequency_hz=self.params.expected_frequency_hz)
            self.rate, self.unit = s["sample_rate_hz"], "Hz"
        elif self.kind == "dmm":
            self.client = VisaInstrumentClient()
            raw = self.client.connect(self.address).raw
            self.params = config.measurement(s)
            s.update(self.params.as_dict())
            self.rate, self.unit = 1000 / self.params.interval_ms, self.params.function.unit
            self.batch = max(1, round(self.rate))
        elif self.kind == "opm":
            self.client = TlpmxPowerMeterClient()
            self.params = PowerMeterConfig(resource=self.address, **self.device["settings"])
            raw = self.client.connect(self.params).raw
            sensor = self.client.sensor
            if self.sensor is not None and (sensor != self.sensor or not sensor.serial):
                raise ValueError("The power sensor changed")
            self.sensor = sensor
            self.rate, self.unit = OPM_SAFE_SAMPLE_RATE_HZ, "W"
            s.update(sample_rate_hz=self.rate, sensor=f"{sensor.name} {sensor.serial}",
                     applied_wavelength_nm=self.params.wavelength_nm if sensor.wavelength_settable else None)
        else:
            self.client = BristolWavelengthMeterClient()
            self.identity = self.client.connect(wavelength_config(self.address))
            raw = self.identity.raw
            self.rate, self.unit = safe_wlm_sample_rate_hz(self.identity), "nm"
            s.update(sample_rate_hz=self.rate)
        verify(self.device, raw)
        self.raw = raw

    def open_file(self):
        counter = self.kind == "ufc"
        layout = dict(kind="ufc_frequency_f64" if counter else "elapsed_value_f64",
                      record_size=8 if counter else 16, dtype="<f8", adev_semantic="adev")
        if not counter:
            label = {"opm": "power_w", "wlm": "wavelength_nm", "dmm": "value"}[self.kind]
            layout.update(value_semantic=label, adev_semantic="adev_" + self.unit)
        self.writer = library.LmpWriter(
            self.directory, self.kind, self.name, self.raw, self.address, self.unit,
            layout, self.settings.copy(), device_id=self.device["id"], record_id=self.id,
            alias=self.device["alias"], verified=bool(self.device["serial"]))
        if counter:
            self.recorder = FrequencyRecorder(self.writer, self.preview)

    def preview(self, values, count, received_at, boundary):
        # Envelopes are display-only. Do not let a slow renderer back up disk I/O.
        if boundary and self.trace:
            self.trace.append(None)
        width = max(1, math.ceil(len(values) / 12))
        for i in range(0, len(values), width):
            part = values[i:i+width]
            finite = np.isfinite(part)
            if not finite.any():
                self.trace.append(None)
                continue
            masked = np.where(finite, part, np.nan)
            indices = {int(np.nanargmin(masked)), int(np.nanargmax(masked)), len(part)-1}
            if not finite.all():
                indices.add(int(finite.argmin()))
            for index in sorted(indices):
                if not finite[index]:
                    self.trace.append(None)
                    continue
                seconds = (count - len(values) + i + index) / self.rate
                self.trace.append((seconds, float(part[index])))
        self.stats.update_batch(values)
        self.received_at = received_at
        self.count = count

    def save_counter(self, values):
        if len(values):
            self.recorder.submit(values, datetime.now(timezone.utc).isoformat(), self.boundary)
            self.received += len(values)
            self.boundary = False

    def save_scalar(self, values):
        received_at = datetime.now(timezone.utc).isoformat()
        for sample in values:
            value = float(sample)
            if not math.isfinite(value):
                if self.kind == "dmm":
                    self.tick += 1
                self.writer.metadata["invalid_samples"] = self.writer.metadata.get("invalid_samples", 0) + 1
                self.boundary = True
                continue
            if self.kind == "wlm":
                rate = safe_wlm_sample_rate_hz(self.identity, value)
                if rate != self.rate:
                    self.boundary = True
                    self.rate = self.settings["sample_rate_hz"] = rate
                    self.writer.metadata["settings"]["sample_rate_hz"] = rate
            if self.kind != "dmm" and self.count:
                if time.monotonic() - self.started - self.last_scalar > 1.5 / self.rate:
                    self.boundary = True
            if self.boundary and self.count:
                self.writer.mark_scalar_segment_start()
                self.trace.append(None)
            self.boundary = False
            if self.kind == "dmm":
                seconds = self.tick / self.rate
                self.tick += 1
            else:
                seconds = time.monotonic() - self.started
            self.last_scalar = seconds
            self.writer.append_elapsed_value_sample(seconds, value)
            self.trace.append((seconds, value))
            self.received_at = received_at
            self.stats.update(value)
            self.count = self.writer.sample_count

    def counter_loop(self):
        p = self.params
        armed, taken = time.monotonic(), 0
        delay = p.chunk_size / self.rate
        failures = 0
        while not self.stop.wait(delay):
            self.recorder.check()
            n = min(p.chunk_size, p.sample_count - taken)
            try:
                drain = False
                values = self.client.read_chunk(n)
                if len(values) > n:
                    raise ValueError("Counter returned too many samples")
                if not len(values):
                    if time.monotonic() - armed > p.sample_count / self.rate + 2 and not self.client.is_measuring():
                        drain = True
                        taken = p.sample_count
                    else:
                        delay = .1
                        continue
            except OSError as exc:
                raise Disconnected(str(exc)) from exc
            except Exception as exc:
                failures += 1
                self.boundary = True
                if failures > 1 or self.stop.is_set():
                    raise Disconnected(str(exc)) from exc
                self.message = f"Read interrupted: {exc}"
                self.client.recover_after_error()
                delay = .25
                continue
            failures = 0
            self.message = ""
            if drain:
                for tail in self.client.stop_and_drain():
                    self.save_counter(tail)
            self.save_counter(values)
            taken += len(values)
            if taken == p.sample_count and not self.stop.is_set():
                self.boundary = True
                try:
                    self.client.start()
                except Exception as exc:
                    raise Disconnected(str(exc)) from exc
                armed, taken = time.monotonic(), 0
            next_size = min(p.chunk_size, p.sample_count - taken)
            delay = max(.01, armed + (taken + next_size) / self.rate - time.monotonic())
        before = self.received
        for tail in self.client.stop_and_drain():
            self.save_counter(tail)
        self.final["stop_drain"] = dict(complete=True, saved_samples=self.received - before,
                                        discarded_after_stop=self.client.stop_drain_discarded_samples)

    def scalar_loop(self):
        meter = self.kind == "dmm"
        if meter:
            self.tick = 0 if not self.count else max(self.tick, math.floor((time.monotonic() - self.started) * self.rate))
        delay = self.batch / self.rate if meter else 0
        while not self.stop.wait(delay):
            try:
                values = self.client.read_batch(self.batch) if meter else [self.client.read_once()]
            except DmmBatchReadError:
                raise
            except Exception as exc:
                raise Disconnected(str(exc)) from exc
            self.save_scalar(values)
            delay = (self.batch if meter else 1) / self.rate
        if meter:
            self.client.stop()
            while (pending := self.client.points_available()) > 0:
                values = self.client.read_batch(min(self.batch, pending))
                if not len(values):
                    raise RuntimeError("No progress draining buffered measurements")
                self.save_scalar(values)

    def session(self):
        self.connect()
        if self.expired():
            return
        if self.kind in ("ufc", "opm"):
            self.client.configure(self.params)
        elif self.kind == "dmm":
            self.client.configure(self.params, batch_size=self.batch)
        if self.expired():
            return
        if self.writer is None:
            self.open_file()
        if self.expired():
            return
        if self.kind == "ufc":
            self.client.start()
        elif self.kind == "dmm":
            self.client.start_sampling()
        if self.started is None:
            self.started = time.monotonic()
        self.deadline = None
        self.message = ""
        self.boundary = True
        with self.lifecycle:
            self.status = "Saving" if self.stop.is_set() else "Recording"
        try:
            if self.kind == "ufc":
                self.counter_loop()
            else:
                self.scalar_loop()
        except Exception:
            if self.kind == "ufc":
                if self.stop.is_set():
                    self.final["stop_drain"] = dict(complete=False)
                self.client.abort()
            elif self.kind == "dmm":
                with suppress(Exception):
                    self.client.stop()
            raise

    def run(self):
        try:
            while not self.expired():
                self.client = None
                try:
                    self.session()
                    break
                except Disconnected as exc:
                    self.message = str(exc)
                    self.deadline = time.monotonic() + RECONNECT_SECONDS
                    if not self.device["serial"]:
                        break
                except Exception as exc:
                    if self.deadline is None:
                        raise
                    self.message = str(exc)
                finally:
                    if self.client:
                        with suppress(Exception):
                            self.client.close()
                with self.lifecycle:
                    if self.stop.is_set():
                        break
                    self.status = "Reconnecting"
                self.stop.wait(max(0, min(2, self.deadline - time.monotonic())))
            if self.deadline is not None:
                self.final["interrupted"] = True
                self.final["interruption_reason"] = self.message[:512]
                self.message = ("Stopped during disconnection" if self.stop.is_set() else
                                "Reconnect timed out" if self.device["serial"] else "Temporary device disconnected")
        except Exception as exc:
            self.error = str(exc) or type(exc).__name__
            self.final["acquisition_error"] = self.error[:512]
        finally:
            self.deadline = None
            self.finished = time.monotonic()
            self.status = "Saving"
            try:
                if self.writer:
                    if self.recorder:
                        self.recorder.finish(self.final)
                    else:
                        self.writer.metadata.update(self.final)
                        self.writer.close()
                    m = library.read_metadata(self.writer.path)
                    if (m["record_id"] != self.id or m["sample_count"] != self.count or
                            self.writer.path.stat().st_size != library.PAYLOAD_OFFSET + self.count * m["sample_layout"]["record_size"]):
                        raise ValueError("Recording length or identity mismatch")
            except Exception as exc:
                self.error = f"Could not verify saved data: {exc}"
            with self.lifecycle:
                self.status = ("Failed" if self.error else "Interrupted" if self.final.get("interrupted")
                               else "Saved" if self.writer else "Cancelled")
