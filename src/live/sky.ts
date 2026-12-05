/**
 * The sky over the map, reconstructed from two weather stations (Garmisch in the valley, Zugspitze on the summit):
 * cloud layers, fog, visibility and wind, with an optional satellite picture as a hint for where the cloud sits.
 *
 * Nothing here measures a cloud layer: the layers are a reconstruction by fixed rules (see SKY) from the stations'
 * hourly cloud cover, humidity, visibility and sunshine, and from the valley's measured cloud base when there is one.
 * Each whole hour gets a state by those rules; between hours the numbers are interpolated, and a layer that appears,
 * disappears, changes kind or would move more than SKY.crossfadeJumpM in the hour is faded out and in rather than slid,
 * so nothing pops and no sheet slides through the terrain.
 *
 * Bright Sky's `/weather` rows are used, never `/current_weather` (it fills a missing summit value with the valley's).
 * Sunshine is the total of the 60 minutes before a row's timestamp, so the hour starting at H takes it from row H + 1 h.
 */
import { DataError } from '../data/load';
import { SUMMIT, VALLEY } from '../snow/params';
import { sunAt } from '../snow/solar';
import { type BrightSkyRow, lapse, rhFromDewPoint, trimRows } from '../snow/weather';

const HOUR = 3_600_000;
const DEG = Math.PI / 180;

/** Credit lines and the fixed UI text for the clouds. */
export const WEATHER_CREDIT = 'Deutscher Wetterdienst (DWD), CC BY 4.0, via Bright Sky';
export const CLOUD_BASE_CREDIT = 'Deutscher Wetterdienst (DWD), CC BY 4.0';
export const SATELLITE_CREDIT = 'EUMETSAT';
export const CLOUDS_LABEL = 'Clouds: reconstructed from station reports';

/** DWD's observations of Garmisch (WMO 10963, the valley station), last 25 hours, with the measured cloud base. */
export const CLOUD_BASE_URL = 'https://opendata.dwd.de/weather/weather_reports/poi/10963-BEOB.csv';

/** The EUMETSAT cloud-mask picture: 18 × 14 pixels, north-up over the box below (degrees). */
export const SAT = Object.freeze({
  cols: 18, rows: 14,
  south: 47.30, west: 10.85, north: 47.65, east: 11.30,
});
/** The picture's request; `timeMs` asks for the nearest picture to that time, else the newest. */
export function satelliteUrl(timeMs?: number): string {
  const time = timeMs === undefined ? '' : `&time=${new Date(timeMs).toISOString().replace(/\.\d{3}Z$/, 'Z')}`;
  return 'https://view.eumetsat.int/geoserver/ows?service=WMS&version=1.3.0&request=GetMap&layers=msg_fes:clm&styles=' +
    `&crs=EPSG:4326&bbox=${SAT.south.toFixed(2)},${SAT.west.toFixed(2)},${SAT.north.toFixed(2)},${SAT.east.toFixed(2)}` +
    `&width=${SAT.cols}&height=${SAT.rows}&format=image/png${time}`;
}

/**
 * Every number of the reconstruction. Heights are metres above sea level; "valley" and "summit" are the stations'
 * heights from src/snow/params.ts. "Brief" marks a value given by the task brief; the others say why they changed.
 */
