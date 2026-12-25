"""Photon device settings and atomic persistence."""
import json
import os
import math
import tempfile
from pathlib import Path
from uuid import uuid4

from laser_platform.dmm.models import MeasurementConfig, MeasurementFunction, dmm_model_profile
from laser_platform.opm.models import PowerMeterConfig, POWER_RANGE_OPTIONS
from laser_platform.identity import identity_fields, body_key


RATES = (1, 10, 100, 1000, 5000, 10000, 50000)
DEFAULTS = {
    "ufc": {
        "channel": 1,
        "sample_rate_hz": 1000,
        "wavelength_nm": 851.683,
        "divide_adev_by_optical_frequency": True,
        "divide_adev_by_sqrt2": True,
        "fn_segment_length": 1024,
        "fn_window": "hann",
        "fn_overlap_percent": 50,
        "fn_log_x": True,
        "fn_log_y": True,
    },
    "dmm": {
        "measurement_function": "VOLT:DC",
        "autorange": True,
        "range_value": 10.0,
        "nplc": 1.0,
    },
    "opm": {
        "wavelength_nm": 852.0,
        "display_unit": "mW",
        "autorange": True,
        "manual_range_w": 0.01,
    },
    "wlm": {},
}


def measurement(options):
    fn = MeasurementFunction(options["measurement_function"])
    config = MeasurementConfig(fn, options["autorange"], options["range_value"], options["nplc"])
    config.validate()
    if fn.supports_nplc and config.nplc not in fn.nplc_options:
        raise ValueError("Unsupported integration time")
    return config


def validate(device, settings):
    kind = device["type"]
    defaults = DEFAULTS[kind]
    if not isinstance(settings, dict) or settings.keys() != defaults.keys():
        raise ValueError("Invalid measurement settings")
    for key, default in defaults.items():
        value = settings[key]
        if type(default) in (float, int):
            if type(value) not in (float, int) or not math.isfinite(value):
                raise ValueError(f"Invalid {key}")
        elif type(value) is not type(default):
            raise ValueError(f"Invalid {key}")
    if kind == "ufc":
        if settings["sample_rate_hz"] not in RATES or settings["channel"] not in (1, 2, 3):
            raise ValueError("Unsupported sample rate or channel")
        if settings["wavelength_nm"] <= 0 or not math.isfinite(optical_frequency(settings)):
            raise ValueError("Wavelength must be positive")
        size = settings["fn_segment_length"]
        if (type(size) is not int or not 16 <= size <= 16384 or size & (size - 1)
                or settings["fn_window"] not in ("hann", "hamming", "boxcar")
                or settings["fn_overlap_percent"] not in (0, 50, 75)):
            raise ValueError("Invalid frequency noise settings")
    elif kind == "dmm":
        dmm_model_profile(device["model"]).validate_measurement(measurement(settings))
    elif kind == "opm":
        PowerMeterConfig(resource=device["resource"], **settings).validate()


def optical_frequency(settings):
    return 299_792_458.0 / settings["wavelength_nm"] * 1e9


def capabilities(device):
    if device["type"] == "ufc":
        return {"rates": RATES}
    if device["type"] == "opm":
        return {"ranges": POWER_RANGE_OPTIONS}
    if device["type"] != "dmm":
        return {}
    profile = dmm_model_profile(device["model"])
    return {"terminals": profile.current_terminals_a, "functions": [
        {"value": fn.value, "label": fn.label, "unit": fn.unit, "current": fn.is_current,
         "ranges": profile.ranges_for(fn), "nplc": fn.nplc_options} for fn in MeasurementFunction]}


def load(path):
    fresh = {"theme": "auto", "directory": str(path.parent / "Photon recordings"), "devices": []}
    if not path.exists():
        return fresh, ""
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
        if data["theme"] not in ("light", "dark", "auto") or not Path(data["directory"]).is_absolute():
            raise ValueError("Invalid preferences")
        ids, bodies = set(), set()
        for device in data["devices"]:
            identity = identity_fields(",".join(device[k] for k in ("manufacturer", "model", "serial")))
            if (not identity["serial"] or not identity["type"] or device["type"] != identity["type"]
                    or not isinstance(device["alias"], str) or not isinstance(device["addresses"], list)
                    or not all(isinstance(a, str) and a.strip() for a in device["addresses"])
                    or device["resource"] not in device["addresses"]
                    or device["id"] in ids or body_key(device) in bodies
                    or len(device["id"]) != 32 or any(c not in "0123456789abcdef" for c in device["id"])):
                raise ValueError("Invalid device")
            ids.add(device["id"])
            bodies.add(body_key(device))
            validate(device, device["settings"])
        return data, ""
    except (ValueError, TypeError, KeyError, AttributeError) as exc:
        backup = path.with_name(f"photon-{uuid4().hex}.bak")
        path.rename(backup)
        return fresh, f"Unreadable settings saved as {backup}. {exc}"


def save(path: Path, payload: dict) -> None:
    path = Path(path)
    path.parent.mkdir(parents=True, exist_ok=True)
    temporary: Path | None = None
    try:
        with tempfile.NamedTemporaryFile(
            "w",
            encoding="utf-8",
            dir=path.parent,
            prefix=f".{path.name}.",
            suffix=".tmp",
            delete=False,
        ) as handle:
            temporary = Path(handle.name)
            json.dump(payload, handle, indent=2, allow_nan=False)
            handle.write("\n")
            handle.flush()
            os.fsync(handle.fileno())
        os.replace(temporary, path)
    finally:
        if temporary is not None and temporary.exists():
            temporary.unlink()
