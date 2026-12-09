import pytest

from powalert_wx.attribution import attribution_for, ecmwf_attribution, file_metadata


def test_ecmwf_attribution_is_the_required_cc_by_line():
    assert ecmwf_attribution("AWS") == (
        "© ECMWF, IFS ENS 0.25° (control oper/fc + perturbed enfo/ef), "
        "accessed via AWS, CC BY 4.0, modified"
    )
    portal = ecmwf_attribution("ECMWF open-data portal")
    assert "accessed via ECMWF open-data portal" in portal
    assert portal.endswith("CC BY 4.0, modified")


def test_noaa_files_are_not_labeled_as_ecmwf():
    for model in ("gefs", "hrrr", "nbm"):
        line = attribution_for(model, "AWS")
        assert line.startswith("NOAA ")
        assert "CC BY 4.0" not in line
        assert "public domain" in line
        assert "modified" in line


def test_every_archived_file_carries_attribution_and_checksum():
    record = file_metadata(
        model="ecmwf-ens",
        cycle="2026-11-28T00:00:00Z",
        accessed_via="AWS",
        sha256="deadbeef",
        nbytes=12,
        bbox={"lonMin": -168.0, "lonMax": -52.0, "latMin": 24.0, "latMax": 72.0},
        source_url="https://example.invalid/x.grib2",
        variables=["2t", "tp", "sf", "ptype"],
        crop="sellonlatbox",
        member=0,
        step=24,
    )
    assert record["attribution"] == ecmwf_attribution("AWS")
    assert record["sha256"] == "deadbeef"
    assert record["bytes"] == 12
    assert record["modified"] is True
    assert record["cycle"] == "2026-11-28T00:00:00Z"
    with pytest.raises(ValueError):
        file_metadata(
            model="gefs",
            cycle="2026-11-28T00:00:00Z",
            accessed_via="AWS",
            sha256="",
            nbytes=12,
            bbox=None,
            source_url="https://example.invalid/x",
            variables=["APCP"],
            crop="sellonlatbox",
        )
