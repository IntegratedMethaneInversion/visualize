# CH₄ CONUS data pipeline

Scripts that produced the CONUS grid files the dashboard serves. Kept in the
repo (but outside `public/`, so they aren't deployed) for backtracing any
problem found in the data later.

## Where things live

| Path | What | Deployed? |
|---|---|---|
| `data-raw/ch4_conus/nc/` | Posterior ensemble-mean and prior NetCDFs (`posterior_ens_mean_<year>.nc`, `prior_<year>.nc`), kg m⁻² s⁻¹, plus `AREA` (m²) | No |
| `data-raw/ch4_conus/posterior_minmax/` | Ensemble min/max NetCDFs (`posterior_ens_{min,max}_<year>.nc`) | No |
| `public/data/ch4_conus/tif/`, `uncertainty/{min,max}/` | GeoTIFFs the map draws, **per-cell Tg/yr** | Yes |
| `public/data/ch4_conus/manifest.json` | Lists every tif + its source nc, and per-file min/max (drives the colorbar range) | Yes |

Manifest `nc` paths (`data/nc/...`) are relative to `data-raw/ch4_conus/`;
`tif` paths (`data/tif/...`) are relative to `public/data/ch4_conus/`.

## Pipeline order

1. **`construct_ens_minmax.py`** — runs on the Harvard cluster (hard-coded
   `/n/holylfs06/...` paths). Builds the ensemble min/max NetCDFs from the
   normal + lognormal inversion ensembles; output was copied to
   `data-raw/ch4_conus/posterior_minmax/`.
2. **`check_minmax_values.py <nc files...>`** — optional sanity summary of
   those NetCDFs.
3. **`export_minmax_tifs.py`** — min/max NetCDFs → `uncertainty/{min,max}/`
   tifs (raw kg m⁻² s⁻¹), georeferenced from the central tifs; patches
   `minTif`/`maxTif` into the manifest.
4. **`convert_tifs_to_tg_per_yr.py`** — rescales every manifest tif to per-cell
   Tg/yr using `AREA`, recomputes manifest min/max. Tags converted files
   `UNITS=Tg/yr` and skips them on re-run.
5. **`fix_tif_georeference.py`** — sets each tif's transform to the true
   0.3125° × 0.25° cell-edge grid from the NetCDF lat/lon. No-op on re-run.

The central `tif/` files (and `EmisCH4_ONG` = Oil + Gas, plus the CONUS land
mask they carry) predate these scripts — they came from the LEstrada CONUS
repo (commit 4721ca8) and were originally in kg km⁻² h⁻¹.

Python deps for 3–5: `pip install xarray rasterio netCDF4 numpy`. Run from
the repo root, e.g. `python scripts/ch4_conus/fix_tif_georeference.py`.
