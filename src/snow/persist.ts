/**
 * The snow engine's saved form: the parts save() returns and restore() reads, their byte layout and every check made on
 * reading them. The engine (engine.ts) decides what is saved; this module only encodes and decodes it.
 *
 * A part: 'GSNC' (current) or 'GSNS' (snapshot), u16 format 2, u16 0, u32 length, u32 CRC-32 of the bytes after it, the
 * grid's fingerprint (8 bytes), u32 JSON length, the JSON header, zero padding to 4 bytes, then float32 data: the grid's
 * swe, rho, albedo, fresh (w·h each), sweP, rhoP, albedoP (piste cells only, in cell order), then each station point's
 * seven values. All little-endian. The current part's JSON header holds the status, the readings, the skipped ones, the
 * hour records, and the readings pending for a forcing that reaches the state (`pending`: [station, at, depthCm]).
 */
import { DataError } from '../data/load';
import { crc32, fnv1a } from './checksum';
import type { SnowGrid } from './grid';
import { STATIONS, type Reading } from './observations';

const HOUR = 3_600_000;

/** A snapshot part: its hour, its id, and its bytes. An id names the same bytes for good. */
export interface SavedSnapshot { at: number; id: string; bytes: Uint8Array }

/**
 * What save() returns: the changes to a caller's store of parts, which holds one current part and snapshot parts by id.
 * To bring the store up to date:
 * - replace its current part with `current`;
 * - store each of `newSnapshots` under its id;
 * - delete each stored snapshot whose id is not in `keep`.
 * The store then holds exactly what restore() takes (SavedParts): `current`, and the parts of `keep` in that order.
 * `newSnapshots` holds the snapshots of `keep` whose bytes this engine has not returned before (since it was made or
 * restored); the engine keeps only their ids, not their bytes. If a store failed to write them, save({ allSnapshots:
 * true }) returns the bytes of every snapshot in `keep`. Every part carries a magic, the format version, its length, a
 * CRC-32 and the grid's fingerprint.
 */
export interface Saved {
  version: 2;
  grid: { w: number; h: number; fingerprint: string };
  /** The present state, the readings and the status: changes with every update. */
  current: Uint8Array;
  /** The snapshots the state consists of, oldest first. */
  keep: { at: number; id: string }[];
  /** The bytes of the snapshots of `keep` not returned by an earlier save(), oldest first. */
  newSnapshots: SavedSnapshot[];
}

/** What restore() takes: the current part and every snapshot part of the save's `keep`, in that order. */
export interface SavedParts {
  version: 2;
  grid: { w: number; h: number; fingerprint: string };
  current: Uint8Array;
  snapshots: SavedSnapshot[];
}

/** The engine's counters at a frozen state's hour. */
export interface FrozenMeta { hour: number; doneThrough: number; correctedAt: number | null; filledHours: number; quietReadings: number }

/** A saved state (snapshot or hourly copy), never changed: the piste layer only for the piste cells, the points packed. */
export interface Frozen extends FrozenMeta {
  swe: Float32Array; rho: Float32Array; albedo: Float32Array; fresh: Float32Array;
  sweP: Float32Array; rhoP: Float32Array; albedoP: Float32Array;
  /** Per station point, its seven values in POINT_ARRAYS order. */
  points: Float32Array;
}

/** A station point's depth (cm) at the start of an hour, before its correction, and whether the hour was applied. */
export interface HourRecord { hour: number; depthCm: number[]; applied: boolean }

/** The values of a station point, in the order a Frozen packs them. */
export const POINT_ARRAYS = ['swe', 'rho', 'albedo', 'sweP', 'rhoP', 'albedoP', 'fresh'] as const;

/** Readings in time order, then by station. */
export const byTime = (a: Reading, b: Reading): number => a.at - b.at || (a.station < b.station ? -1 : a.station > b.station ? 1 : 0);

/** What the current part holds besides its state. */
export interface CurrentPart {
  seasonStart: number; observedUntil: number;
  /** The station points' keys, in the order of the state's points. */
  stations: readonly string[];
  /** Sorted by byTime. */
  readings: Reading[];
  isSkipped: (r: Reading) => boolean;
  records: HourRecord[];
  /** Readings waiting for a forcing that reaches the state (SnowStatus.pendingReadings). */
  pending: Reading[];
  state: Frozen;
}

