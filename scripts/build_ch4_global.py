#!/usr/bin/env python3
"""
Build one year of the `ch4-global` dataset in the per-year layout the site reads:

    public/data/ch4_global/<year>/countries.csv            country table (global.js dataLoader)
    public/data/ch4_global/<year>/grid/<ADMIN>.json.gz     per-country cell grid incl. ensemble min/max
    src/config/datasets/ch4/globalYears.json               list of years shown in the Year dropdown

Each year is self-contained: adding a year never touches the files of another.

Two modes
---------
from-nc   Build a year from an IMI global ensemble NetCDF, e.g.
            python3 scripts/build_ch4_global.py from-nc results_2023-2025.nc --year 2025 \
                --sensitivity-csv 2025_sensitivities_countries.csv

          Expected input: EmisCH4_<Sector>_<post|prior>([time,] ensemble, lat, lon), `countries`([time,] lat, lon)
          with the `country_mapping_names` global attribute, on the 0.25 x 0.3125 global grid.
          Multi-year files: the time slice is picked from the `time` coordinate matching --year
          (or give --time-index).
          Central estimate: the ensemble mean (default, --central mean); --central member0 uses member 0.
          The posterior range is min/max over members, stored in the CSV as deltas from the central value.
          Units: Tg/yr per grid cell by default; pass `--flux-units --area-file global_025x03125_grid.nc`
          for files stored as kg m-2 s-1 (e.g. the 2023 East et al. file).
          Sensitivity: --sensitivity-csv takes a CSV with a country column (`country` or `countries`, map
          short names or ADMIN names) and a value column (`sensitivity` or `A`); otherwise the column is blank.

repack-legacy
          Convert the original single-year files (website_data_withranges_withnatural.csv,
          country_sectors/*_masked.json, ensemble_minmax.json.gz) into this layout without
          recomputing anything. Used once for 2023 so its published numbers stay identical.

Grid file format (`ch4-global-country-grid/1`)
----------------------------------------------
    cells          cell ids, row * nlon + col on the native grid
                   centre lat = -90 + row * 0.25, centre lon = -180 + col * 0.3125,
                   edges = centre +/- half a cell, latitude clipped to +/-90
    post, prior    {sector: [Tg/yr per cell, aligned with cells]}  central estimate / bottom-up
    min, max       {sector: [...]}  ensemble range of the posterior (null where unavailable)
    Sectors are the native ones (OG, Landfills, Wastewater, ...) plus `Total` (all sectors, excl.
    soil). A sector missing from a block is zero for every cell.
"""
import argparse, csv, gzip, io, json, math, os, sys, time
from pathlib import Path

REPO = Path(__file__).resolve().parent.parent
DEFAULT_OUT = REPO / "public" / "data" / "ch4_global"
DEFAULT_WORLD = REPO / "public" / "data" / "world-countries.json"
DEFAULT_YEARS_FILE = REPO / "src" / "config" / "datasets" / "ch4" / "globalYears.json"

NLAT, NLON, DLAT, DLON = 721, 1152, 0.25, 0.3125
SECONDS_PER_YEAR = 31536000.0

SECTORS = ["Reservoirs", "Termites", "Lakes", "Seeps", "Wetlands", "BiomassBurn", "OtherAnth",
           "Rice", "Wastewater", "Landfills", "Livestock", "Coal", "OG"]
# Same split as global.js: biomass burning is natural.
TOTAL_ANTH = ["Coal", "Landfills", "Livestock", "OG", "OtherAnth", "Rice", "Wastewater", "Reservoirs"]

# CSV column prefix -> native sectors summed (order = column order of the table)
CSV_COLS = [
    ("Livestock", ["Livestock"]), ("Waste", ["Landfills", "Wastewater"]), ("Oil-Gas", ["OG"]),
    ("Rice", ["Rice"]), ("Coal", ["Coal"]), ("Reservoirs", ["Reservoirs"]), ("Other", ["OtherAnth"]),
    ("BiomassBurn", ["BiomassBurn"]), ("Wetlands", ["Wetlands"]), ("Termites", ["Termites"]),
    ("Seeps", ["Seeps"]), ("AnthroTotal", TOTAL_ANTH), ("Total", SECTORS),
]
CSV_HEADER = (["countries"] + [f"{c}_prior" for c, _ in CSV_COLS] + [f"{c}_post" for c, _ in CSV_COLS]
              + [f"{c}_post_min" for c, _ in CSV_COLS] + [f"{c}_post_max" for c, _ in CSV_COLS] + ["sensitivity"])

