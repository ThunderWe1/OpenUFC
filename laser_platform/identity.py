"""Identification shared by discovery and acquisition. Never identify by address alone."""
from dataclasses import dataclass

from laser_platform.dmm.models import dmm_model_profile


@dataclass(slots=True, frozen=True)
class InstrumentIdentity:
    manufacturer: str
    model: str
    serial: str
    firmware: str
    raw: str


IDENTITY_FIELDS = ("manufacturer", "model", "serial", "firmware", "identity", "type")


def identity_fields(raw: str) -> dict[str, str]:
    parts = [part.strip() for part in raw.strip().split(",", 3)]
    parts += [""] * (4 - len(parts))
    manufacturer, model, serial, firmware = parts
    if model.casefold() in {"unknown", "n/a", "?", "--"}:
        model = ""
    if serial.casefold() in {'', '0', 'unknown', 'n/a', 'na', 'none', 'null', '?', '--', '-'} or not serial.strip('0'):
        serial = ''
    model = model.upper()
    kind = ""
    vendor = manufacturer.upper()
    if any(name in vendor for name in ("KEYSIGHT", "AGILENT", "HEWLETT")) or vendor == "HP":
        if dmm_model_profile(model):
            kind = "dmm"
        elif model in {"53220A", "53230A"}:
            kind = "ufc"
    elif "THORLABS" in vendor and model.startswith("PM"):
        kind = "opm"
    elif "BRISTOL" in vendor and model.startswith(("671", "771")):
        kind = "wlm"
    return dict(zip(IDENTITY_FIELDS, (manufacturer, model, serial, firmware, raw.strip(), kind)))


def body_key(info):
    return tuple(info[k].strip().casefold() for k in ("manufacturer", "model", "serial"))


def verify(device, raw):
    actual = identity_fields(raw)
    if not actual["type"] or actual["type"] != device["type"] or body_key(actual) != body_key(device):
        raise ValueError("Instrument identity changed. Verify the device before recording.")
