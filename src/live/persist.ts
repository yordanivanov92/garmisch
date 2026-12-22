/**
 * Saving and restoring the live engine's state (engine.ts) as JSON text.
 */
import { LIVE_VERSION, SOURCE_ORDER, buildSkyInputs, emptyLive, type LiveState, type SourceId, type SourceStatus,
  type StationRows, type XZ } from './engine';
import { RADAR_BOX, base64ToBytes, type RadarSeries } from './radar';
import { AREAS, type Area, type StatusItem } from './resort';
import { trimSkyRows, type SatHint, type SkyRow } from './sky';

// ---------------------------------------------------------------------------------------------------- save / restore

function bytesToBase64(bytes: Uint8Array): string {
  let bin = '';
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(bin);
}

function framesToBase64(f: Uint16Array): string {
  const b = new Uint8Array(f.length * 2);
  const v = new DataView(b.buffer);
  for (let i = 0; i < f.length; i++) v.setUint16(2 * i, f[i], true);
  return bytesToBase64(b);
}

const finiteOrNull = (x: number): number | null => (Number.isFinite(x) ? x : null);

/** The fields of a station row, in the order a saved row (an array) holds them: arrays without the names keep two
 *  stations' rows to about half the text. */
const ROW_KEYS = ['timestamp', 'temperature', 'dew_point', 'relative_humidity', 'precipitation', 'cloud_cover', 'solar', 'sunshine',
  'wind_speed', 'visibility', 'wind_direction', 'condition'] as const;

/**
 * The state as JSON text (under 200 KB with every source held: about 190 KB with the 37 frames of a full radar
 * request, of which 134 KB are the frames, and both stations' 193 hours, 32 KB): radar frames as base64, station rows
 * as arrays of ROW_KEYS, items and the hint as they are held, the servers' time offset. Not kept: the radar series
 * and skies being faded out (a restored state starts with its fades complete), the raw pages (never held), the sky's
 * inputs (rebuilt), requests in flight (a restored state has none).
 */
export function saveLive(state: LiveState): string {
  const r = state.radar;
  const station = (s: StationRows | null): unknown => s && {
    rows: s.rows.map((r) => ROW_KEYS.map((k) => r[k] ?? null)), forecastFromMs: finiteOrNull(s.forecastFromMs),
    lastObservedMs: finiteOrNull(s.lastObservedMs),
  };
  return JSON.stringify({
    version: LIVE_VERSION, revision: state.revision,
    sources: Object.fromEntries(SOURCE_ORDER.map((id) => [id, { ...state.sources[id], inFlightSinceMs: null }])),
    radar: r && {
      timesMs: Array.from(r.timesMs), analysisMs: r.analysisMs, maxRate: r.maxRate, motion: Array.from(r.motion),
      frames: r.frames.map(framesToBase64),
    },
    radarAcceptedMs: state.radarAcceptedMs,
    valley: station(state.valley), summit: station(state.summit), cloudBase: state.cloudBase,
    satellite: state.satellite && {
      cols: state.satellite.cols, rows: state.satellite.rows, timeMs: state.satellite.timeMs, cover: Array.from(state.satellite.cover),
    },
    facilities: state.facilities, parking: state.parking,
    // the rows held are a waiting sky's rows already: keep its offsets, which continue the drift drawn
    driftOffset: state.skyPending?.offset ?? state.driftOffset,
    serverOffsetMs: state.serverOffsetMs, serverCandidateMs: state.serverCandidateMs, serverCandidateHost: state.serverCandidateHost,
  });
}

class Unreadable extends Error {}
const need = (ok: boolean): void => { if (!ok) throw new Unreadable(); };
const isNum = (x: unknown): x is number => typeof x === 'number' && Number.isFinite(x);
const isObj = (x: unknown): x is Record<string, unknown> => typeof x === 'object' && x !== null && !Array.isArray(x);
const numOrNull = (x: unknown): number | null => { need(x === null || isNum(x)); return x as number | null; };
const strOrNull = (x: unknown): string | null => { need(x === null || typeof x === 'string'); return x as string | null; };
const xz = (x: unknown): XZ => { need(isObj(x) && isNum(x.x) && isNum(x.z)); const o = x as Record<string, number>; return { x: o.x, z: o.z }; };

const GROUPS: readonly string[] = ['lifts', 'slopes', 'infrastructure', 'parking'];
const STATES: readonly string[] = ['open', 'limited', 'closed', 'unknown'];

function restoreItems(x: unknown): StatusItem[] | null {
  if (x === null) return null;
  need(Array.isArray(x));
  return (x as unknown[]).map((it) => {
    need(isObj(it));
    const o = it as Record<string, unknown>;
    need(AREAS.includes(o.area as Area) && GROUPS.includes(o.group as string) && STATES.includes(o.state as string));
    for (const k of ['name', 'type', 'hours', 'note', 'ref']) need(typeof o[k] === 'string');
    return { area: o.area, group: o.group, name: o.name, type: o.type, state: o.state, hours: o.hours, note: o.note, ref: o.ref } as StatusItem;
  });
}

