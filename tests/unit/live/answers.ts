/**
 * Answers as the live sources send them, built for tests: a Bright Sky radar answer with a rain cell, Bright Sky
 * weather rows, and a small name table of the map. The same encoding as the recorded fixtures (see
 * tests/fixtures/live/README.md); every value is made up.
 */
import { deflateSync } from 'node:zlib';
import { lonLatToWorld, radarToLonLat } from '../../../src/live/geo';
import type { MapNames } from '../../../src/live/names';
import { RADAR_BOX } from '../../../src/live/radar';
import type { SkyRow } from '../../../src/live/sky';

export const MIN = 60_000;
export const HOUR = 3_600_000;
const STEP = 5 * MIN;
const N = RADAR_BOX.rows * RADAR_BOX.cols;

const iso = (ms: number): string => new Date(ms).toISOString().replace('.000Z', '+00:00');
export const floorHour = (t: number): number => Math.floor(t / HOUR) * HOUR;

function encode(values: ArrayLike<number>): string {
  const bytes = new Uint8Array(values.length * 2);
  const view = new DataView(bytes.buffer);
  for (let i = 0; i < values.length; i++) view.setUint16(i * 2, values[i], true);
  return deflateSync(bytes).toString('base64');
}

/** A rain cell round radar cell (col, row): `peak` in 0.01 mm per 5 minutes at its centre. */
export function rainCell(col: number, row: number, peak: number, sigma = 2): Uint16Array {
  const f = new Uint16Array(N);
  for (let r = 0; r < RADAR_BOX.rows; r++) {
    for (let c = 0; c < RADAR_BOX.cols; c++) {
      f[r * RADAR_BOX.cols + c] = Math.round(peak * Math.exp(-((c - col) ** 2 + (r - row) ** 2) / (2 * sigma * sigma)));
    }
  }
  return f;
}

/** A radar answer: `frames` 5 minutes apart, the one at `analysisIndex` measured at `analysisMs`, the rest after it
 *  forecast (the nowcast). */
export function radarBody(frames: ArrayLike<number>[], analysisMs: number, analysisIndex = 12): unknown {
  const t0 = analysisMs - analysisIndex * STEP;
  return {
    radar: frames.map((f, i) => ({
      timestamp: iso(t0 + i * STEP),
      source: `RADARCOMP::RV::${iso(t0 + Math.min(i, analysisIndex) * STEP)}`,
      precipitation_5: encode(f),
    })),
  };
}

/** World position of a radar cell's centre. */
export function cellWorld(col: number, row: number): { x: number; z: number } {
  const ll = radarToLonLat(RADAR_BOX.left + col, RADAR_BOX.top + row);
  return lonLatToWorld(ll.lonDeg, ll.latDeg);
}

/** The UTM kilometre square (EPSG:25832) holding world (x, z). */
export function squareAt(x: number, z: number): { eKm: number; nKm: number } {
  return { eKm: Math.floor((x + 656240) / 1000), nKm: Math.floor((5259800 - z) / 1000) };
}

/** A quiet row with the given changes. */
export function row(tMs: number, o: Partial<SkyRow> = {}): SkyRow {
  return {
    timestamp: iso(tMs), temperature: 0, dew_point: -10, relative_humidity: null, precipitation: 0, cloud_cover: 0,
    solar: null, sunshine: 0, wind_speed: 0, visibility: 50_000, wind_direction: 0, condition: 'dry', ...o,
  };
}

/** A Bright Sky /weather answer: rows before `forecastFromMs` observed, the rest forecast. */
export function weatherBody(rows: SkyRow[], forecastFromMs: number): unknown {
  return {
    weather: rows.map((r) => ({ ...r, source_id: Date.parse(r.timestamp) < forecastFromMs ? 1 : 2 })),
    sources: [{ id: 1, observation_type: 'historical' }, { id: 2, observation_type: 'forecast' }],
  };
}

/**
 * One station's answer at `t`: rows from 20 hours before to 28 hours after, observed up to the hour after `t`; a clear
 * sky until 3 hours after `t`, then (forecast) an overcast one.
 */
export function stationBody(t: number, which: 'valley' | 'summit'): unknown {
  const from = floorHour(t);
  const rows = Array.from({ length: 48 }, (_, i) => from + (i - 20) * HOUR).map((h) => row(h, {
    temperature: which === 'valley' ? 2 : -8, dew_point: which === 'valley' ? -1 : -11,
    cloud_cover: h >= from + 3 * HOUR ? 100 : 0, wind_speed: 10, wind_direction: 240,
  }));
  return weatherBody(rows, from + HOUR);
}

/** A small name table: lifts, pistes and car parks of Garmisch-Classic and the Zugspitze, made up for tests. */
export const NAMES: MapNames = {
  names: [
    { id: 'lift:kreuzeck', kind: 'lift', name: 'Kreuzeckbahn', ref: '', area: 'garmisch-classic' },
    { id: 'lift:hausberg', kind: 'lift', name: 'Hausbergbahn', ref: '', area: 'garmisch-classic', sections: ['lift:hausberg', 'lift:hausberg-top'] },
    { id: 'lift:alpspitz', kind: 'lift', name: 'Alpspitzbahn', ref: '', area: 'garmisch-classic' },
    { id: 'lift:seilbahn', kind: 'lift', name: 'Seilbahn Zugspitze', ref: '', area: 'zugspitze' },
    { id: 'nomap:zahnradbahn', kind: 'lift', name: 'Zahnradbahn', ref: '', area: 'zugspitze', sections: [] },
    { id: 'piste:kandahar', kind: 'piste', name: 'Kandahar', ref: '1', area: 'garmisch-classic' },
    { id: 'piste:horn', kind: 'piste', name: 'Horn', ref: '2', area: 'garmisch-classic' },
    { id: 'carpark:kreuzeck', kind: 'parking', name: 'Parkplatz Kreuzeck', ref: '', area: 'garmisch-classic' },
    { id: 'carpark:hausberg', kind: 'parking', name: 'Parkplatz Hausberg', ref: '', area: 'garmisch-classic' },
  ],
  lifts: [
    { id: 'lift:kreuzeck', type: 'gondola', lengthM: 2300, area: 'garmisch-classic', open: false, role: 'access' },
    { id: 'lift:hausberg', type: 'gondola', lengthM: 1900, area: 'garmisch-classic', open: false, role: 'access' },
    { id: 'lift:alpspitz', type: 'cable_car', lengthM: 3800, area: 'garmisch-classic', open: false, role: 'access' },
    { id: 'lift:seilbahn', type: 'cable_car', lengthM: 4500, area: 'zugspitze', open: false, role: 'access' },
    { id: 'nomap:zahnradbahn', type: 'Zahnradbahn', area: 'zugspitze', open: false, role: 'access' },
  ],
  pistes: [
    { id: 'piste:kandahar', area: 'garmisch-classic', lengthM: 3500, difficulty: 'advanced' },
    { id: 'piste:horn', area: 'garmisch-classic', lengthM: 2000, difficulty: 'easy' },
  ],
};
