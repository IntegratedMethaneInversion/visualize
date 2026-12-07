import { registerDataset }         from '../../datasetRegistry';
import { fetchCSV, parseNumber }   from '../../../utils/emissionsUtils';
import { COUNTRY_VIEWS }           from './countryViews';
import GLOBAL_YEARS                from './globalYears.json';

// globalYears.json is the single list of built years — the build script
// (scripts/build_ch4_global.py) appends to it — and each one has its own
// public/data/ch4_global/<year>/ folder. Defaults to the latest.
const YEARS        = [...GLOBAL_YEARS.years].sort();
const DEFAULT_YEAR = YEARS.at(-1);

const csvUrl = year => `${import.meta.env.BASE_URL}data/ch4_global/${year}/countries.csv`;

// ─── Single source of truth for this dataset's sectors ───────────────────────
// The map's Sector dropdown, the Sector Breakdown bars, dataLoader's column
// mapping and the gridded overlay's variable mapping (`countryGrid` below) all
// derive from this table.
//
//   key       internal sector key; also the Sector dropdown's value
//   label     user-facing text, shared by the dropdown and the bar chart
//   csv       column prefix(es) in each year's countries.csv — an array is summed
//   unc       column prefix for the `_post_min`/`_post_max` uncertainty deltas,
//             defaulting to `csv`
//   grid      native sector name(s) in the per-country grid files, defaulting
//             to `key`. An array is summed cell by cell, for the central value
//             and the ensemble min/max alike.
//   group     which category the sector belongs to, stated once here beside
//             the arithmetic that depends on it. BAR_SECTORS reads it to mark
//             which bars get the chart's "contains natural sources" band.
//
// `unc` exists as its own field because the file's totals carry *propagated*
// deltas that are genuinely narrower than the sum of their components'
// (China: AnthroTotal_post_min 9.44 vs 10.42 for its seven sectors). So an
// aggregate must read its own delta column wherever the file provides one,
// never the sum of its parts'. No sector currently needs it — `AnthroTotal` is
// read whole rather than assembled — but the mechanism stays for the next
// aggregate that does.
// `includes` lists an aggregate's constituent sub-sectors, in the wording the
// Sector Breakdown tooltip shows. Only set where the composition is actually
// knowable from the source data: `Other` is a leaf column in every file we
// have rather than an aggregate, so there is nothing to enumerate for it.

// The includes: excludes: keys for the total columns govern the text for the
// popup in the sector bar chart.
const SECTORS = [
  // The grid files' own `Total` matches the CSV's definition (everything but
  // soil), so it needs no summing — and its min/max no worst-case bound
  // approximation.
  { key: 'Total',       label: 'Total (all sources)', csv: 'Total',                        group: 'total',
    grid: 'Total',
    includes: [' all anthropogenic and natural sources', 'excludes soil absorption. Error bars show the range from the inversion ensemble.'] },
  // Biomass burning is *not* in here: it's grouped with the natural sources
  // below. The grid files carry no precomputed `TotalAnth`, so `grid` sums the
  // components.
  { key: 'TotalAnth',   label: 'Total anthropogenic', csv: 'AnthroTotal',                  group: 'total',
    grid: ['Coal', 'Landfills', 'Livestock', 'OG', 'OtherAnth', 'Rice', 'Wastewater', 'Reservoirs'],
    includes: ['livestock', 'oil & gas', 'coal', 'rice', 'waste', 'reservoirs',
               'other anthropogenic'] },
  // No natural-total column exists in the CSV, so this sums the four natural
  // components. Like `Natural` below, its error bounds are the components'
  // bounds summed — a worst-case (slightly too wide) range, since we don't
  // have the ensemble members to recompute it properly. `chartOnly` keeps it
  // out of the map's Sector dropdown; it exists for the Sector Breakdown bar.
  { key: 'TotalNatural', label: 'Total natural',      csv: ['Wetlands', 'BiomassBurn', 'Termites', 'Seeps'],
    group: 'total', chartOnly: true,
    grid: ['Wetlands', 'BiomassBurn', 'Termites', 'Seeps'],
    includes: ['wetlands', 'biomass burning', 'termites', 'seeps'] },
  { key: 'Livestock',   label: 'Livestock',           csv: 'Livestock',                    group: 'anthro'  },
  { key: 'OilAndGas',   label: 'Oil & gas',           csv: 'Oil-Gas',     grid: 'OG',      group: 'anthro'  },
  { key: 'Coal',        label: 'Coal',                csv: 'Coal',                         group: 'anthro'  },
  { key: 'Rice',        label: 'Rice cultivation',    csv: 'Rice',                         group: 'anthro'  },
  // The CSV only has landfills and wastewater merged; the grids keep them apart.
  { key: 'Waste',       label: 'Waste',               csv: 'Waste',                        group: 'anthro',
    grid: ['Landfills', 'Wastewater'],
    includes: ['landfills', 'wastewater'] },
  { key: 'Reservoirs',  label: 'Reservoirs',          csv: 'Reservoirs',                   group: 'anthro'  },
  { key: 'OtherAnth',   label: 'Other anthropogenic', csv: 'Other',                        group: 'anthro'  },
  { key: 'Wetlands',    label: 'Wetlands',            csv: 'Wetlands',                     group: 'natural' },
  { key: 'BiomassBurn', label: 'Biomass burning',     csv: 'BiomassBurn',                  group: 'natural' },
  // Termites + seeps. This directly sums component error bounds - not a perfect approach but these
  // values are very small. Greater accuracy requires ensemble-member summing & recalculating bounds
  // but we don't have the ensemble data.
  { key: 'Natural',     label: 'Other Natural',       csv: ['Termites', 'Seeps'],          group: 'natural',
    grid: ['Termites', 'Seeps'],
    includes: ['termites', 'seeps'] },
];

