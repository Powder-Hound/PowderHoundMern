"""Build the per-cycle task list and run it."""

from __future__ import annotations

import logging
import time
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timezone

from powalert_wx.alerts import notify_run_failure
from powalert_wx.catalog import (
    ecmwf_grib_url,
    ecmwf_steps,
    gefs_grib_url,
    gefs_steps,
    hrrr_grib_url,
    hrrr_steps,
    nbm_grib_url,
    nbm_steps,
    ymd_of,
)
from powalert_wx.cycles import cycle_iso, cycle_token
from powalert_wx.fetch import Task, fetch_task
from powalert_wx.health import apply_run, health_key, now_iso, runs_key, write_local_json
from powalert_wx.libraries import library_versions, maybe_check_gefs_url
from powalert_wx.runs import write_mongo

log = logging.getLogger("powalert_wx.worker")


def gefs_resolution(hour: int) -> str:
    if 0 <= hour <= 240 and hour % 3 == 0:
        return "0p25"
    if 246 <= hour <= 384 and (hour - 246) % 6 == 0:
        return "0p50"
    raise ValueError(f"GEFS hour {hour} is not in the 0.25° or 0.50° 00z ladders")


def build_tasks(
    model: str,
    cycle: datetime,
    prefix: str,
    members: list[int] | None = None,
    steps: list[int] | None = None,
) -> list[Task]:
    iso = cycle_iso(cycle)
    token = cycle_token(cycle)
    ymd = ymd_of(cycle)
    tasks: list[Task] = []

    if model == "ecmwf-ens":
        member_list = list(range(51)) if members is None else members
        step_list = ecmwf_steps() if steps is None else steps
        for member in member_list:
            kind = "control" if member == 0 else "perturbed"
            for step in step_list:
                urls = (
                    ("aws", ecmwf_grib_url("aws", ymd, step, kind)),
                    ("portal", ecmwf_grib_url("portal", ymd, step, kind)),
                )
                tasks.append(
                    Task(
                        model=model,
                        cycle=iso,
                        key=f"{prefix}/ecmwf-ens/{token}/m{member:02d}/f{step:03d}.grib2",
                        urls=urls,
                        index_kind="ecmwf",
                        selector="ecmwf",
                        member=member,
                        step=step,
                        crop=True,
                        resolution="0p25",
                    )
                )
        return tasks

    if model == "gefs":
        member_list = list(range(31)) if members is None else members
        if steps is None:
            ladder = gefs_steps()
        else:
            ladder = [(hour, gefs_resolution(hour)) for hour in steps]
        for member in member_list:
            for hour, resolution in ladder:
                url = gefs_grib_url(ymd, hour, member, resolution)
                tasks.append(
                    Task(
                        model=model,
                        cycle=iso,
                        key=f"{prefix}/gefs/{token}/{resolution}/m{member:02d}/f{hour:03d}.grib2",
                        urls=(("aws", url),),
                        index_kind="wgrib",
                        selector="gefs",
                        member=member,
                        step=hour,
                        crop=True,
                        resolution=resolution,
                    )
                )
        return tasks

    if model == "hrrr":
        step_list = hrrr_steps() if steps is None else steps
        for hour in step_list:
            url = hrrr_grib_url(ymd, hour)
            tasks.append(
                Task(
                    model=model,
                    cycle=iso,
                    key=f"{prefix}/hrrr/{token}/conus/f{hour:02d}.grib2",
                    urls=(("aws", url),),
                    index_kind="wgrib",
                    selector="hrrr",
                    member=None,
                    step=hour,
                    crop=False,
                    resolution="conus",
                )
            )
        return tasks

    if model == "nbm":
        step_list = nbm_steps() if steps is None else steps
        for hour in step_list:
            url = nbm_grib_url(ymd, hour)
            tasks.append(
                Task(
                    model=model,
                    cycle=iso,
                    key=f"{prefix}/nbm/{token}/conus/f{hour:03d}.grib2",
                    urls=(("aws", url),),
                    index_kind="wgrib",
                    selector="nbm",
                    member=None,
                    step=hour,
                    crop=False,
                    resolution="conus",
                )
            )
        return tasks

    raise KeyError(model)


