import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

import pytest

from powalert_wx.catalog import select_ecmwf, select_gefs, select_nbm
from powalert_wx.http_range import HttpError, fetch_ranges
from powalert_wx.idx import parse_ecmwf_index, parse_wgrib_idx


WGRIB = """\
1:0:d=2026112800:TMP:2 m above ground:3 hour fcst:ENS=low-res ctl
2:1000:d=2026112800:UGRD:10 m above ground:3 hour fcst:ENS=low-res ctl
3:1500:d=2026112800:APCP:surface:0-3 hour acc fcst:ENS=low-res ctl
4:1800:d=2026112800:CSNOW:surface:0-3 hour ave fcst:ENS=low-res ctl
"""

ECMWF = """\
{"_length":10,"_offset":0,"levtype":"sfc","number":"1","param":"2t","step":"24"}
{"_length":20,"_offset":10,"levtype":"sfc","number":"1","param":"tp","step":"24"}
{"_length":5,"_offset":30,"levtype":"pl","number":"1","param":"t","step":"24"}
{"_length":7,"_offset":35,"levtype":"sfc","number":"1","param":"sf","step":"24"}
{"_length":9,"_offset":42,"levtype":"sfc","number":"1","param":"ptype","step":"24"}
{"_length":11,"_offset":51,"levtype":"sfc","number":"2","param":"2t","step":"24"}
"""

NBM = """\
1:0:d=2026112800:TMP:2 m above ground:1 hour fcst:10% level
2:100:d=2026112800:TMP:2 m above ground:1 hour fcst:
3:200:d=2026112800:APCP:surface:0-1 hour acc fcst:prob >0.254:prob fcst 255/255
4:300:d=2026112800:APCP:surface:0-1 hour acc fcst:
5:400:d=2026112800:ASNOW:surface:0-1 hour acc fcst:prob >0.0254:prob fcst 255/255
6:500:d=2026112800:ASNOW:surface:0-1 hour acc fcst:
7:600:d=2026112800:ASNOW:surface:0-1 hour acc@(fcst,dt=1 hour),missing=0:50% level
"""


def test_wgrib_idx_selects_snow_fields_and_byte_ranges():
    messages = parse_wgrib_idx(WGRIB, content_length=2000)
    chosen = select_gefs(messages)
    assert [message.param for message in chosen] == ["TMP", "APCP", "CSNOW"]
    assert chosen[0].range_header() == "bytes=0-999"
    assert chosen[1].range_header() == "bytes=1500-1799"
    assert chosen[2].range_header() == "bytes=1800-1999"
    assert messages[-1].length == 200


def test_ecmwf_index_keeps_one_member_and_not_pressure_level_temperature():
    messages = parse_ecmwf_index(ECMWF)
    chosen = select_ecmwf(messages, member=1)
    assert [message.param for message in chosen] == ["2t", "tp", "sf", "ptype"]
    assert chosen[0].range_header() == "bytes=0-9"
    assert select_ecmwf(messages, member=2)[0].param == "2t"
    assert select_ecmwf(messages, member=2)[0].length == 11


def test_nbm_keeps_deterministic_and_probability_lines_not_percentiles():
    messages = parse_wgrib_idx(NBM, content_length=700)
    chosen = select_nbm(messages)
    raws = [message.raw for message in chosen]
    assert len(chosen) == 4
    assert all("% level" not in raw for raw in raws)
    assert any("prob >0.0254" in raw for raw in raws)
    assert any(message.param == "TMP" and "% level" not in message.raw for message in chosen)


def test_open_ended_idx_message_cannot_build_a_range_without_a_length():
    messages = parse_wgrib_idx(WGRIB)
    with pytest.raises(ValueError):
        messages[-1].range_header()


class _RangeHandler(BaseHTTPRequestHandler):
    def do_GET(self):
        payload = self.server.payload
        header = self.headers.get("Range")
        if self.server.ignore_range or not header:
            body = payload
            self.send_response(200)
        else:
            start_s, end_s = header.split("=", 1)[1].split("-")
            start, end = int(start_s), int(end_s)
            body = payload[start : end + 1]
            self.send_response(206)
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def log_message(self, fmt, *args):
        return


def _serve(payload: bytes, ignore_range: bool):
    server = ThreadingHTTPServer(("127.0.0.1", 0), _RangeHandler)
    server.payload = payload
    server.ignore_range = ignore_range
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    return server


def test_byte_ranges_are_concatenated_from_the_server():
    payload = bytes(range(256))
    server = _serve(payload, ignore_range=False)
    try:
        url = f"http://127.0.0.1:{server.server_address[1]}/grib"
        body = fetch_ranges(url, [(1, 3), (10, 12)])
    finally:
        server.shutdown()
    assert body == payload[1:4] + payload[10:13]


def test_a_server_that_ignores_range_is_rejected():
    server = _serve(b"0123456789", ignore_range=True)
    try:
        url = f"http://127.0.0.1:{server.server_address[1]}/grib"
        with pytest.raises(HttpError):
            fetch_ranges(url, [(0, 1)])
    finally:
        server.shutdown()
