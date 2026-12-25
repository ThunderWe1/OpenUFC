from __future__ import annotations

import math
from dataclasses import dataclass
from typing import ClassVar

DISPLAY_UNITS = ("W", "mW", "dBm")
OPM_OPERATION_TIMEOUT_MS = 5000
# Conservative TLPMX cadence aligned with the PM100D numerical refresh rate.
OPM_SAFE_SAMPLE_RATE_HZ = 10.0
POWER_RANGE_OPTIONS: tuple[tuple[str, float], ...] = (
    ("100 nW", 1e-7),
    ("1 uW", 1e-6),
    ("10 uW", 1e-5),
    ("100 uW", 1e-4),
    ("1 mW", 1e-3),
    ("10 mW", 1e-2),
    ("100 mW", 1e-1),
    ("1 W", 1.0),
    ("10 W", 10.0),
)


@dataclass(slots=True, frozen=True)
class PowerMeterResource:
    resource: str
    model: str = ""
    serial: str = ""
    manufacturer: str = ""
    available: bool = True


@dataclass(slots=True, frozen=True)
class PowerMeterSensor:
    name: str
    serial: str
    calibration: str
    sensor_type: int
    sensor_subtype: int
    flags: int

    @property
    def is_power_capable(self) -> bool:
        return bool(self.flags & 0x0001)

    @property
    def wavelength_settable(self) -> bool:
        return bool(self.flags & 0x0020)


@dataclass(slots=True)
class PowerMeterConfig:
    resource: str = ""
    wavelength_nm: float = 852.0
    display_unit: str = "mW"
    autorange: bool = True
    manual_range_w: float = 0.01
    channel: int = 1
    operation_timeout_ms: ClassVar[int] = OPM_OPERATION_TIMEOUT_MS

    def validate(self) -> None:
        if not self.resource:
            raise ValueError("Choose or enter a Thorlabs optical power meter resource.")
        if self.display_unit not in DISPLAY_UNITS:
            raise ValueError("Display unit must be W, mW, or dBm.")
        if self.channel != 1:
            raise ValueError("Optical Power Meter currently supports channel 1 only.")
        if not math.isfinite(self.wavelength_nm) or self.wavelength_nm <= 0:
            raise ValueError("Wavelength must be greater than zero.")
        if not math.isfinite(self.manual_range_w) or self.manual_range_w <= 0:
            raise ValueError("Manual power range must be greater than zero.")