/** The saved state as read back. */
export interface Decoded {
  seasonStart: number; observedUntil: number;
  readings: Reading[];
  /** Per reading, whether it was skipped. */
  skipped: boolean[];
  records: HourRecord[];
  pending: Reading[];
  current: Frozen;
  snapshots: Frozen[];
  ids: string[];
}

const floorHour = (ms: number): number => Math.floor(ms / HOUR) * HOUR;
const iso = (ms: number): string => new Date(ms).toISOString();
const hex8 = (v: number): string => v.toString(16).padStart(8, '0');
const align4 = (n: number): number => Math.ceil(n / 4) * 4;

/** 16 hex digits naming a grid: its size, its cells' heights and which cells hold piste. */
export function gridFingerprint(g: SnowGrid): string {
  const n = g.w * g.h;
  const bytes = new Uint8Array(8 + 4 * n + Math.ceil(n / 8));
  const dv = new DataView(bytes.buffer);
  dv.setUint32(0, g.w, true);
  dv.setUint32(4, g.h, true);
  for (let i = 0; i < n; i++) dv.setFloat32(8 + 4 * i, g.elev[i], true);
  for (let i = 0; i < n; i++) if (g.piste[i] > 0) bytes[8 + 4 * n + (i >> 3)] |= 1 << (i & 7);
  return hex8(crc32(bytes)) + hex8(fnv1a(bytes));
}

// Float data is stored in the platform's byte order; every platform the app runs on is little-endian.
const LITTLE_ENDIAN = new Uint8Array(Uint16Array.of(1).buffer)[0] === 1;
export const FORMAT = 2;
const MAGIC_CURRENT = 'GSNC';
const MAGIC_SNAPSHOT = 'GSNS';
/** Part header: magic (4), format (u16), 0 (u16), length (u32), CRC-32 of what follows it (u32), fingerprint (8), JSON length (u32). */
const PART_HEAD = 28;

const metaOf = (f: FrozenMeta): FrozenMeta => ({ hour: f.hour, doneThrough: f.doneThrough, correctedAt: f.correctedAt,
  filledHours: f.filledHours, quietReadings: f.quietReadings });

/** The current part's bytes. */
export function encodeCurrent(fingerprint: string, c: CurrentPart): Uint8Array {
  if (!LITTLE_ENDIAN) throw new RangeError('snow engine: saving needs a little-endian platform');
  const head = {
    seasonStart: c.seasonStart, observedUntil: c.observedUntil, stations: c.stations,
    readings: c.readings.map((r) => [r.station, r.at, r.depthCm, c.isSkipped(r) ? 1 : 0]),
    records: c.records.map((r) => [r.hour, r.applied ? 1 : 0, r.depthCm]),
    pending: c.pending.map((r) => [r.station, r.at, r.depthCm]),
    core: metaOf(c.state),
  };
  return encodePart(MAGIC_CURRENT, fingerprint, head, c.state);
}

/** A snapshot part, with its id. */
export function encodeSnapshot(fingerprint: string, f: Frozen): SavedSnapshot {
  if (!LITTLE_ENDIAN) throw new RangeError('snow engine: saving needs a little-endian platform');
  const bytes = encodePart(MAGIC_SNAPSHOT, fingerprint, { core: metaOf(f) }, f);
  return { at: f.hour, id: `${f.hour}-${hex8(new DataView(bytes.buffer).getUint32(12, true))}`, bytes };
}

/**
 * The state saved in `saved`, for `grid`, with station points `stations` and readings of the stations in `kept`. Throws
 * DataError on a wrong version or grid (size or fingerprint), and on any part whose magic, format, length, checksum,
 * fingerprint, header or values are not right; every length is checked before anything is allocated from it.
 */
