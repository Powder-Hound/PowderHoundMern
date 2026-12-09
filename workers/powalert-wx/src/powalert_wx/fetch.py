"""One GRIB subset: index, byte range, optional bbox crop, verified upload."""

from __future__ import annotations

import hashlib
import json
import logging
from dataclasses import dataclass
from pathlib import Path

from powalert_wx.attribution import file_metadata
from powalert_wx.cache import upload_is_verified
from powalert_wx.catalog import (
    ECMWF_PARAMS,
    ecmwf_accessed_via,
    index_url,
    select_ecmwf,
    select_gefs,
    select_hrrr,
    select_nbm,
)
from powalert_wx.crop import crop_regular_ll
from powalert_wx.http_range import HttpError, fetch_ranges, get_text, head_content_length
from powalert_wx.idx import parse_ecmwf_index, parse_wgrib_idx

log = logging.getLogger("powalert_wx.fetch")

SELECTORS = {
    "gefs": select_gefs,
    "hrrr": select_hrrr,
    "nbm": select_nbm,
}


@dataclass(frozen=True)
class Task:
    model: str
    cycle: str
    key: str
    urls: tuple[tuple[str, str], ...]
    index_kind: str
    selector: str
    member: int | None
    step: int
    crop: bool
    resolution: str


def sha256_file(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as handle:
        for chunk in iter(lambda: handle.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def _ranges(messages) -> list[tuple[int, int]]:
    ranges = []
    for message in messages:
        header = message.range_header()
        span = header.removeprefix("bytes=")
        start_s, end_s = span.split("-")
        ranges.append((int(start_s), int(end_s)))
    return ranges


def _choose(task: Task, url: str):
    text = get_text(index_url(url, "ecmwf" if task.index_kind == "ecmwf" else "wgrib"))
    if task.index_kind == "ecmwf":
        messages = parse_ecmwf_index(text)
        if task.member is None:
            raise RuntimeError("ecmwf task is missing a member")
        return select_ecmwf(messages, task.member)
    messages = parse_wgrib_idx(text)
    if messages and messages[-1].length is None:
        length = head_content_length(url)
        messages = parse_wgrib_idx(text, length)
    return SELECTORS[task.selector](messages)


def _already_stored(store, key: str) -> dict | None:
    if store is None:
        return None
    sidecar_key = key[: -len(".grib2")] + ".json"
    remote = store.head(key)
    sidecar = store.get_json(sidecar_key)
    if remote is None or not sidecar:
        return None
    remote_sha = remote.sha256 or sidecar.get("sha256")
    if not upload_is_verified(sidecar.get("bytes") or 0, sidecar.get("sha256") or "", remote.size, remote_sha):
        return None
    if remote.sha256 and remote.sha256 != sidecar.get("sha256"):
        return None
    return sidecar


def _write_receipt(path: Path, key: str, cycle: str, size: int, digest: str, remote_size, remote_sha) -> None:
    receipt = {
        "key": key,
        "path": str(path),
        "cycle": cycle,
        "localSize": size,
        "localSha256": digest,
        "remoteSize": remote_size,
        "remoteSha256": remote_sha,
        "verified": upload_is_verified(size, digest, remote_size, remote_sha),
    }
    path.with_name(path.name + ".receipt.json").write_text(json.dumps(receipt, indent=2) + "\n")


def _resume_local(cfg, store, task: Task) -> dict | None:
    """Upload a cropped file left behind by a crash, instead of downloading it again."""

    dest = cfg.cache_dir / "objects" / task.key
    receipt_path = dest.with_name(dest.name + ".receipt.json")
    if store is None or not dest.exists() or not receipt_path.exists():
        return None
    try:
        receipt = json.loads(receipt_path.read_text())
    except json.JSONDecodeError:
        return None
    digest = sha256_file(dest)
    size = dest.stat().st_size
    if digest != receipt.get("localSha256") or size != receipt.get("localSize"):
        return None
    if dest.read_bytes()[:4] != b"GRIB":
        return None
    sidecar_key = task.key[: -len(".grib2")] + ".json"
    local_side = dest.with_suffix(".json")
    if not local_side.exists():
        return None
    meta = json.loads(local_side.read_text())
    stat = store.put_file(task.key, dest, digest)
    store.put_json(sidecar_key, meta)
    remote_sha = stat.sha256 or digest
    if not upload_is_verified(size, digest, stat.size, remote_sha):
        raise RuntimeError(f"resumed upload not verified for {task.key}")
    _write_receipt(dest, task.key, task.cycle, size, digest, stat.size, remote_sha)
    return {
        "key": task.key,
        "bytes": size,
        "sha256": digest,
        "attribution": meta.get("attribution"),
        "member": task.member,
        "step": task.step,
        "sourceUrl": meta.get("sourceUrl"),
        "downloadBytes": 0,
        "skipped": False,
        "resumed": True,
        "peakRssKb": None,
    }


def fetch_task(cfg, store, task: Task) -> dict:
    existing = _already_stored(store, task.key)
    if existing is not None:
        log.info("skip existing %s", task.key)
        return {
            "key": task.key,
            "bytes": existing["bytes"],
            "sha256": existing["sha256"],
            "attribution": existing["attribution"],
            "member": task.member,
            "step": task.step,
            "sourceUrl": existing.get("sourceUrl"),
            "downloadBytes": 0,
            "skipped": True,
            "peakRssKb": None,
        }

    resumed = _resume_local(cfg, store, task)
    if resumed is not None:
        log.info("resumed local upload %s", task.key)
        return resumed

    chosen = None
    accessed = None
    grib_url = None
    data = None
    errors: list[str] = []
    for source, url in task.urls:
        try:
            chosen = _choose(task, url)
            if not chosen:
                accessed = source
                grib_url = url
                data = b""
                break
            data = fetch_ranges(url, _ranges(chosen))
            accessed = source
            grib_url = url
            break
        except HttpError as exc:
            errors.append(f"{source} {exc}")
            chosen = None
            data = None
        except Exception as exc:
            errors.append(f"{source} {exc}")
            chosen = None
            data = None
    if data is None or grib_url is None or accessed is None:
        raise RuntimeError("no source for " + task.key + ": " + "; ".join(errors))
    if not chosen:
        return {
            "key": task.key,
            "skipped": True,
            "empty": True,
            "bytes": 0,
            "downloadBytes": 0,
            "warning": f"no selected messages at step {task.step}",
        }
    work = cfg.cache_dir / "work"
    work.mkdir(parents=True, exist_ok=True)
    partial = work / (task.key.replace("/", "_") + ".part.grib2")
    dest = cfg.cache_dir / "objects" / task.key
    dest.parent.mkdir(parents=True, exist_ok=True)
    peak = None
    try:
        partial.write_bytes(data)
        if task.crop:
            peak = crop_regular_ll(partial, dest, cfg.bbox, cfg.cdo_bin)
        else:
            dest.write_bytes(data)
            if dest.read_bytes()[:4] != b"GRIB":
                raise RuntimeError("downloaded subset is not GRIB")
        digest = sha256_file(dest)
        size = dest.stat().st_size
        variables = sorted({message.param for message in chosen})
        if task.model == "ecmwf-ens":
            via = ecmwf_accessed_via(accessed)
        else:
            via = "AWS"
        meta = file_metadata(
            model=task.model,
            cycle=task.cycle,
            accessed_via=via,
            sha256=digest,
            nbytes=size,
            bbox=None if not task.crop else cfg.bbox.as_dict(),
            source_url=grib_url,
            variables=variables or sorted(ECMWF_PARAMS),
            crop="sellonlatbox" if task.crop else "idx-subset-native-grid",
            member=task.member,
            step=task.step,
            extra={
                "resolution": task.resolution,
                "coversNorthAmericaBbox": bool(task.crop),
                "coverage": "na-bbox" if task.crop else "conus-native",
                "messageCount": len(chosen),
            },
        )
        dest.with_suffix(".json").write_text(json.dumps(meta, indent=2, sort_keys=True) + "\n")
        remote_size = None
        remote_sha = None
        # Receipt first, unverified, so a crash during upload can resume without
        # downloading the global field again.
        _write_receipt(dest, task.key, task.cycle, size, digest, None, None)
        if store is not None:
            stat = store.put_file(task.key, dest, digest)
            store.put_json(task.key[: -len(".grib2")] + ".json", meta)
            remote_sha = stat.sha256 or digest
            remote_size = stat.size
            if not upload_is_verified(size, digest, remote_size, remote_sha):
                raise RuntimeError(f"upload not verified for {task.key}")
        elif cfg.require_storage:
            raise RuntimeError("object storage is not configured")
        _write_receipt(dest, task.key, task.cycle, size, digest, remote_size, remote_sha)
        return {
            "key": task.key,
            "bytes": size,
            "sha256": digest,
            "attribution": meta["attribution"],
            "member": task.member,
            "step": task.step,
            "sourceUrl": grib_url,
            "downloadBytes": len(data),
            "skipped": False,
            "peakRssKb": peak,
            "variables": variables,
        }
    finally:
        if partial.exists():
            partial.unlink()


def load_receipts(cache_dir: Path) -> list[dict]:
    root = cache_dir / "objects"
    if not root.exists():
        return []
    receipts = []
    for path in root.rglob("*.receipt.json"):
        try:
            receipts.append(json.loads(path.read_text()))
        except json.JSONDecodeError:
            continue
    return receipts


def delete_pruned(cache_dir: Path, keys: set[str]) -> int:
    removed = 0
    root = cache_dir / "objects"
    for path in list(root.rglob("*.receipt.json")):
        try:
            receipt = json.loads(path.read_text())
        except json.JSONDecodeError:
            continue
        if receipt.get("key") not in keys:
            continue
        grib = Path(receipt["path"])
        if grib.exists():
            grib.unlink()
        sidecar = grib.with_suffix(".json")
        if sidecar.exists():
            sidecar.unlink()
        path.unlink()
        removed += 1
    return removed
