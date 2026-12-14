# ch4_global data

Data for the `ch4-global` dataset (East et al., 2025), one folder per year:

```
public/data/ch4_global/
  <year>/
    countries.csv            per-country totals, read by the choropleth, totals table and Sector Breakdown chart
    grid/<Country>.json.gz   per-country gridded emissions, read when a country is clicked
src/config/datasets/ch4/globalYears.json   { "years": [...] } — the list of years the site offers
```

## `<year>/countries.csv`

One row per country (`countries` column), with
`<Col>_prior`, `<Col>_post`, `<Col>_post_min`, `<Col>_post_max` for each `Col` in
`Livestock, Waste, Oil-Gas, Rice, Coal, Reservoirs, Other, BiomassBurn, Wetlands, Termites, Seeps, AnthroTotal, Total`,
plus `sensitivity` (shown under the totals table when a country is selected; blank where no value is
available). Units are Tg/yr.
`_post` is the **ensemble mean** of the posterior; `_post_min` / `_post_max` are **+/- deltas** from that mean
to the ensemble minimum and maximum, not absolute bounds. `_prior` is the bottom-up estimate (the same in
every ensemble member).

## `<year>/grid/<Country>.json.gz`

One gzipped JSON per country, named after the `ADMIN` name in `public/data/world-countries.json`
with spaces replaced by `_`. Format `ch4-global-country-grid/1`:

```jsonc
{
  "format": "ch4-global-country-grid/1",
  "country": "China", "year": 2024,
  "units": "Tg/yr per grid cell (already integrated over the cell area)",
  "grid": { "nlon": 1152, "lat_res": 0.25, "lon_res": 0.3125, "lat_origin": -90.0, "lon_origin": -180.0 },
  "cells": [523017, 523018, ...],   // cell id = row * nlon + col, sorted
  "post":  { "Livestock": [...], "OG": [...], ..., "Total": [...] },  // ensemble mean, aligned with cells
  "prior": { ... },                 // bottom-up
  "min":   { ... },                 // ensemble minimum of the posterior — absolute, not a delta; may contain null
  "max":   { ... }                  // ensemble maximum of the posterior — absolute; may contain null
}
```

- Cell centre: `lat = lat_origin + row * lat_res`, `lon = lon_origin + col * lon_res`, with
  `row = floor(id / nlon)` and `col = id % nlon`. The cell is the centre ± half a cell, latitude clipped to ±90.
- Sector keys are the model's native ones: `Reservoirs, Termites, Lakes, Seeps, Wetlands, BiomassBurn,
  OtherAnth, Rice, Wastewater, Landfills, Livestock, Coal, OG`, plus `Total` (all sectors, soil excluded).
  The site's aggregate sectors (Total anthropogenic, Waste, Other natural) are summed from these — see
  `SECTORS` in `src/config/datasets/ch4/global.js`.
- A sector missing from a block is zero in every cell. A `null` in `min`/`max` means the ensemble has no range
  for that cell.
- All values, including min/max, are Tg/yr.

The site fetches these as opaque `.gz` bytes and decompresses them in the browser (GitHub Pages serves them
without `Content-Encoding`; Vite's dev server sends `Content-Encoding: gzip` and the browser decodes them itself).

## Adding or rebuilding a year

```bash
python3 scripts/build_ch4_global.py from-nc <results.nc> --year YYYY \
    --sensitivity-csv <YYYY_sensitivities_countries.csv>
# writes public/data/ch4_global/YYYY/ and adds YYYY to src/config/datasets/ch4/globalYears.json
```

- Works with single-year files and multi-year files that have a `time` dimension (the slice whose year matches
  `--year` is used; `--time-index N` overrides).
- The central value is the ensemble mean (`--central member0` uses ensemble member 0 instead). Ranges are the
  min/max over all members; `--reduced-members "COUNTRY:N" ...` restricts named countries to their first N
  members (not used for the current data).
- `--sensitivity-csv` takes a CSV with a `country`/`countries` column (short map names such as
  `Dominican Rep.` or the names used in `countries.csv`) and a `sensitivity` or `A` column. Without it the
  column is blank.
- For a NetCDF in kg m⁻² s⁻¹, add `--flux-units --area-file <global_025x03125_grid.nc>`.
- Requires Python ≥ 3.9 with `numpy`, `netCDF4` and `shapely` ≥ 2.

The site picks up the new year from `globalYears.json` and defaults to the latest.

## Current data

All three years were built from `results_2023-2025.nc` (6 ensemble members per year), using the ensemble mean
and min/max over all 6 members for every country:

```bash
for y in 2023 2024 2025; do
  python3 scripts/build_ch4_global.py from-nc results_2023-2025.nc --year $y [--sensitivity-csv ...]
done
```

- `sensitivity`: 2023 and 2024 carried over from the earlier tables (Fiji has none); 2025 is blank until
  values are available.
- 2023 here is **not** the version published in East et al. (2025) — it comes from the updated inversion
  (revised lognormal ensemble members) and uses the ensemble mean. The previously published 2023 data
  (central estimate = ensemble member `lognormal_2.0`, ranges over all 7 members) is archived, unchanged, in
  `archive/ch4_global/2023_East_et_al_2025/` at the repo root, outside `public/` so it is not deployed.
