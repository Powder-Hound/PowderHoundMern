"""Per-file license lines.

ECMWF open data is CC BY 4.0. The required line is stored on every ECMWF
object. NOAA open data is a US government work; it gets its own line and is
not labeled CC BY.
"""

from __future__ import annotations

ECMWF_DATASET = "IFS ENS 0.25° (control oper/fc + perturbed enfo/ef)"

GEFS_DATASET = "GEFS atmospheric ensemble (0.25° through 240h, 0.50° 246–384h)"
HRRR_DATASET = "HRRR CONUS surface (wrfsfc, 0–48h)"
NBM_DATASET = "NBM CONUS core (deterministic and probabilistic snow, days 1–3)"


def ecmwf_attribution(accessed_via: str, dataset: str = ECMWF_DATASET) -> str:
    return f"© ECMWF, {dataset}, accessed via {accessed_via}, CC BY 4.0, modified"


def noaa_attribution(dataset: str, bucket: str) -> str:
    return (
        f"NOAA {dataset}, accessed via AWS {bucket}, "
        "US Government work (public domain), modified"
    )


def attribution_for(model: str, accessed_via: str) -> str:
    if model == "ecmwf-ens":
        return ecmwf_attribution(accessed_via)
    if model == "gefs":
        return noaa_attribution(GEFS_DATASET, "noaa-gefs-pds")
    if model == "hrrr":
        return noaa_attribution(HRRR_DATASET, "noaa-hrrr-bdp-pds")
    if model == "nbm":
        return noaa_attribution(NBM_DATASET, "noaa-nbm-grib2-pds")
    raise KeyError(model)


def file_metadata(
    *,
    model: str,
    cycle: str,
    accessed_via: str,
    sha256: str,
    nbytes: int,
    bbox: dict | None,
    source_url: str,
    variables: list[str],
    crop: str,
    member: int | None = None,
    step: int | None = None,
    extra: dict | None = None,
) -> dict:
    record = {
        "model": model,
        "cycle": cycle,
        "member": member,
        "step": step,
        "bytes": nbytes,
        "sha256": sha256,
        "sourceUrl": source_url,
        "accessedVia": accessed_via,
        "variables": variables,
        "crop": crop,
        "bbox": bbox,
        "modified": True,
        "attribution": attribution_for(model, accessed_via),
    }
    if extra:
        record.update(extra)
    if not record["attribution"] or not record["sha256"] or record["bytes"] <= 0:
        raise ValueError("archived file metadata is incomplete")
    return record