export const SKY = Object.freeze({
  /** A measured cloud base is used up to this age (ms). Brief. */
  baseMaxAgeMs: 90 * 60_000,
  /** Lifting-condensation estimate of the base: valley + this × (T − Td) metres per kelvin. Brief. */
  baseMPerK: 125,
  /** The estimate is at least this far above the valley station (m). Brief (769 m). */
  baseMinAboveValleyM: 50,
  /** ...and at most this high (m). Brief. */
  baseMaxM: 5000,
  /** Fog: valley visibility below this (m)... Brief. */
  fogVisibilityM: 1000,
  /** ...and T − Td at most this (K). Brief. */
  fogSpreadK: 1,
  /**
   * Summit humidity (%) from which it can be in cloud, counted against ice below 0 °C. Brief: 97 % over water, or
   * T − Td ≤ 0.5 K when there is no humidity. Changed: in cloud at −9 °C the summit reports 91–95 % over water (ice
   * saturation), so the brief's rule missed 40 hours in thick cloud (visibility 10–100 m) on 19–21 November 2026; a
   * forecast row's humidity now comes from its dew point and takes the same test.
   */
  summitCloudRh: 97,
  /**
   * ...and, once in cloud, it stays in while its humidity (against ice) is at least this (%). Added: the summit went in
   * and out of the cloud base for hours while its humidity hardly moved (19 November 2026 01:00–07:00, 89–94 % over
   * water at −6 to −8 °C), and the whole column of cloud would come and go with it.
   */
  summitCloudRhStay: 93,
  /** Magnus formula over water (WMO No. 8): e_s = 6.112 hPa · exp(a·t / (b + t)): a, b (°C). */
  magnusWaterA: 17.62, magnusWaterB: 243.12,
  /** The same over ice. */
  magnusIceA: 22.46, magnusIceB: 272.62,
  /** Summit in cloud when humid and its visibility is below this (m)... Brief. */
  summitCloudVisibilityM: 1500,
  /**
   * ...or its cover is at least this and, by day, it had no sunshine. Brief: 0.88. Changed: cover comes in octas, and
   * the summit reports 7/8 as 87 % (the valley as 88 %), so 0.88 took only 8/8 at the summit and the summit's state
   * flipped with every 87 ↔ 100 % (19 November 2026 00:00–06:00). 0.85 takes 7/8 either way.
   */
  summitCloudCover: 0.85,
  /** "Day": the sun more than this high (rad), in the middle of the hour. Brief (5°). */
  dayMinSunRad: 5 * DEG,
  /** Sea of fog: valley cover at least... Brief. */
  seaValleyCoverMin: 0.75,
  /** ...summit cover at most... Brief. */
  seaSummitCoverMax: 0.25,
  /** ...and by day at least this much summit sunshine (min in the hour). Brief. */
  seaSunshineMin: 45,
  /** Sea-of-fog layer: top = min(base + thickness, topMax), but at least base + thicknessMin. Brief. */
  seaThicknessM: 450, seaTopMaxM: 2300, seaThicknessMinM: 150,
  /** Summit in cloud: one layer from the base (at most baseMax) to top. Brief. */
  summitLayerBaseMaxM: 2700, summitLayerTopM: 3600,
  /** Cloud between: valley cover at least this. Brief. */
  betweenValleyCoverMin: 0.2,
  /**
   * ...and, when the hour before had a layer from the valley (rules 3–5), it stays while the valley cover is at least
   * this. Added: forecast covers around the threshold (5 December 2026 05:00–08:00: 18, 20, 20, 19 %; 20:00–23:00: 21,
   * 19, 23, 23 %) made a thin layer come and go every hour.
   */
  betweenValleyCoverStay: 0.1,
  /**
   * ...a low layer base + thickness, at most topMax, while the base is below aboveSummitsM. Brief. Changed: with a
   * valley cover of at least seaValleyCoverMin the deck is the same valley stratus as a sea of fog and gets the
   * sea-of-fog top (and kind fog when rule 1 says fog): whether rule 3 or 5 applies depends on the summit's cover and
   * sunshine, which describe the sky above the summit, and moved the deck's top by 250 m while the valley's reports
   * did not change (6 November 2026 11:00–14:00: 1282, 1594, 1344, 1594 m).
   */
  betweenThicknessM: 700, betweenTopMaxM: 2800, aboveSummitsM: 2700,
  /** ...otherwise mid cloud from max(base, midBaseMin), midThickness thick. Brief. */
  midBaseMinM: 3300, midThicknessM: 600,
  /**
   * High cloud: when the summit's cover exceeds by this much the cover of every layer that reaches above the summit
   * station. Brief: every layer. Changed: the summit reports the sky above it (valley stratus under a clear summit,
   * 4 December 2026 17:00–20:00, is reported as 0 % up there), so a layer below it cannot account for its cover; the
   * brief's rule drew no cloud at all above an overcast summit (6 November 2026 16:00–20:00, 3 December 13:00–21:00).
   */
  highExcess: 0.2,
  /** High cloud layer. Brief. */
  highBaseM: 6000, highTopM: 6800,
  /** Layers keep at least this gap (m): an upper base is raised to the lower top + gap. Brief. */
  layerGapM: 100,
  /** Whole-hour layers with less cover are dropped. Brief. */
  minCover: 0.05,
  /** A layer whose base or top would move more than this in an hour fades out and in instead (m). */
  crossfadeJumpM: 400,
  /** Whole hours have at most 2 layers (rules 3–5 give one, rule 6 one); while both fade into new ones, 4. */
  maxLayersBetweenHours: 4,
  /**
   * The hysteresis (summitCloudRhStay, betweenValleyCoverStay) looks back at most this many hours: the state of hour i
   * is worked out from hour i − hysteresisHours on, starting with no cloud remembered, so a time t depends only on the
   * rows from t − hysteresisHours on, wherever the rows given start.
   */
  hysteresisHours: 12,
  /** Values used when a station never reported a field at all. */
  fallbackTemperatureC: 0, fallbackSpreadK: 5, fallbackVisibilityM: 50_000,
  /** The satellite hint: only used by day, the sun above this (rad). Brief (10°). */
  satMinSunRad: 10 * DEG,
  /** A pixel is a legend colour within this per channel. Brief. */
  satColourTolerance: 24,
  /** At least this share of the pixels must be legend colours. Brief. */
  satLegendShareMin: 0.8,
  /** Legend: white = cloud, green = clear land, blue = clear water (blue was not seen in the recordings). */
  satCloud: Object.freeze([255, 255, 255]), satLand: Object.freeze([0, 192, 0]), satWater: Object.freeze([0, 0, 255]),
  /** Cover map with a hint: cover + gain · (hint − mean hint), then shifted back to the layer's cover. Brief. */
  satGain: 0.6,
  /**
   * The hint is used only for layers with a base below this (m). Brief. And (changed) only for layers reaching above
   * the summit station: the mask's 3 × 4.6 km pixels cannot see fog or valley stratus (4 December 2026 11:00: the
   * valley pixel clear while the valley reported 100 % at 60 m), so for those it would push the cloud out of the valley.
   */
  satMaxBaseM: 4000,
});

