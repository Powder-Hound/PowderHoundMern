from powalert_wx.bbox import NA_BBOX, regular_ll_window
from powalert_wx.crop import cdo_sellonlatbox_args


def test_north_america_window_matches_the_cropped_ecmwf_grid():
    # 0.25° global grid, north to south, longitude 0 to 359.75. This is the
    # ECMWF and GEFS open-data grid. The window below is the one CDO produced
    # for the same box on the 28 Nov 2026 00z control step (Ni 465, Nj 193).
    window = regular_ll_window(90.0, 0.0, -90.0, 359.75, ni=1440, nj=721, bbox=NA_BBOX)
    assert window["i0"] == 768
    assert window["i1"] == 1232
    assert window["j0"] == 72
    assert window["j1"] == 264
    assert window["ni"] == 465
    assert window["nj"] == 193
    assert window["latFirst"] == 72.0
    assert window["latLast"] == 24.0
    assert window["lonFirst"] == 192.0
    assert window["lonLast"] == 308.0


def test_prime_meridian_wrap_is_rejected_for_a_single_crop():
    # -20..20 crosses longitude 0, so on a 0–360 grid it is two segments.
    # The North America box does not, which is why one sellonlatbox works.
    try:
        regular_ll_window(90.0, 0.0, -90.0, 359.75, 1440, 721, bbox=type(NA_BBOX)(-20, 20, 24, 72))
    except ValueError as exc:
        assert "contiguous" in str(exc)
    else:
        raise AssertionError("wrapped longitude should not be one crop window")


def test_cdo_command_uses_the_north_america_box():
    args = cdo_sellonlatbox_args("in.grib2", "out.grib2", NA_BBOX, "cdo")
    assert args[0] == "cdo"
    assert "sellonlatbox,-168.0,-52.0,24.0,72.0" in args
    assert args[-2:] == ["in.grib2", "out.grib2"]