const SECTOR_KEYS = SECTORS.map(s => s.key);
const SECTOR_OPTIONS = SECTORS
  .filter(s => !s.chartOnly)
  .map(({ key, label }) => ({ value: key, label }));

// ─── TEMPORARY (added 2026-09-14) ────────────────────────────────────────────
// Hides the natural-source bars — Wetlands, Biomass burning, Other Natural —
// from the Sector Breakdown chart, leaving Total, Total anthropogenic and the
// seven anthropogenic sectors. Added for an external screenshot script that
// builds anthropogenic-only info documents.
//
// TO REVERT: set this to false. That is the whole change — everything below
// keys off it, and nothing else in the app was touched.
//
// Deliberately scoped to the *chart* only: the map's Sector dropdown, the
// choropleth, the grid overlay and the 2x2 totals table all still carry the
// natural sectors, and every sector's numbers are still loaded. So this hides
// bars, it does not re-scope the dataset, and `Total` still means "all
// sources" — its bar stays taller than the anthropogenic bars it now sits
// next to, by the 225 Tg/yr of natural sources no longer drawn.
//
//TODO: take this out entirely
const ANTHRO_ONLY_BARS = false;

// The chart shows 'Total natural' alongside 'Total anthropogenic' rather
// than 'Total (all sources)', which stays in the map's Sector dropdown only.
// containsNatural drives the chart's shaded "contains natural sources" band;
// bold marks the two total bars' axis labels.
const containsNatural = s => s.group === 'natural' || s.key === 'TotalNatural';
const BAR_SECTORS = SECTORS
  .filter(s => s.key !== 'Total')
  .filter(s => !ANTHRO_ONLY_BARS || !containsNatural(s))
  .map(s => ({
    key:             s.key,
    label:           s.label,
    includes:        s.includes,
    containsNatural: containsNatural(s),
    bold:            s.group === 'total',
  }));

// 12 bars x 2 series needs more vertical room than the 8-sector CONUS chart
// the component defaults to; the 9-bar anthropogenic-only view does not, and
// keeping 620 there would just stretch the bars.
const BAR_CHART_HEIGHT = ANTHRO_ONLY_BARS ? 500 : 620;

const asArray = v => (Array.isArray(v) ? v : [v]);

// ─── Gridded overlay (MapView's CountryGridLayer) ────────────────────────────
// Everything MapView needs to draw a clicked country's grid and its hover
// ranges. Each country/year is one gzipped `ch4-global-country-grid/1` file
// (see public/data/ch4_global/README.md) carrying the posterior, prior and
// ensemble min/max for every native sector, all in Tg/yr per cell.
//
// Aggregate sectors' ensemble min/max are summed element-wise from their
// components, the same composition as the central value. That's a worst-case
// bound (every component erring the same way at once), not a statistical
// propagation — fine for a hover tooltip.
const COUNTRY_GRID = {
  cellsUrl: (year, country) =>
    `${import.meta.env.BASE_URL}data/ch4_global/${year}/grid/${encodeURIComponent(country.replace(/ /g, '_'))}.json.gz`,
  // Sector key -> native variable names to sum.
  cellVariables: Object.fromEntries(SECTORS.map(s => [s.key, asArray(s.grid ?? s.key)])),
};

