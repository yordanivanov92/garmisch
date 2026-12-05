/**
 * Hourly weather forcing for the snow model, built from Bright Sky rows of the valley and the summit station, and the
 * humidity, wet-bulb and height helpers that go with it.
 *
 * Bright Sky's `precipitation` and `solar` are totals of the 60 minutes before a row's timestamp; an hour of the
 * forcing is named by its start, so hour H takes them from the row at H + 1 h. Temperature, humidity, cloud and wind are
 * the values at the row's timestamp. The hour before the first forecast row therefore takes its precipitation and
 * sunlight from that forecast row: it is the forcing's first hour that is not observed (Forcing.observedUntil).
 */
import { DataError } from '../data/load';
import { MAGNUS, P, SUMMIT, VALLEY } from './params';

const HOUR = 3_600_000;

/** Bits of Forcing.filled: set where the hour's value was filled (at either station) rather than read. */
export const FILL_TEMPERATURE = 1;
export const FILL_HUMIDITY = 2;
export const FILL_PRECIP = 4;
export const FILL_CLOUD = 8;
export const FILL_WIND = 16;

/** Hourly forcing as a structure of arrays, one entry per hour from t0. */
export interface Forcing {
  /** Epoch ms of the first hour; n hours in all. */
  t0: number; n: number;
  /** Air temperature (°C), valley and summit. */
  tV: Float32Array; tS: Float32Array;
  /** Relative humidity, 0..1. */
  rhV: Float32Array; rhS: Float32Array;
  /** Precipitation in the hour (mm), valley. */
  precipV: Float32Array;
  /** Cloud cover, 0..1. */
  cloudV: Float32Array; cloudS: Float32Array;
  /** Mean global radiation over the hour on a horizontal surface at the summit (W/m²); NaN where not measured. */
  solarS: Float32Array;
  /**
   * Wind speed at the summit (m/s). Not used by the snow model, so not required: filled like the other fields where some
   * hours have it, NaN throughout when none has.
   */
  windS: Float32Array;
  /** FILL_* bits: set where a value was filled. */
  filled: Uint8Array;
  /**
   * Epoch ms, a whole hour: the end of the last hour whose every value is observed. The hour starting here takes its
   * precipitation and sunlight from the first forecast row (an hour later), so from here on the forcing is forecast.
   */
  observedUntil: number;
}

/** The fields of a Bright Sky /weather row the model reads (default `dwd` units). */
export interface BrightSkyRow {
  timestamp: string; temperature: number | null; dew_point: number | null; relative_humidity: number | null;
  precipitation: number | null; cloud_cover: number | null; solar: number | null; sunshine: number | null; wind_speed: number | null;
}

const ROW_NUMBERS = ['temperature', 'dew_point', 'relative_humidity', 'precipitation', 'cloud_cover', 'solar', 'sunshine', 'wind_speed'] as const;

/** The request for a station's hourly weather from `from` to `to` (both included), in Bright Sky's default units. */
export function brightSkyUrl(dwd: string, from: Date, to: Date): string {
  const iso = (d: Date) => d.toISOString().replace(/\.\d{3}Z$/, 'Z');
  return `https://api.brightsky.dev/weather?dwd_station_id=${dwd}&date=${iso(from)}&last_date=${iso(to)}`;
}

/** The rows of a Bright Sky /weather response, keeping only the BrightSkyRow fields. Throws DataError on a wrong shape. */
export function trimRows(json: unknown): BrightSkyRow[] {
  const weather = json !== null && typeof json === 'object' ? (json as { weather?: unknown }).weather : undefined;
  if (!Array.isArray(weather)) throw new DataError('Bright Sky response: "weather" is not an array');
  return weather.map((row: unknown, i) => {
    if (row === null || typeof row !== 'object') throw new DataError(`Bright Sky response: row ${i} is not an object`);
    const r = row as Record<string, unknown>;
    if (typeof r.timestamp !== 'string' || Number.isNaN(Date.parse(r.timestamp))) {
      throw new DataError(`Bright Sky response: row ${i} has no valid timestamp`);
    }
    const out = { timestamp: r.timestamp } as BrightSkyRow;
    for (const key of ROW_NUMBERS) {
      const v = r[key] ?? null;
      if (v !== null && (typeof v !== 'number' || !Number.isFinite(v))) {
        throw new DataError(`Bright Sky response: row ${i} ${key} is ${JSON.stringify(v)}, expected a number or null`);
      }
      out[key] = v;
    }
    return out;
  });
}