function restoreStation(x: unknown): StationRows | null {
  if (x === null) return null;
  need(isObj(x));
  const o = x as Record<string, unknown>;
  need(Array.isArray(o.rows));
  const weather = (o.rows as unknown[]).map((r) => {
    need(Array.isArray(r) && r.length === ROW_KEYS.length);
    return Object.fromEntries(ROW_KEYS.map((k, i) => [k, (r as unknown[])[i]])) as unknown as SkyRow;
  });
  const { rows } = trimSkyRows({ weather });               // throws on a wrong shape
  const forecastFromMs = o.forecastFromMs === null ? Infinity : o.forecastFromMs;
  const lastObservedMs = o.lastObservedMs === null ? -Infinity : o.lastObservedMs;      // null: forecast rows only
  need((isNum(forecastFromMs) || forecastFromMs === Infinity) && (isNum(lastObservedMs) || lastObservedMs === -Infinity));
  need(rows.length > 0);
  return { rows, forecastFromMs: forecastFromMs as number, lastObservedMs: lastObservedMs as number };
}

function restoreRadar(x: unknown): RadarSeries | null {
  if (x === null) return null;
  need(isObj(x));
  const o = x as Record<string, unknown>;
  need(Array.isArray(o.timesMs) && Array.isArray(o.motion) && Array.isArray(o.frames) && isNum(o.analysisMs) && isNum(o.maxRate));
  const times = o.timesMs as unknown[], motion = o.motion as unknown[], frames = o.frames as unknown[];
  need(times.length >= 2 && frames.length === times.length && motion.length === 2 * (times.length - 1));
  need(times.every(isNum) && motion.every(isNum) && times.every((t, i) => i === 0 || (t as number) > (times[i - 1] as number)));
  const cells = RADAR_BOX.rows * RADAR_BOX.cols;
  return {
    timesMs: Float64Array.from(times as number[]),
    frames: frames.map((f) => {
      need(typeof f === 'string');
      const b = base64ToBytes(f as string);
      need(b.length === cells * 2);
      const v = new DataView(b.buffer, b.byteOffset, b.byteLength);
      const out = new Uint16Array(cells);
      for (let i = 0; i < cells; i++) out[i] = v.getUint16(2 * i, true);
      return out;
    }),
    analysisMs: o.analysisMs as number, motion: Float32Array.from(motion as number[]), maxRate: o.maxRate as number,
  };
}

/** A state from saveLive's text; anything unreadable, or saved by another version, gives emptyLive(). */
export function restoreLive(text: string): LiveState {
  try {
    const j: unknown = JSON.parse(text);
    need(isObj(j));
    const o = j as Record<string, unknown>;
    need(o.version === LIVE_VERSION && isNum(o.revision) && isObj(o.sources));
    const sources = {} as Record<SourceId, SourceStatus>;
    for (const id of SOURCE_ORDER) {
      const s = (o.sources as Record<string, unknown>)[id];
      need(isObj(s));
      const q = s as Record<string, unknown>;
      need(isNum(q.failures) && q.failures >= 0 && typeof q.lastError === 'string' && typeof q.summary === 'string'
        && typeof q.refused === 'boolean' && typeof q.clockMoved === 'boolean' && typeof q.stamped === 'boolean');
      sources[id] = {
        lastOkMs: numOrNull(q.lastOkMs), lastTryMs: numOrNull(q.lastTryMs), failures: q.failures as number,
        lastError: q.lastError as string, summary: q.summary as string, dataMs: numOrNull(q.dataMs), stamped: q.stamped as boolean,
        refused: q.refused as boolean,
        inFlightSinceMs: null, clockMoved: q.clockMoved as boolean,
      };
    }
    let satellite: SatHint | null = null;
    if (o.satellite !== null) {
      need(isObj(o.satellite));
      const s = o.satellite as Record<string, unknown>;
      need(isNum(s.cols) && isNum(s.rows) && isNum(s.timeMs) && Array.isArray(s.cover));
      const cover = s.cover as unknown[];
      need(cover.length === (s.cols as number) * (s.rows as number) && cover.every((v) => isNum(v) && v >= 0 && v <= 1));
      satellite = { cols: s.cols as number, rows: s.rows as number, cover: Float32Array.from(cover as number[]), timeMs: s.timeMs as number };
    }
    let cloudBase: LiveState['cloudBase'] = null;
    if (o.cloudBase !== null) {
      need(Array.isArray(o.cloudBase));
      cloudBase = (o.cloudBase as unknown[]).map((c) => {
        need(isObj(c) && isNum(c.timeMs) && isNum(c.aboveStationM));
        const q = c as Record<string, number>;
        return { timeMs: q.timeMs, aboveStationM: q.aboveStationM };
      });
    }
    need(isObj(o.driftOffset));
    const d = o.driftOffset as Record<string, unknown>;
    const valley = restoreStation(o.valley), summit = restoreStation(o.summit);
    const state: LiveState = {
      version: LIVE_VERSION, revision: o.revision as number, sources,
      radar: restoreRadar(o.radar), radarPrevious: null, radarAcceptedMs: numOrNull(o.radarAcceptedMs),
      valley, summit, cloudBase, satellite,
      facilities: restoreItems(o.facilities), parking: restoreItems(o.parking),
      driftOffset: { valley: xz(d.valley), summit: xz(d.summit) },
      skyInputs: buildSkyInputs(valley, summit, cloudBase), skyFading: [], skyAcceptedMs: null, skyPending: null,
      serverOffsetMs: numOrNull(o.serverOffsetMs), serverCandidateMs: numOrNull(o.serverCandidateMs),
      serverCandidateHost: strOrNull(o.serverCandidateHost),
    };
    return state;
  } catch {
    return emptyLive();
  }
}

