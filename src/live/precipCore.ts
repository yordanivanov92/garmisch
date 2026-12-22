/**
 * The rain and snow layer's questions to the live core (src/live/precipLayer.ts draws the answers): rain or snow at a
 * height from the two stations, the kind a tap card names, whether the shown time has radar, and the fixed test rains.
 * Loaded with the layer's first use only (a chunk of its own with the core), so the main bundle does not carry the core.
 *
 * Rain or snow is decided as the snow model does it (global constraints): the stations' temperature and humidity at the
 * time, each lapsed to the height (snow/weather.ts lapse), the wet-bulb temperature there (snow/point.ts wetBulbAt), and
 * the radar's split of a rate by it (radar.ts precipKind); never a fixed snow line. Pure: time and data are arguments.
 */
import { wetBulbAt } from '../snow/point';
import { P } from '../snow/params';
import { lapse, rhFromDewPoint } from '../snow/weather';
import { rowValueAt } from './busy';
import { NOTICES, type LiveSnapshot, type XZ } from './engine';
import { MM_PER_H, RADAR_BOX, precipKind, worldToCell, type RadarSeries } from './radar';
import type { SkyRow } from './sky';

export { RADAR_BOX, worldToCell } from './radar';
export { createSampler } from './sampler';

/** What a tap card says of the precipitation: 'unknown' when the stations do not tell rain from snow at the time. */
export type PrecipKindName = 'rain' | 'snow' | 'mixed' | 'none' | 'unknown';

/** A station's air: temperature (°C) and relative humidity (0..1). */
export interface StationAir { tempC: number; rh: number }
/** The air at both stations at one time. */
export interface PrecipAir { valley: StationAir; summit: StationAir }

/** The parts of a snapshot the radar questions read (the sampler's precipAt and precipFrame). */
export type RadarView = Pick<LiveSnapshot, 'radar' | 'radarPrevious' | 'radarWeight'>;

/** Below this rate (mm/h) a tap card calls it dry. */
export const DRY_MMH = 0.05;
/** A snow share at or above this is snow, at or below 1 − this rain; between, mixed. */
const PURE_SHARE = 0.95;

/** A station's air at tMs from its rows (interpolated between them, as busy.ts does); NaN parts where unknown. */
function stationAir(rows: SkyRow[], tMs: number): StationAir {
  const tempC = rowValueAt(rows, 'temperature', tMs);
  const rh = rowValueAt(rows, 'relative_humidity', tMs);
  return { tempC, rh: Number.isFinite(rh) ? Math.min(1, Math.max(0, rh / 100)) : rhFromDewPoint(tempC, rowValueAt(rows, 'dew_point', tMs)) };
}

/** Both stations' air at tMs from the snapshot's station rows; null when either is not known then. */
export function airAt(rows: { valley: SkyRow[]; summit: SkyRow[] } | null, tMs: number): PrecipAir | null {
  if (!rows) return null;
  const valley = stationAir(rows.valley, tMs), summit = stationAir(rows.summit, tMs);
  const known = (a: StationAir): boolean => Number.isFinite(a.tempC) && Number.isFinite(a.rh);
  return known(valley) && known(summit) ? { valley, summit } : null;
}

/** The share of precipitation falling as snow at height h (m), 0..1: the wet-bulb temperature there, split by precipKind. */
export function snowShareAt(air: PrecipAir, h: number): number {
  const tw = wetBulbAt(lapse(air.valley.tempC, air.summit.tempC, h), lapse(air.valley.rh, air.summit.rh, h), h);
  return precipKind(1, tw).snow;
}

/**
 * snowShareAt before its clamp to 0..1: straight in the wet-bulb temperature, which bends little with height, so a coarse
 * table of it, clamped after interpolating, holds the rain/snow line (skyGlsl.ts shareFromTable).
 */
export function snowShareRaw(air: PrecipAir, h: number): number {
  const tw = wetBulbAt(lapse(air.valley.tempC, air.summit.tempC, h), lapse(air.valley.rh, air.summit.rh, h), h);
  return (P.rainAllTw - tw) / (P.rainAllTw - P.snowAllTw);
}

/** The wind (m/s, world x and z) at height h (m), between the stations' as the snow model lapses its weather. */
export function windAt(valley: XZ, summit: XZ, h: number, out: XZ = { x: 0, z: 0 }): XZ {
  out.x = lapse(valley.x, summit.x, h); out.z = lapse(valley.z, summit.z, h);
  return out;
}

/** The kind a card names for a rate (mm/h) and a snow share (NaN: not known). */
export function kindOf(rateMmH: number, share: number): PrecipKindName {
  if (!(rateMmH >= DRY_MMH)) return 'none';
  if (!Number.isFinite(share)) return 'unknown';
  return share >= PURE_SHARE ? 'snow' : share <= 1 - PURE_SHARE ? 'rain' : 'mixed';
}

/**
 * Whether the time chip says there is no radar for the shown time: the radar is not available then (beyond its frames,
 * or gone), and it is not merely still on its way (never arrived and never failed).
 */
export function noRadarNote(snap: Pick<LiveSnapshot, 'ages' | 'notices'>, available: boolean): boolean {
  if (available) return false;
  return snap.ages.radar.state !== 'never' || snap.notices.includes(NOTICES.radarUnavailable);
}