// ---------------------------------------------------------------------------------------------------- types

/**
 * A cloud layer. While one layer cross-fades into another (between two hours, see SkyState.layers) the two covers are
 * complementary weights of one deck that add up: draw them additively in density (a 100 % deck fading into another
 * 100 % deck is 50 % + 50 % mid-hour and must look like 100 %), not as independent opacities (which would show 75 %).
 */
export interface CloudLayer { baseM: number; topM: number; cover: number; kind: 'fog' | 'low' | 'mid' | 'high' }
export interface SkyState {
  timeMs: number;
  /** Ordered by base. A whole hour has 0–2, never overlapping, base < top; between hours a layer fading out and the
   * one fading in to replace it can overlap for that hour (at most SKY.maxLayersBetweenHours). */
  layers: CloudLayer[];
  valleyCover: number; summitCover: number;   // 0..1 as reported
  summitInCloud: boolean; seaOfFog: boolean;
  baseSource: 'measured' | 'estimated';
  visibilityValleyM: number; visibilitySummitM: number;
  windValley: { x: number; z: number }; windSummit: { x: number; z: number };  // m/s, direction the air moves TO, world axes
  amountSource: 'observed' | 'forecast';
  basis: 'reconstruction';
}
/** A Bright Sky /weather row with the fields the sky needs beyond the snow model's (`trimRows` drops them). */
export type SkyRow = BrightSkyRow & { visibility?: number | null; wind_direction?: number | null; condition?: string | null };
/**
 * Station rows (inputs are treated as immutable: the hourly states are worked out once per inputs object). Give at
 * least SKY.hysteresisHours (12) hours of rows before the earliest time asked for: from then on the answer does not
 * depend on where the rows start.
 */
export interface SkyInputs { valley: SkyRow[]; summit: SkyRow[]; observedUntilMs: number;
  cloudBase?: { timeMs: number; aboveStationM: number }[] }
export interface SatHint { cols: number; rows: number; cover: Float32Array; timeMs: number } // north-up over the WMS bbox

// ---------------------------------------------------------------------------------------------------- parsing

/**
 * The rows of a Bright Sky /weather response with the sky's fields, and the time of the first forecast row (Infinity if
 * none), from the response's `sources`. Throws DataError on a wrong shape.
 */
export function trimSkyRows(json: unknown): { rows: SkyRow[]; forecastFromMs: number } {
  const base = trimRows(json);
  const o = json as { weather: Record<string, unknown>[]; sources?: unknown };
  const forecastIds = new Set<unknown>();
  if (Array.isArray(o.sources)) {
    for (const s of o.sources) {
      if (s && typeof s === 'object' && (s as { observation_type?: unknown }).observation_type === 'forecast') forecastIds.add((s as { id?: unknown }).id);
    }
  }
  let forecastFromMs = Infinity;
  const rows = base.map((row, i): SkyRow => {
    const r = o.weather[i];
    const num = (key: string): number | null => {
      const v = r[key] ?? null;
      if (v !== null && (typeof v !== 'number' || !Number.isFinite(v))) {
        throw new DataError(`Bright Sky response: row ${i} ${key} is ${JSON.stringify(v)}, expected a number or null`);
      }
      return v;
    };
    const condition = r.condition ?? null;
    if (condition !== null && typeof condition !== 'string') throw new DataError(`Bright Sky response: row ${i} condition is not a string`);
    if (forecastIds.has(r.source_id)) forecastFromMs = Math.min(forecastFromMs, Date.parse(row.timestamp));
    return { ...row, visibility: num('visibility'), wind_direction: num('wind_direction'), condition };
  });
  return { rows, forecastFromMs };
}

/**
 * The measured cloud base from DWD's observation file for a station (semicolon-separated, decimal comma, "---" for
 * missing, header rows of names, units and German descriptions before the data). The column is found by its name;
 * without it the answer is empty. Ascending in time.
 */
