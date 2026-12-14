# Archived: ch4-global 2023 as published with East et al. (2025)

This is the 2023 `ch4-global` data the site showed before it moved to `results_2023-2025.nc`. It is kept
for reference only: it lives outside `public/`, so it is not deployed and the site does not read it.

- Same layout and formats as `public/data/ch4_global/<year>/` (see `public/data/ch4_global/README.md`).
- Source: `gridded_ensemble_results_East_et_al_2025_withAK.nc` (East et al. 2025,
  https://doi.org/10.31223/X55T7W), via the original `website_data_withranges_withnatural.csv`,
  `country_sectors/*_masked.json` and `ensemble_minmax.json.gz`, repacked without recomputing.
- Central estimate: ensemble member `lognormal_2.0`. Ranges: min/max over all 7 ensemble members
  (`_post_min` / `_post_max` in `countries.csv` are deltas from the central value).
- `sensitivity` is the published national value.

To show it on the site again, copy this folder over `public/data/ch4_global/2023/` (the README can stay behind).
