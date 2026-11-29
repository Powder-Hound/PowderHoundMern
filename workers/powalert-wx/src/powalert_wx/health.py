"""Run documents and wx/health.json.

health.json is the only object Render needs for the missed-day check. It is
rewritten after every model. The per-cycle file list lives in wx/runs/.
"""

from __future__ import annotations

import json
import logging
from datetime import datetime, timezone
from pathlib import Path

from powalert_wx.cycles import SCHEDULES, cycle_iso

log = logging.getLogger("powalert_wx.health")


def now_iso(now: datetime | None = None) -> str:
    now = now or datetime.now(timezone.utc)
    if now.tzinfo is None:
        now = now.replace(tzinfo=timezone.utc)
    return now.astimezone(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def empty_health() -> dict:
    return {
        "schema": 1,
        "updatedAt": None,
        "producer": "powalert-wx",
        "hostRole": "collect-only",
        "runs": {},
        "staleness": {
            name: {
                "readyByUtc": schedule.ready_utc.strftime("%H:%M"),
                "graceHours": schedule.grace_hours,
            }
            for name, schedule in SCHEDULES.items()
        },
    }


def apply_run(health: dict, run: dict) -> dict:
    health = json.loads(json.dumps(health or empty_health()))
    health.setdefault("runs", {})
    health.setdefault("staleness", empty_health()["staleness"])
    health["schema"] = 1
    health["producer"] = "powalert-wx"
    health["hostRole"] = "collect-only"
    model = run["model"]
    previous = health["runs"].get(model) or {}
    recent = dict(previous.get("recent") or {})
    recent[run["cycle"]] = {
        "cycle": run["cycle"],
        "status": run["status"],
        "fetchedAt": run["fetchedAt"],
        "bytes": run.get("bytes") or 0,
        "errors": (run.get("errors") or [])[:8],
    }
    # Keep two weeks of pointers so a short outage is still visible.
    if len(recent) > 16:
        for key in sorted(recent)[:-16]:
            recent.pop(key, None)
    health["runs"][model] = {
        "cycle": run["cycle"],
        "status": run["status"],
        "fetchedAt": run["fetchedAt"],
        "bytes": run.get("bytes") or 0,
        "files": len(run.get("files") or []),
        "errors": (run.get("errors") or [])[:8],
        "recent": recent,
    }
    health["updatedAt"] = run["fetchedAt"]
    return health


def write_local_json(path: Path, document: dict) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(document, indent=2, sort_keys=True) + "\n")


def runs_key(prefix: str, model: str, cycle: str) -> str:
    token = cycle.replace("-", "").replace(":", "")
    # 2026-11-28T00:00:00Z -> 20261128T000000Z, also accept the path token.
    return f"{prefix}/runs/{model}/{token}.json"


def health_key(prefix: str) -> str:
    return f"{prefix}/health.json"


def recent_map(health: dict | None, model: str) -> dict:
    if not health:
        return {}
    run = (health.get("runs") or {}).get(model) or {}
    recent = dict(run.get("recent") or {})
    if run.get("cycle") and run.get("status"):
        recent.setdefault(run["cycle"], {"status": run["status"], "cycle": run["cycle"]})
    return recent


def cycle_label(cycle) -> str:
    if isinstance(cycle, str):
        return cycle
    return cycle_iso(cycle)