export function parseCloudBaseCsv(text: string): { timeMs: number; aboveStationM: number }[] {
  const lines = text.split(/\r?\n/);
  let col = -1;
  const out: { timeMs: number; aboveStationM: number }[] = [];
  for (const line of lines) {
    const f = line.split(';');
    if (col < 0) {
      col = f.findIndex((name) => name.trim() === 'height_of_base_of_lowest_cloud_above_station');
      continue;
    }
    const d = /^(\d{2})\.(\d{2})\.(\d{2})$/.exec(f[0]?.trim() ?? '');
    const t = /^(\d{2}):(\d{2})$/.exec(f[1]?.trim() ?? '');
    const raw = f[col]?.trim() ?? '';
    // a number with a decimal comma and no thousands separator (pressure is written 1040,8); "---" and anything else skipped
    if (!d || !t || !/^\d+(,\d+)?$/.test(raw)) continue;
    const v = Number(raw.replace(',', '.'));
    out.push({ timeMs: Date.UTC(2000 + Number(d[3]), Number(d[2]) - 1, Number(d[1]), Number(t[1]), Number(t[2])), aboveStationM: v });
  }
  return out.sort((a, b) => a.timeMs - b.timeMs);
}

// ---------------------------------------------------------------------------------------------------- station series

const lerp = (a: number, b: number, t: number): number => a + (b - a) * t;
const clamp01 = (v: number): number => Math.min(1, Math.max(0, v));

/** Rows keyed by their hour; a second row for the same hour fills only fields the first left null. */
function byHour(rows: SkyRow[]): Map<number, SkyRow> {
  const out = new Map<number, SkyRow>();
  for (const row of rows) {
    const t = Date.parse(row.timestamp);
    if (!Number.isFinite(t)) continue;
    const hour = Math.floor(t / HOUR) * HOUR;
    const seen = out.get(hour);
    if (!seen) { out.set(hour, row); continue; }
    const merged: Record<string, unknown> = { ...seen };
    for (const [k, v] of Object.entries(row)) merged[k] ??= v;
    out.set(hour, merged as unknown as SkyRow);
  }
  return out;
}

/** Fills NaN gaps: linear between the known values either side, held at the ends; `fallback` if nothing is known. */
function fill(x: Float64Array, fallback: number): Float64Array {
  let last = -1;
  for (let i = 0; i < x.length; i++) {
    if (Number.isNaN(x[i])) continue;
    if (last < 0) x.fill(x[i], 0, i);
    else for (let k = last + 1; k < i; k++) x[k] = lerp(x[last], x[i], (k - last) / (i - last));
    last = i;
  }
  if (last < 0) x.fill(fallback);
  else x.fill(x[last], last + 1);
  return x;
}

interface Station { t: Float64Array; td: Float64Array; rh: Float64Array; cover: Float64Array; vis: Float64Array;
  sunshine: Float64Array; windX: Float64Array; windZ: Float64Array }

/** One station's gap-free hourly series on the grid t0 + i·HOUR. */
function station(rows: SkyRow[], t0: number, n: number): Station {
  const m = byHour(rows);
  const get = (i: number, key: keyof SkyRow, offset = 0): number => {
    const v = m.get(t0 + (i + offset) * HOUR)?.[key];
    return typeof v === 'number' && Number.isFinite(v) ? v : NaN;
  };
  const make = (f: (i: number) => number): Float64Array => Float64Array.from({ length: n }, (_, i) => f(i));
  const t = fill(make((i) => get(i, 'temperature')), SKY.fallbackTemperatureC);
  const td = fill(make((i) => get(i, 'dew_point')), NaN);
  // never above the air temperature; a station that never reported a dew point gets a dry fallback
  for (let i = 0; i < n; i++) td[i] = Number.isNaN(td[i]) ? t[i] - SKY.fallbackSpreadK : Math.min(td[i], t[i]);
  const rh = fill(make((i) => {
    const r = get(i, 'relative_humidity');
    if (!Number.isNaN(r)) return clamp01(r / 100);
    const ti = get(i, 'temperature'), di = get(i, 'dew_point');
    return Number.isNaN(ti) || Number.isNaN(di) ? NaN : rhFromDewPoint(ti, di);
  }), NaN);
  if (rh.some(Number.isNaN)) rh.forEach((_, i) => { rh[i] = rhFromDewPoint(t[i], td[i]); });
  const speed = (i: number): number => get(i, 'wind_speed') / 3.6;
  const dir = (i: number): number => get(i, 'wind_direction') * DEG;
  return {
    t, td, rh,
    cover: fill(make((i) => clamp01(get(i, 'cloud_cover') / 100)), 0),
    vis: fill(make((i) => Math.max(0, get(i, 'visibility'))), SKY.fallbackVisibilityM),
    // the hour starting at H: the row at H + 1 h (minutes before its timestamp); a row before the first is not asked for
    sunshine: fill(make((i) => Math.min(60, Math.max(0, get(i, 'sunshine', 1)))), 0),
    // from `dir` (clockwise from north) the air moves towards dir + 180°: east = −sin, north = −cos, z = −north
    windX: fill(make((i) => -speed(i) * Math.sin(dir(i))), 0),
    windZ: fill(make((i) => speed(i) * Math.cos(dir(i))), 0),
  };
}