export function decodeParts(grid: SnowGrid, saved: SavedParts, layout: { stations: readonly string[]; kept: ReadonlySet<string> }): Decoded {
  const fail = (why: string): never => { throw new DataError(`saved snow state: ${why}`); };
  if (!LITTLE_ENDIAN) throw new RangeError('snow engine: restoring needs a little-endian platform');
  if (saved?.version !== FORMAT) fail(`version ${String(saved?.version)}, expected ${FORMAT}`);
  if (saved.grid?.w !== grid.w || saved.grid?.h !== grid.h) fail(`for a ${saved.grid?.w} × ${saved.grid?.h} grid, not ${grid.w} × ${grid.h}`);
  const fingerprint = gridFingerprint(grid);
  if (saved.grid.fingerprint !== fingerprint) fail(`for another grid (fingerprint ${saved.grid.fingerprint}, this grid ${fingerprint})`);
  if (!Array.isArray(saved.snapshots)) fail('snapshots are not a list');
  let pisteCells = 0;
  for (let i = 0; i < grid.w * grid.h; i++) if (grid.piste[i] > 0) pisteCells++;
  const { stations, kept } = layout;
  const floats = 4 * grid.w * grid.h + 3 * pisteCells + POINT_ARRAYS.length * stations.length;

  const current = readPart(saved.current, MAGIC_CURRENT, fingerprint, floats, 'current state');
  const head = current.head;
  const num = (v: unknown, what: string): number => (typeof v === 'number' && Number.isFinite(v) ? v : fail(`${what} is ${JSON.stringify(v)}`));
  const hour = (v: unknown, what: string): number => {
    const h = num(v, what);
    return floorHour(h) === h ? h : fail(`${what} ${h} is not a whole hour`);
  };
  const start = hour(head.seasonStart, 'season start');
  const observedUntil = hour(head.observedUntil, 'observed until');
  if (JSON.stringify(head.stations) !== JSON.stringify(stations)) fail(`stations ${JSON.stringify(head.stations)} are not ${JSON.stringify(stations)}`);
  if (!Array.isArray(head.readings) || !Array.isArray(head.records)) fail('readings or records are not lists');
  const readings: Reading[] = [];
  const skipped: boolean[] = [];
  for (const [k, item] of (head.readings as unknown[]).entries()) {
    const v = Array.isArray(item) ? item : [];
    const station = typeof v[0] === 'string' ? v[0] : '';
    if (v.length !== 4 || !kept.has(station)) fail(`reading ${k} is ${JSON.stringify(item)}`);
    const r: Reading = { station, elev: STATIONS[station].elev, at: num(v[1], `reading ${k} time`), depthCm: num(v[2], `reading ${k} depth`) };
    if (!(r.depthCm >= 0) || r.at < start || (v[3] !== 0 && v[3] !== 1)) fail(`reading ${k} is ${JSON.stringify(item)}`);
    if (k > 0 && byTime(readings[k - 1], r) >= 0) fail(`reading ${k} is out of order or listed twice`);
    readings.push(r);
    skipped.push(v[3] === 1);
  }
  const records: HourRecord[] = (head.records as unknown[]).map((item, k) => {
    const v = Array.isArray(item) ? item : [];
    const depths = Array.isArray(v[2]) ? (v[2] as unknown[]) : [];
    if (v.length !== 3 || (v[1] !== 0 && v[1] !== 1) || depths.length !== stations.length) fail(`record ${k} is ${JSON.stringify(item)}`);
    const depthCm = depths.map((d, j) => num(d, `record ${k} depth ${j}`));
    if (depthCm.some((d) => d < 0)) fail(`record ${k} has a negative depth`);
    return { hour: hour(v[0], `record ${k} hour`), applied: v[1] === 1, depthCm };
  });
  for (let k = 1; k < records.length; k++) if (!(records[k].hour > records[k - 1].hour)) fail('records are not in time order');
  if (!Array.isArray(head.pending)) fail('pending readings are not a list');
  const pending: Reading[] = (head.pending as unknown[]).map((item, k) => {
    const v = Array.isArray(item) ? item : [];
    const station = typeof v[0] === 'string' ? v[0] : '';
    if (v.length !== 3 || !kept.has(station)) fail(`pending reading ${k} is ${JSON.stringify(item)}`);
    const r: Reading = { station, elev: STATIONS[station].elev, at: num(v[1], `pending reading ${k} time`),
      depthCm: num(v[2], `pending reading ${k} depth`) };
    if (!(r.depthCm >= 0) || r.at < start) fail(`pending reading ${k} is ${JSON.stringify(item)}`);
    return r;
  });

  const frozenOf = (part: ReturnType<typeof readPart>, what: string): Frozen => {
    const m = part.head.core as Record<string, unknown> | undefined;
    if (!m || typeof m !== 'object') fail(`${what} has no state`);
    const at = hour(m?.hour, `${what} hour`);
    const doneThrough = hour(m?.doneThrough, `${what} corrected-through hour`);
    if (at < start || doneThrough < at - HOUR || doneThrough > at) fail(`${what} at ${iso(at)} is out of order`);
    const count = (v: unknown, name: string): number => {
      const n = num(v, `${what} ${name}`);
      return Number.isInteger(n) && n >= 0 ? n : fail(`${what} ${name} ${n} is not a count`);
    };
    const correctedAt = m?.correctedAt === null ? null : hour(m?.correctedAt, `${what} correction hour`);
    const data = part.data;
    for (let i = 0; i < data.length; i++) {
      if (!(data[i] >= 0 && data[i] < Infinity)) fail(`${what}: value ${i} is ${data[i]}`);
    }
    const n = grid.w * grid.h;
    let o = 0;
    const take = (len: number) => data.slice(o, (o += len));
    const f: Frozen = { hour: at, doneThrough, correctedAt, filledHours: count(m?.filledHours, 'filled hours'),
      quietReadings: count(m?.quietReadings, 'quiet readings'), swe: take(n), rho: take(n), albedo: take(n), fresh: take(n),
      sweP: take(pisteCells), rhoP: take(pisteCells), albedoP: take(pisteCells), points: take(data.length - o) };
    if (f.rho.some((v) => v === 0) || f.rhoP.some((v) => v === 0)) fail(`${what}: a density is 0`);
    return f;
  };
  const now = frozenOf(current, 'current state');
  const snapshots: Frozen[] = [];
  const ids: string[] = [];
  for (const [k, s] of saved.snapshots.entries()) {
    const what = `snapshot ${k}`;
    const part = readPart(s?.bytes, MAGIC_SNAPSHOT, fingerprint, floats, what);
    const f = frozenOf(part, what);
    if (s.at !== f.hour) fail(`${what} is listed at ${s.at} but holds ${iso(f.hour)}`);
    if (s.id !== `${f.hour}-${hex8(part.crc)}`) fail(`${what} has id ${JSON.stringify(s.id)}`);
    if (f.doneThrough !== f.hour - HOUR) fail(`${what} is not before its hour's correction`);
    if (k > 0 && !(f.hour > snapshots[k - 1].hour)) fail('snapshots are not in time order');
    if (f.hour > now.hour) fail(`${what} is newer than the state`);
    snapshots.push(f);
    ids.push(s.id);
  }
  if (snapshots.length === 0) fail('no snapshot');
  if (records.length > 0 && records[records.length - 1].hour > now.hour) fail('a record is newer than the state');
  return { seasonStart: start, observedUntil, readings, skipped, records, pending, current: now, snapshots, ids };
}

