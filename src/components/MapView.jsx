import React, {
  useEffect, useRef, useState, useMemo, useCallback,
} from 'react';
import { createPortal } from 'react-dom';
import {
  MapContainer,
  GeoJSON,
  useMap,
  useMapEvents,
} from 'react-leaflet';
import L                from 'leaflet';
import 'leaflet/dist/leaflet.css';
import parseGeoraster        from 'georaster';
import GeoRasterLayer        from 'georaster-layer-for-leaflet';
import { VectorBasemap }     from './VectorBasemap';
import { SettingsIcon }      from './MapSettings';

import { useDatasetContext } from '../context/DatasetContext';
import { useEmissionData }   from '../hooks/useEmissionData';
import { useDisplayUnit }    from '../hooks/useDisplayUnit';
import { formatMassValue, formatRange, boundsFromDeltas } from '../utils/units';
import {
  getManifestEntry,
  getGlobalDomain,
  getPeriodManifestEntry,
  getPeriodGlobalDomain,
  resolveTifUrl,
} from '../utils/manifestUtils';
import {
  computeChoroplethDomain,
  domainSatellites,
  centralCol,
  parseNumber,
  hasUncertainty,
  rangesForYear,
} from '../utils/emissionsUtils';
import { rasterMax } from '../utils/gridStats';
import {
  isRatioMode, ratioOrNull, ratioToT, formatRatio, formatThreshold,
} from '../utils/ratioScale';
import { boundsOf, applyRegionView, FIT_MAX_ZOOM } from '../utils/mapFraming';

// localStorage flag for the dismissed Map Settings tip in the hint bubble.
const SETTINGS_HINT_KEY = 'imi-viz:settings-hint-dismissed';

// ─── Color utilities ──────────────────────────────────────────────────────────

function hexToRgb(hex) {
  const m = /^#?([a-f\d]{2})([a-f\d]{2})([a-f\d]{2})$/i.exec(hex);
  return m
    ? [parseInt(m[1], 16), parseInt(m[2], 16), parseInt(m[3], 16)]
    : [0, 0, 0];
}

function stopsToColor(t, stops) {
  if (!stops?.length) return 'rgba(128,128,128,1)';
  const c = Math.max(0, Math.min(1, t));
  if (c <= stops[0][0]) return stops[0][1];
  const last = stops[stops.length - 1];
  if (c >= last[0]) return last[1];

  for (let i = 0; i < stops.length - 1; i++) {
    const [t0, c0] = stops[i];
    const [t1, c1] = stops[i + 1];
    if (c >= t0 && c <= t1) {
      const f    = (c - t0) / (t1 - t0);
      const rgb0 = hexToRgb(c0);
      const rgb1 = hexToRgb(c1);
      const r    = Math.round(rgb0[0] + f * (rgb1[0] - rgb0[0]));
      const g    = Math.round(rgb0[1] + f * (rgb1[1] - rgb0[1]));
      const b    = Math.round(rgb0[2] + f * (rgb1[2] - rgb0[2]));
      return `rgba(${r},${g},${b},1)`;
    }
  }
  return last[1];
}

function buildPixelColorFn(domainMin, domainMax, stops) {
  const range = (domainMax - domainMin) || 1;
  return (values) => {
    let v = values[0];
    if (v == null || Number.isNaN(v)) v = 0;
    const t = (v - domainMin) / range;
    return stopsToColor(t, stops);
  };
}

// ─── Feature name helper ──────────────────────────────────────────────────────
// Handles US state GeoJSON (name / NAME / NAME_1), Colombia province GeoJSON
// (PROVINCE / province), and Natural Earth world-countries GeoJSON (ADMIN)
// with a single priority-ordered lookup.

function getFeatureName(feature) {
  const p = feature?.properties ?? {};
  return p.ADMIN ?? p.name ?? p.NAME ?? p.NAME_1 ?? p.PROVINCE ?? p.province ?? '';
}

// ─── Grid value lookup (TIF) ──────────────────────────────────────────────────

function getValueAtLatLng(gr, lat, lng, { allowZero = false } = {}) {
  if (!gr?.values) return null;
  const {
    xmin, xmax, ymin, ymax,
    pixelWidth, pixelHeight,
    values, noDataValue,
    width, height,
  } = gr;
  if (lng < xmin || lng > xmax || lat < ymin || lat > ymax) return null;
  const col = Math.floor((lng - xmin) / pixelWidth);
  const row = Math.floor((ymax - lat) / pixelHeight);
  if (row < 0 || row >= height || col < 0 || col >= width) return null;
  const val = values[0]?.[row]?.[col];
  if (val == null)                                   return null;
  if (noDataValue != null && val === noDataValue)    return null;
  if (!Number.isFinite(val) || (!allowZero && val <= 0)) return null;
  return val;
}

// ─── Grid value lookup (JSON / Colombia) ──────────────────────────────────────
// Nearest-neighbour search into the flat values array using the lat/lon metadata.

function getValueAtLatLngFromGrid(gridMeta, values, lat, lng, { allowZero = false } = {}) {
  if (!gridMeta?.lats?.length || !gridMeta?.lons?.length || !values?.length) return null;

  const { lats, lons } = gridMeta;
  const nlat = lats.length;
  const nlon = lons.length;
  const dlat = nlat > 1 ? Math.abs(Number(lats[1]) - Number(lats[0])) : 0.25;
  const dlon = nlon > 1 ? Math.abs(Number(lons[1]) - Number(lons[0])) : 0.25;

  // Find nearest lat row
  let latIdx = 0, minLatD = Infinity;
  for (let i = 0; i < nlat; i++) {
    const d = Math.abs(Number(lats[i]) - lat);
    if (d < minLatD) { minLatD = d; latIdx = i; }
  }
  if (minLatD > dlat / 2) return null;   // cursor outside grid

  // Find nearest lon column
  let lonIdx = 0, minLonD = Infinity;
  for (let j = 0; j < nlon; j++) {
    const d = Math.abs(Number(lons[j]) - lng);
    if (d < minLonD) { minLonD = d; lonIdx = j; }
  }
  if (minLonD > dlon / 2) return null;   // cursor outside grid

  const v = values[latIdx * nlon + lonIdx];
  if (v == null || !Number.isFinite(v) || (!allowZero && v <= 0)) return null;
  return v;
}

// ─── MapController ────────────────────────────────────────────────────────────
// React-Leaflet's MapContainer treats center / zoom / maxBounds as initial-only.
// This child component keeps the Leaflet instance in sync when the active dataset
// (and therefore mapConfig) changes.