/** Relative humidity (0..1, over water) restated against ice below 0 °C, where cloud is saturated with respect to ice. */
function againstIce(rh: number, tC: number): number {
  if (tC >= 0) return rh;
  return rh * Math.exp((SKY.magnusWaterA * tC) / (SKY.magnusWaterB + tC) - (SKY.magnusIceA * tC) / (SKY.magnusIceB + tC));
}

// ---------------------------------------------------------------------------------------------------- one hour

interface HourState {
  timeMs: number; layers: CloudLayer[]; valleyCover: number; summitCover: number; summitInCloud: boolean; seaOfFog: boolean;
  baseSource: 'measured' | 'estimated'; visV: number; visS: number; windValley: { x: number; z: number }; windSummit: { x: number; z: number };
}

/** The newest measured base at most SKY.baseMaxAgeMs old at `tMs` (never one from after it), or NaN. */
function measuredBase(readings: { timeMs: number; aboveStationM: number }[], tMs: number): number {
  let best = -Infinity, value = NaN;
  for (const r of readings) {
    if (r.timeMs > tMs || tMs - r.timeMs > SKY.baseMaxAgeMs || r.timeMs < best) continue;
    if (!Number.isFinite(r.aboveStationM) || r.aboveStationM < 0) continue;
    best = r.timeMs; value = r.aboveStationM;
  }
  return value;
}

/** Top of a valley deck (sea of fog) from its base. */
const seaTop = (base: number): number => Math.max(Math.min(base + SKY.seaThicknessM, SKY.seaTopMaxM), base + SKY.seaThicknessMinM);

/** The rules for one whole hour i, given the state of the hour before (hysteresis), if any. */
function hourState(v: Station, s: Station, i: number, tMs: number, measured: number, day: boolean,
  before: HourState | undefined): HourState {
  const wasInCloud = before?.summitInCloud ?? false;
  const hadValleyLayer = before?.layers.some((l) => l.kind !== 'high') ?? false;
  const valley = VALLEY.elev;
  const covV = v.cover[i], covS = s.cover[i];
  const spreadV = Math.max(v.t[i] - v.td[i], 0);

  // 1. the base seen from the valley
  let base = Number.isNaN(measured)
    ? Math.min(SKY.baseMaxM, Math.max(valley + SKY.baseMinAboveValleyM, valley + SKY.baseMPerK * spreadV))
    : Math.min(SKY.baseMaxM, valley + measured);
  const fog = v.vis[i] < SKY.fogVisibilityM && spreadV <= SKY.fogSpreadK;
  if (fog) base = valley;

  // 2. the summit in cloud
  const sunS = s.sunshine[i];
  const humid = againstIce(s.rh[i], s.t[i]) * 100 >= (wasInCloud ? SKY.summitCloudRhStay : SKY.summitCloudRh);
  const summitInCloud = humid && (s.vis[i] < SKY.summitCloudVisibilityM || (covS >= SKY.summitCloudCover && (!day || sunS === 0)));

  // 3. sea of fog
  const seaOfFog = covV >= SKY.seaValleyCoverMin && covS <= SKY.seaSummitCoverMax && !summitInCloud && (!day || sunS >= SKY.seaSunshineMin);

  const layers: CloudLayer[] = [];
  if (seaOfFog) {
    layers.push({ kind: fog ? 'fog' : 'low', baseM: base, topM: seaTop(base), cover: covV });
  } else if (summitInCloud) {
    // 4. one layer through the summit
    layers.push({ kind: 'low', baseM: Math.min(base, SKY.summitLayerBaseMaxM), topM: SKY.summitLayerTopM, cover: Math.max(covV, covS) });
  } else if (covV >= (hadValleyLayer ? SKY.betweenValleyCoverStay : SKY.betweenValleyCoverMin)) {
    // 5. cloud between the stations, or above the summits
    if (base < SKY.aboveSummitsM && covV >= SKY.seaValleyCoverMin) {
      layers.push({ kind: fog ? 'fog' : 'low', baseM: base, topM: seaTop(base), cover: covV });   // valley stratus, as rule 3
    } else if (base < SKY.aboveSummitsM) {
      layers.push({ kind: 'low', baseM: base, topM: Math.min(base + SKY.betweenThicknessM, SKY.betweenTopMaxM), cover: covV });
    } else {
      const b = Math.max(base, SKY.midBaseMinM);
      layers.push({ kind: 'mid', baseM: b, topM: b + SKY.midThicknessM, cover: covV });
    }
  }
  // 6. high cloud: what the summit sees above itself that no layer reaching above it accounts for
  const above = Math.max(0, ...layers.filter((l) => l.topM > SUMMIT.elev).map((l) => l.cover));
  if (!summitInCloud && covS >= above + SKY.highExcess) layers.push({ kind: 'high', baseM: SKY.highBaseM, topM: SKY.highTopM, cover: covS });

  // 7. ordered, apart, and only what is there
  layers.sort((a, b) => a.baseM - b.baseM);
  const kept: CloudLayer[] = [];
  for (const l of layers) {
    const prev = kept[kept.length - 1];
    const baseM = prev ? Math.max(l.baseM, prev.topM + SKY.layerGapM) : l.baseM;
    if (l.cover < SKY.minCover || baseM >= l.topM) continue;
    kept.push({ ...l, baseM });
  }
  return {
    timeMs: tMs, layers: kept, valleyCover: covV, summitCover: covS, summitInCloud, seaOfFog,
    baseSource: Number.isNaN(measured) ? 'estimated' : 'measured',
    visV: v.vis[i], visS: s.vis[i],
    windValley: { x: v.windX[i], z: v.windZ[i] }, windSummit: { x: s.windX[i], z: s.windZ[i] },
  };
}