/** A part's bytes (see the module comment). */
function encodePart(magic: string, fingerprint: string, head: object, f: Frozen): Uint8Array {
  const json = new TextEncoder().encode(JSON.stringify(head));
  const dataAt = align4(PART_HEAD + json.length);
  const arrays = [f.swe, f.rho, f.albedo, f.fresh, f.sweP, f.rhoP, f.albedoP, f.points];
  const floats = arrays.reduce((s, a) => s + a.length, 0);
  const out = new Uint8Array(dataAt + 4 * floats);
  const dv = new DataView(out.buffer);
  for (let k = 0; k < 4; k++) out[k] = magic.charCodeAt(k);
  dv.setUint16(4, FORMAT, true);
  dv.setUint32(8, out.length, true);
  for (let k = 0; k < 8; k++) out[16 + k] = parseInt(fingerprint.slice(2 * k, 2 * k + 2), 16);
  dv.setUint32(24, json.length, true);
  out.set(json, PART_HEAD);
  const data = new Float32Array(out.buffer, dataAt);
  let o = 0;
  for (const a of arrays) {
    data.set(a, o);
    o += a.length;
  }
  dv.setUint32(12, crc32(out.subarray(16)), true);
  return out;
}

/**
 * The readings a current part holds, the pending ones among them, whatever grid it was saved for: what a state saved
 * for another grid can still give the engine of a new one. Only the part's header is read (magic, format, length,
 * CRC-32 and the JSON header); readings of stations not in STATIONS are left out. Throws DataError when it cannot be
 * read.
 */
