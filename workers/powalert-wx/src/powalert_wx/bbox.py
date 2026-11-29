"""North America window on a regular lat/lon grid.

The stored archive is this window, not the global grid. HRRR and NBM are
already CONUS Lambert grids; those files are kept native (see catalog).
"""

from __future__ import annotations

from dataclasses import dataclass


@dataclass(frozen=True)
class BBox:
    lon_min: float
    lon_max: float
    lat_min: float
    lat_max: float

    def as_dict(self) -> dict:
        return {
            "lonMin": self.lon_min,
            "lonMax": self.lon_max,
            "latMin": self.lat_min,
            "latMax": self.lat_max,
        }


# Ski footprint: mainland Alaska through Newfoundland, south to the US desert
# ranges. Western Aleutians are outside this box on purpose.
NA_BBOX = BBox(lon_min=-168.0, lon_max=-52.0, lat_min=24.0, lat_max=72.0)


def lon_to_360(lon: float) -> float:
    value = lon % 360.0
    if value < 0:
        value += 360.0
    return value


def regular_ll_window(
    lat_first: float,
    lon_first: float,
    lat_last: float,
    lon_last: float,
    ni: int,
    nj: int,
    bbox: BBox = NA_BBOX,
) -> dict:
    """Inclusive i/j window of grid points that fall inside ``bbox``.

    ``i`` runs along longitude from ``lon_first`` to ``lon_last``. ``j`` runs
    along latitude from ``lat_first`` to ``lat_last`` (either north-to-south
    or south-to-north). Points on the edge are kept. Longitudes are compared
    on a 0–360 circle so a -180/180 grid and a 0/360 grid select the same box.
    """

    if ni < 2 or nj < 2:
        raise ValueError("regular lat/lon grid needs at least 2 points on each axis")

    lons = [lon_first + (lon_last - lon_first) * i / (ni - 1) for i in range(ni)]
    lats = [lat_first + (lat_last - lat_first) * j / (nj - 1) for j in range(nj)]
    lon360 = [lon_to_360(lon) for lon in lons]
    west = lon_to_360(bbox.lon_min)
    east = lon_to_360(bbox.lon_max)

    def lat_inside(lat: float) -> bool:
        lo, hi = sorted((bbox.lat_min, bbox.lat_max))
        return lo - 1e-6 <= lat <= hi + 1e-6

    j_idx = [j for j, lat in enumerate(lats) if lat_inside(lat)]
    if west <= east:
        i_idx = [i for i, lon in enumerate(lon360) if west - 1e-6 <= lon <= east + 1e-6]
        wrapped = False
    else:
        i_idx = [i for i, lon in enumerate(lon360) if lon >= west - 1e-6 or lon <= east + 1e-6]
        wrapped = True
    if not j_idx or not i_idx:
        raise ValueError("bounding box does not intersect the grid")

    # A wrapped box can be two longitude segments. Callers that crop with a
    # single sellonlatbox (our North America box) need one contiguous run.
    contiguous = (not wrapped) and (i_idx[-1] - i_idx[0] + 1 == len(i_idx))
    if not contiguous:
        raise ValueError("bounding box longitude is not one contiguous grid segment")

    return {
        "i0": i_idx[0],
        "i1": i_idx[-1],
        "j0": j_idx[0],
        "j1": j_idx[-1],
        "ni": i_idx[-1] - i_idx[0] + 1,
        "nj": j_idx[-1] - j_idx[0] + 1,
        "latFirst": lats[j_idx[0]],
        "latLast": lats[j_idx[-1]],
        "lonFirst": lons[i_idx[0]],
        "lonLast": lons[i_idx[-1]],
    }
