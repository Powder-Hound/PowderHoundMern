"""Herbie and ecmwf-opendata are installed with the worker and recorded on every run.

Byte-range archive uses the URL layouts those libraries wrap. Herbie is asked
once per GEFS cycle whether its AWS URL matches ours. A mismatch is a warning,
not a failed archive: the layouts in catalog.py were checked against the live
28 Nov 2026 objects.
"""

from __future__ import annotations

import logging
from datetime import datetime

log = logging.getLogger("powalert_wx.libraries")


def library_versions() -> dict:
    versions = {}
    try:
        from importlib.metadata import version

        versions["ecmwf-opendata"] = version("ecmwf-opendata")
    except Exception as exc:
        versions["ecmwf-opendata"] = f"unavailable ({exc.__class__.__name__})"
    try:
        from importlib.metadata import version

        versions["herbie-data"] = version("herbie-data")
    except Exception as exc:
        versions["herbie-data"] = f"unavailable ({exc.__class__.__name__})"
    try:
        import ecmwf.opendata  # noqa: F401
    except Exception as exc:
        versions["ecmwf.opendata import"] = f"failed ({exc.__class__.__name__})"
    return versions


def maybe_check_gefs_url(cycle: datetime) -> dict | None:
    try:
        from herbie import Herbie
    except Exception as exc:
        log.warning("Herbie is not importable (%s); GEFS URLs use the checked AWS layout", exc)
        return {"status": "unavailable", "error": exc.__class__.__name__}
    try:
        from powalert_wx.catalog import gefs_grib_url, ymd_of

        handle = Herbie(
            f"{cycle:%Y-%m-%d} 00:00",
            model="gefs",
            product="atmos.25",
            fxx=3,
            member=0,
            priority="aws",
            verbose=False,
        )
        remote = getattr(handle, "grib", None)
        expected = gefs_grib_url(ymd_of(cycle), 3, 0, "0p25")
        match = bool(remote) and expected in str(remote)
        if not match:
            log.warning("Herbie GEFS URL %s does not contain %s", remote, expected)
        return {"status": "ok" if match else "mismatch", "herbie": remote, "expected": expected}
    except Exception as exc:
        log.warning("Herbie GEFS check failed: %s", exc)
        return {"status": "error", "error": str(exc)}
