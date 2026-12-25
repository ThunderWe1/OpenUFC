from __future__ import annotations

from dataclasses import asdict, dataclass
from typing import Any

import numpy as np


@dataclass(slots=True, frozen=True)
class StatsSnapshot:
    latest: float | None = None
    minimum: float | None = None
    maximum: float | None = None
    average: float | None = None
    count: int = 0

    def to_dict(self) -> dict[str, Any]:
        return asdict(self)


class RollingStats:
    def __init__(self) -> None:
        self._latest: float | None = None
        self._minimum: float | None = None
        self._maximum: float | None = None
        self._total = 0.0
        self._count = 0

    def update(self, value: float) -> None:
        value = float(value)
        self._latest = value
        self._minimum = value if self._minimum is None else min(self._minimum, value)
        self._maximum = value if self._maximum is None else max(self._maximum, value)
        self._total += value
        self._count += 1

    def update_batch(self, values: np.ndarray) -> None:
        self._latest = float(values[-1]) if np.isfinite(values[-1]) else None
        valid = values[np.isfinite(values)]
        if valid.size:
            low, high = float(valid.min()), float(valid.max())
            self._minimum = low if self._minimum is None else min(low, self._minimum)
            self._maximum = high if self._maximum is None else max(high, self._maximum)
            self._count += int(valid.size)
            self._total += float(valid.sum())

    def snapshot(self) -> StatsSnapshot:
        return StatsSnapshot(
            latest=self._latest,
            minimum=self._minimum,
            maximum=self._maximum,
            average=(self._total / self._count) if self._count else None,
            count=self._count,
        )