// ---------------------------------------------------------------------------------------------------- hours and time

interface Hourly {
  t0: number; hours: HourState[];
  /** Air travel (m) from t0 to each whole hour, valley and summit wind. */
  driftV: { x: number; z: number }[]; driftS: { x: number; z: number }[];
}

const CACHE = new WeakMap<SkyInputs, Hourly>();

function hourly(inp: SkyInputs): Hourly {
  const seen = CACHE.get(inp);
  if (seen) return seen;
  const times = [...inp.valley, ...inp.summit].map((r) => Math.floor(Date.parse(r.timestamp) / HOUR) * HOUR).filter(Number.isFinite);
  const t0 = times.length ? Math.min(...times) : 0;
  const n = times.length ? (Math.max(...times) - t0) / HOUR + 1 : 0;
  const v = station(inp.valley, t0, n);
  const s = station(inp.summit, t0, n);
  const readings = inp.cloudBase ?? [];
  const measured = Array.from({ length: n }, (_, i) => measuredBase(readings, t0 + i * HOUR));
  const day = Array.from({ length: n }, (_, i) => sunAt(t0 + i * HOUR).elevation > SKY.dayMinSunRad);
  // each hour from a bounded look-back (SKY.hysteresisHours), so its state does not depend on where the rows start
  const hours: HourState[] = [];
  for (let i = 0; i < n; i++) {
    let state: HourState | undefined;
    for (let j = Math.max(0, i - SKY.hysteresisHours); j <= i; j++) state = hourState(v, s, j, t0 + j * HOUR, measured[j], day[j], state);
    hours.push(state!);
  }
  const integrate = (pick: (h: HourState) => { x: number; z: number }): { x: number; z: number }[] => {
    const out = [{ x: 0, z: 0 }];
    for (let i = 1; i < n; i++) {
      const a = pick(hours[i - 1]), b = pick(hours[i]), p = out[i - 1];
      out.push({ x: p.x + ((a.x + b.x) / 2) * (HOUR / 1000), z: p.z + ((a.z + b.z) / 2) * (HOUR / 1000) });
    }
    return out;
  };
  const result = { t0, hours, driftV: integrate((h) => h.windValley), driftS: integrate((h) => h.windSummit) };
  CACHE.set(inp, result);
  return result;
}

/** Whole-hour index and fraction of `tMs` on the grid, held at the ends. */
function locate(h: Hourly, tMs: number): { i: number; a: number } {
  const x = (tMs - h.t0) / HOUR;
  if (!(x > 0)) return { i: 0, a: 0 };
  if (x >= h.hours.length - 1) return { i: h.hours.length - 1, a: 0 };
  const i = Math.floor(x);
  // the fraction from the hour itself, so it is the same number whichever hour the rows start at
  return { i, a: (tMs - (h.t0 + i * HOUR)) / HOUR };
}

const lerpXZ = (p: { x: number; z: number }, q: { x: number; z: number }, a: number): { x: number; z: number } =>
  ({ x: lerp(p.x, q.x, a), z: lerp(p.z, q.z, a) });

/** Fog lifting into stratus (or stratus settling into fog) is one deck that slides, kind from the nearer hour. */
const sameDeck = (a: CloudLayer['kind'], b: CloudLayer['kind']): boolean =>
  a === b || (a === 'fog' && b === 'low') || (a === 'low' && b === 'fog');

/**
 * Which layer of the next hour each layer of an hour slides into: for layer k of `la`, the index in `lb`, or −1 when
 * it fades out instead. The same kind first, then the same deck (fog and low), each within SKY.crossfadeJumpM. Layers
 * of `lb` that no layer slides into fade in. The one rule for blendLayers and the live sampler (sampler.ts).
 */