# Rows left out of the country table, matching the published 2023 table (open water, Antarctica and
# the countries/territories the authors did not report). Override with --exclude.
DEFAULT_EXCLUDE = ["Open water", "Antarctica", "Bahamas", "Cyprus", "Falkland Is.", "Fr. S. Antarctic Lands",
                   "Jamaica", "Kosovo", "Montenegro", "N. Cyprus", "New Caledonia", "North Macedonia",
                   "Solomon Is.", "Timor-Leste", "Vanuatu", "W. Sahara"]

CENTRAL_SIG, RANGE_SIG = 6, 6  # same precision so rounding never puts the central value outside its range


def log(*a):
    print(time.strftime("%H:%M:%S"), *a, flush=True)


def sig(x, n):
    if x is None or (isinstance(x, float) and not math.isfinite(x)):
        return None
    return float(f"{x:.{n}g}")


def grid_file_name(admin):
    return admin.replace(" ", "_") + ".json.gz"


def write_grid_file(path, admin, year, source, cells, post, prior, mn, mx):
    """cells: list[int]; post/prior/mn/mx: {sector: list[float|None]} aligned with cells."""
    def block(d, n):
        out = {}
        for s, vals in d.items():
            vals = [sig(v, n) for v in vals]
            if any(v not in (0, 0.0, None) for v in vals):
                out[s] = vals
        return out
    doc = {
        "format": "ch4-global-country-grid/1",
        "country": admin, "year": year,
        "units": "Tg/yr per grid cell (already integrated over the cell area)",
        "grid": {"nlon": NLON, "lat_res": DLAT, "lon_res": DLON, "lat_origin": -90.0, "lon_origin": -180.0,
                 "note": "cell = row*nlon + col; centre = origin + index*res; edges = centre +/- res/2, "
                         "latitude clipped to +/-90. Cells are those whose rectangle intersects the "
                         "country polygon in world-countries.json, so border cells appear in several files."},
        "source": source,
        "cells": cells,
        "post": block(post, CENTRAL_SIG), "prior": block(prior, CENTRAL_SIG),
        "min": block(mn, RANGE_SIG), "max": block(mx, RANGE_SIG),
    }
    raw = json.dumps(doc, separators=(",", ":"), ensure_ascii=False).encode()
    with open(path, "wb") as f:  # mtime=0 so rebuilding unchanged data gives byte-identical files
        with gzip.GzipFile(fileobj=f, mode="wb", compresslevel=9, mtime=0) as gz:
            gz.write(raw)


def write_csv(path, rows):
    with open(path, "w", newline="") as f:
        w = csv.writer(f)
        w.writerow(CSV_HEADER)
        for r in rows:
            w.writerow([r.get(h, "") if r.get(h) is not None else "" for h in CSV_HEADER])


def update_years(years_file, year):
    if not years_file:
        return
    p = Path(years_file)
    data = json.loads(p.read_text()) if p.exists() else {"years": []}
    years = sorted(set(int(y) for y in data.get("years", [])) | {int(year)})
    data["years"] = years
    p.parent.mkdir(parents=True, exist_ok=True)
    p.write_text(json.dumps(data, indent=2) + "\n")
    log(f"{p}: years = {years}")


