"""
Rescale every CONUS GeoTIFF listed in manifest.json from a flux density to a
per-cell mass rate in Tg/yr, so the grid view's legend and hover follow the
dashboard's mass-unit selector the same way ch4-global's grid does.

Input units, as published:
  tif     (central posterior / prior)  kg km⁻² h⁻¹   (= NetCDF kg m⁻² s⁻¹ × 3.6e9)
  minTif / maxTif (ensemble bounds)    kg m⁻² s⁻¹   (straight from the NetCDF)

Cell area comes from the AREA variable (m²) in the NetCDF each manifest entry
points at. The grid is 0.25° lat × 0.3125° lon, so cell area varies with
latitude (~912 km² at 19°N down to ~558 km² at 55°N) -- a constant 25 km ×
25 km would be wrong by up to ~45%.

The tifs are converted in place rather than re-exported from the NetCDF: they
carry a CONUS land mask and the derived EmisCH4_ONG (= Oil + Gas) that the
NetCDF doesn't, and their rows/cols map 1:1 onto the NetCDF grid (north-up,
i.e. the NetCDF's ascending latitude flipped). Georeferencing, nodata and
compression are carried over unchanged.

Each converted file gets a UNITS=Tg/yr tag; files already tagged are skipped,
so re-running is safe. The manifest's per-entry min/max (which drive the
colorbar range) are recomputed from the converted central tifs.

Run from anywhere (needs rasterio, netCDF4, numpy):

    python scripts/ch4_conus/convert_tifs_to_tg_per_yr.py
"""

import json
import os
import tempfile
from pathlib import Path

import netCDF4
import numpy as np
import rasterio

REPO_ROOT     = Path(__file__).resolve().parents[2]
CH4_CONUS_DIR = REPO_ROOT / "public" / "data" / "ch4_conus"     # tifs + manifest (deployed)
RAW_DIR       = REPO_ROOT / "data-raw" / "ch4_conus"            # NetCDF sources (not deployed)
MANIFEST_PATH = CH4_CONUS_DIR / "manifest.json"

SECONDS_PER_YEAR = 365.25 * 24 * 3600   # 3.15576e7
HOURS_PER_YEAR   = 365.25 * 24          # 8766
KG_PER_TG        = 1e9
M2_PER_KM2       = 1e6

UNITS_TAG = "Tg/yr"

# Multiplier on (value × area_m2) giving Tg/yr, per source unit.
FACTOR = {
    "kg km-2 h-1": HOURS_PER_YEAR / M2_PER_KM2 / KG_PER_TG,
    "kg m-2 s-1":  SECONDS_PER_YEAR / KG_PER_TG,
}


def resolve(manifest_path):
    """Manifest paths look like 'data/tif/x.tif' / 'data/nc/x.nc'. Tifs are
    served from public/; the NetCDFs live under data-raw/ (same subfolders)."""
    rel = manifest_path.removeprefix("data/")
    return (RAW_DIR if rel.endswith(".nc") else CH4_CONUS_DIR) / rel


_area_cache = {}


def area_north_up(nc_path):
    """AREA (m²) from a NetCDF file, flipped to the tifs' north-up row order."""
    if nc_path not in _area_cache:
        with netCDF4.Dataset(nc_path) as ds:
            lat  = np.asarray(ds["lat"][:])
            area = np.asarray(ds["AREA"][:], dtype="float64")
        if lat[0] < lat[-1]:
            area = np.flipud(area)
        _area_cache[nc_path] = area
    return _area_cache[nc_path]


def convert(tif_path, area_m2, source_units):
    """Rescale one tif in place. Returns its new (nanmin, nanmax)."""
    with rasterio.open(tif_path) as src:
        already = src.tags().get("UNITS") == UNITS_TAG
        data    = src.read(1).astype("float64")
        profile = src.profile.copy()
        tags    = src.tags()

    if not already:
        if data.shape != area_m2.shape:
            raise ValueError(f"{tif_path.name}: shape {data.shape} != AREA {area_m2.shape}")
        data = data * area_m2 * FACTOR[source_units]

        fd, tmp = tempfile.mkstemp(suffix=".tif", dir=tif_path.parent)
        os.close(fd)
        with rasterio.open(tmp, "w", **profile) as dst:
            dst.write(data.astype(profile["dtype"]), 1)
            dst.update_tags(**tags, UNITS=UNITS_TAG)
        os.replace(tmp, tif_path)
        print(f"[ok]   {tif_path.relative_to(CH4_CONUS_DIR)}")
    else:
        print(f"[skip] {tif_path.relative_to(CH4_CONUS_DIR)} (already {UNITS_TAG})")

    return float(np.nanmin(data)), float(np.nanmax(data))


def main():
    manifest = json.loads(MANIFEST_PATH.read_text())

    for var, entries in manifest["data"].items():
        for year_key, entry in entries.items():
            area = area_north_up(resolve(entry["nc"]))

            lo, hi = convert(resolve(entry["tif"]), area, "kg km-2 h-1")
            entry["min"], entry["max"] = lo, hi

            for key in ("minTif", "maxTif"):
                if entry.get(key):
                    convert(resolve(entry[key]), area, "kg m-2 s-1")

    MANIFEST_PATH.write_text(json.dumps(manifest, indent=2) + "\n")
    print(f"Updated min/max in {MANIFEST_PATH.relative_to(REPO_ROOT)}")


if __name__ == "__main__":
    main()