export function matchLayers(la: readonly CloudLayer[], lb: readonly CloudLayer[]): number[] {
  const out: number[] = [];
  const used = new Set<number>();
  for (const p of la) {
    const close = (q: CloudLayer): boolean =>
      Math.abs(q.baseM - p.baseM) <= SKY.crossfadeJumpM && Math.abs(q.topM - p.topM) <= SKY.crossfadeJumpM;
    let j = lb.findIndex((q, k) => !used.has(k) && q.kind === p.kind && close(q));
    if (j < 0) j = lb.findIndex((q, k) => !used.has(k) && sameDeck(p.kind, q.kind) && close(q));
    if (j >= 0) used.add(j);
    out.push(j);
  }
  return out;
}

/** The layers between two whole hours: matching layers interpolated, the others faded out (A) and in (B). */
function blendLayers(la: CloudLayer[], lb: CloudLayer[], a: number): CloudLayer[] {
  const out: CloudLayer[] = [];
  const match = matchLayers(la, lb);
  la.forEach((p, k) => {
    const j = match[k];
    if (j < 0) {
      out.push({ ...p, cover: p.cover * (1 - a) });
      return;
    }
    const q = lb[j];
    out.push({ kind: a < 0.5 ? p.kind : q.kind, baseM: lerp(p.baseM, q.baseM, a), topM: lerp(p.topM, q.topM, a), cover: lerp(p.cover, q.cover, a) });
  });
  lb.forEach((q, k) => { if (!match.includes(k)) out.push({ ...q, cover: q.cover * a }); });
  return out.filter((l) => l.cover > 0).sort((p, q) => p.baseM - q.baseM || p.topM - q.topM);
}

/** The sky at `tMs`: the whole-hour states interpolated (held before the first hour and after the last). */
export function skyAt(inp: SkyInputs, tMs: number): SkyState {
  const h = hourly(inp);
  const amountSource = tMs < inp.observedUntilMs ? 'observed' : 'forecast';
  if (h.hours.length === 0) {
    return {
      timeMs: tMs, layers: [], valleyCover: 0, summitCover: 0, summitInCloud: false, seaOfFog: false, baseSource: 'estimated',
      visibilityValleyM: SKY.fallbackVisibilityM, visibilitySummitM: SKY.fallbackVisibilityM,
      windValley: { x: 0, z: 0 }, windSummit: { x: 0, z: 0 }, amountSource, basis: 'reconstruction',
    };
  }
  const { i, a } = locate(h, tMs);
  const A = h.hours[i];
  const B = a > 0 ? h.hours[i + 1] : A;
  const nearer = a < 0.5 ? A : B;
  return {
    timeMs: tMs,
    layers: a > 0 ? blendLayers(A.layers, B.layers, a) : A.layers.map((l) => ({ ...l })),
    valleyCover: lerp(A.valleyCover, B.valleyCover, a),
    summitCover: lerp(A.summitCover, B.summitCover, a),
    summitInCloud: nearer.summitInCloud, seaOfFog: nearer.seaOfFog, baseSource: nearer.baseSource,
    visibilityValleyM: lerp(A.visV, B.visV, a), visibilitySummitM: lerp(A.visS, B.visS, a),
    windValley: lerpXZ(A.windValley, B.windValley, a), windSummit: lerpXZ(A.windSummit, B.windSummit, a),
    amountSource, basis: 'reconstruction',
  };
}

/** `heightM` held between the two stations: the wind and the drift are not extended beyond them (the snow model's
 *  lapse, which interpolates every quantity between the stations, would extend them by up to 300 m). */
export const betweenStations = (heightM: number): number => Math.min(SUMMIT.elev, Math.max(VALLEY.elev, heightM));

/** The wind at `heightM` (m/s, world axes, towards): linear between the two stations (lapse), held below and above. */
export function windAt(s: SkyState, heightM: number): { x: number; z: number } {
  const h = betweenStations(heightM);
  return { x: lapse(s.windValley.x, s.windSummit.x, h), z: lapse(s.windValley.z, s.windSummit.z, h) };
}

/**
 * How far (m, world axes) air at `heightM` has moved from the inputs' first hour to `tMs` (negative before it): the time
 * integral of windAt, exact for the piecewise-linear wind of skyAt. Continuous in time and height.
 */
export function driftAt(inp: SkyInputs, heightM: number, tMs: number): { x: number; z: number } {
  const h = hourly(inp);
  if (h.hours.length === 0) return { x: 0, z: 0 };
  const along = (cum: { x: number; z: number }[], pick: (s: HourState) => { x: number; z: number }): { x: number; z: number } => {
    const last = h.hours.length - 1;
    const x = (tMs - h.t0) / HOUR;
    if (x <= 0) { const w = pick(h.hours[0]); return { x: w.x * x * (HOUR / 1000), z: w.z * x * (HOUR / 1000) }; }
    if (x >= last) { const w = pick(h.hours[last]), c = cum[last], d = (x - last) * (HOUR / 1000); return { x: c.x + w.x * d, z: c.z + w.z * d }; }
    const i = Math.floor(x), a = x - i;
    const p = pick(h.hours[i]), q = pick(h.hours[i + 1]), c = cum[i], k = HOUR / 1000;
    return { x: c.x + k * (a * p.x + ((a * a) / 2) * (q.x - p.x)), z: c.z + k * (a * p.z + ((a * a) / 2) * (q.z - p.z)) };
  };
  const dv = along(h.driftV, (s) => s.windValley);
  const ds = along(h.driftS, (s) => s.windSummit);
  const hh = betweenStations(heightM);
  return { x: lapse(dv.x, ds.x, hh) + 0, z: lapse(dv.z, ds.z, hh) + 0 };
}

