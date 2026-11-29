"""HTTP byte ranges with keep-alive and backoff.

A 200 response to a Range request is a hard error: the server ignored the
range and would hand us a global field we must not archive as a subset.
"""

from __future__ import annotations

import http.client
import logging
import time
from urllib.parse import urlparse

log = logging.getLogger("powalert_wx.http")

USER_AGENT = "powalert-wx/0.1 (collect-only archive; open data)"


class HttpError(Exception):
    def __init__(self, message: str, *, permanent: bool = False, status: int | None = None):
        super().__init__(message)
        self.permanent = permanent
        self.status = status


def _connection(parsed, timeout: float):
    if parsed.scheme == "https":
        return http.client.HTTPSConnection(parsed.netloc, timeout=timeout)
    if parsed.scheme == "http":
        return http.client.HTTPConnection(parsed.netloc, timeout=timeout)
    raise HttpError(f"unsupported URL scheme: {parsed.scheme}", permanent=True)


def _path(parsed) -> str:
    path = parsed.path or "/"
    if parsed.query:
        path = f"{path}?{parsed.query}"
    return path


def _request(conn, method: str, path: str, headers: dict, body: bytes | None) -> tuple[int, dict, bytes]:
    conn.request(method, path, body=body, headers=headers)
    response = conn.getresponse()
    payload = response.read()
    header_map = {key.lower(): value for key, value in response.getheaders()}
    return response.status, header_map, payload


def request_bytes(
    url: str,
    *,
    method: str = "GET",
    headers: dict | None = None,
    body: bytes | None = None,
    timeout: float = 180,
    attempts: int = 5,
    ok_statuses: tuple[int, ...] = (200, 206),
) -> tuple[int, dict, bytes]:
    parsed = urlparse(url)
    path = _path(parsed)
    extra = {"User-Agent": USER_AGENT, "Connection": "keep-alive"}
    if headers:
        extra.update(headers)
    last: Exception | None = None
    for attempt in range(attempts):
        conn = _connection(parsed, timeout)
        try:
            status, header_map, payload = _request(conn, method, path, extra, body)
        except HttpError:
            raise
        except Exception as exc:
            last = exc
            log.warning("request failed %s %s (%s); retry %s", method, url, exc, attempt + 1)
            time.sleep(min(60, 2**attempt))
            continue
        finally:
            conn.close()
        if status in ok_statuses:
            return status, header_map, payload
        if status == 404 and attempt >= 1:
            raise HttpError(f"404 {url}", permanent=True, status=404)
        if status in (400, 401, 403, 404, 416):
            if status == 404 and attempt == 0:
                time.sleep(2)
                continue
            raise HttpError(f"HTTP {status} {url}", permanent=True, status=status)
        last = HttpError(f"HTTP {status} {url}", status=status)
        log.warning("%s; retry %s", last, attempt + 1)
        time.sleep(min(60, 2**attempt))
    raise HttpError(f"gave up on {url}: {last}")


def get_text(url: str, timeout: float = 180) -> str:
    status, _, payload = request_bytes(url, timeout=timeout)
    if status != 200:
        raise HttpError(f"expected 200 for {url}, got {status}", permanent=True, status=status)
    return payload.decode("utf-8")


def head_content_length(url: str, timeout: float = 60) -> int | None:
    status, headers, _ = request_bytes(url, method="HEAD", timeout=timeout, attempts=3)
    if status != 200:
        return None
    length = headers.get("content-length")
    if length is None:
        return None
    return int(length)


def fetch_ranges(url: str, ranges: list[tuple[int, int]], timeout: float = 180) -> bytes:
    """Download inclusive byte ranges on one keep-alive connection."""

    if not ranges:
        raise HttpError("no ranges to fetch", permanent=True)
    parsed = urlparse(url)
    path = _path(parsed)
    conn = _connection(parsed, timeout)
    out = bytearray()
    try:
        for start, end in ranges:
            expected = end - start + 1
            if expected <= 0:
                raise HttpError(f"empty range {start}-{end} for {url}", permanent=True)
            last: Exception | None = None
            for attempt in range(5):
                try:
                    status, _, payload = _request(
                        conn,
                        "GET",
                        path,
                        {
                            "User-Agent": USER_AGENT,
                            "Range": f"bytes={start}-{end}",
                            "Connection": "keep-alive",
                        },
                        None,
                    )
                except HttpError:
                    raise
                except Exception as exc:
                    last = exc
                    try:
                        conn.close()
                    except Exception:
                        pass
                    time.sleep(min(60, 2**attempt))
                    conn = _connection(parsed, timeout)
                    continue
                if status == 200:
                    raise HttpError(
                        f"server ignored Range and returned the whole object: {url}",
                        permanent=True,
                        status=200,
                    )
                if status == 206 and len(payload) == expected:
                    out.extend(payload)
                    last = None
                    break
                if status == 404:
                    raise HttpError(f"404 {url}", permanent=True, status=404)
                last = HttpError(f"HTTP {status} range {start}-{end} {url}", status=status)
                try:
                    conn.close()
                except Exception:
                    pass
                time.sleep(min(60, 2**attempt))
                conn = _connection(parsed, timeout)
            if last is not None:
                if isinstance(last, HttpError) and last.permanent:
                    raise last
                raise HttpError(f"range failed for {url}: {last}")
    finally:
        conn.close()
    return bytes(out)
