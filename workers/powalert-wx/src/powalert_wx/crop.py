"""Crop a regular lat/lon GRIB to the North America box with CDO.

Lambert CONUS files (HRRR, NBM) are not passed through sellonlatbox. CDO
2.4 rejects that grid, and regridding would change the values.
"""

from __future__ import annotations

import logging
import subprocess
import time
from pathlib import Path

from powalert_wx.bbox import BBox

log = logging.getLogger("powalert_wx.crop")


def cdo_sellonlatbox_args(src: Path, dst: Path, bbox: BBox, cdo_bin: str = "cdo") -> list[str]:
    operator = f"sellonlatbox,{bbox.lon_min},{bbox.lon_max},{bbox.lat_min},{bbox.lat_max}"
    return [cdo_bin, "-s", "-f", "grb2", operator, str(src), str(dst)]


def _peak_rss_kb(pid: int) -> int | None:
    status = Path(f"/proc/{pid}/status")
    try:
        text = status.read_text()
    except OSError:
        return None
    for line in text.splitlines():
        if line.startswith("VmHWM:"):
            return int(line.split()[1])
    return None


def crop_regular_ll(src: Path, dst: Path, bbox: BBox, cdo_bin: str = "cdo") -> int | None:
    if dst.exists():
        dst.unlink()
    command = cdo_sellonlatbox_args(src, dst, bbox, cdo_bin)
    proc = subprocess.Popen(command, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
    peak: int | None = None
    while proc.poll() is None:
        sample = _peak_rss_kb(proc.pid)
        if sample is not None:
            peak = sample if peak is None else max(peak, sample)
        time.sleep(0.02)
    stdout, stderr = proc.communicate()
    sample = _peak_rss_kb(proc.pid)
    if sample is not None:
        peak = sample if peak is None else max(peak, sample)
    if proc.returncode != 0 or not dst.exists() or dst.stat().st_size <= 0:
        detail = (stderr or stdout or b"").decode("utf-8", "replace")[-2000:]
        raise RuntimeError(f"cdo crop failed ({proc.returncode}): {detail}")
    magic = dst.read_bytes()[:4]
    if magic != b"GRIB":
        raise RuntimeError("cdo output is not a GRIB file")
    log.info("cropped %s -> %s bytes peak_rss_kb=%s", src.name, dst.stat().st_size, peak)
    return peak