// Sums one sector's column prefixes for a given suffix. Returns null only when
// every component is missing, so a present-but-zero component still yields 0
// rather than reading as "no data" — the difference decides whether a
// choropleth country greys out or colors at the bottom of the scale.
function sumColumns(raw, prefixes, suffix) {
  let total = null;
  for (const prefix of prefixes) {
    const v = parseNumber(raw[`${prefix}${suffix}`]);
    if (v == null) continue;
    total = (total ?? 0) + v;
  }
  return total;
}

// world-countries.json (Natural Earth) identifies features by ADMIN name,
// which diverges from this CSV's "countries" column. Maps CSV name -> ADMIN
// name so the choropleth join (keyed on ADMIN, see MapView's getFeatureName)
// succeeds. Only Congo still needs one: the other five countries this table
// used to cover (Bahamas, Falkland Is., North Cyprus, Solomon Is.,
// Timor-Leste) aren't in the current data file at all, so their entries were
// dead weight.
//
// Exported (and reachable off the registered config as `nameAliases`) because
// the ?country= URL param accepts either spelling and normalises to the ADMIN
// name before selecting — see utils/urlParams.js's resolveFeatureName.
export const ADMIN_ALIASES = {
  'Congo': 'Republic of the Congo',
};

// Turns one year's countries.csv rows into the per-country and world-total
// structures dataLoader returns for that year.
function parseCountriesCsv(csvRows) {
  const rows            = {};
  const priorBare       = {};
  const worldPrior      = {};
  const worldPosterior  = {};
  const rangesByCountry = {};
  // `world` row for the Sector Breakdown chart when no country is selected.
  // Its deltas are summed across countries, which — like `Natural` above —
  // is the worst case rather than a propagation; the file has no world row
  // to read a propagated figure from.
  const rangesWorld     = {};
  // Per-country sensitivity, shown under the 2x2 totals table. Countries only:
  // the file has no world-level figure.
  const sensitivity     = {};

  const addTo = (acc, key, v) => {
    if (v == null) return;
    acc[key] = (acc[key] ?? 0) + v;
  };

  for (const raw of csvRows) {
    const csvName = raw.countries?.trim();
    if (!csvName) continue;
    const name = ADMIN_ALIASES[csvName] ?? csvName;

    // rows (byYear): both suffixes present, so the choropleth can color in
    // either Data Source mode (see computeChoroplethDomain / centralCol).
    const row      = {};
    // priorBare (stateByYearPrior): bare keys, prior only — the bottom-up
    // column of the 2x2 totals table reads this.
    const priorRow = {};
    // sectorRanges: per-sector central values + uncertainty deltas, for the
    // Sector Breakdown chart and the country hover tooltip.
    const bySector = {};

    for (const s of SECTORS) {
      const csvPrefixes = asArray(s.csv);
      const uncPrefixes = asArray(s.unc ?? s.csv);

      const prior    = sumColumns(raw, csvPrefixes, '_prior');
      const post     = sumColumns(raw, csvPrefixes, '_post');
      const minDelta = sumColumns(raw, uncPrefixes, '_post_min');
      const maxDelta = sumColumns(raw, uncPrefixes, '_post_max');

      row[`${s.key}_prior`]     = prior;
      row[`${s.key}_posterior`] = post;
      priorRow[s.key]           = prior;
      bySector[s.key]           = { prior, post, minDelta, maxDelta };

      addTo(worldPrior,     s.key, prior);
      addTo(worldPosterior, s.key, post);

      const sums = rangesWorld[s.key]
        ?? (rangesWorld[s.key] = { prior: null, post: null, minDelta: null, maxDelta: null });
      if (prior    != null) sums.prior    = (sums.prior    ?? 0) + prior;
      if (post     != null) sums.post     = (sums.post     ?? 0) + post;
      if (minDelta != null) sums.minDelta = (sums.minDelta ?? 0) + minDelta;
      if (maxDelta != null) sums.maxDelta = (sums.maxDelta ?? 0) + maxDelta;
    }

    rows[name]      = row;
    priorBare[name] = priorRow;
    // Keyed on the ADMIN name, matching selectedState — the choropleth and
    // the bar chart/tooltip lookups all go through the same alias.
    rangesByCountry[name] = bySector;
    // A blank cell must stay null — parseNumber('') is 0, which would read as
    // a real, zero sensitivity.
    sensitivity[name] = raw.sensitivity?.trim() ? parseNumber(raw.sensitivity) : null;
  }

  return {
    rows, priorBare, worldPrior, worldPosterior, sensitivity,
    ranges: { byCountry: rangesByCountry, world: rangesWorld },
  };
}

