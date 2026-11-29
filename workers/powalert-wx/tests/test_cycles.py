from datetime import datetime, timedelta, timezone

from powalert_wx.cycles import (
    SCHEDULES,
    due_cycles,
    evaluate_health,
    latest_ready_cycle,
)
from powalert_wx.worker import build_tasks


def utc(year, month, day, hour=0, minute=0):
    return datetime(year, month, day, hour, minute, tzinfo=timezone.utc)


def test_latest_ready_cycle_waits_for_the_source():
    ecmwf = SCHEDULES["ecmwf-ens"].ready_utc
    assert latest_ready_cycle(utc(2026, 11, 29, 7, 0), ecmwf) == utc(2026, 11, 28)
    assert latest_ready_cycle(utc(2026, 11, 29, 9, 0), ecmwf) == utc(2026, 11, 29)


def test_due_cycles_skip_ok_and_cycles_that_are_not_ready():
    schedule = SCHEDULES["ecmwf-ens"]
    early = due_cycles(utc(2026, 11, 29, 7, 0), schedule, {}, lookback_days=3)
    assert [day.date().isoformat() for day in early] == ["2026-11-26", "2026-11-27", "2026-11-28"]

    recent = {"2026-11-29T00:00:00Z": {"status": "ok"}}
    later = due_cycles(utc(2026, 11, 29, 9, 0), schedule, recent, lookback_days=3)
    assert [day.date().isoformat() for day in later] == ["2026-11-27", "2026-11-28"]


def test_health_is_fresh_only_after_the_expected_cycle_is_ok():
    now = utc(2026, 11, 29, 22, 0)
    fresh = {
        "updatedAt": "2026-11-29T22:00:00Z",
        "runs": {
            name: {"recent": {"2026-11-29T00:00:00Z": {"status": "ok", "cycle": "2026-11-29T00:00:00Z"}}}
            for name in SCHEDULES
        },
    }
    assert evaluate_health(fresh, now) == []

    missing_today = {
        "updatedAt": "2026-11-29T22:00:00Z",
        "runs": {
            "ecmwf-ens": {
                "cycle": "2026-11-28T00:00:00Z",
                "status": "ok",
                "recent": {"2026-11-28T00:00:00Z": {"status": "ok"}},
            }
        },
    }
    issues = evaluate_health(missing_today, now)
    models = {issue["model"] for issue in issues}
    assert "ecmwf-ens" in models
    assert any(issue.get("expectedCycle") == "2026-11-29T00:00:00Z" for issue in issues)


def test_health_does_not_flag_a_cycle_before_its_grace_ends():
    # 12:00Z is after ECMWF's 08:30Z ready time and before the 20:30Z deadline.
    now = utc(2026, 11, 29, 12, 0)
    document = {"updatedAt": "2026-11-29T12:00:00Z", "runs": {}}
    issues = evaluate_health(document, now)
    assert all(issue["model"] != "ecmwf-ens" for issue in issues)


def test_missing_health_file_is_a_miss_without_the_mini():
    issues = evaluate_health(None, utc(2026, 11, 29, 22, 0))
    assert issues == [{"model": "*", "reason": "health.json missing"}]


def test_stale_updated_at_is_a_miss_even_when_cycles_look_ok():
    now = utc(2026, 11, 29, 22, 0)
    old = (now - timedelta(hours=37)).strftime("%Y-%m-%dT%H:%M:%SZ")
    document = {
        "updatedAt": old,
        "runs": {
            name: {"recent": {"2026-11-29T00:00:00Z": {"status": "ok"}}}
            for name in SCHEDULES
        },
    }
    reasons = [issue["reason"] for issue in evaluate_health(document, now)]
    assert any("updatedAt" in reason for reason in reasons)


def test_build_tasks_uses_the_live_object_names():
    cycle = utc(2026, 11, 28)
    ecmwf = build_tasks("ecmwf-ens", cycle, "wx", members=[0, 1], steps=[24])
    assert len(ecmwf) == 2
    control = ecmwf[0]
    assert control.urls[0][1] == (
        "https://ecmwf-forecasts.s3.eu-central-1.amazonaws.com/"
        "20261128/00z/ifs/0p25/oper/20261128000000-24h-oper-fc.grib2"
    )
    assert control.urls[1][1].startswith("https://data.ecmwf.int/forecasts/")
    assert ecmwf[1].urls[0][1].endswith("20261128000000-24h-enfo-ef.grib2")
    assert control.crop is True

    gefs = build_tasks("gefs", cycle, "wx", members=[0, 30], steps=[3, 384])
    assert gefs[0].urls[0][1].endswith("/gec00.t00z.pgrb2s.0p25.f003")
    assert gefs[1].urls[0][1].endswith("/gec00.t00z.pgrb2a.0p50.f384")
    assert gefs[3].urls[0][1].endswith("/gep30.t00z.pgrb2a.0p50.f384")

    hrrr = build_tasks("hrrr", cycle, "wx", steps=[48])
    assert hrrr[0].crop is False
    assert hrrr[0].urls[0][1].endswith("/hrrr.t00z.wrfsfcf48.grib2")
    nbm = build_tasks("nbm", cycle, "wx", steps=[1])
    assert nbm[0].urls[0][1].endswith("/blend.t00z.core.f001.co.grib2")