/** Relative humidity (0..1) from air temperature and dew point (°C), Magnus over water (params.ts MAGNUS); at most 1. */
export function rhFromDewPoint(tC: number, tdC: number): number {
  return Math.min(1, Math.exp((MAGNUS.b * tdC) / (MAGNUS.c + tdC) - (MAGNUS.b * tC) / (MAGNUS.c + tC)));
}

/**
 * A quantity at height `elev` (m) from its valley and summit values: linear in height between the two stations,
 * extended by at most P.lapseExtendM beyond either station and held from there. Inversions follow the stations.
 */
export function lapse(valley: number, summit: number, elev: number): number {
  const h = Math.min(SUMMIT.elev + P.lapseExtendM, Math.max(VALLEY.elev - P.lapseExtendM, elev));
  if (h === VALLEY.elev) return valley;
  if (h === SUMMIT.elev) return summit;
  return valley + ((summit - valley) * (h - VALLEY.elev)) / (SUMMIT.elev - VALLEY.elev);
}

/** Rows keyed by the epoch ms of their hour; a second row for the same hour only fills fields the first left null. */
function byHour(rows: BrightSkyRow[]): Map<number, BrightSkyRow> {
  const out = new Map<number, BrightSkyRow>();
  for (const row of rows) {
    const hour = Math.floor(Date.parse(row.timestamp) / HOUR) * HOUR;
    const seen = out.get(hour);
    if (!seen) { out.set(hour, row); continue; }
    const merged = { ...seen };
    for (const key of ROW_NUMBERS) merged[key] ??= row[key];
    out.set(hour, merged);
  }
  return out;
}

/** NaN-for-missing series of one field, from the row of each hour (offset 1: from the row an hour later). */
function series(rows: Map<number, BrightSkyRow>, t0: number, n: number, field: typeof ROW_NUMBERS[number], scale: number, offset = 0): Float64Array {
  const out = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    const v = rows.get(t0 + (i + offset) * HOUR)?.[field];
    out[i] = v === null || v === undefined ? NaN : v * scale;
  }
  return out;
}

/** Runs of missing values: [first index, length]. */
function gaps(x: Float64Array): [number, number][] {
  const out: [number, number][] = [];
  for (let i = 0; i < x.length; i++) {
    if (!Number.isNaN(x[i])) continue;
    let j = i;
    while (j < x.length && Number.isNaN(x[j])) j++;
    out.push([i, j - i]);
    i = j;
  }
  return out;
}

/** Fills gaps of at most P.fillMaxInterpHours that have a value on both sides by linear interpolation. */
function interpolateShort(x: Float64Array, filled: Uint8Array, bit: number): void {
  for (const [a, len] of gaps(x)) {
    if (len > P.fillMaxInterpHours || a === 0 || a + len === x.length) continue;
    const lo = x[a - 1];
    const hi = x[a + len];
    for (let k = 0; k < len; k++) {
      x[a + k] = lo + ((hi - lo) * (k + 1)) / (len + 1);
      filled[a + k] |= bit;
    }
  }
}

/**
 * Fills every remaining gap with the last value before it (a gap at the start: the first value after it). With no value
 * at all: throws DataError naming `name`, or, for an optional field (`name` null), leaves it NaN.
 */
function hold(x: Float64Array, filled: Uint8Array, bit: number, name: string | null): void {
  for (const [a, len] of gaps(x)) {
    if (a === 0 && len === x.length) {
      if (name === null) return;
      throw new DataError(`weather: no ${name} value at all`);
    }
    const v = a === 0 ? x[len] : x[a - 1];
    for (let k = 0; k < len; k++) {
      x[a + k] = v;
      filled[a + k] |= bit;
    }
  }
}

/**
 * Fills both temperature series: short gaps by interpolation; longer ones from the other station plus the mean
 * difference between the stations over the season before the gap; what is left (both stations missing) is held.
 */
