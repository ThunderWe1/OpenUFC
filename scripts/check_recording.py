"""Check completed Photon counter recordings without opening any instrument."""

import argparse
import json
from pathlib import Path

import numpy as np

from laser_platform import library


def validate(path: Path):
    metadata = library.read_metadata(path)
    if metadata["app_type"] != "ufc" or library.recording_health(metadata) != "Complete":
        raise ValueError(f"{path}: select a completed counter recording")
    drain = metadata.get("stop_drain", {})
    count = metadata["sample_count"]
    if (drain.get("complete") is not True or count < 3 or
            not 0 <= drain["saved_samples"] <= count or
            path.stat().st_size != library.PAYLOAD_OFFSET + count * 8):
        raise ValueError(f"{path}: unconfirmed drain or length mismatch")
    # This check is for a stable positive frequency reference.
    size = min(100_000, count)
    tail = np.memmap(path, dtype="<f8", mode="r", shape=(size,),
                     offset=library.PAYLOAD_OFFSET + (count - size) * 8)
    median = float(np.median(tail))
    if not np.isfinite(tail).all() or not 0 < median < 1e36 or tail.min() <= median * .1:
        raise ValueError(f"{path}: check the reference and final samples")
    return dict(file=path.name, samples=count, checked_tail=size, stop_drain=drain,
                median_hz=median, minimum_hz=float(tail.min()))


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("recordings", type=Path, nargs="+")
    print(json.dumps([validate(p) for p in parser.parse_args().recordings], indent=2))