registerDataset({
  id:     'ch4-global',
  family: 'CH4',
  name:         'Global methane emissions',   // big title on the dashboard
  // TODO(user): confirm wording
  dropdownName: 'Global - East et al.',   // label in the Dataset dropdown
  description: 'Annual methane emissions by country at 25-km resolution generated \
  with the IMI using TROPOMI satellite data combined with bottom-up emission information \
  from national biannual transparency reports (BTRs) for anthropogenic sources, the \
  LPJ-MERRA2 inventory for wetlands, and the GFED4 inventory for open fires. Minor \
  natural sources from termites and seeps are also included. Values in parentheses \
  and error bars are the confidence range from the inversion ensemble. \
  See East et al. (2025) for details.',
  citation: { text: 'East et al. (2025)', url: 'https://www.nature.com/articles/s41467-025-67122-8' },
  
  authorEmail: 'djacob@fas.harvard.edu',
 
  // Vestigial - we used to have indicators for which satellites' products were used as model input
  satellites: ['TROPOMI'],

  reloadTrigger: [],       // load all data once on dataset mount
  gridType: 'country-mask', // signals MapView to overlay a per-country masked grid on click
  countryGrid:  COUNTRY_GRID, // that grid's file URLs and sector -> variable mapping
  nameAliases:  ADMIN_ALIASES, // alternative spellings the ?country= param accepts
  viewOverrides: COUNTRY_VIEWS, // per-country framing, where the automatic fit is wrong

  mapConfig: {
    initialViewState: { latitude: 20, longitude: 10, zoom: 2 },
    minZoom:   1,
    maxZoom:   8,
    maxBounds: null,
  },

  controls: [
    {
      key:     'satellite',
      label:   'Data Source',
      type:    'select',
      group:   'selects-row',
      options: [
        { value: 'posterior', label: 'IMI best estimate' },
        { value: 'prior',     label: 'Bottom-up'   },
        // Map-only: colors by IMI ÷ bottom-up (see display.ratioScale). The
        // Sector Breakdown chart and totals table treat it as 'posterior',
        // i.e. show both estimates side by side.
        { value: 'ratio',     label: 'IMI ÷ bottom-up' },
      ],
      default: 'posterior',
    },
    {
      key:     'sector',
      label:   'Sector',
      type:    'select',
      group:   'selects-row',
      options: SECTOR_OPTIONS,
      default: 'TotalAnth',
    },
    {
      key:     'year',
      label:   'Year',
      type:    'select',
      options: YEARS.map(y => ({ value: y, label: String(y) })),
      default: DEFAULT_YEAR,
    },
    {
      key:     'opacity',
      label:   'Opacity',
      type:    'slider',
      options: [0.1, 0.2, 0.3, 0.4, 0.5, 0.6, 0.7, 0.8, 0.9, 1.0],
      default: 0.7,
      format:  v => `${Math.round(v * 100)}%`,
    },
    {
      key:     'colorScaleMax',
      label:   'Color Scale Max',
      type:    'slider',
      options: [0.1, 0.2, 0.3, 0.4, 0.5, 0.6, 0.7, 0.8, 0.9, 1.0, 1.25, 1.5, 2.0],
      default: 1.0,
      format:  v => `${Math.round(v * 100)}%`,
      // The ratio view's scale is fixed (display.ratioScale), so there is
      // nothing for this to stretch.
      visible: c => c.satellite !== 'ratio',
    },
  ],

  display: {
    units:            'Tg/yr',
    legendTitle:      'CH₄ Emissions',
    legendUnits:      'Tg/yr',
    defaultPlaceLabel: 'Global', // shown in chart headers when no country is selected
    totalsLabels: { bottomUp: 'Bottom-up', posterior: 'IMI Best Estimate' }, // column headers on the DataTotals table
    // Text for the info bubble next to the Sensitivity line under the
    // DataTotals table (selected country only).
    // TODO(user): replace with the real explanation
    sensitivityInfo: 'Sensitivity \
    ranges from 0 to 1 and measures the fraction of information coming \
    from the satellite observations vs the bottom-up estimate. \
    A sensitivity of 0 means that the IMI defaults \
    to the bottom-up data. A sensitivity of 1 means that the IMI output \
    is fully defined by the satellite observations.',
    
    // Order, labels and sub-sector lists for the Sector Breakdown bar chart,
    // straight off SECTORS so the bars and the Sector dropdown can never drift
    // apart on wording or arithmetic — subject to the temporary
    // ANTHRO_ONLY_BARS filter above, which drops rows but never rewords them.
    barSectors:     BAR_SECTORS,
    barChartHeight: BAR_CHART_HEIGHT,
    // Wider tick labels than the CONUS chart this defaults to: 'Other
    // anthropogenic' and 'Total anthropogenic' both need the room.
    barLabelWidth:  150,
    colorScale: {
      stops: [
        [0,    '#ffffcc'],
        [0.15, '#feb24c'],
        [0.4,  '#fd8d3c'],
        [0.65, '#e31a1c'],
        [1.0,  '#800026'],
      ],
      // Domain is pinned to this sector's max rather than recomputed on every
      // sector change, so switching sectors doesn't rescale the color scale —
      // colorScaleMax slider still adjusts it from here. ch4-global has no
      // separate grid/choropleth toggle, so both the shaded map and the
      // per-country grid overlay pin to the same sector.
      pinnedSector:     'TotalAnth',
      pinnedGridSector: 'TotalAnth',
    },
    // Color scale for the 'ratio' Data Source (IMI ÷ bottom-up), used by both
    // the country choropleth and the per-country grid.
    //
    // Range: log-symmetric about 1. Fixed rather than data-driven so one
    // outlier cell can't wash out a country. In 2024, 0.25–4 saturates ~7% of
    // unmasked cells (p1 ≈ 0.2, p99 ≈ 13–15 across sectors) and 1–6
    // countries per sector; 0.5–2 would saturate ~27% of cells.
    //
    // Masking: cells (and countries) whose summed bottom-up is at or below
    // the threshold are drawn in maskColor instead of a ratio. A sweep over
    // every 2024 country grid showed the threshold does *not* tame the ratio's
    // tails — p1/p99 barely move from "prior > 0" up to 1e-3 Tg/yr — so its
    // only job is hiding cells where the sector essentially isn't present. At
    // 1e-5 Tg/yr (10 t/yr) per cell it greys 36% of cells for Total
    // anthropogenic (75% for oil & gas) while hiding just 0.03% (0.34%) of
    // bottom-up emissions; 1e-4 starts to hide real sources (3% for oil &
    // gas). Countries use 1 kt/yr, which only masks sectors a country barely
    // has (e.g. Djibouti oil & gas).
    //
    // Stops: matplotlib's RdBu reversed (blue = IMI below bottom-up, red =
    // above), ColorBrewer's 11-class values. maskColor is a mid grey so it
    // can't be mistaken for the ramp's near-white centre (ratio ≈ 1).
    ratioScale: {
      min:  0.25,
      max:  4,
      ticks: [0.25, 0.5, 1, 2, 4],   // evenly spaced on the log ramp
      stops: [
        [0.0, '#053061'], [0.1, '#2166ac'], [0.2, '#4393c3'], [0.3, '#92c5de'],
        [0.4, '#d1e5f0'], [0.5, '#f7f7f7'], [0.6, '#fddbc7'], [0.7, '#f4a582'],
        [0.8, '#d6604d'], [0.9, '#b2182b'], [1.0, '#67001f'],
      ],
      maskColor:             '#9ca3af',
      cellPriorThreshold:    1e-5,   // Tg/yr per grid cell
      countryPriorThreshold: 1e-3,   // Tg/yr per country
      legendTitle:           'IMI ÷ bottom-up',
    },
  },

  async dataLoader() {
    const [yearRows, countriesGeoJSON] = await Promise.all([
      Promise.all(YEARS.map(year => fetchCSV(csvUrl(year)))),
      fetch(`${import.meta.env.BASE_URL}data/world-countries.json`).then(r => {
        if (!r.ok) throw new Error(`world-countries.json: HTTP ${r.status}`);
        return r.json();
      }),
    ]);

    const byYear            = {};
    const stateByYearPrior  = {};
    const nationalPosterior = {};
    const nationalPrior     = {};
    const rangesByYear      = {};
    const sensitivityByYear = {};

    YEARS.forEach((year, i) => {
      const parsed = parseCountriesCsv(yearRows[i]);
      byYear[year]            = parsed.rows;
      stateByYearPrior[year]  = parsed.priorBare;
      nationalPosterior[year] = parsed.worldPosterior;
      nationalPrior[year]     = parsed.worldPrior;
      rangesByYear[year]      = parsed.ranges;
      sensitivityByYear[year] = parsed.sensitivity;
    });

    return {
      byYear,
      nationalPosterior,
      nationalPrior,
      stateByYearPrior,
      sectorKeys:   SECTOR_KEYS,
      // One ranges table per year — consumers pick theirs with
      // emissionsUtils' rangesForYear.
      sectorRanges: { sectorKeys: SECTOR_KEYS, byYear: rangesByYear },
      sensitivityByYear,
      statesGeoJSON: countriesGeoJSON,
      manifest:      null,
    };
  },
});