def run_model(cfg, store, health: dict, model: str, cycle: datetime, members=None, steps=None) -> dict:
    started = time.monotonic()
    tasks = build_tasks(model, cycle, cfg.prefix, members, steps)
    log.info("run %s %s tasks=%s", model, cycle_iso(cycle), len(tasks))
    if cfg.require_storage and store is None:
        run = _finish(
            cfg,
            store,
            health,
            model,
            cycle,
            status="error",
            files=[],
            errors=["object storage is not configured"],
            warnings=[],
            download_bytes=0,
            peak=None,
            started=started,
        )
        return run

    files = []
    errors = []
    warnings = []
    download_bytes = 0
    peak = None

    def one(task: Task) -> dict:
        try:
            return fetch_task(cfg, store, task)
        except Exception as exc:
            log.exception("task failed %s", task.key)
            return {"key": task.key, "error": str(exc)}

    with ThreadPoolExecutor(max_workers=cfg.concurrency) as pool:
        for result in pool.map(one, tasks):
            if result.get("error"):
                errors.append({"key": result.get("key"), "error": result["error"]})
                continue
            if result.get("warning"):
                warnings.append(result["warning"])
            if result.get("empty"):
                continue
            files.append(result)
            download_bytes += int(result.get("downloadBytes") or 0)
            if result.get("peakRssKb"):
                peak = result["peakRssKb"] if peak is None else max(peak, result["peakRssKb"])

    produced = [item for item in files if item.get("bytes")]
    if errors and produced:
        status = "partial"
    elif errors or not produced:
        status = "error"
    elif store is None:
        status = "local-only"
    else:
        status = "ok"

    return _finish(
        cfg,
        store,
        health,
        model,
        cycle,
        status=status,
        files=produced,
        errors=errors,
        warnings=warnings,
        download_bytes=download_bytes,
        peak=peak,
        started=started,
    )


def _finish(cfg, store, health, model, cycle, status, files, errors, warnings, download_bytes, peak, started) -> dict:
    archive_bytes = sum(int(item.get("bytes") or 0) for item in files)
    run = {
        "model": model,
        "cycle": cycle_iso(cycle),
        "fetchedAt": now_iso(),
        "status": status,
        "bytes": archive_bytes,
        "downloadBytes": download_bytes,
        "files": [
            {
                "key": item.get("key"),
                "bytes": item.get("bytes"),
                "sha256": item.get("sha256"),
                "attribution": item.get("attribution"),
                "member": item.get("member"),
                "step": item.get("step"),
                "sourceUrl": item.get("sourceUrl"),
            }
            for item in files
        ],
        "errors": errors,
        "warnings": warnings,
        "wallSeconds": round(time.monotonic() - started, 3),
        "peakCdoRssKb": peak,
        "libraries": library_versions(),
    }
    if model == "gefs":
        note = maybe_check_gefs_url(cycle)
        if note:
            run["herbieCheck"] = note
    mongo_error = write_mongo(cfg, run)
    if mongo_error:
        run["warnings"] = list(run["warnings"]) + [f"mongo: {mongo_error}"]

    local_runs = cfg.cache_dir / "runs" / model
    write_local_json(local_runs / f"{cycle_token(cycle)}.json", run)
    updated = apply_run(health, run)
    health.clear()
    health.update(updated)
    write_local_json(cfg.cache_dir / "health.json", health)
    if store is not None:
        try:
            store.put_json(runs_key(cfg.prefix, model, run["cycle"]), run)
            store.put_json(health_key(cfg.prefix), health)
        except Exception as exc:
            log.exception("failed to write run log or health.json")
            run["errors"] = list(run["errors"]) + [{"key": "health", "error": str(exc)}]
            if run["status"] == "ok":
                run["status"] = "partial"

    if run["status"] in ("error", "partial"):
        run["alert"] = notify_run_failure(cfg, run)
    print(
        "SUMMARY "
        f"model={run['model']} cycle={run['cycle']} status={run['status']} "
        f"bytes={run['bytes']} downloadBytes={run['downloadBytes']} "
        f"files={len(run['files'])} errors={len(run['errors'])} "
        f"seconds={run['wallSeconds']} peakCdoRssKb={run['peakCdoRssKb']}",
        flush=True,
    )
    return run


def utc_cycle(year: int, month: int, day: int) -> datetime:
    return datetime(year, month, day, tzinfo=timezone.utc)