# ─── from-nc ──────────────────────────────────────────────────────────────────
def from_nc(args):
    import numpy as np
    import netCDF4 as nc
    import shapely
    from shapely.geometry import shape

    ds = nc.Dataset(args.src)
    names = list(ds.country_mapping_names)
    lats = np.asarray(ds["lat"][:], float); lons = np.asarray(ds["lon"][:], float)
    assert (len(lats), len(lons)) == (NLAT, NLON), "unexpected grid size"
    nens = ds.dimensions["ensemble"].size

    # time slice for multi-year files
    t = None
    if "time" in ds["EmisCH4_Livestock_post"].dimensions:
        if args.time_index is not None:
            t = args.time_index
        else:
            tv = ds["time"]
            years = [d.year for d in nc.num2date(tv[:], tv.units, getattr(tv, "calendar", "standard"))]
            if args.year not in years:
                sys.exit(f"--year {args.year} not in this file's time axis {years}; pass --time-index")
            t = years.index(args.year)
    log(f"{args.src}: {nens} ensemble members, {len(names)} countries, time index {t}, central = {args.central}")

    def at(v, member=None):
        idx = ((t,) if (t is not None and "time" in v.dimensions) else ())
        idx += ((member,) if member is not None else ())
        return v[idx] if idx else v[:]

    countries = np.asarray(at(ds["countries"])).astype(np.int64)

    if args.flux_units:
        if not args.area_file:
            sys.exit("--flux-units needs --area-file")
        area = np.asarray(nc.Dataset(args.area_file)["cell_area"][:], float)
        scale = area * SECONDS_PER_YEAR / 1e9  # kg m-2 s-1 -> Tg/yr per cell
    else:
        scale = 1.0

    def read(name, member=None):
        a = at(ds[name], member)
        return np.nan_to_num(np.ma.filled(a, np.nan).astype(float), nan=0.0) * scale

    def central(ens):  # ens: per-member values (members first)
        return ens.mean(0) if args.central == "mean" else ens[0]

    # members used for the ensemble range, per country
    reduced = {}
    for spec in args.reduced_members or []:
        cname, k = spec.rsplit(":", 1)
        if cname in names:
            reduced[names.index(cname)] = int(k)
    def members_for(cid):
        return list(range(reduced.get(cid, nens)))

    out = Path(args.out) / str(args.year)
    (out / "grid").mkdir(parents=True, exist_ok=True)
    world = json.load(open(args.world))
    name_to_admin = {f["properties"]["NAME"]: f["properties"]["ADMIN"] for f in world["features"]}
    exclude = set(args.exclude if args.exclude is not None else DEFAULT_EXCLUDE)

    def table_name(n):  # short map name or ADMIN name -> the name used in countries.csv
        admin = name_to_admin.get(n, n)
        return "Congo" if admin == "Republic of the Congo" else admin  # global.js ADMIN_ALIASES

    sensitivity = {}
    if args.sensitivity_csv:
        for r in csv.DictReader(open(args.sensitivity_csv, newline="")):
            nm = r.get("countries") or r.get("country")
            val = r.get("sensitivity") if r.get("sensitivity") not in (None, "") else r.get("A")
            if nm and val not in (None, ""):
                sensitivity[table_name(nm.strip())] = float(val)

    # Load all sectors once: post (nens, lat, lon) and prior (member 0)
    post = {}; prior = {}
    for s in SECTORS:
        post[s] = read(f"EmisCH4_{s}_post"); prior[s] = read(f"EmisCH4_{s}_prior", 0)
    log("loaded sectors")
    soil = (read("prior_soil_tg", 0) if "prior_soil_tg" in ds.variables
            else read("EmisCH4_Soil", 0) if "EmisCH4_Soil" in ds.variables else np.zeros((NLAT, NLON)))
    post_total = sum(post[s] for s in SECTORS)
    prior_total = sum(prior[s] for s in SECTORS)

    # ── country table ──
    flat_c = countries.ravel(); ncty = len(names)
    def country_sums(a3):
        return np.stack([np.bincount(flat_c, weights=a3[m].ravel(), minlength=ncty) for m in range(a3.shape[0])])
    sums_post = {s: country_sums(post[s]) for s in SECTORS}
    sums_prior = {s: np.bincount(flat_c, weights=prior[s].ravel(), minlength=ncty) for s in SECTORS}
    rows = []
    for i, ne in enumerate(names):
        if ne in exclude:
            continue
        row = {"countries": table_name(ne)}
        mem = members_for(i)
        for col, parts in CSV_COLS:
            ens = sum(sums_post[p][mem, i] for p in parts)
            c = float(central(ens))
            row[f"{col}_prior"] = float(sum(sums_prior[p][i] for p in parts))
            row[f"{col}_post"] = c
            row[f"{col}_post_min"] = c - float(ens.min())   # +/- deltas from the central value, as the app expects
            row[f"{col}_post_max"] = float(ens.max()) - c
        row["sensitivity"] = sensitivity.get(row["countries"])
        rows.append(row)
    write_csv(out / "countries.csv", rows)
    log(f"wrote {out / 'countries.csv'} ({len(rows)} countries)")
    if args.sensitivity_csv:
        names_in_table = {r["countries"] for r in rows}
        log("sensitivity: filled", sum(r["sensitivity"] is not None for r in rows), "of", len(rows),
            "| no value for:", sorted(r["countries"] for r in rows if r["sensitivity"] is None),
            "| not in table:", sorted(set(sensitivity) - names_in_table))

    # ── per-cell ensemble range (members restricted per country of the cell) ──
    def cell_range(a3):
        mn = a3.min(0); mx = a3.max(0)
        for cid, k in reduced.items():
            m = countries == cid
            mn[m] = a3[:k].min(0)[m]; mx[m] = a3[:k].max(0)[m]
        return mn, mx
    def cell_central(a3):
        c = central(a3)
        for cid, k in reduced.items():
            m = countries == cid
            c[m] = central(a3[:k])[m]
        return c
    rng = {s: cell_range(post[s]) for s in SECTORS}
    rng["Total"] = cell_range(post_total)
    central_post = {s: cell_central(post[s]) for s in SECTORS}
    central_post["Total"] = cell_central(post_total)
    central_prior = dict(prior); central_prior["Total"] = prior_total
    del post
    log("computed ranges")

    # ── per-country grids ──
    lat_lo = np.clip(lats - DLAT / 2, -90, 90); lat_hi = np.clip(lats + DLAT / 2, -90, 90)
    lon_lo = lons - DLON / 2; lon_hi = lons + DLON / 2
    source = {"file": os.path.basename(args.src) + (f" (time index {t})" if t is not None else ""),
              "estimate": "ensemble mean" if args.central == "mean" else "ensemble member 0",
              "ensemble_members": nens,
              "range": "min/max over ensemble members" + (
                  "; " + ", ".join(f"{names[c]} uses the first {k}" for c, k in reduced.items()) if reduced else "")}
    keys = list(central_post)
    n = 0
    for feat in world["features"]:
        admin = feat["properties"]["ADMIN"]
        geom = shape(feat["geometry"]); shapely.prepare(geom)
        minx, miny, maxx, maxy = geom.bounds
        li = np.where((lat_hi > miny) & (lat_lo < maxy))[0]
        lj = np.where((lon_hi > minx) & (lon_lo < maxx))[0]
        if not len(li) or not len(lj):
            continue
        I, J = np.meshgrid(li, lj, indexing="ij"); I = I.ravel(); J = J.ravel()
        boxes = shapely.box(lon_lo[J], lat_lo[I], lon_hi[J], lat_hi[I])
        hit = shapely.intersects(geom, boxes) & ~shapely.touches(geom, boxes)
        I, J = I[hit], J[hit]
        # drop cells with no emissions in any sector (ice/ocean edges), as the 2023 files did
        # (a soil-only cell still counts, matching the 2023 files' cell selection)
        has = soil[I, J] != 0
        for s in SECTORS:
            has |= (central_post[s][I, J] != 0) | (central_prior[s][I, J] != 0)
        I, J = I[has], J[has]
        order = np.argsort(I * NLON + J); I, J = I[order], J[order]
        write_grid_file(out / "grid" / grid_file_name(admin), admin, args.year, source,
                        (I * NLON + J).tolist(),
                        {k: central_post[k][I, J].tolist() for k in keys},
                        {k: central_prior[k][I, J].tolist() for k in keys},
                        {k: rng[k][0][I, J].tolist() for k in keys},
                        {k: rng[k][1][I, J].tolist() for k in keys})
        n += 1
    log(f"wrote {n} grid files to {out / 'grid'}")
    update_years(args.years_file, args.year)


