"""Command line for the collect-only worker."""

from __future__ import annotations

import argparse
import fcntl
import json
import logging
import sys
from datetime import datetime, timedelta, timezone

from powalert_wx.alerts import notify_staleness
from powalert_wx.cache import CacheEntry, plan_prune
from powalert_wx.config import load_config
from powalert_wx.cycles import RUN_DUE_ORDER, SCHEDULES, due_cycles, evaluate_health, parse_cycle
from powalert_wx.fetch import delete_pruned, load_receipts
from powalert_wx.health import empty_health, health_key, recent_map
from powalert_wx.http_range import get_text
from powalert_wx.catalog import gefs_grib_url, index_url
from powalert_wx.http_range import head_content_length
from powalert_wx.storage import open_store, public_object_url
from powalert_wx.worker import run_model


def _probe_length(url: str) -> int | None:
    try:
        return head_content_length(url)
    except Exception as exc:
        logging.warning("probe %s failed: %s", url, exc)
        return None


def _ints(value: str | None) -> list[int] | None:
    if not value:
        return None
    return [int(part) for part in value.split(",") if part.strip()]


def _parse_day(value: str) -> datetime:
    return datetime.strptime(value, "%Y-%m-%d").replace(tzinfo=timezone.utc)


def _lock(cfg):
    cfg.cache_dir.mkdir(parents=True, exist_ok=True)
    handle = (cfg.cache_dir / "run.lock").open("a+")
    try:
        fcntl.flock(handle.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
    except BlockingIOError:
        handle.close()
        return None
    return handle


def _load_health(cfg, store) -> dict:
    if store is not None:
        remote = store.get_json(health_key(cfg.prefix))
        if remote:
            return remote
    local = cfg.cache_dir / "health.json"
    if local.exists():
        return json.loads(local.read_text())
    return empty_health()


def _prune(cfg) -> int:
    entries = []
    for receipt in load_receipts(cfg.cache_dir):
        cycle = parse_cycle(receipt.get("cycle"))
        if cycle is None:
            continue
        entries.append(
            CacheEntry(
                key=receipt.get("key") or "",
                path=receipt.get("path") or "",
                cycle_time=cycle,
                local_size=int(receipt.get("localSize") or 0),
                local_sha256=receipt.get("localSha256") or "",
                remote_size=receipt.get("remoteSize"),
                remote_sha256=receipt.get("remoteSha256"),
            )
        )
    now = datetime.now(timezone.utc)
    chosen = plan_prune(entries, now, cfg.retention_days)
    removed = delete_pruned(cfg.cache_dir, {entry.key for entry in chosen})
    logging.info("pruned %s local file(s)", removed)
    return removed


def cmd_run(cfg, args) -> int:
    lock = _lock(cfg)
    if lock is None:
        logging.info("another powalert-wx run holds the lock; leaving it to finish")
        return 0
    try:
        store = open_store(cfg)
        health = _load_health(cfg, store)
        run = run_model(
            cfg,
            store,
            health,
            args.model,
            _parse_day(args.cycle),
            members=_ints(args.members),
            steps=_ints(args.steps),
        )
        _prune(cfg)
        return 0 if run["status"] in ("ok", "local-only") else 1
    finally:
        lock.close()


def cmd_run_due(cfg, args) -> int:
    lock = _lock(cfg)
    if lock is None:
        logging.info("another powalert-wx run holds the lock; leaving it to finish")
        return 0
    try:
        store = open_store(cfg)
        health = _load_health(cfg, store)
        now = datetime.now(timezone.utc)
        worst = 0
        for model in RUN_DUE_ORDER:
            schedule = SCHEDULES[model]
            cycles = due_cycles(now, schedule, recent_map(health, model), cfg.lookback_days)
            for cycle in cycles:
                run = run_model(cfg, store, health, model, cycle)
                if run["status"] not in ("ok", "local-only"):
                    worst = 1
        _prune(cfg)
        return worst
    finally:
        lock.close()


def cmd_backfill(cfg, args) -> int:
    start = _parse_day(args.start)
    end = _parse_day(args.end)
    days = []
    cursor = start
    while cursor <= end:
        days.append(cursor)
        cursor += timedelta(days=1)
    if args.dry_run:
        for day in days:
            print(day.strftime("%Y-%m-%d"))
        return 0
    if args.probe:
        missing = []
        for day in days:
            ymd = day.strftime("%Y%m%d")
            early = index_url(gefs_grib_url(ymd, 24, 0, "0p25"), "wgrib")
            late = index_url(gefs_grib_url(ymd, 384, 0, "0p50"), "wgrib")
            early_len = _probe_length(early)
            late_len = _probe_length(late)
            print(f"{ymd} f024={early_len} f384={late_len}")
            if not early_len or not late_len:
                missing.append(ymd)
        return 1 if missing else 0
    lock = _lock(cfg)
    if lock is None:
        logging.info("another powalert-wx run holds the lock; leaving it to finish")
        return 0
    try:
        store = open_store(cfg)
        health = _load_health(cfg, store)
        worst = 0
        for day in days:
            run = run_model(
                cfg,
                store,
                health,
                "gefs",
                day,
                members=_ints(args.members),
                steps=_ints(args.steps),
            )
            if run["status"] not in ("ok", "local-only"):
                worst = 1
        _prune(cfg)
        return worst
    finally:
        lock.close()


def cmd_prune(cfg, args) -> int:
    _prune(cfg)
    return 0


def cmd_check_health(cfg, args) -> int:
    document = None
    url = args.url
    if url:
        document = json.loads(get_text(url))
    elif cfg.public_base_url:
        url = public_object_url(cfg, health_key(cfg.prefix))
        document = json.loads(get_text(url))
    else:
        store = open_store(cfg)
        if store is not None:
            document = store.get_json(health_key(cfg.prefix))
            url = public_object_url(cfg, health_key(cfg.prefix))
        else:
            local = cfg.cache_dir / "health.json"
            document = json.loads(local.read_text()) if local.exists() else None
    issues = evaluate_health(document, datetime.now(timezone.utc))
    print(json.dumps({"ok": not issues, "issues": issues}, indent=2))
    if issues and args.email:
        notify_staleness(cfg, issues, url)
    return 2 if issues else 0


def main(argv: list[str] | None = None) -> int:
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(message)s")
    parser = argparse.ArgumentParser(prog="powalert-wx")
    sub = parser.add_subparsers(dest="command", required=True)

    run = sub.add_parser("run", help="archive one model cycle")
    run.add_argument("--model", required=True, choices=sorted(SCHEDULES))
    run.add_argument("--cycle", required=True, help="YYYY-MM-DD of the 00z cycle")
    run.add_argument("--members", help="comma-separated member numbers, 0 is the control")
    run.add_argument("--steps", help="comma-separated forecast hours")
    run.set_defaults(func=cmd_run)

    due = sub.add_parser("run-due", help="archive 00z cycles that are ready and not yet ok")
    due.set_defaults(func=cmd_run_due)

    back = sub.add_parser("backfill-gefs", help="GEFS 00z from AWS for a date range")
    back.add_argument("--start", required=True)
    back.add_argument("--end", required=True)
    back.add_argument("--dry-run", action="store_true")
    back.add_argument("--probe", action="store_true", help="HEAD one early and one late index per day")
    back.add_argument("--members")
    back.add_argument("--steps")
    back.set_defaults(func=cmd_backfill)

    prune = sub.add_parser("prune", help="delete verified local files older than the retention window")
    prune.set_defaults(func=cmd_prune)

    health = sub.add_parser("check-health", help="read wx/health.json and report staleness")
    health.add_argument("--url", help="public health.json URL; no storage credential")
    health.add_argument(
        "--email",
        action="store_true",
        help="send the staleness alert if SendGrid is configured on this host",
    )
    health.set_defaults(func=cmd_check_health)

    args = parser.parse_args(argv)
    cfg = load_config()
    return args.func(cfg, args)


if __name__ == "__main__":
    sys.exit(main())
