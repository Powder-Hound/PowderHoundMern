"""Local retention. Object storage is never pruned.

A local GRIB is deleted only after the upload was checked (size and checksum)
and the cycle is at least ``retention_days`` old. A failed or unverified upload
stays on disk so the next run can retry it.
"""

from __future__ import annotations

from dataclasses import dataclass
from datetime import datetime, timedelta, timezone


@dataclass(frozen=True)
class CacheEntry:
    key: str
    path: str
    cycle_time: datetime
    local_size: int
    local_sha256: str
    remote_size: int | None
    remote_sha256: str | None

    @property
    def verified(self) -> bool:
        return upload_is_verified(
            self.local_size, self.local_sha256, self.remote_size, self.remote_sha256
        )


def upload_is_verified(
    local_size: int,
    local_sha256: str,
    remote_size: int | None,
    remote_sha256: str | None,
) -> bool:
    if local_size <= 0 or not local_sha256 or not remote_sha256:
        return False
    if remote_size != local_size:
        return False
    return remote_sha256 == local_sha256


def plan_prune(entries: list[CacheEntry], now: datetime, retention_days: int = 14) -> list[CacheEntry]:
    if now.tzinfo is None:
        now = now.replace(tzinfo=timezone.utc)
    else:
        now = now.astimezone(timezone.utc)
    cutoff = timedelta(days=retention_days)
    chosen: list[CacheEntry] = []
    for entry in entries:
        cycle = entry.cycle_time
        if cycle.tzinfo is None:
            cycle = cycle.replace(tzinfo=timezone.utc)
        else:
            cycle = cycle.astimezone(timezone.utc)
        if now - cycle < cutoff:
            continue
        if not entry.verified:
            continue
        chosen.append(entry)
    return chosen