# ─── repack-legacy ────────────────────────────────────────────────────────────
def repack_legacy(args):
    legacy = Path(args.legacy_dir)
    out = Path(args.out) / str(args.year)
    (out / "grid").mkdir(parents=True, exist_ok=True)

    # country table: copied verbatim
    src_csv = legacy / "website_data_withranges_withnatural.csv"
    (out / "countries.csv").write_bytes(src_csv.read_bytes())
    log(f"copied {src_csv} -> {out / 'countries.csv'}")

    # ensemble min/max, Gg/yr per cell -> Tg/yr, keyed by cell id
    e = json.load(gzip.open(legacy / "ensemble_minmax.json.gz"))
    ids = [i * NLON + j for i, j in zip(e["cells"]["lat_index"], e["cells"]["lon_index"])]
    var_for = {s: f"EmisCH4_{s}_post" for s in SECTORS}
    var_for["Total"] = "EmisCH4_Total_Excl_Soil_post"   # the app's `Total` (soil excluded)
    rng = {}
    for k, var in var_for.items():
        d = e["data"].get(var)
        if not d:
            continue
        lo, hi = (d["min"], d["max"]) if "min" in d else (d["value"], d["value"])  # ensemble-invariant vars
        rng[k] = ({c: v / 1000.0 for c, v in zip(ids, lo) if v is not None},
                  {c: v / 1000.0 for c, v in zip(ids, hi) if v is not None})
    log("loaded ensemble min/max:", len(ids), "cells")

    src_info = {"file": "country_sectors/*_masked.json + ensemble_minmax.json.gz (repacked, values unchanged)",
                "original_source": e["source"].get("file"), "reference": e["source"].get("reference"),
                "estimate": "ensemble member lognormal_2.0 (central)",
                "range": "min/max over all ensemble members"}
    keys = SECTORS + ["Total"]
    n = 0
    for p in sorted((legacy / "country_sectors").glob("*_masked.json")):
        d = json.load(open(p))
        admin = (d.get("metadata") or {}).get("country") or p.name[:-len("_masked.json")].replace("_", " ")
        recs = []
        for f in d["features"]:
            ring = f["geometry"]["coordinates"][0]
            xs = [pt[0] for pt in ring]; ys = [pt[1] for pt in ring]
            col = round(((min(xs) + max(xs)) / 2 + 180) / DLON) % NLON
            ymin = min(ys)
            row = 0 if ymin <= -90 else int(round((ymin + 90) / DLAT + 0.5))
            recs.append((row * NLON + col, f["properties"]))
        recs.sort(key=lambda r: r[0])
        cells = [c for c, _ in recs]
        assert len(set(cells)) == len(cells), f"duplicate cells in {p}"
        post = {k: [pr.get(f"emissions_{k}_post", 0.0) for _, pr in recs] for k in keys}
        prior = {k: [pr.get(f"emissions_{k}_prior", 0.0) for _, pr in recs] for k in keys}
        mn = {k: [rng[k][0].get(c) for c in cells] for k in keys if k in rng}
        mx = {k: [rng[k][1].get(c) for c in cells] for k in keys if k in rng}
        write_grid_file(out / "grid" / grid_file_name(admin), admin, args.year, src_info, cells, post, prior, mn, mx)
        n += 1
    log(f"wrote {n} grid files to {out / 'grid'}")
    update_years(args.years_file, args.year)


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    sub = ap.add_subparsers(dest="mode", required=True)

    a = sub.add_parser("from-nc", help="build a year from an ensemble NetCDF")
    a.add_argument("src")
    a.add_argument("--year", type=int, required=True)
    a.add_argument("--world", default=str(DEFAULT_WORLD), help="world-countries.json (country polygons)")
    a.add_argument("--flux-units", action="store_true", help="input is kg m-2 s-1 rather than Tg/yr per cell")
    a.add_argument("--area-file", help="NetCDF with cell_area (m2), needed with --flux-units")
    a.add_argument("--time-index", type=int, help="time slice to use (default: the one whose year is --year)")
    a.add_argument("--central", choices=["mean", "member0"], default="mean",
                   help="central estimate: ensemble mean (default) or member 0")
    a.add_argument("--sensitivity-csv", help="CSV of per-country sensitivity to fill the `sensitivity` column")
    a.add_argument("--reduced-members", nargs="*", metavar="COUNTRY:N", default=[],
                   help="use only the first N members (for the central value and range) for these countries, "
                        "e.g. 'United States of America:3' (default: all members everywhere)")
    a.add_argument("--exclude", nargs="*", help="country_mapping_names left out of the table "
                                                "(default: the 16 omitted in 2023)")

    b = sub.add_parser("repack-legacy", help="convert the original single-year files without recomputing")
    b.add_argument("legacy_dir", help="folder holding website_data_withranges_withnatural.csv, "
                                      "country_sectors/ and ensemble_minmax.json.gz")
    b.add_argument("--year", type=int, required=True)

    for p in (a, b):
        p.add_argument("--out", default=str(DEFAULT_OUT), help="data root; the year folder is created inside")
        p.add_argument("--years-file", default=str(DEFAULT_YEARS_FILE) if DEFAULT_YEARS_FILE.parent.exists() else None,
                       help="globalYears.json to add the year to (skipped when not in a repo checkout)")

    args = ap.parse_args()
    (from_nc if args.mode == "from-nc" else repack_legacy)(args)


if __name__ == "__main__":
    main()