function fillTemperatures(tV: Float64Array, tS: Float64Array, filled: Uint8Array): void {
  const n = tV.length;
  const sumBefore = new Float64Array(n + 1);     // sum of (summit − valley) over hours < i where both were read
  const countBefore = new Uint32Array(n + 1);
  for (let i = 0; i < n; i++) {
    const both = !Number.isNaN(tV[i]) && !Number.isNaN(tS[i]);
    sumBefore[i + 1] = sumBefore[i] + (both ? tS[i] - tV[i] : 0);
    countBefore[i + 1] = countBefore[i] + (both ? 1 : 0);
  }
  const meanDiffBefore = (i: number): number => {
    if (countBefore[i] > 0) return sumBefore[i] / countBefore[i];
    if (countBefore[n] > 0) return sumBefore[n] / countBefore[n];   // gap at the start: the season's mean
    return P.lapseStdKPerM * (SUMMIT.elev - VALLEY.elev);
  };
  interpolateShort(tV, filled, FILL_TEMPERATURE);
  interpolateShort(tS, filled, FILL_TEMPERATURE);
  const otherV = tV.slice();
  const otherS = tS.slice();
  for (const [x, other, sign] of [[tV, otherS, -1], [tS, otherV, 1]] as const) {
    for (const [a, len] of gaps(x)) {
      const d = sign * meanDiffBefore(a);
      for (let k = a; k < a + len; k++) {
        if (Number.isNaN(other[k])) continue;
        x[k] = other[k] + d;
        filled[k] |= FILL_TEMPERATURE;
      }
    }
  }
  hold(tV, filled, FILL_TEMPERATURE, 'valley temperature');
  hold(tS, filled, FILL_TEMPERATURE, 'summit temperature');
}

/** Relative humidity (0..1) from `relative_humidity`, else from the dew point and the (filled) temperature. */
function humidity(rows: Map<number, BrightSkyRow>, t0: number, t: Float64Array): Float64Array {
  const out = new Float64Array(t.length);
  for (let i = 0; i < t.length; i++) {
    const row = rows.get(t0 + i * HOUR);
    if (row?.relative_humidity != null) out[i] = Math.min(1, Math.max(0, row.relative_humidity / 100));
    else if (row?.dew_point != null) out[i] = rhFromDewPoint(row.temperature ?? t[i], row.dew_point);
    else out[i] = NaN;
  }
  return out;
}

/** Fills a series by interpolation over short gaps and holding over long ones (`name` null: optional, see hold). */
function fill(x: Float64Array, filled: Uint8Array, bit: number, name: string | null): Float64Array {
  interpolateShort(x, filled, bit);
  hold(x, filled, bit, name);
  return x;
}

/**
 * The gap-free hourly forcing from the valley's and the summit's rows, from the first hour either station has to the
 * last. Hours missing at a station are created; missing values are filled (see Forcing.filled): interpolated over
 * gaps of up to P.fillMaxInterpHours, otherwise held (temperature: from the other station); missing precipitation
 * is 0. Summit radiation is not filled (NaN); summit wind is optional (NaN when no hour has it). Summit precipitation
 * and valley radiation are never read. `firstForecastAt` is the timestamp of the first row that is forecast rather than
 * observed (the earlier of the two stations'); the forcing's observations end an hour before it (Forcing.observedUntil).
 */
export function buildForcing(valley: BrightSkyRow[], summit: BrightSkyRow[], firstForecastAt: Date): Forcing {
  const v = byHour(valley);
  const s = byHour(summit);
  const hours = [...v.keys(), ...s.keys()];
  if (hours.length === 0) throw new DataError('weather: no rows');
  let t0 = Infinity;
  let last = -Infinity;
  for (const h of hours) { t0 = Math.min(t0, h); last = Math.max(last, h); }
  const n = (last - t0) / HOUR + 1;
  const filled = new Uint8Array(n);

  const tV = series(v, t0, n, 'temperature', 1);
  const tS = series(s, t0, n, 'temperature', 1);
  fillTemperatures(tV, tS, filled);

  const precipV = series(v, t0, n, 'precipitation', 1, 1);
  for (let i = 0; i < n; i++) {
    if (!Number.isNaN(precipV[i])) continue;
    precipV[i] = 0;
    filled[i] |= FILL_PRECIP;
  }

  return {
    t0, n,
    tV: Float32Array.from(tV),
    tS: Float32Array.from(tS),
    rhV: Float32Array.from(fill(humidity(v, t0, tV), filled, FILL_HUMIDITY, 'valley humidity')),
    rhS: Float32Array.from(fill(humidity(s, t0, tS), filled, FILL_HUMIDITY, 'summit humidity')),
    precipV: Float32Array.from(precipV),
    cloudV: Float32Array.from(fill(series(v, t0, n, 'cloud_cover', 0.01), filled, FILL_CLOUD, 'valley cloud cover')),
    cloudS: Float32Array.from(fill(series(s, t0, n, 'cloud_cover', 0.01), filled, FILL_CLOUD, 'summit cloud cover')),
    solarS: Float32Array.from(series(s, t0, n, 'solar', 1000, 1)),
    windS: Float32Array.from(fill(series(s, t0, n, 'wind_speed', 1 / 3.6), filled, FILL_WIND, null)),
    filled,
    observedUntil: Math.floor(firstForecastAt.getTime() / HOUR) * HOUR - HOUR,
  };
}