// ---------------------------------------------------------------------------------------------------- test rains

export type TestRain = 'none' | 'rain-east' | 'rain-steady' | 'showers' | 'snow-light' | 'snow-all' | 'snow-heavy' | 'mixed-by-height';

/** A fixed precipitation for tests and pictures: a radar view, the stations' air, the winds and the veil's top. */
export interface TestRainData {
  view: RadarView;
  air: PrecipAir;
  windValley: XZ; windSummit: XZ;
  /** The veil's top (m): the cloud base the rain falls from. */
  topM: number;
}

/** World (x, z) of box-local cell (col, row): the inverse of worldToCell (affine). */
function cellToWorld(col: number, row: number): XZ {
  const o = worldToCell(0, 0), ex = worldToCell(1, 0), ez = worldToCell(0, 1);
  const a = ex.col - o.col, b = ez.col - o.col, c = ex.row - o.row, d = ez.row - o.row;
  const det = a * d - b * c;
  const dc = col - o.col, dr = row - o.row;
  return { x: (d * dc - b * dr) / det, z: (a * dr - c * dc) / det };
}

/** A radar series whose every frame is `rates` (mm/h per cell, north row first), at every time; measured, not forecast. */
function fixedSeries(rates: Float32Array): RadarSeries {
  const f = new Uint16Array(rates.length);
  for (let k = 0; k < f.length; k++) f[k] = Math.round(rates[k] / MM_PER_H);
  return { timesMs: new Float64Array([-8.64e15, 8.64e15]), frames: [f, f], analysisMs: 8.64e15, motion: new Float32Array(2), maxRate: Math.max(...rates) };
}

/** The showers of the 'showers' test rain: centre (radar column, row), radius (cells) and the rate at the centre (mm/h),
 *  each falling off to dry cells between it and the next (one near the classic view's target, one beyond Farchant's). */
const SHOWERS: readonly (readonly [number, number, number, number])[] = [
  [14.6, 24.4, 1.7, 5], [15.6, 18.2, 1.6, 8], [8.6, 21.2, 1.9, 3], [22.4, 23.6, 1.5, 4], [21.0, 13.4, 1.8, 6],
  [9.0, 14.6, 1.5, 2], [19.6, 29.4, 2.0, 3], [25.6, 13.0, 1.5, 3],
];
/** The rate (mm/h) of 'showers' at a cell. */
function showerRate(col: number, row: number): number {
  let r = 0;
  for (const [c0, r0, size, peak] of SHOWERS) r = Math.max(r, peak * Math.exp(-1.2 * (((col - c0) ** 2 + (row - r0) ** 2) / size ** 2)));
  return r >= 0.15 ? r : 0;
}

/**
 * The test rains, on the real map and the fixture map alike (both centred on world (0, 0)):
 *   none             measured dry everywhere;
 *   rain-east        3 mm/h in every radar cell whose centre lies east of a front near x = 0 (so the edge is a staircase
 *                    of whole cells: the worst case for squares), warm enough for rain up to the summits;
 *   rain-steady      2 mm/h everywhere, as warm;
 *   showers          separate showers of 2 to 5 cells across with dry cells between them (SHOWERS), as warm;
 *   snow-all         1.5 mm/h everywhere (moderate), cold enough for snow down to the valley;
 *   snow-light, snow-heavy   the same at 0.4 and 6 mm/h;
 *   mixed-by-height  2 mm/h everywhere, +4 °C in the valley and −2 °C at the summit: rain below, snow above.
 */
export function testRain(kind: TestRain): TestRainData {
  const { rows, cols } = RADAR_BOX;
  const even: Partial<Record<TestRain, number>> = { none: 0, 'rain-steady': 2, 'snow-light': 0.4, 'snow-all': 1.5, 'snow-heavy': 6, 'mixed-by-height': 2 };
  const rates = new Float32Array(rows * cols);
  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < cols; c++) {
      const w = cellToWorld(c, r);
      rates[r * cols + c] = kind === 'rain-east' ? (w.x > 300 * Math.sin(w.z / 2900) ? 3 : 0)
        : kind === 'showers' ? showerRate(c, r) : even[kind] ?? 0;
    }
  }
  const air = (vt: number, vrh: number, st: number, srh: number): PrecipAir =>
    ({ valley: { tempC: vt, rh: vrh }, summit: { tempC: st, rh: srh } });
  const series = fixedSeries(rates);
  const view: RadarView = { radar: series, radarPrevious: null, radarWeight: 1 };
  switch (kind) {
    case 'none':
    case 'rain-east':
    case 'rain-steady':
    case 'showers':
      return { view, air: air(9, 0.85, 3, 0.9), windValley: { x: 1.5, z: 0.5 }, windSummit: { x: 7, z: 2 }, topM: 2600 };
    case 'snow-light':
    case 'snow-all':
    case 'snow-heavy':
      return { view, air: air(-3, 0.9, -11, 0.9), windValley: { x: 1, z: 0.5 }, windSummit: { x: 6, z: 3 }, topM: 3400 };
    case 'mixed-by-height':
      return { view, air: air(4, 0.75, -2, 0.75), windValley: { x: 2, z: 1 }, windSummit: { x: 8, z: 2 }, topM: 3400 };
  }
}