export function readingsOf(current: Uint8Array): Reading[] {
  const fail = (why: string): never => { throw new DataError(`saved snow state, readings: ${why}`); };
  const { head } = readHead(current, MAGIC_CURRENT, null, 'readings');
  if (!Array.isArray(head.readings) || !Array.isArray(head.pending)) fail('readings are not lists');
  const out: Reading[] = [];
  for (const item of [...(head.readings as unknown[]), ...(head.pending as unknown[])]) {
    const [station, at, depthCm] = (Array.isArray(item) ? item : []) as unknown[];
    if (typeof station !== 'string' || !isFiniteNumber(at) || !isFiniteNumber(depthCm) || depthCm < 0) fail(`reading ${JSON.stringify(item)}`);
    const s = station as string;
    if (Object.hasOwn(STATIONS, s)) out.push({ station: s, elev: STATIONS[s].elev, at: at as number, depthCm: depthCm as number });
  }
  return out;
}

const isFiniteNumber = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);

/**
 * A part's JSON header and where its data starts, after checking magic, format, length, CRC-32 and (unless null) the
 * fingerprint. Throws DataError naming `what`.
 */
function readHead(bytes: Uint8Array | undefined, magic: string, fingerprint: string | null, what: string):
  { head: Record<string, unknown>; b: Uint8Array; dataAt: number; crc: number } {
  const fail = (why: string): never => { throw new DataError(`saved snow state, ${what}: ${why}`); };
  if (!(bytes instanceof Uint8Array) || bytes.length < PART_HEAD) fail(`${bytes?.length ?? 0} bytes, shorter than its header`);
  const b = bytes as Uint8Array;
  const dv = new DataView(b.buffer, b.byteOffset, b.byteLength);
  const m = String.fromCharCode(b[0], b[1], b[2], b[3]);
  if (m !== magic) fail(`magic is ${JSON.stringify(m)}, expected "${magic}"`);
  if (dv.getUint16(4, true) !== FORMAT) fail(`format ${dv.getUint16(4, true)}, expected ${FORMAT}`);
  if (dv.getUint16(6, true) !== 0) fail(`reserved field is ${dv.getUint16(6, true)}, expected 0`);
  if (dv.getUint32(8, true) !== b.length) fail(`${b.length} bytes, its header says ${dv.getUint32(8, true)}`);
  const crc = dv.getUint32(12, true);
  if (crc32(b.subarray(16)) !== crc) fail('checksum does not match');
  let fp = '';
  for (let k = 0; k < 8; k++) fp += b[16 + k].toString(16).padStart(2, '0');
  if (fingerprint !== null && fp !== fingerprint) fail(`for another grid (fingerprint ${fp})`);
  const jsonLength = dv.getUint32(24, true);
  if (PART_HEAD + jsonLength > b.length) fail(`header of ${jsonLength} bytes runs past the end`);
  const dataAt = align4(PART_HEAD + jsonLength);
  let head: Record<string, unknown> = {};
  try {
    head = JSON.parse(new TextDecoder().decode(b.subarray(PART_HEAD, PART_HEAD + jsonLength)));
  } catch (e) {
    fail(`header cannot be read (${(e as Error).message})`);
  }
  if (head === null || typeof head !== 'object') fail('header is not an object');
  return { head, b, dataAt, crc };
}

/**
 * A part's JSON header and its float data (a view where aligned), after checking magic, format, length, CRC-32 and
 * fingerprint, and that the data holds exactly `floats` values. Throws DataError naming `what`.
 */
function readPart(bytes: Uint8Array | undefined, magic: string, fingerprint: string, floats: number, what: string):
  { head: Record<string, unknown>; data: Float32Array; crc: number } {
  const { head, b, dataAt, crc } = readHead(bytes, magic, fingerprint, what);
  if (b.length - dataAt !== 4 * floats) {
    throw new DataError(`saved snow state, ${what}: ${b.length - dataAt} bytes of data, expected ${4 * floats}`);
  }
  const data = (b.byteOffset + dataAt) % 4 === 0
    ? new Float32Array(b.buffer, b.byteOffset + dataAt, floats)
    : new Float32Array(b.slice(dataAt).buffer);
  return { head, data, crc };
}
