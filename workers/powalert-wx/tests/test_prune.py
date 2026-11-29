from datetime import datetime, timedelta, timezone

from powalert_wx.cache import CacheEntry, plan_prune, upload_is_verified


def entry(**kwargs) -> CacheEntry:
    base = dict(
        key="wx/gefs/x.grib2",
        path="/tmp/x.grib2",
        cycle_time=datetime(2026, 11, 1, tzinfo=timezone.utc),
        local_size=10,
        local_sha256="abc",
        remote_size=10,
        remote_sha256="abc",
    )
    base.update(kwargs)
    return CacheEntry(**base)


def test_upload_is_verified_only_when_size_and_checksum_match():
    assert upload_is_verified(10, "abc", 10, "abc")
    assert not upload_is_verified(10, "abc", 10, "def")
    assert not upload_is_verified(10, "abc", 9, "abc")
    assert not upload_is_verified(0, "abc", 0, "abc")
    assert not upload_is_verified(10, "abc", None, None)


def test_prune_drops_only_verified_files_older_than_14_days():
    now = datetime(2026, 11, 15, tzinfo=timezone.utc)
    old_ok = entry()
    recent = entry(cycle_time=now - timedelta(days=13), key="recent")
    old_bad_hash = entry(remote_sha256="nope", key="bad")
    old_unverified = entry(remote_size=None, remote_sha256=None, key="pending")
    exactly = entry(cycle_time=now - timedelta(days=14), key="exactly")
    chosen = plan_prune([old_ok, recent, old_bad_hash, old_unverified, exactly], now, 14)
    assert {item.key for item in chosen} == {"wx/gefs/x.grib2", "exactly"}


def test_a_verified_flag_cannot_override_a_checksum_mismatch():
    now = datetime(2026, 11, 20, tzinfo=timezone.utc)
    lied = entry(local_sha256="abc", remote_sha256="zzz")
    assert lied.verified is False
    assert plan_prune([lied], now, 14) == []