// ---------------------------------------------------------------------------------------------------- satellite

const near = (rgba: ArrayLike<number>, o: number, c: readonly number[]): boolean =>
  Math.abs(rgba[o] - c[0]) <= SKY.satColourTolerance && Math.abs(rgba[o + 1] - c[1]) <= SKY.satColourTolerance
  && Math.abs(rgba[o + 2] - c[2]) <= SKY.satColourTolerance;

/**
 * Where the cloud mask shows cloud (1) and clear ground or water (0), north row first. Null by night (sun below
 * SKY.satMinSunRad: the mask is unreliable over snow then), for a picture of the wrong size, or when fewer than
 * SKY.satLegendShareMin of the pixels are legend colours (not a cloud mask). Other pixels take the mean.
 */
export function satelliteHint(rgba: Uint8Array | Uint8ClampedArray, cols: number, rows: number, timeMs: number, sunElevationRad: number): SatHint | null {
  if (!(sunElevationRad >= SKY.satMinSunRad)) return null;
  if (cols !== SAT.cols || rows !== SAT.rows || rgba.length !== cols * rows * 4) return null;
  const cover = new Float32Array(cols * rows).fill(NaN);
  let known = 0, sum = 0;
  for (let p = 0; p < cols * rows; p++) {
    const o = p * 4;
    if (near(rgba, o, SKY.satCloud)) cover[p] = 1;
    else if (near(rgba, o, SKY.satLand) || near(rgba, o, SKY.satWater)) cover[p] = 0;
    else continue;
    known++; sum += cover[p];
  }
  if (known < SKY.satLegendShareMin * cols * rows) return null;
  const mean = sum / known;
  for (let p = 0; p < cover.length; p++) if (Number.isNaN(cover[p])) cover[p] = mean;
  return { cols, rows, cover, timeMs };
}

/**
 * The cover of layer `layer` over a cols × rows grid north-up over the satellite box (SAT), into `out`: its mean is the
 * layer's cover. Uniform without a hint, for a layer that stays below the summit station (fog, valley stratus: the mask
 * cannot see them) and for one based at SKY.satMaxBaseM or higher; otherwise, with a hint, the layer's
 * cover + SKY.satGain · (hint − mean hint), within 0..1, shifted so the mean is the layer's cover. 0 for a missing layer.
 */
export function coverMap(state: SkyState, layer: number, hint: SatHint | null, cols: number, rows: number, out: Float32Array): void {
  const n = cols * rows;
  const l = state.layers[layer];
  if (!l) { out.fill(0, 0, n); return; }
  const cover = clamp01(l.cover);
  const placeable = l.topM > SUMMIT.elev && l.baseM < SKY.satMaxBaseM;   // not fog or valley stratus, not high cloud
  if (!hint || !placeable || cover <= 0 || cover >= 1) { out.fill(cover, 0, n); return; }
  // the hint resampled bilinearly, cell centres aligned
  const at = (c: number, r: number): number => hint.cover[Math.min(hint.rows - 1, Math.max(0, r)) * hint.cols + Math.min(hint.cols - 1, Math.max(0, c))];
  let mean = 0;
  for (let r = 0; r < rows; r++) {
    const y = ((r + 0.5) / rows) * hint.rows - 0.5, r0 = Math.floor(y), fy = y - r0;
    for (let c = 0; c < cols; c++) {
      const x = ((c + 0.5) / cols) * hint.cols - 0.5, c0 = Math.floor(x), fx = x - c0;
      const v = lerp(lerp(at(c0, r0), at(c0 + 1, r0), fx), lerp(at(c0, r0 + 1), at(c0 + 1, r0 + 1), fx), fy);
      out[r * cols + c] = v;
      mean += v;
    }
  }
  mean /= n;
  for (let p = 0; p < n; p++) out[p] = cover + SKY.satGain * (out[p] - mean);
  // the shift that brings the clamped field's mean back to the cover (the mean grows with the shift)
  const meanWith = (k: number): number => { let s = 0; for (let p = 0; p < n; p++) s += clamp01(out[p] + k); return s / n; };
  let lo = -2, hi = 2;
  for (let it = 0; it < 50; it++) {
    const mid = (lo + hi) / 2;
    if (meanWith(mid) < cover) lo = mid; else hi = mid;
  }
  const k = (lo + hi) / 2;
  for (let p = 0; p < n; p++) out[p] = clamp01(out[p] + k);
}
