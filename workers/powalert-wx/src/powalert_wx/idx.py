"""GRIB index parsers and the byte ranges they select.

ECMWF open-data sidecars are JSON lines (``.index``) with ``_offset`` and
``_length``. NOAA sidecars are wgrib inventories (``.idx``): the next line's
offset closes the range, and the final message needs the object Content-Length.
"""

from __future__ import annotations

import json
from dataclasses import dataclass


@dataclass(frozen=True)
class GribMessage:
    offset: int
    length: int | None
    param: str
    level: str
    step_text: str
    tail: str
    raw: str
    member: str | None = None

    def range_header(self) -> str:
        if self.length is None:
            raise ValueError("message length is unknown; pass the object content length")
        if self.length <= 0:
            raise ValueError("message length must be positive")
        end = self.offset + self.length - 1
        return f"bytes={self.offset}-{end}"


def parse_wgrib_idx(text: str, content_length: int | None = None) -> list[GribMessage]:
    lines = [line for line in text.splitlines() if line.strip()]
    parsed: list[tuple[int, list[str], str]] = []
    for line in lines:
        parts = line.split(":")
        if len(parts) < 6:
            raise ValueError(f"not a wgrib idx line: {line}")
        parsed.append((int(parts[1]), parts, line))
    messages: list[GribMessage] = []
    for index, (start, parts, line) in enumerate(parsed):
        if index + 1 < len(parsed):
            length = parsed[index + 1][0] - start
        elif content_length is None:
            length = None
        else:
            length = content_length - start
        messages.append(
            GribMessage(
                offset=start,
                length=length,
                param=parts[3],
                level=parts[4],
                step_text=parts[5],
                tail=":".join(parts[6:]),
                raw=line,
            )
        )
    return messages


def parse_ecmwf_index(text: str) -> list[GribMessage]:
    stripped = text.strip()
    if not stripped:
        return []
    if stripped.startswith("["):
        rows = json.loads(stripped)
    else:
        rows = [json.loads(line) for line in stripped.splitlines() if line.strip()]
    messages: list[GribMessage] = []
    for row in rows:
        number = row.get("number")
        messages.append(
            GribMessage(
                offset=int(row["_offset"]),
                length=int(row["_length"]),
                param=str(row.get("param") or ""),
                level=str(row.get("levtype") or ""),
                step_text=str(row.get("step") or ""),
                tail="",
                raw=json.dumps(row, separators=(",", ":"), sort_keys=True),
                member=None if number is None else str(number),
            )
        )
    return messages


def select_params(
    messages: list[GribMessage],
    params: set[str],
    member: str | None = None,
) -> list[GribMessage]:
    """Exact parameter match. ``member`` None keeps messages with no member id."""

    chosen: list[GribMessage] = []
    for message in messages:
        if message.param not in params:
            continue
        if member is None:
            if message.member not in (None, "", "0"):
                continue
        elif message.member != member:
            continue
        chosen.append(message)
    return chosen


def select_needles(
    messages: list[GribMessage],
    needles: tuple[str, ...],
    excludes: tuple[str, ...] = (),
) -> list[GribMessage]:
    chosen: list[GribMessage] = []
    for message in messages:
        if any(token in message.raw for token in excludes):
            continue
        if any(token in message.raw for token in needles):
            chosen.append(message)
    return chosen
