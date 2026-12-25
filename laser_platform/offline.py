"""Synthetic instruments for the demo and the desktop self-check."""
from types import SimpleNamespace

import numpy as np

from . import devices, acquisition
from .identity import identity_fields
from .opm.models import PowerMeterSensor

BODIES = {
    "USB0::1::1::A::INSTR": "Keysight,53230A,LAB-A,1",
    "USB0::1::2::B::INSTR": "Keysight,34465A,LAB-B,1",
    "10.199.199.1:23": "Bristol,771,LAB-C,1",
    "USB0::2::1::D::INSTR": "Thorlabs,PM100D,LAB-D,1",
}


def probe(address, protocol):
    if address not in BODIES:
        raise ValueError("Only the four virtual instruments are available")
    info = identity_fields(BODIES[address])
    if info["type"] == "opm":
        sensor = Instrument.sensor
        info["sensor"] = dict(name=sensor.name, serial=sensor.serial, wavelength=True, ranges=[1e-7, .1])
    return info


class Instrument:
    stop_drain_discarded_samples = 0
    sensor = PowerMeterSensor("S120C", "PH-1", "", 0, 0, 33)
    n = 0

    def connect(self, spec):
        raw = BODIES[getattr(spec, "resource", spec)]
        info = identity_fields(raw)
        self.kind = info["type"]
        return raw if self.kind == "ufc" else SimpleNamespace(raw=raw, **info)

    def configure(self, spec, **kwargs):
        self.spec = spec

    def start(self):
        pass

    start_sampling = stop = abort = close = start

    def read_chunk(self, n):
        t = np.arange(self.n, self.n + n) / self.spec.sample_rate_hz
        self.n += n
        return self.spec.expected_frequency_hz + np.sin(t * 5.4) + .38 * np.cos(t * 11) + .03 * np.sin(t * 47)

    def read_batch(self, n):
        t = np.arange(self.n, self.n + n) * self.spec.interval_ms / 1000
        self.n += n
        base = {"VOLT:DC": 3.3, "VOLT:AC": 1.2, "CURR:DC": .012, "CURR:AC": .006, "RES": 1000}
        value = base[self.spec.function.value] if self.spec.autorange else .6 * self.spec.range_value
        return value * (1 + .002 * np.tanh(4 * np.sin(t * 1.8)) + .0001 * np.sin(t * 5))

    def read_once(self):
        self.n += 1
        if self.kind == "wlm":
            return 851.683 + .002 * np.sin(self.n * .28) + .0004 * np.sin(self.n * .9)
        watts = .003 if self.spec.autorange else self.spec.manual_range_w * .6
        return watts * (1 + .015 * np.cos(self.n * .13) + .004 * np.sin(self.n * .4))

    def points_available(self):
        return 0

    def stop_and_drain(self):
        return ()


def isolate():
    devices.inventory = lambda: ({devices.resource_key(k): (k, "virtual") for k in BODIES}, [])
    devices.probe = probe
    acquisition.Keysight53230A = acquisition.VisaInstrumentClient = Instrument
    acquisition.TlpmxPowerMeterClient = acquisition.BristolWavelengthMeterClient = Instrument
