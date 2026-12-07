"""
Correct the georeferencing of every CONUS GeoTIFF listed in manifest.json.

The tifs were originally written with the NetCDF's cell-CENTRE coordinates
used as the raster's outer EDGES (bounds -130 .. -61.5625, 19.25 .. 54.75 for
220 × 143 cells), which squeezed every pixel to 0.31108° × 0.24825° and shifted
cells by up to half a cell toward the grid's interior. The true grid is
0.3125° lon × 0.25° lat with edges half a cell beyond the outermost centres:
-130.15625 .. -61.40625, 19.125 .. 54.875.

This rewrites only the affine transform (metadata) in place, derived from the
lat/lon centres in the NetCDF each manifest entry points at; pixel values are
untouched. Re-running is a no-op once the transform already matches.

Run from anywhere (needs rasterio, netCDF4, numpy):

    python scripts/ch4_conus/fix_tif_georeference.py
"""

import json
from pathlib import Path

import netCDF4
import numpy as np
import rasterio
from rasterio.transform import from_origin

REPO_ROOT     = Path(__file__).resolve().parents[2]
CH4_CONUS_DIR = REPO_ROOT / "public" / "data" / "ch4_conus"     # tifs + manifest (deployed)
RAW_DIR       = REPO_ROOT / "data-raw" / "ch4_conus"            # NetCDF sources (not deployed)
MANIFEST_PATH = CH4_CONUS_DIR / "manifest.json"


def resolve(manifest_path):
    """Manifest paths look like 'data/tif/x.tif' / 'data/nc/x.nc'. Tifs are
    served from public/; the NetCDFs live under data-raw/ (same subfolders)."""
    rel = manifest_path.removeprefix("data/")
    return (RAW_DIR if rel.endswith(".nc") else CH4_CONUS_DIR) / rel


_transform_cache = {}


def nc_transform(nc_path):
    """North-up affine transform for the NetCDF's regular cell-centred grid."""
    if nc_path not in _transform_cache:
        with netCDF4.Dataset(nc_path) as ds:
            lat = np.asarray(ds["lat"][:], dtype="float64")
            lon = np.asarray(ds["lon"][:], dtype="float64")
        dlat = np.diff(lat)
        dlon = np.diff(lon)
        if not (np.allclose(dlat, dlat[0]) and np.allclose(dlon, dlon[0])):
            raise ValueError(f"{nc_path.name}: grid is not regular")
        res_y, res_x = abs(dlat[0]), abs(dlon[0])
        west  = lon.min() - res_x / 2
        north = lat.max() + res_y / 2
        _transform_cache[nc_path] = (from_origin(west, north, res_x, res_y), lat.size, lon.size)
    return _transform_cache[nc_path]


def fix(tif_path, transform, n_lat, n_lon):
    with rasterio.open(tif_path, "r+") as dst:
        if (dst.height, dst.width) != (n_lat, n_lon):
            raise ValueError(f"{tif_path.name}: shape {dst.shape} != NetCDF ({n_lat}, {n_lon})")
        if dst.transform.almost_equals(transform):
            print(f"[skip] {tif_path.relative_to(CH4_CONUS_DIR)}")
            return
        dst.transform = transform
    print(f"[ok]   {tif_path.relative_to(CH4_CONUS_DIR)}")


def main():
    manifest = json.loads(MANIFEST_PATH.read_text())
    for entries in manifest["data"].values():
        for entry in entries.values():
            transform, n_lat, n_lon = nc_transform(resolve(entry["nc"]))
            for key in ("tif", "minTif", "maxTif"):
                if entry.get(key):
                    fix(resolve(entry[key]), transform, n_lat, n_lon)


if __name__ == "__main__":
    main()
