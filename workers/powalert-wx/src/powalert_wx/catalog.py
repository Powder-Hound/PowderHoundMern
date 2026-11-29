"""Source URLs and which fields each model archives.

Layouts were checked against the public objects for the 28 Nov 2026 00z cycle.
Since IFS cycle 50r1 the ensemble control is ``oper/fc`` (there is no
``enfo/cf``). The 50 perturbed members are ``enfo/ef``. GEFS 0.25° on
``noaa-gefs-pds`` stops at f240; f246–f384 are the 0.50° ``pgrb2a`` files.
"""

from __future__ import annotations

from datetime import datetime

from powalert_wx.idx import GribMessage, select_needles, select_params

ECMWF_PARAMS = frozenset({"2t", "tp", "sf", "ptype"})
ECMWF_AWS = "https://ecmwf-forecasts.s3.eu-central-1.amazonaws.com"
ECMWF_PORTAL = "https://data.ecmwf.int/forecasts"

HRRR_NEEDLES = (
    ":TMP:2 m above ground:",
    ":APCP:",
    ":ASNOW:",
    ":CSNOW:",
)


def ecmwf_steps() -> list[int]:
    """00z/12z open-data steps: 0–144 by 3, then 150–360 by 6."""

    return list(range(0, 145, 3)) + list(range(150, 361, 6))


def gefs_steps() -> list[tuple[int, str]]:
    """(hour, resolution). 0.25° through 240h, then 0.50° through 384h."""

    early = [(hour, "0p25") for hour in range(0, 241, 3)]
    late = [(hour, "0p50") for hour in range(246, 385, 6)]
    return early + late


def hrrr_steps() -> list[int]:
    return list(range(0, 49))


def nbm_steps() -> list[int]:
    """00z core hours covering days 1–3: hourly to f36, then every 3h to f72."""

    return list(range(1, 37)) + list(range(39, 73, 3))


def ecmwf_grib_url(source: str, ymd: str, step: int, kind: str) -> str:
    root = ECMWF_AWS if source == "aws" else ECMWF_PORTAL
    if kind == "control":
        name = f"{ymd}000000-{step}h-oper-fc"
        return f"{root}/{ymd}/00z/ifs/0p25/oper/{name}.grib2"
    if kind == "perturbed":
        name = f"{ymd}000000-{step}h-enfo-ef"
        return f"{root}/{ymd}/00z/ifs/0p25/enfo/{name}.grib2"
    raise ValueError(kind)


def ecmwf_accessed_via(source: str) -> str:
    if source == "aws":
        return "AWS"
    if source == "portal":
        return "ECMWF open-data portal"
    raise ValueError(source)


def gefs_grib_url(ymd: str, hour: int, member: int, resolution: str) -> str:
    token = "gec00" if member == 0 else f"gep{member:02d}"
    hour_s = f"{hour:03d}"
    if resolution == "0p25":
        return (
            "https://noaa-gefs-pds.s3.amazonaws.com/"
            f"gefs.{ymd}/00/atmos/pgrb2sp25/{token}.t00z.pgrb2s.0p25.f{hour_s}"
        )
    if resolution == "0p50":
        return (
            "https://noaa-gefs-pds.s3.amazonaws.com/"
            f"gefs.{ymd}/00/atmos/pgrb2ap5/{token}.t00z.pgrb2a.0p50.f{hour_s}"
        )
    raise ValueError(resolution)


def hrrr_grib_url(ymd: str, hour: int) -> str:
    return (
        "https://noaa-hrrr-bdp-pds.s3.amazonaws.com/"
        f"hrrr.{ymd}/conus/hrrr.t00z.wrfsfcf{hour:02d}.grib2"
    )


def nbm_grib_url(ymd: str, hour: int) -> str:
    return (
        "https://noaa-nbm-grib2-pds.s3.amazonaws.com/"
        f"blend.{ymd}/00/core/blend.t00z.core.f{hour:03d}.co.grib2"
    )


def index_url(grib_url: str, kind: str) -> str:
    if kind == "ecmwf":
        if not grib_url.endswith(".grib2"):
            raise ValueError(grib_url)
        return grib_url[: -len(".grib2")] + ".index"
    return grib_url + ".idx"


def ymd_of(cycle: datetime) -> str:
    return f"{cycle:%Y%m%d}"


def select_ecmwf(messages: list[GribMessage], member: int) -> list[GribMessage]:
    if member == 0:
        return select_params(messages, set(ECMWF_PARAMS), member=None)
    return select_params(messages, set(ECMWF_PARAMS), member=str(member))


def select_gefs(messages: list[GribMessage]) -> list[GribMessage]:
    return select_needles(
        messages,
        (":TMP:2 m above ground:", ":APCP:", ":CSNOW:"),
    )


def select_hrrr(messages: list[GribMessage]) -> list[GribMessage]:
    return select_needles(messages, HRRR_NEEDLES)


def select_nbm(messages: list[GribMessage]) -> list[GribMessage]:
    """Deterministic TMP/APCP/ASNOW plus ASNOW probability thresholds.

    Percentile stacks (``% level``) are left out. One CONUS hour of every
    percentile dominates the archive and is not required for a days-1–3
    probabilistic snow sample.
    """

    chosen: list[GribMessage] = []
    for message in messages:
        raw = message.raw
        if "% level" in raw:
            continue
        if ":ASNOW:" in raw and "prob >" in raw:
            chosen.append(message)
            continue
        if ":TMP:2 m above ground:" in raw and "prob" not in raw:
            chosen.append(message)
            continue
        if ":APCP:" in raw and "prob" not in raw:
            chosen.append(message)
            continue
        if ":ASNOW:" in raw and "prob" not in raw and "acc fcst:" in raw:
            chosen.append(message)
    return chosen