function MapController({ mapConfig }) {
  const map = useMap();
  const { initialViewState, maxBounds, minZoom, maxZoom } = mapConfig;

  // Stable serialised key — bounds effect only re-fires when limits actually change
  const boundsKey = JSON.stringify({ maxBounds: maxBounds ?? null, minZoom, maxZoom });

  // Re-centre / re-zoom on dataset switch
  useEffect(() => {
    map.setView(
      [initialViewState.latitude, initialViewState.longitude],
      initialViewState.zoom,
      { animate: true, duration: 0.5 },
    );
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [map, initialViewState.latitude, initialViewState.longitude, initialViewState.zoom]);

  // Sync pan bounds and zoom limits
  useEffect(() => {
    if (maxBounds) {
      map.setMaxBounds(maxBounds);
      map.options.maxBoundsViscosity = 1.0;
    } else {
      map.setMaxBounds(null);
      map.options.maxBoundsViscosity = 0;
    }
    if (minZoom != null) map.setMinZoom(minZoom);
    if (maxZoom != null) map.setMaxZoom(maxZoom);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [map, boundsKey]);

  return null;
}

// ─── FitToSelection (?fit=1) ──────────────────────────────────────────────────
// Selecting a country normally only restyles it — the viewport stays wherever
// MapController last put it, which for ch4-global is the whole world. That
// makes a useless factsheet image, so ?fit=1 frames the selection instead.
//
// Rendered after MapController so its mount effect runs after that component's
// setView, and only while ?fit=1 is set, so default behaviour is untouched.
// animate:false throughout — an in-flight pan is a race with the screenshot.
//
// Where the resulting frame is wrong, applyRegionView takes an override: see
// config/datasets/ch4/countryViews.js. This component publishes the settled
// view as window.__imiView and logs a ready-to-paste entry for that table on
// every settle, so a new override can be dialled in by panning the map rather
// than guessing coordinates.

function FitToSelection({ geojson, selectedState, override, urlView }) {
  const map = useMap();

  useEffect(() => {
    if (!geojson?.features?.length || !selectedState) return undefined;
    const feature = geojson.features.find(f => getFeatureName(f) === selectedState);
    if (!feature) return undefined;

    try {
      applyRegionView(map, {
        bounds:  boundsOf(feature),
        override,
        urlView,
        maxZoom: FIT_MAX_ZOOM,
        animate: false,
      });
    } catch (err) {
      console.error('[FitToSelection]', err.message);
    }

    const report = () => {
      const c = map.getCenter();
      const view = {
        country: selectedState,
        center:  [Number(c.lat.toFixed(2)), Number(c.lng.toFixed(2))],
        zoom:    Number(map.getZoom().toFixed(2)),
      };
      window.__imiView = view;
      console.info(
        `[fit] '${selectedState}': { center: [${view.center[0]}, ${view.center[1]}], zoom: ${view.zoom} },`
        + '  ← paste into src/config/datasets/ch4/countryViews.js',
      );
    };

    report();
    map.on('moveend zoomend', report);
    return () => { map.off('moveend zoomend', report); };
  }, [map, geojson, selectedState, override, urlView]);

  return null;
}

// ─── ReadinessFlag ────────────────────────────────────────────────────────────
// window.__imiReady / <body data-imi-ready> tell the factsheet screenshot
// script when the view has actually settled, so it doesn't have to guess with
// fixed sleeps. Deliberately conservative: the flag clears on every dataset,
// control or selection change and only re-arms once
//   * the dataset's dataLoader has resolved,
//   * the URL's initial state has been applied,
//   * any per-country grid has finished loading,
//   * the map has stopped moving, and
//   * one frame has been painted (Leaflet layers and the Recharts SVG are
//     drawn by then, not merely mounted).

// Grace period after the last moveend, so a fitBounds that is about to be
// issued in a following effect isn't mistaken for a settled map.
const MAP_IDLE_MS = 150;

function setReadyFlag(ready) {
  if (typeof window === 'undefined') return;
  window.__imiReady = ready;
  if (ready) document.body.dataset.imiReady = 'true';
  else       delete document.body.dataset.imiReady;
}

function ReadinessFlag({ loading, error, gridLoading }) {
  const map = useMap();
  const { activeDataset, controls, selectedState, urlHydrated } = useDatasetContext();

  const dataSettled = !loading && error == null && urlHydrated && !gridLoading;
  // Controls are a fresh object on every change, so serialise for a dep that
  // compares by value rather than re-running this on every render.
  const controlsKey = JSON.stringify(controls);

  useEffect(() => {
    setReadyFlag(false);
    if (!dataSettled) return undefined;

    let cancelled = false;
    let idleTimer = null;
    let rafId     = null;

    const arm = () => {
      clearTimeout(idleTimer);
      if (rafId != null) cancelAnimationFrame(rafId);
      idleTimer = setTimeout(() => {
        // Still moving: the moveend that ends this pan will re-arm.
        if (cancelled || map._moving || map._animatingZoom) return;
        rafId = requestAnimationFrame(() => { if (!cancelled) setReadyFlag(true); });
      }, MAP_IDLE_MS);
    };

    const disarm = () => { setReadyFlag(false); arm(); };

    map.on('movestart zoomstart', disarm);
    map.on('moveend zoomend',     arm);
    arm();

    return () => {
      cancelled = true;
      clearTimeout(idleTimer);
      if (rafId != null) cancelAnimationFrame(rafId);
      map.off('movestart zoomstart', disarm);
      map.off('moveend zoomend',     arm);
      setReadyFlag(false);
    };
  }, [map, dataSettled, activeDataset.id, controlsKey, selectedState]);

  return null;
}

// ─── GridHoverLayer (TIF mode) ────────────────────────────────────────────────

// When a raster's units aren't a mass the selector can rescale (permian-
// weekly's kg h⁻¹, Colombia's kg km⁻² h⁻¹, most uploads), hover tooltips print
// the raw flux with a fixed 3 decimals instead of going through formatMassValue.
const FLUX_FORMAT = v => v.toFixed(3);

// CONUS rasters (central and ensemble min/max) are per-cell Tg/yr -- see
// public/data/ch4_conus/convert_tifs_to_tg_per_yr.py -- so they track the
// mass-unit selector like ch4-global's grid; other rasters' units pass
// through unconverted (see useDisplayUnit).
function GridHoverLayer({ georaster, minGeoraster, maxGeoraster, units: nativeUnits }) {
  const map = useMap();
  const [hover, setHover] = useState(null);
  const { supported, label: units, convert } = useDisplayUnit(nativeUnits);
  const format = supported ? v => formatMassValue(convert(v)) : FLUX_FORMAT;

  useMapEvents({
    mousemove(e) {
      if (!georaster) { setHover(null); return; }
      const val = getValueAtLatLng(georaster, e.latlng.lat, e.latlng.lng);
      if (val == null) { setHover(null); return; }
      const min = minGeoraster ? getValueAtLatLng(minGeoraster, e.latlng.lat, e.latlng.lng, { allowZero: true }) : null;
      const max = maxGeoraster ? getValueAtLatLng(maxGeoraster, e.latlng.lat, e.latlng.lng, { allowZero: true }) : null;
      setHover({ point: e.containerPoint, value: val, min, max });
    },
    mouseout()  { setHover(null); },
    dragstart() { setHover(null); },
  });

  if (!hover) return null;

  // Ensemble min/max only exist for posterior data -- when either is
  // unavailable (e.g. GHGI-prior, or this cell has no ensemble coverage)
  // formatRange returns null and the tooltip falls back to the central
  // value alone.
  const range = formatRange(hover.min, hover.max, format);

  return createPortal(
    <div
      className="grid-hover-tooltip"
      style={{ left: hover.point.x + 14, top: hover.point.y }}
    >
      {format(hover.value)}
      {range && <span className="grid-hover-range"> {range}</span>}
      {units && <span className="grid-hover-units"> {units}</span>}
    </div>,
    map.getContainer(),
  );
}

// ─── useGeoraster (fetch + parse only, no map layer) ──────────────────────────
// Used for the min/max ensemble rasters, which back the hover tooltip but are
// never drawn on the map themselves.

function useGeoraster(url) {
  const [georaster, setGeoraster] = useState(null);

  useEffect(() => {
    if (!url) { setGeoraster(null); return undefined; }
    let cancelled = false;
    fetch(url)
      .then(r => { if (!r.ok) throw new Error(`HTTP ${r.status} — ${url}`); return r.arrayBuffer(); })
      .then(buf => parseGeoraster(buf))
      .then(gr  => { if (!cancelled) setGeoraster(gr); })
      .catch(err => { if (!cancelled) console.error('[useGeoraster] load error:', err.message); });
    return () => { cancelled = true; };
  }, [url]);

  return georaster;
}

// ─── useJsonMinMax (fetch only, Colombia hover uncertainty) ───────────────────
// Each uncertainty file holds a single { min: [...], max: [...] } pair of flat
// arrays aligned with gridMeta -- one fetch backs both bounds of the tooltip.

function useJsonMinMax(url) {
  const [minMax, setMinMax] = useState(null);

  useEffect(() => {
    if (!url) { setMinMax(null); return undefined; }
    let cancelled = false;
    fetch(url)
      .then(r => { if (!r.ok) throw new Error(`HTTP ${r.status} — ${url}`); return r.json(); })
      .then(data => { if (!cancelled) setMinMax({ min: data.min ?? null, max: data.max ?? null }); })
      .catch(err => { if (!cancelled) console.error('[useJsonMinMax] load error:', err.message); });
    return () => { cancelled = true; };
  }, [url]);

  return minMax;
}

// ─── useJsonGridMax (fetch only, Colombia pinned-sector domain) ───────────────
// Fetches a grid file just for its own raw max value — used to pin the color
// scale to the Total sector's grid even while a different sector is displayed.
function useJsonGridMax(url) {
  const [max, setMax] = useState(null);

  useEffect(() => {
    if (!url) { setMax(null); return undefined; }
    let cancelled = false;
    fetch(url)
      .then(r => { if (!r.ok) throw new Error(`HTTP ${r.status} — ${url}`); return r.json(); })
      .then(data => {
        if (cancelled) return;
        const vals = Array.isArray(data.values) ? data.values : [];
        let m = 0;
        for (const raw of vals) {
          if (raw == null) continue;
          const v = (Number.isFinite(raw) && raw > 0) ? raw : 0;
          if (v > m) m = v;
        }
        setMax(m > 0 ? m : null);
      })
      .catch(err => { if (!cancelled) console.error('[useJsonGridMax] load error:', err.message); });
    return () => { cancelled = true; };
  }, [url]);

  return max;
}

// ─── JsonGridHoverLayer ───────────────────────────────────────────────────────
// Same portal tooltip as GridHoverLayer but uses the flat JSON values array
// instead of a parsed georaster (the polygon layer is non-interactive).

// NOTE: unlike CountryGridLayer's tooltip (ch4-global, whose cells are Tg/yr
// totals and so track the units selector), this one is deliberately left
// unconverted. Its callers pass display.legendUnits, which for Colombia is a
// flux density — kg km⁻² h⁻¹, not a mass — and for an uploaded grid is
// whatever string the file declared. Neither is something the mass-unit
// selector can rescale, so the raw value and its own label are shown as-is.
function JsonGridHoverLayer({
  gridMeta, values, minValues, maxValues, units,
}) {
  const map = useMap();
  const [hover, setHover] = useState(null);

  useMapEvents({
    mousemove(e) {
      if (!gridMeta || !values) { setHover(null); return; }
      const val = getValueAtLatLngFromGrid(gridMeta, values, e.latlng.lat, e.latlng.lng);
      if (val == null) { setHover(null); return; }
      const min = minValues ? getValueAtLatLngFromGrid(gridMeta, minValues, e.latlng.lat, e.latlng.lng, { allowZero: true }) : null;
      const max = maxValues ? getValueAtLatLngFromGrid(gridMeta, maxValues, e.latlng.lat, e.latlng.lng, { allowZero: true }) : null;
      setHover({ point: e.containerPoint, value: val, min, max });
    },
    mouseout()  { setHover(null); },
    dragstart() { setHover(null); },
  });

  if (!hover) return null;

  // Ensemble min/max only exist for sectors/years with uncertainty coverage --
  // when either is unavailable the tooltip falls back to the central value alone.
  const range = formatRange(hover.min, hover.max, FLUX_FORMAT);

  return createPortal(
    <div
      className="grid-hover-tooltip"
      style={{ left: hover.point.x + 14, top: hover.point.y }}
    >
      {hover.value.toFixed(3)}
      {range && <span className="grid-hover-range"> {range}</span>}
      {units && <span className="grid-hover-units"> {units}</span>}
    </div>,
    map.getContainer(),
  );
}

// ─── RasterLayer (TIF / CONUS) ────────────────────────────────────────────────

function RasterLayer({
  tifUrl, domainMin, domainMax, colorStops, opacity, onGeoRasterReady, onRawMaxReady,
}) {
  const map = useMap();
  const [georaster, setGeoraster] = useState(null);
  const layerRef = useRef(null);
  const displayRef = useRef({ domainMin, domainMax, colorStops, opacity });
  displayRef.current = { domainMin, domainMax, colorStops, opacity };

  useEffect(() => {
    let cancelled = false;
    fetch(tifUrl)
      .then(r => { if (!r.ok) throw new Error(`HTTP ${r.status} — ${tifUrl}`); return r.arrayBuffer(); })
      .then(buf  => parseGeoraster(buf))
      .then(gr   => {
        if (cancelled) return;
        setGeoraster(gr);
        onGeoRasterReady?.(gr);
        onRawMaxReady?.(rasterMax(gr));
      })
      .catch(err => { if (!cancelled) console.error('[RasterLayer] load error:', err.message); });
    return () => { cancelled = true; onGeoRasterReady?.(null); onRawMaxReady?.(null); };
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tifUrl]);

  useEffect(() => {
    if (!georaster) return undefined;
    const { domainMin: dMin, domainMax: dMax, colorStops: cs, opacity: op } = displayRef.current;

    const PANE = 'rasterPane';
    try {
      if (!map.getPane(PANE)) {
        map.createPane(PANE);
        const p = map.getPane(PANE);
        if (p?.style) { p.style.zIndex = 650; p.style.pointerEvents = 'none'; }
      }
    } catch (_) {}

    if (layerRef.current) {
      try { map.removeLayer(layerRef.current); } catch (_) {
        try { layerRef.current.remove(); } catch (__) {}
      }
      layerRef.current = null;
    }

    try {
      map.eachLayer((l) => {
        if (!l || l === layerRef.current) return;
        if ((!!l.__isGeoRaster || !!(l.options?.pixelValuesToColorFn) || l.options?.pane === PANE)
            && !(l.options?.url || l._url)) {
          try { map.removeLayer(l); } catch (_) {}
        }
      });
    } catch (_) {}

    const layer = new GeoRasterLayer({
      georaster,
      opacity:              op,
      pixelValuesToColorFn: buildPixelColorFn(dMin, dMax, cs),
      resolution:           256,
      pane:                 PANE,
      caching:              false,
    });
    try { layer.__isGeoRaster = true; } catch (_) {}
    layer.addTo(map);
    layerRef.current = layer;

    return () => {
      try { if (map && layer) map.removeLayer(layer); } catch (_) {
        try { layer?.remove(); } catch (__) {}
      }
      try {
        const pane = map.getPane?.('rasterPane');
        if (pane) while (pane.firstChild) pane.removeChild(pane.firstChild);
      } catch (_) {}
      try {
        map.eachLayer((l) => {
          if (!l) return;
          if ((!!l.__isGeoRaster || l.options?.pane === PANE || !!(l.options?.pixelValuesToColorFn))
              && !(l.options?.url || l._url)) {
            try { map.removeLayer(l); } catch (_) {}
          }
        });
      } catch (_) {}
      if (layerRef.current === layer) layerRef.current = null;
    };
  }, [georaster, map]);

  useEffect(() => {
    if (!layerRef.current) return;
    layerRef.current.options.pixelValuesToColorFn = buildPixelColorFn(domainMin, domainMax, colorStops);
    layerRef.current.redraw();
  }, [domainMin, domainMax, colorStops]);

  useEffect(() => {
    if (!layerRef.current) return;
    layerRef.current.setOpacity(opacity);
  }, [opacity]);

  return null;
}

// ─── JsonGridLayer (Colombia) ─────────────────────────────────────────────────

function JsonGridLayer({ gridMeta, filePath, domainMax, colorStops, opacity, onRawMaxReady, onValuesReady }) {
  const map = useMap();
  const layerRef = useRef(null);
  const styleRef = useRef({ domainMax, colorStops, opacity });
  styleRef.current = { domainMax, colorStops, opacity };

  // Effect 1: fetch grid JSON and rebuild the polygon layer
  useEffect(() => {
    if (!filePath || !gridMeta?.lats?.length || !gridMeta?.lons?.length) {
      onRawMaxReady?.(null);
      return undefined;
    }

    let cancelled = false;

    fetch(filePath)
      .then(r => {
        if (!r.ok) throw new Error(`HTTP ${r.status} — ${filePath}`);
        return r.json();
      })
      .then(data => {
        if (cancelled) return;

        const rawVals = Array.isArray(data.values) ? data.values : [];
        const { lats, lons } = gridMeta;
        const nlat = lats.length;
        const nlon = lons.length;
        const dlat = nlat > 1 ? Math.abs(Number(lats[1]) - Number(lats[0])) : 0.25;
        const dlon = nlon > 1 ? Math.abs(Number(lons[1]) - Number(lons[0])) : 0.25;

        const features = [];
        let rawMax = 0;

        for (let i = 0; i < nlat; i++) {
          for (let j = 0; j < nlon; j++) {
            const raw = rawVals[i * nlon + j];

            // null / undefined means this cell is absent from the dataset — skip it
            if (raw == null) continue;

            // NaN / Infinity → treat as zero so the cell renders with the first
            // colour stop rather than leaving a transparent gap in the grid
            const v = (Number.isFinite(raw) && raw > 0) ? raw : 0;
            if (v > rawMax) rawMax = v;

            const lat = Number(lats[i]);
            const lon = Number(lons[j]);
            features.push({
              type: 'Feature',
              properties: { value: v },
              geometry: {
                type: 'Polygon',
                coordinates: [[
                  [lon - dlon / 2, lat - dlat / 2],
                  [lon + dlon / 2, lat - dlat / 2],
                  [lon + dlon / 2, lat + dlat / 2],
                  [lon - dlon / 2, lat + dlat / 2],
                  [lon - dlon / 2, lat - dlat / 2],
                ]],
              },
            });
          }
        }

        if (cancelled) return;

        if (layerRef.current) {
          try { map.removeLayer(layerRef.current); } catch (_) {}
          layerRef.current = null;
        }

        if (!features.length) { onRawMaxReady?.(null); return; }

        try {
          if (!map.getPane('jsonGridPane')) {
            map.createPane('jsonGridPane');
            const p = map.getPane('jsonGridPane');
            if (p) { p.style.zIndex = '645'; p.style.pointerEvents = 'none'; }
          }
        } catch (_) {}

        const layer = L.geoJSON(
          { type: 'FeatureCollection', features },
          {
            pane:        'jsonGridPane',
            interactive: false,
            style: (feature) => {
              const { domainMax: dm, colorStops: cs, opacity: op } = styleRef.current;
              const t = Math.max(0, Math.min(1, feature.properties.value / (dm || 1)));
              return { color: 'transparent', weight: 0, fillColor: stopsToColor(t, cs), fillOpacity: op };
            },
          },
        );

        layer.addTo(map);
        layerRef.current = layer;
        onRawMaxReady?.(rawMax > 0 ? rawMax : null);
        onValuesReady?.(rawVals);
      })
      .catch(err => {
        if (!cancelled) console.error('[JsonGridLayer]', err.message);
      });

    return () => {
      cancelled = true;
      if (layerRef.current) {
        try { map.removeLayer(layerRef.current); } catch (_) {}
        layerRef.current = null;
      }
      onRawMaxReady?.(null);
      onValuesReady?.(null);    
    };
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [filePath, gridMeta, map]);

  // Effect 2: restyle in-place when domain or opacity changes (no rebuild)
  useEffect(() => {
    if (!layerRef.current) return;
    layerRef.current.setStyle((feature) => {
      const t = Math.max(0, Math.min(1, feature.properties.value / (domainMax || 1)));
      return { color: 'transparent', weight: 0, fillColor: stopsToColor(t, colorStops), fillOpacity: opacity };
    });
  }, [domainMax, colorStops, opacity]);

  return null;
}

// ─── CountryGridLayer (ch4-global masked per-country grid) ───────────────────
// Each country/year is one gzipped `ch4-global-country-grid/1` file: a sorted
// list of native-grid cell ids plus columnar post/prior/min/max values per
// sector (format in public/data/ch4_global/README.md). countryGridToGeoJSON
// expands it into a FeatureCollection of cell rectangles, which the rest of
// this layer draws as given. Rendered on a canvas renderer (features can
// number in the thousands for large countries).
//
// The pane is pointer-events:none (see below) so clicks fall through to the
// country-selection layer underneath — otherwise this canvas, which always
// spans the full map viewport regardless of the country's actual footprint,
// would swallow every click and block selecting a different country. That
// same setting means per-feature Leaflet tooltips never fire, so hover values
// are looked up here directly (bounding-box scan, same idea as
// getValueAtLatLngFromGrid) and rendered as a portal tooltip instead.

// Fetches and parses a gzipped JSON file. A static host serving the .gz as
// opaque bytes (no Content-Encoding header) hands us the raw gzip stream, so
// we decompress it ourselves. Vite's dev server instead declares
// Content-Encoding: gzip and the browser already transparently decodes it
// before we ever see the body — decompressing again there would choke on
// plain JSON text.
function fetchGzipJson(url) {
  return fetch(url)
    .then(r => {
      if (!r.ok) throw new Error(`HTTP ${r.status} — ${url}`);
      const alreadyDecoded = r.headers.get('content-encoding') === 'gzip';
      return alreadyDecoded
        ? r.text()
        : new Response(r.body.pipeThrough(new DecompressionStream('gzip'))).text();
    })
    .then(text => JSON.parse(text));
}

// Cell id = row * nlon + col; the rectangle is the cell centre +/- half a
// cell, latitude clipped to +/-90 — exactly the polygons the files were
// repacked from. Properties use the names the rest of this layer reads:
//   emissions_<sector>_<post|prior>  central values
//   min_<sector> / max_<sector>      absolute ensemble bounds of the posterior
// A sector missing from a block is zero in every cell, so it's simply left
// unset — readEmissions and cellBound both read unset as 0. A null bound is
// kept as null: the ensemble has no range for that cell.
function countryGridToGeoJSON(data) {
  const { nlon, lat_res: dlat, lon_res: dlon, lat_origin: lat0, lon_origin: lon0 } = data.grid;
  const columns = [
    ...Object.entries(data.post  ?? {}).map(([k, vals]) => [`emissions_${k}_post`,  vals]),
    ...Object.entries(data.prior ?? {}).map(([k, vals]) => [`emissions_${k}_prior`, vals]),
    ...Object.entries(data.min   ?? {}).map(([k, vals]) => [`min_${k}`, vals]),
    ...Object.entries(data.max   ?? {}).map(([k, vals]) => [`max_${k}`, vals]),
  ];

  const features = data.cells.map((id, i) => {
    const lat = lat0 + Math.floor(id / nlon) * dlat;
    const lon = lon0 + (id % nlon) * dlon;
    const n = Math.min(90,  lat + dlat / 2);
    const s = Math.max(-90, lat - dlat / 2);
    const w = lon - dlon / 2;
    const e = lon + dlon / 2;

    const properties = {};
    for (const [key, vals] of columns) properties[key] = vals[i];

    return {
      type: 'Feature',
      properties,
      geometry: { type: 'Polygon', coordinates: [[[w, n], [w, s], [e, s], [e, n], [w, n]]] },
    };
  });

  return { type: 'FeatureCollection', features };
}

function cellBBox(geometry) {
  if (!geometry) return null;
  let minLat = Infinity, maxLat = -Infinity, minLon = Infinity, maxLon = -Infinity;
  const walk = (coords) => {
    if (typeof coords[0] === 'number') {
      const [lon, lat] = coords;
      if (lon < minLon) minLon = lon;
      if (lon > maxLon) maxLon = lon;
      if (lat < minLat) minLat = lat;
      if (lat > maxLat) maxLat = lat;
      return;
    }
    coords.forEach(walk);
  };
  walk(geometry.coordinates);
  return Number.isFinite(minLat) ? { minLat, maxLat, minLon, maxLon } : null;
}

// Sector dropdown value -> the cell property key(s) holding that sector's
// estimate; multiple keys are summed. `cellVariables` is the dataset's
// countryGrid.cellVariables (see ch4/global.js).
function emissionsPropertyKeys(cellVariables, sector, satellite) {
  const suffix = satellite === 'prior' ? 'prior' : 'post';
  const keys   = cellVariables[sector] ?? [sector];
  return keys.map(k => `emissions_${k}_${suffix}`);
}

// Cells omit zero-valued sector keys entirely (most cells are dominated by
// 1-2 sectors), so a missing key is a real, meaningful zero — not missing data.
function readEmissions(properties, propertyKeys) {
  let total = 0;
  for (const key of propertyKeys) total += properties?.[key] ?? 0;
  return total;
}

// Sums one ensemble bound ('min' or 'max') over a sector's native keys for a
// single cell. Aggregates sum their components' bounds — a worst-case
// approximation (every component erring the same way at once), not a
// statistical propagation, but fine for a hover tooltip. Any null component
// means no range for the whole cell.
function cellBound(properties, nativeKeys, bound) {
  let total = 0;
  for (const k of nativeKeys) {
    const v = properties?.[`${bound}_${k}`];
    if (v === null) return null;
    total += v ?? 0;
  }
  return total;
}

function domainMaxFor(features, propertyKeys) {
  let max = 0;
  for (const f of features) {
    const v = readEmissions(f.properties, propertyKeys);
    if (v > max) max = v;
  }
  return max;
}

// What the cell styling needs for the current controls. Shared by the initial
// load and later control changes so the two can't drift apart. `priorKeys` is
// always the selected sector's bottom-up, the ratio view's denominator; in
// that view `propertyKeys` is the IMI estimate (emissionsPropertyKeys reads
// anything but 'prior' as posterior), so the emissions domain reported to the
// legend stays meaningful when switching back.
function countryGridStyleState(features, cellVariables, { sector, satellite, colorScaleMax }, pinnedSector) {
  // Pooled over posterior and prior (see domainSatellites) so the colorbar
  // doesn't shift when switching Data Source.
  const rawDomainMax = Math.max(...domainSatellites(satellite).map(s => domainMaxFor(
    features, emissionsPropertyKeys(cellVariables, pinnedSector ?? sector, s),
  )));
  return {
    propertyKeys: emissionsPropertyKeys(cellVariables, sector, satellite),
    priorKeys:    emissionsPropertyKeys(cellVariables, sector, 'prior'),
    rawDomainMax,
    domainMax:    (rawDomainMax || 1) * (colorScaleMax ?? 1.0),
  };
}

// Grid cells and countries share one ratio color rule; only the masking
// threshold differs.
function ratioFill(post, prior, threshold, ratioScale) {
  const r = ratioOrNull(post, prior, threshold);
  return r == null ? ratioScale.maskColor : stopsToColor(ratioToT(r, ratioScale), ratioScale.stops);
}

// `ratioScale` is the dataset's display.ratioScale while the 'ratio' Data
// Source is selected, null otherwise — its presence is what switches this
// layer into the ratio view.
function CountryGridLayer({
  filePath, colorStops, opacity, pinnedSector, ratioScale, onDomainReady, onLoadingChange,
}) {
  const map = useMap();
  const {
    controls, fitToSelection, urlView, selectedState, activeDataset,
  } = useDatasetContext();
  const { viewOverrides, countryGrid: { cellVariables } } = activeDataset;
  const { convert, label: units } = useDisplayUnit();
  const layerRef = useRef(null);
  const rendererRef = useRef(null);
  // Placeholder until the fetch below resolves and overwrites it. Derived
  // rather than hardcoded so it can't drift from the sector definitions.
  const styleRef = useRef({
    colorStops, opacity, ratioScale, domainMax: 1,
    propertyKeys: emissionsPropertyKeys(cellVariables, 'TotalAnth', 'posterior'),
    priorKeys:    emissionsPropertyKeys(cellVariables, 'TotalAnth', 'prior'),
  });
  styleRef.current.colorStops = colorStops;
  styleRef.current.opacity = opacity;
  styleRef.current.ratioScale = ratioScale;
  const cellsRef = useRef([]);
  const featuresRef = useRef([]);
  const [hover, setHover] = useState(null);

  const styleFeature = useCallback((feature) => {
    const {
      colorStops: cs, opacity: op, domainMax: dm, propertyKeys, priorKeys, ratioScale: rs,
    } = styleRef.current;
    const v = readEmissions(feature.properties, propertyKeys);
    if (rs) {
      const prior = readEmissions(feature.properties, priorKeys);
      const fillColor = ratioFill(v, prior, rs.cellPriorThreshold, rs);
      return { color: 'transparent', weight: 0, fillColor, fillOpacity: op };
    }
    const t = dm > 0 ? Math.max(0, Math.min(1, v / dm)) : 0;
    return { color: 'transparent', weight: 0, fillColor: stopsToColor(t, cs), fillOpacity: op };
  }, []);

  useEffect(() => {
    if (!filePath) { onDomainReady?.(null); return undefined; }
    let cancelled = false;
    onLoadingChange?.(true);

    fetchGzipJson(filePath)
      .then(file => {
        if (cancelled) return;

        const data     = countryGridToGeoJSON(file);
        const features = data.features;
        featuresRef.current = features;

        const { rawDomainMax, ...style } = countryGridStyleState(features, cellVariables, controls, pinnedSector);
        Object.assign(styleRef.current, style);

        cellsRef.current = features
          .map(f => {
            const box = cellBBox(f.geometry);
            return box && { ...box, properties: f.properties };
          })
          .filter(Boolean);

        if (layerRef.current) {
          try { map.removeLayer(layerRef.current); } catch (_) {}
          layerRef.current = null;
        }

        try {
          if (!map.getPane('countryGridPane')) {
            map.createPane('countryGridPane');
            const p = map.getPane('countryGridPane');
            if (p) { p.style.zIndex = '648'; p.style.pointerEvents = 'none'; }
          }
        } catch (_) {}

        const renderer = L.canvas({ pane: 'countryGridPane' });
        rendererRef.current = renderer;

        const layer = L.geoJSON(data, {
          pane:     'countryGridPane',
          renderer,
          style:    styleFeature,
        });

        try {
          // Measured off the raw GeoJSON rather than layer.getBounds() so the
          // grid's own antimeridian handling matches the country polygon's,
          // and so the same per-country overrides apply — a country framed by
          // hand shouldn't be re-framed by its grid a moment later. Under
          // ?fit=1 FitToSelection has already placed the view; this repeats it
          // without animation, or the screenshot catches the map mid-flight.
          applyRegionView(map, {
            bounds:   boundsOf(data),
            override: viewOverrides?.[selectedState],
            urlView:  fitToSelection ? urlView : null,
            maxZoom:  fitToSelection ? FIT_MAX_ZOOM : null,
            animate:  !fitToSelection,
            duration: 0.5,
          });
        } catch (_) {}

        layer.addTo(map);
        layerRef.current = layer;
        onDomainReady?.(rawDomainMax > 0 ? { min: 0, max: rawDomainMax } : null);
        onLoadingChange?.(false);
      })
      .catch(err => {
        if (!cancelled) console.error('[CountryGridLayer]', err.message);
        onDomainReady?.(null);
        onLoadingChange?.(false);
      });

    return () => {
      cancelled = true;
      if (layerRef.current) {
        try { map.removeLayer(layerRef.current); } catch (_) {}
        layerRef.current = null;
      }
      // The canvas renderer is a separate Leaflet layer of its own — removing
      // the geoJSON layer above does not detach its <canvas> from the map, so
      // without this it's left behind covering the pane and swallowing clicks.
      if (rendererRef.current) {
        try { map.removeLayer(rendererRef.current); } catch (_) {}
        rendererRef.current = null;
      }
      cellsRef.current = [];
      featuresRef.current = [];
      setHover(null);
      onDomainReady?.(null);
      onLoadingChange?.(false);
    };
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [filePath, map]);

  useEffect(() => {
    if (layerRef.current) layerRef.current.setStyle(styleFeature);
  }, [colorStops, opacity, styleFeature]);

  // Sector/estimate are all bundled in the one file already fetched above —
  // switching them just re-derives the color domain and restyles in place,
  // no refetch.
  useEffect(() => {
    if (!layerRef.current || !featuresRef.current.length) return;
    const { rawDomainMax, ...style } = countryGridStyleState(featuresRef.current, cellVariables, controls, pinnedSector);
    Object.assign(styleRef.current, style);
    layerRef.current.setStyle(styleFeature);
    onDomainReady?.(rawDomainMax > 0 ? { min: 0, max: rawDomainMax } : null);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [controls.sector, controls.satellite, controls.colorScaleMax, pinnedSector, styleFeature]);

  useMapEvents({
    mousemove(e) {
      const { lat, lng } = e.latlng;
      const hit = cellsRef.current.find(
        c => lat >= c.minLat && lat <= c.maxLat && lng >= c.minLon && lng <= c.maxLon,
      );
      if (!hit) { setHover(null); return; }

      const propertyKeys = emissionsPropertyKeys(cellVariables, controls.sector, controls.satellite);
      const value = readEmissions(hit.properties, propertyKeys);

      // Ensemble uncertainty only exists for the posterior estimate, and is
      // carried on the cell itself. In the ratio view it's shown against the
      // IMI value rather than the ratio: the ensemble's spread is the
      // posterior's, and dividing it by the prior would misstate it if
      // members' priors differ.
      let min = null, max = null;
      if (controls.satellite !== 'prior') {
        const nativeKeys = cellVariables[controls.sector] ?? [controls.sector];
        min = cellBound(hit.properties, nativeKeys, 'min');
        max = cellBound(hit.properties, nativeKeys, 'max');
      }

      const prior = ratioScale
        ? readEmissions(hit.properties, emissionsPropertyKeys(cellVariables, controls.sector, 'prior'))
        : null;

      setHover({ point: e.containerPoint, value, min, max, prior });
    },
    mouseout()  { setHover(null); },
    dragstart() { setHover(null); },
  });

  if (!hover) return null;

  const value = convert(hover.value);
  const range = formatRange(convert(hover.min), convert(hover.max));

  if (ratioScale) {
    const ratio = ratioOrNull(hover.value, hover.prior, ratioScale.cellPriorThreshold);
    return createPortal(
      <div
        className="grid-hover-tooltip"
        style={{ left: hover.point.x + 14, top: hover.point.y }}
      >
        {ratio != null
          ? <>{formatRatio(ratio)}<span className="grid-hover-units"> × bottom-up</span></>
          : <span className="grid-hover-units">
              Bottom-up ≤ {formatThreshold(convert(ratioScale.cellPriorThreshold))} {units}: no ratio
            </span>}
        <span className="grid-hover-detail">
          IMI {formatMassValue(value)}
          {range && <> {range}</>}
          {' · '}Bottom-up {formatMassValue(convert(hover.prior))}
          {units && <> {units}</>}
        </span>
      </div>,
      map.getContainer(),
    );
  }

  return createPortal(
    <div
      className="grid-hover-tooltip"
      style={{ left: hover.point.x + 14, top: hover.point.y }}
    >
      {formatMassValue(value)}
      {range && <span className="grid-hover-range"> {range}</span>}
      {units && <span className="grid-hover-units"> {units}</span>}
    </div>,
    map.getContainer(),
  );
}

// ─── ChoroplethLayer ──────────────────────────────────────────────────────────

// Strictly numeric read for the ratio view: parseNumber(null) is 0, which
// would turn a missing country value into a real zero.
const finiteOrNull = v => (typeof v === 'number' && Number.isFinite(v) ? v : null);

// `ratioScale` (non-null only in the 'ratio' Data Source) switches the fill
// to IMI ÷ bottom-up. `colKey` is then the posterior column, and the bottom-up
// one is the same sector's `_prior`; dataLoader puts both suffixes on every
// row for exactly this kind of switch.
function ChoroplethLayer({
  geojson, stateDataMap, colKey, domain, colorStops, opacity, suppressTooltipFor, onStateClick,
  sectorRanges, sector, satellite, ratioScale,
}) {
  // Tooltip numbers follow the dashboard-wide units selector, same as the 2x2
  // totals and the grid-cell tooltip. Note that react-leaflet only runs
  // onEachFeature at layer construction, so already-bound tooltips can't be
  // rewritten in place — the caller's `key` includes the unit label for that
  // reason, remounting the layer when units change.
  const { convert, label: units } = useDisplayUnit();

  // onEachFeature only runs once, at layer construction, so a plain closure
  // over `opacity` would go stale after the slider moves — the mouseout
  // handler reads this ref instead to always reset to the current value.
  const opacityRef = useRef(opacity);
  opacityRef.current = opacity;

  // Same staleness issue for the country whose grid overlay is currently
  // rendered on top (ch4-global) — its own tooltip would otherwise clutter
  // the same spot as the grid's per-cell hover tooltip.
  const suppressRef = useRef(suppressTooltipFor);
  suppressRef.current = suppressTooltipFor;

  const styleFn = useCallback(
    (feature) => {
      const name = getFeatureName(feature);
      const row  = stateDataMap?.[name];
      const noData = { fillColor: '#e2e8f0', fillOpacity: 0.5, color: '#cbd5e1', weight: 0.6 };

      if (ratioScale) {
        const post = finiteOrNull(row?.[colKey]);
        if (post == null) return noData;
        const fillColor = ratioFill(
          post, finiteOrNull(row[`${sector}_prior`]), ratioScale.countryPriorThreshold, ratioScale,
        );
        return { fillColor, fillOpacity: opacity, color: '#ffffff', weight: 0.6 };
      }

      const val  = row ? parseNumber(row[colKey]) : null;
      if (val == null || !Number.isFinite(val)) return noData;
      const t = (val - domain.min) / ((domain.max - domain.min) || 1);
      return { fillColor: stopsToColor(t, colorStops), fillOpacity: opacity, color: '#ffffff', weight: 0.6 };
    },
    [stateDataMap, colKey, domain, colorStops, opacity, ratioScale, sector],
  );

  const onEachFeature = useCallback(
    (feature, layer) => {
      const name = getFeatureName(feature);
      const row  = stateDataMap?.[name];
      const val  = convert(row ? parseNumber(row[colKey]) : null);

      // Uncertainty, where the dataset supplies it, comes from the same
      // country/sector ranges the Sector Breakdown chart plots — and is
      // posterior-only. Those are +/- delta magnitudes rather than absolute
      // bounds, so boundsFromDeltas turns them into the (min, max) pair every
      // other tooltip displays.
      const entry = hasUncertainty(satellite)
        ? sectorRanges?.byCountry?.[name]?.[sector]
        : null;
      const bounds = boundsFromDeltas(entry?.post, entry?.minDelta, entry?.maxDelta);
      const range  = bounds ? formatRange(convert(bounds[0]), convert(bounds[1])) : null;
      const unitsHtml = units ? ` <span class="choropleth-tooltip-units">${units}</span>` : '';
      const rangeHtml = range ? ` <span class="choropleth-tooltip-range">${range}</span>` : '';

      // Ratio view: the ratio on top, the two values it divides underneath
      // (the ensemble range stays with the IMI value — see CountryGridLayer).
      let body;
      if (ratioScale) {
        const prior = finiteOrNull(row?.[`${sector}_prior`]);
        const ratio = ratioOrNull(finiteOrNull(row?.[colKey]), prior, ratioScale.countryPriorThreshold);
        const head  = ratio != null
          ? `${formatRatio(ratio)} <span class="choropleth-tooltip-units">× bottom-up</span>`
          : `<span class="choropleth-tooltip-units">Bottom-up ≤ `
            + `${formatThreshold(convert(ratioScale.countryPriorThreshold))} ${units}: no ratio</span>`;
        body = `${head}<br /><span class="choropleth-tooltip-range">IMI ${formatMassValue(val)}`
          + `${range ? ` ${range}` : ''} · Bottom-up ${formatMassValue(convert(prior))}</span>${unitsHtml}`;
      } else {
        body = `${formatMassValue(val)}${rangeHtml}${unitsHtml}`;
      }

      layer.bindTooltip(`<strong>${name}</strong><br />${body}`, { sticky: true });
      layer.on('tooltipopen', () => {
        if (name === suppressRef.current) layer.closeTooltip();
      });
      layer.on({
        click(e)     { e.originalEvent?.stopPropagation?.(); onStateClick(name); },
        mouseover(e) { e.target.setStyle({ weight: 2.5, color: '#0f172a', fillOpacity: opacityRef.current }); e.target.bringToFront(); },
        mouseout(e)  { e.target.setStyle({ weight: 0.6, color: '#ffffff', fillOpacity: opacityRef.current }); },
      });
    },
    [onStateClick, stateDataMap, colKey, convert, units, sectorRanges, sector, satellite, ratioScale],
  );

  if (!geojson) return null;
  return <GeoJSON data={geojson} style={styleFn} onEachFeature={onEachFeature} />;
}

// ─── StateBorderLayer ─────────────────────────────────────────────────────────

function StateBorderLayer({ geojson, selectedState, onStateClick }) {
  const styleFn = useCallback(
    (feature) => {
      const name = getFeatureName(feature);
      return {
        fillColor:   'transparent',
        fillOpacity: 0,
        color:       name === selectedState ? '#0f172a' : 'rgba(15,23,42,0.25)',
        weight:      name === selectedState ? 2 : 0.5,
      };
    },
    [selectedState],
  );

  const onEachFeature = useCallback(
    (feature, layer) => {
      const name = getFeatureName(feature);
      layer.on({
        click(e) { e.originalEvent?.stopPropagation?.(); onStateClick(name); },
      });
    },
    [onStateClick],
  );

  if (!geojson) return null;
  return (
    <GeoJSON
      data={geojson}
      style={styleFn}
      onEachFeature={onEachFeature}
    />
  );
}

// ─── MapView (exported) ───────────────────────────────────────────────────────

export function MapView() {
  const {
    activeDataset,
    controls,
    selectedState,
    setSelectedState,
    jsonGridDomain,
    setJsonGridDomain,
    pinnedGridMax,
    setPinnedGridMax,
    uploadedData,
    fitToSelection,
    urlView,
    hydrateCountry,
  } = useDatasetContext();

  const { data: baseData, loading, error } = useEmissionData();

  // Only needed for ChoroplethLayer's remount key — that layer's tooltips are
  // bound once at construction and can't be rewritten when units change.
  const { label: displayUnitLabel } = useDisplayUnit();

  const { mapConfig, display, dataRoot } = activeDataset;
  const colorStops = display.colorScale?.stops ?? [];
  // Non-null only while the 'ratio' Data Source is selected (ch4-global).
  const ratioScale = isRatioMode(controls.satellite) ? display.ratioScale ?? null : null;
  // ch4-permian-weekly has no choropleth alternative (no per-state CSV data)
  // and thus no viewMode control — its "grid" is always on, like ch4-global's
  // country-mask overlay.
  const isGridMode = controls.viewMode === 'grid' || activeDataset.gridType === 'period';

  const [activeGeoRaster, setActiveGeoRaster] = useState(null);
  const [activeJsonGridValues, setActiveJsonGridValues] = useState(null);
  const [countryGridLoading, setCountryGridLoading] = useState(false);

  // ── Active uploaded sector (upload dataset only) ──────────────────────────
  const activeUploadSector = activeDataset.gridType === 'upload'
    ? uploadedData?.sectors?.[controls.sector] ?? null
    : null;

  // Clear the JSON grid domain when any grid-affecting control changes, so
  // the legend blanks out rather than showing a stale domain while the newly
  // selected sector's file loads. ch4-global's CountryGridLayer is excluded —
  // it recomputes its domain synchronously from data already in memory (no
  // refetch on sector change) and reports it via its own effect; since that
  // effect lives on a descendant component, it can run before this one in
  // the same commit, and this clear would then stomp the value it just set.
  useEffect(() => {
    if (activeDataset.gridType === 'country-mask') return;
    setJsonGridDomain(null);
  }, [activeDataset.id, activeDataset.gridType, controls.sector, controls.year, setJsonGridDomain]);

  // ── ?country= hydration ───────────────────────────────────────────────────
  // selectedState holds the GeoJSON's own feature name, so the URL's spelling
  // can only be normalised once those features are in hand. hydrateCountry
  // applies at most once per page load; a load failure still releases the
  // readiness gate rather than leaving it stuck.
  useEffect(() => {
    const features = baseData?.statesGeoJSON?.features;
    if (!features) {
      if (error) hydrateCountry([], null);
      return;
    }
    hydrateCountry(features.map(getFeatureName), activeDataset.nameAliases);
  }, [baseData, error, activeDataset.nameAliases, hydrateCountry]);

  const isPeriodGrid = activeDataset.gridType === 'period';

  // ── TIF files (CONUS / permian-weekly grid mode) ──────────────────────────
  // minTif/maxTif are the posterior ensemble bounds behind the hover range.
  // Only populated for posterior years in manifest.json -- absent for
  // "_prior" (GHGI has no ensemble) and for period-keyed manifests (permian
  // weekly has no ensemble rasters), so these resolve to null there.
  const manifest = baseData?.manifest;
  const tifFiles = useMemo(() => {
    if (!manifest || !isGridMode) return null;
    const entry = isPeriodGrid
      ? getPeriodManifestEntry(manifest, controls.satellite, controls.sector, controls.period)
      : getManifestEntry(manifest, controls.sector, controls.year, controls.satellite);
    const resolve = path => (path ? resolveTifUrl(dataRoot ?? '', path) : null);
    return {
      tif:    resolve(entry?.tif),
      minTif: isPeriodGrid ? null : resolve(entry?.minTif),
      maxTif: isPeriodGrid ? null : resolve(entry?.maxTif),
    };
  }, [
    manifest, isGridMode, isPeriodGrid, controls.sector,
    controls.year, controls.satellite, controls.period, dataRoot,
  ]);

  const minGeoraster = useGeoraster(tifFiles?.minTif ?? null);
  const maxGeoraster = useGeoraster(tifFiles?.maxTif ?? null);

  // ── JSON grid files (Colombia grid mode) ──────────────────────────────────
  // `uncertainty` backs the posterior hover range. `pinned` is fetched
  // independently of controls.sector so the color scale can stay pinned to
  // the Total sector's own max instead of rescaling per sector.
  const jsonFiles = useMemo(() => {
    if (!isGridMode || activeDataset.gridType !== 'json') return null;
    const filesForYear     = baseData?.gridFiles?.[controls.year];
    const pinnedGridSector = display.colorScale?.pinnedGridSector;
    return {
      grid:        filesForYear?.[controls.sector] ?? null,
      uncertainty: baseData?.gridUncertaintyFiles?.[controls.year]?.[controls.sector] ?? null,
      pinned:      pinnedGridSector ? filesForYear?.[pinnedGridSector] ?? null : null,
    };
  }, [isGridMode, activeDataset.gridType, baseData, controls.year, controls.sector, display.colorScale]);

  const jsonMinMax = useJsonMinMax(jsonFiles?.uncertainty ?? null);

  const fetchedPinnedGridMax = useJsonGridMax(jsonFiles?.pinned ?? null);
  useEffect(() => {
    setPinnedGridMax(fetchedPinnedGridMax);
  }, [fetchedPinnedGridMax, setPinnedGridMax]);

  // ── Per-country masked grid file path (ch4-global) ────────────────────────
  const countryGridFilePath = useMemo(() => {
    if (activeDataset.gridType !== 'country-mask' || !selectedState) return null;
    return activeDataset.countryGrid.cellsUrl(controls.year, selectedState);
  }, [activeDataset.gridType, activeDataset.countryGrid, controls.year, selectedState]);

  // ── Active grid layer (grid mode) ─────────────────────────────────────────
  // The TIF and JSON renderers are shared between the built-in datasets and
  // an upload, so everything that differs between them — the file, its cell
  // metadata, ensemble bounds, units — is resolved once here and the JSX
  // below just has one branch per kind. ch4-global's per-country grid isn't
  // one of these: it overlays the choropleth rather than replacing it.
  //
  // `reportsRawMax` marks layers whose color domain comes from their own data
  // (Colombia until its pinned max loads, and uploads) rather than from a
  // manifest's precomputed max — they feed jsonGridDomain, which the Legend
  // also reads, so the manifest-backed TIFs must leave it alone.
  const gridLayer = useMemo(() => {
    if (!isGridMode) return null;
    const units = display.legendUnits ?? display.units;

    if (activeDataset.gridType === 'upload') {
      if (!activeUploadSector) return null;
      return {
        kind:          uploadedData.kind,
        url:           activeUploadSector.url,
        gridMeta:      activeUploadSector.gridMeta,
        units:         uploadedData.meta?.units || units,
        reportsRawMax: true,
      };
    }
    if (activeDataset.gridType === 'json') {
      if (!jsonFiles?.grid) return null;
      return {
        kind:          'json',
        url:           jsonFiles.grid,
        gridMeta:      baseData.gridMeta,
        min:           jsonMinMax?.min,
        max:           jsonMinMax?.max,
        units,
        reportsRawMax: true,
      };
    }
    if (!tifFiles?.tif) return null;
    return {
      kind:          'tif',
      url:           tifFiles.tif,
      min:           minGeoraster,
      max:           maxGeoraster,
      units,
      reportsRawMax: false,
    };
  }, [
    isGridMode, activeDataset.gridType, display.legendUnits, display.units,
    activeUploadSector, uploadedData, jsonFiles, baseData, jsonMinMax,
    tifFiles, minGeoraster, maxGeoraster,
  ]);

  const reportRawMax = useCallback(
    (max) => setJsonGridDomain(max != null ? { min: 0, max } : null),
    [setJsonGridDomain],
  );

  // ── Raster/grid domain ────────────────────────────────────────────────────
  // Grid views pin their domain to the dataset's Total sector (see
  // display.colorScale.pinnedGridSector) rather than rescaling on every
  // sector change — the maxEmission/colorScaleMax slider still adjusts from
  // there. ch4-permian-weekly (period grids) is intentionally excluded — no
  // pinning requested for it, it keeps its existing per-variable domain.
  const rasterDomain = useMemo(() => {
    if (!isGridMode) return { min: 0, max: 1 };
    const scaleMax = controls.maxEmission ?? controls.colorScaleMax ?? 1.0;
    const pinnedGridSector = display.colorScale?.pinnedGridSector;
    if (baseData?.manifest) {
      if (isPeriodGrid) {
        const g = getPeriodGlobalDomain(baseData.manifest, controls.sector);
        return { min: 0, max: g.max * scaleMax };
      }
      const g = getGlobalDomain(baseData.manifest, pinnedGridSector ?? controls.sector);
      return { min: 0, max: g.max * scaleMax };
    }
    // Colombia: pinnedGridMax is fetched independently of controls.sector, so
    // once it's loaded it stays valid across sector switches — check it
    // before jsonGridDomain (which is cleared on every sector change) so the
    // domain doesn't blank out while the newly-selected sector's own file loads.
    if (pinnedGridSector && pinnedGridMax != null) {
      return { min: 0, max: pinnedGridMax * scaleMax };
    }
    if (jsonGridDomain != null) {
      return { min: 0, max: jsonGridDomain.max * scaleMax };
    }
    return { min: 0, max: 1 };
  }, [
    controls.viewMode, baseData?.manifest, controls.sector, isPeriodGrid,
    controls.maxEmission, controls.colorScaleMax, jsonGridDomain, display.colorScale, pinnedGridMax,
  ]);

  // ── Choropleth domain ─────────────────────────────────────────────────────
  const choroplethDomain = useMemo(() => {
    if (isGridMode || !baseData) return { min: 0, max: 10 };
    const domainSector = display.colorScale?.pinnedSector ?? controls.sector;
    const base = computeChoroplethDomain(
      baseData, controls.year, controls.satellite, domainSector,
    );
    const scaleMax = controls.colorScaleMax ?? 1.0;
    return { min: base.min, max: base.max * scaleMax };
  }, [
    baseData, controls.viewMode, controls.year, controls.satellite, controls.sector,
    controls.colorScaleMax, display.colorScale,
  ]);

  // ── Column key for choropleth lookup ──────────────────────────────────────
  const colKey = useMemo(
    () => centralCol(controls.sector, 'state', controls.satellite),
    [controls.sector, controls.satellite],
  );

  // ── State/province data for the selected year ─────────────────────────────
  const stateDataMap = useMemo(
    () => baseData?.byYear?.[controls.year] ?? {},
    [baseData, controls.year],
  );

  const handleStateClick = useCallback(
    (name) => {
      // ch4-global: clicking a country always (re-)activates its grid — no
      // toggle-off — and stays in whatever Map View mode is active, since the
      // grid overlays on top of the choropleth rather than replacing it.
      if (activeDataset.gridType === 'country-mask') {
        setSelectedState(name);
        return;
      }
      setSelectedState(selectedState === name ? null : name);
    },
    [activeDataset.gridType, selectedState, setSelectedState],
  );

  const { initialViewState, minZoom = 2, maxZoom = 12 } = mapConfig;

  // ch4-global has no click-to-deselect (see handleStateClick), and selecting a
  // country zooms onto its grid, so this is the way back to the world view.
  // MapController only recentres on dataset switch, so the view is reset here.
  const [map, setMap] = useState(null);

  // The Map Settings note in the hint bubble can be dismissed; remembered per
  // browser. Storage can throw (private mode, blocked site data), so it's
  // best-effort and the note simply reappears next visit in that case.
  const [settingsHintDismissed, setSettingsHintDismissed] = useState(() => {
    try { return localStorage.getItem(SETTINGS_HINT_KEY) === '1'; } catch { return false; }
  });
  const dismissSettingsHint = useCallback(() => {
    setSettingsHintDismissed(true);
    try { localStorage.setItem(SETTINGS_HINT_KEY, '1'); } catch { /* not persisted */ }
  }, []);
  const showRegionHint = !selectedState && !!baseData?.statesGeoJSON;
  const handleResetView = useCallback(() => {
    setSelectedState(null);
    map?.setView(
      [initialViewState.latitude, initialViewState.longitude],
      initialViewState.zoom,
      { animate: true, duration: 0.5 },
    );
  }, [map, setSelectedState, initialViewState.latitude, initialViewState.longitude, initialViewState.zoom]);

  return (
    <div className="map-wrapper">

      {loading && (
        <div className="map-overlay loading">Loading data…</div>
      )}
      {!loading && error && (
        <div className="map-overlay error">Error: {error}</div>
      )}
      {/* Shown on every map view (Permian has no regions to click, and the
          region prompt drops once one is selected) so the Map Settings note is
          always there. Yields its spot to the loading/error overlays. */}
      {!loading && !error && !countryGridLoading && (showRegionHint || !settingsHintDismissed) && (
        <div className="map-overlay hint">
          {showRegionHint && (
            <span>Click a region to view regional data</span>
          )}
          {!settingsHintDismissed && (
            <span className="hint-settings">
              More map options in
              <span className="hint-settings-icon"><SettingsIcon size={14} /></span>
              Map Settings
              <button
                type="button"
                className="hint-dismiss"
                aria-label="Dismiss Map Settings tip"
                title="Dismiss"
                onClick={dismissSettingsHint}
              >
                ×
              </button>
            </span>
          )}
        </div>
      )}
      {!loading && countryGridLoading && (
        <div className="map-overlay loading">Loading country grid…</div>
      )}
      {activeDataset.gridType === 'country-mask' && selectedState && (
        <button type="button" className="map-reset-btn" onClick={handleResetView}>
          ← Back to {activeDataset.display?.defaultPlaceLabel ?? 'full'} view
        </button>
      )}

      {/*
        maxBounds / maxBoundsViscosity are intentionally omitted here —
        MapContainer only reads them once. MapController keeps them current.
      */}
      <MapContainer
        className="map-container"
        ref={setMap}
        center={[initialViewState.latitude, initialViewState.longitude]}
        zoom={initialViewState.zoom}
        minZoom={minZoom}
        maxZoom={maxZoom}
      >
        {/* Keeps view, bounds and zoom limits in sync after dataset switches */}
        <MapController mapConfig={mapConfig} />

        {/* ?fit=1 — frames the selected country, after MapController's setView */}
        {fitToSelection && baseData?.statesGeoJSON && (
          <FitToSelection
            geojson={baseData.statesGeoJSON}
            selectedState={selectedState}
            override={activeDataset.viewOverrides?.[selectedState]}
            urlView={urlView}
          />
        )}

        {/* Creates its own labelPane and keeps place names above the data */}
        <VectorBasemap />

        {/* Choropleth — keyed by dataset so GeoJSON remounts on dataset switch */}
        {!isGridMode && baseData?.statesGeoJSON && (
          <ChoroplethLayer
            key={`ch-${activeDataset.id}-${controls.year}-${controls.satellite}-${colKey}-${displayUnitLabel}`}
            geojson={baseData.statesGeoJSON}
            stateDataMap={stateDataMap}
            colKey={colKey}
            domain={choroplethDomain}
            colorStops={colorStops}
            opacity={
              activeDataset.gridType === 'country-mask'
                ? Math.max(0.1, (controls.opacity ?? 0.7) - 0.2)
                : (controls.choroplethOpacity ?? 0.65)
            }
            suppressTooltipFor={activeDataset.gridType === 'country-mask' ? selectedState : null}
            onStateClick={handleStateClick}
            sectorRanges={rangesForYear(baseData.sectorRanges, controls.year)}
            sector={controls.sector}
            satellite={controls.satellite}
            ratioScale={ratioScale}
          />
        )}

        {/* Per-country masked grid (ch4-global) — overlays the choropleth on click */}
        {activeDataset.gridType === 'country-mask' && countryGridFilePath && (
          <CountryGridLayer
            key={countryGridFilePath}
            filePath={countryGridFilePath}
            colorStops={colorStops}
            opacity={controls.opacity ?? 0.7}
            pinnedSector={display.colorScale?.pinnedGridSector}
            ratioScale={ratioScale}
            onDomainReady={(d) => setJsonGridDomain(d)}
            onLoadingChange={setCountryGridLoading}
          />
        )}

        {/* TIF raster + hover tooltip (CONUS / permian-weekly / uploaded TIF) */}
        {gridLayer?.kind === 'tif' && (
          <>
            <GridHoverLayer
              georaster={activeGeoRaster}
              minGeoraster={gridLayer.min}
              maxGeoraster={gridLayer.max}
              units={gridLayer.units}
            />
            <RasterLayer
              key={gridLayer.url}
              tifUrl={gridLayer.url}
              domainMin={rasterDomain.min}
              domainMax={rasterDomain.max}
              colorStops={colorStops}
              opacity={controls.opacity ?? 0.7}
              onGeoRasterReady={setActiveGeoRaster}
              onRawMaxReady={gridLayer.reportsRawMax ? reportRawMax : undefined}
            />
          </>
        )}

        {/* JSON polygon grid + hover tooltip (Colombia / uploaded JSON) */}
        {gridLayer?.kind === 'json' && (
          <>
            <JsonGridLayer
              key={gridLayer.url}
              gridMeta={gridLayer.gridMeta}
              filePath={gridLayer.url}
              domainMax={rasterDomain.max}
              colorStops={colorStops}
              opacity={controls.opacity ?? 0.7}
              onRawMaxReady={gridLayer.reportsRawMax ? reportRawMax : undefined}
              onValuesReady={setActiveJsonGridValues}
            />
            <JsonGridHoverLayer
              gridMeta={gridLayer.gridMeta}
              values={activeJsonGridValues}
              minValues={gridLayer.min}
              maxValues={gridLayer.max}
              units={gridLayer.units}
            />
          </>
        )}

        {/* Region borders (grid mode) — keyed by dataset + selection */}
        {isGridMode && baseData?.statesGeoJSON && (
          <StateBorderLayer
            key={`borders-${activeDataset.id}-${selectedState}`}
            geojson={baseData.statesGeoJSON}
            selectedState={selectedState}
            onStateClick={handleStateClick}
          />
        )}

        {/* Last child, so its effect runs after every other layer's — tells the
            factsheet screenshot script when the view has settled */}
        <ReadinessFlag loading={loading} error={error} gridLoading={countryGridLoading} />
      </MapContainer>
    </div>
  );
}