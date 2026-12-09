"""Which 00z cycle is due, and when a missed day is visible without the Mini.

Availability hours are UTC, taken from the 28 Nov 2026 cycle actually on the
public sources (see BENCHMARK.md) plus a buffer. The plist fires in Mountain
Time after those UTC instants in both MST and MDT.
"""

from __future__ import annotations

from dataclasses import dataclass
from datetime import datetime, time, timedelta, timezone


@dataclass(frozen=True)
class Schedule:
    model: str
    ready_utc: time
    grace_hours: int = 12


# Observed on the 28 Nov 2026 00z cycle: HRRR f48 on AWS at 01:46Z, NBM f072 at
# 01:08Z, GEFS f384 at 06:04Z, ECMWF open-data indexes Last-Modified 07:40Z.
SCHEDULES: dict[str, Schedule] = {
    "hrrr": Schedule("hrrr", time(2, 15)),
    "nbm": Schedule("nbm", time(1, 45)),
    "gefs": Schedule("gefs", time(6, 30)),
    "ecmwf-ens": Schedule("ecmwf-ens", time(8, 30)),
}

RUN_DUE_ORDER = ("ecmwf-ens", "gefs", "hrrr", "nbm")


def _aware(value: datetime) -> datetime:
    if value.tzinfo is None:
        return value.replace(tzinfo=timezone.utc)
    return value.astimezone(timezone.utc)


def cycle_token(cycle: datetime) -> str:
    cycle = _aware(cycle)
    return f"{cycle:%Y%m%dT%H}Z"


def cycle_iso(cycle: datetime) -> str:
    cycle = _aware(cycle)
    return cycle.strftime("%Y-%m-%dT%H:%M:%SZ")


def parse_cycle(value: str | None) -> datetime | None:
    if not value:
        return None
    text = value.replace("Z", "+00:00")
    try:
        return _aware(datetime.fromisoformat(text))
    except ValueError:
        return None


def ready_at(cycle: datetime, ready_utc: time) -> datetime:
    cycle = _aware(cycle)
    return datetime.combine(cycle.date(), ready_utc, tzinfo=timezone.utc)


def latest_ready_cycle(now: datetime, ready_utc: time) -> datetime:
    """Latest 00z whose files should already be on the source."""

    now = _aware(now)
    today = datetime.combine(now.date(), time(0), tzinfo=timezone.utc)
    if now >= ready_at(today, ready_utc):
        return today
    return today - timedelta(days=1)


def due_cycles(
    now: datetime,
    schedule: Schedule,
    recent: dict | None,
    lookback_days: int = 3,
) -> list[datetime]:
    """00z cycles in the lookback window that are not yet status ok.

    ``recent`` maps a cycle ISO string to ``{"status": "ok"|...}``. A missing
    map means nothing in the window is known to be archived.
    """

    now = _aware(now)
    latest = latest_ready_cycle(now, schedule.ready_utc)
    recent = recent or {}
    due: list[datetime] = []
    for age in range(lookback_days):
        cycle = latest - timedelta(days=age)
        if now < ready_at(cycle, schedule.ready_utc):
            continue
        state = recent.get(cycle_iso(cycle)) or {}
        if state.get("status") == "ok":
            continue
        due.append(cycle)
    due.sort()
    return due


def evaluate_health(
    document: dict | None,
    now: datetime,
    schedules: dict[str, Schedule] | None = None,
) -> list[dict]:
    """Staleness of wx/health.json. Pure: no clock and no network of its own.

    Render (or any always-on reader) calls this against the object it fetched.
    It does not contact the Mini. A model is missed when the 00z that should
    already have been archived, plus the grace period, is not status ok.
    """

    now = _aware(now)
    schedules = schedules or SCHEDULES
    if not document:
        return [{"model": "*", "reason": "health.json missing"}]

    issues: list[dict] = []
    updated = parse_cycle(document.get("updatedAt"))
    if updated is None or now - updated > timedelta(hours=36):
        issues.append(
            {
                "model": "*",
                "reason": "health.json updatedAt older than 36h or missing",
                "updatedAt": document.get("updatedAt"),
            }
        )

    runs = document.get("runs") or {}
    for name, schedule in schedules.items():
        expected = latest_ready_cycle(now, schedule.ready_utc)
        deadline = ready_at(expected, schedule.ready_utc) + timedelta(hours=schedule.grace_hours)
        if now < deadline:
            continue
        expected_iso = cycle_iso(expected)
        run = runs.get(name) or {}
        recent = run.get("recent") or {}
        state = recent.get(expected_iso)
        if state is None and run.get("cycle") == expected_iso:
            state = run
        status = None if not state else state.get("status")
        if status != "ok":
            issues.append(
                {
                    "model": name,
                    "reason": "expected cycle not ok",
                    "expectedCycle": expected_iso,
                    "actualCycle": None if not state else state.get("cycle", expected_iso),
                    "status": status,
                }
            )
    return issues
