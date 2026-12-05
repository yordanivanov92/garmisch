/**
 * The snow bake: the static snow grid of a baked map and the snow state as of the build, so the app's first start
 * needs no network. Two steps, run apart:
 *
 *   npm run bake:snow-freeze   — freeze: downloads the season's weather rows (Bright Sky, both stations, 1 October to now
 *                                plus the forecast the answer carries, trimmed to the fields the model reads) and the DWD
 *                                station files the engine's readings come from, into tools/bake/sources/snow/ with a
 *                                manifest (URL, fetch time, size and SHA-256 of every file). The only step that uses
 *                                the network.
 *   npm run bake:snow          — bake: reads only the map directory and the frozen sources and writes the snow
 *                                directory; two runs give the same bytes. builtAt is the freeze's time, computedUntil
 *                                follows from the frozen data; nothing reads the clock.
 *
 * Options (bake): --map <dir> (default public/data), --sources <dir> (default tools/bake/sources/snow), --out <dir>
 * (default <map>/snow; named snow, and empty or holding an earlier bake's start.json), --report <file> (default
 * tools/bake/reports/snow.json when baking the default map; none otherwise), --picture <file.png> (the start frame drawn
 * white over a hillshade, pistes outlined; none by default).
 * Option (freeze): --sources <dir>.
 * A third command, `cut --from <iso> --forecast-hours <n> --sources <dir> --out <dir>`, cuts frozen sources to a
 * shorter window (the fixture's sources in tests/fixtures/snow/start were cut from a real freeze this way).
 *
 * Output (formats in src/data/load.ts, SnowStartMeta): grid.zl, start.json, start/current.zl, start/snap-{id}.zl,
 * start/rows.json.gz, start/frame.bin.
 */
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { deflateSync, gzipSync } from 'node:zlib';
import { PNG } from 'pngjs';
import {
  MASK_SAMPLES, SDF_ZERO, TILE_CELLS, levelSpacing, maskSnowId, tileSize, type MapFeatures, type MapMeta,
} from '../../src/data/formats';
import {
  DataError, checkSnowStartMeta, fetchMaskTile, loadCore, loadFeatures, loadLandcover, type Fetcher, type SnowStartMeta,
  type StartRows,
} from '../../src/data/load';
import { coverShare } from '../../src/snow/cover';
import { SnowEngine, type SnowFields, type SnowStatus } from '../../src/snow/engine';
import { FRAME_MAX, decodeValue, encodeFrame, type SnowFrame } from '../../src/snow/frames';
import { SNOW_CELL, buildSnowGrid, packSnowGrid, unpackSnowGrid, type SnowGrid } from '../../src/snow/grid';
import { STATIONS, dailyUrl, parseDailyZip, parsePoiCsv, poiUrl, type Reading } from '../../src/snow/observations';
import { SUMMIT, VALLEY, seasonStart } from '../../src/snow/params';
import { fetchWindow, firstForecastOf, forecastStart } from '../../src/snow/rows';
import { brightSkyUrl, buildForcing, trimRows, type BrightSkyRow } from '../../src/snow/weather';
import { getBytes, getJson } from '../snow/fetch';
import { isGroomed } from './features/pistes';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
export const DEFAULT_MAP_DIR = resolve(ROOT, 'public/data');
export const DEFAULT_SOURCES_DIR = resolve(ROOT, 'tools/bake/sources/snow');
export const DEFAULT_REPORT = resolve(ROOT, 'tools/bake/reports/snow.json');
const MANIFEST = 'manifest.json';
/** Files of a sources directory that are not frozen data. */
const NOT_FROZEN = new Set([MANIFEST, 'README.md']);
const HOUR = 3_600_000;
/** Fixed compression settings: the same input gives the same bytes. */
const ZLEVEL = { level: 9 } as const;

const iso = (ms: number): string => new Date(ms).toISOString();
const sha256 = (bytes: Uint8Array | string): string => createHash('sha256').update(bytes).digest('hex');
const floorHour = (ms: number): number => Math.floor(ms / HOUR) * HOUR;

/** A Fetcher over the file system for the app's loaders: a missing file answers 404. */
const fileFetcher: Fetcher = async (path) => {
  try {
    return new Response(new Uint8Array(readFileSync(path)));
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return new Response('not found', { status: 404 });
    throw e;
  }
};

// ---------------------------------------------------------------------------------------------- map inputs

/** What the snow grid is built from, as buildSnowGrid takes it, and what had to be done without. */
export interface MapInputs {
  meta: MapMeta; logic: Uint16Array;
  /** W·H·2 bytes [forest, builtUp] on the logic grid; all 0 where the map has no land cover. */
  landcover: Uint8Array;
  /** On the snow grid (groomedShares); all 0 where the map has no features or no paint masks. */
  pisteShare: Float32Array; snowmakingShare: Float32Array;
  /** Level-2 mask pixels counted (5 m squares): groomed piste, of it with snowmaking, cross-country track, ungroomed piste. */
  pixels: PaintPixels;
  /** What the map lacks, in plain words (goes into start.json's `provisional`). */
  provisional: string[];
}

/** Level-2 mask pixels whose centre lies inside snow paint, by what the paint is. */
export interface PaintPixels { piste: number; snowmaking: number; nordic: number; ungroomed: number }

/**
 * The groomed share and the snowmaking share of every snow cell, counted over the level-2 mask's core pixels (5 m
 * squares). A pixel counts where its snow code (maskSnowId) names a paint entry and its centre lies on or inside the
 * true edge of the snow paint (sdfSnow ≥ SDF_ZERO, d ≥ 0), not the drawn edge (paintThresholdM, which reaches up to
 * half a metre beyond a 5 m line at level 2 so thin lines do not break up): the model wants the ground that is
 * groomed. Groomed is
 * - a piste entry whose segment is groomed (tools/bake/features/pistes.ts isGroomed: not freeride, not
 *   piste:grooming=backcountry or no) or has snowmaking; its snowmaking share where the segment itself is tagged so
 *   (snowmaking per OSM way, not the piste's majority flag);
 * - a cross-country track (kind nordic): track-set, so groomed, and never with snowmaking.
 * The one reader of piste shares: the snow grid takes them from here. `level2Mask` gives a level-2 mask tile, or null
 * where none exists. Throws DataError for a paint list that is not entry 0 (kind none) then snow entries only (formats.ts;
 * the older one-code layout put infrastructure there), a snow code past the paint entries, or a piste entry whose
 * reference is not a segment.
 */
export function groomedShares(meta: MapMeta, features: MapFeatures, level2Mask: (tx: number, tz: number) => Uint8Array | null):
  { pisteShare: Float32Array; snowmakingShare: Float32Array; pixels: PaintPixels } {
  if (meta.W % SNOW_CELL !== 0 || meta.H % SNOW_CELL !== 0) {
    throw new DataError(`map.json: logic grid ${meta.W} × ${meta.H} is not a multiple of the ${SNOW_CELL}-cell snow grid`);
  }
  const w = meta.W / SNOW_CELL;
  const h = meta.H / SNOW_CELL;
  const per = (SNOW_CELL * meta.mPerPx) / levelSpacing(2);
  if (!Number.isInteger(per)) throw new DataError(`map.json: a ${SNOW_CELL * meta.mPerPx} m snow cell is not a whole number of 5 m mask pixels`);
  // Per paint id: 0 none, 1 groomed piste, 2 groomed piste with snowmaking, 3 cross-country track, 4 ungroomed piste.
  const flag = new Uint8Array(features.paint.length);
  features.paint.forEach((entry, id) => {
    if ((id === 0) !== (entry.kind === 'none') || (id > 0 && entry.kind !== 'piste' && entry.kind !== 'nordic')) {
      throw new DataError(`features.json: paint entry ${id} is of kind ${entry.kind}; paint holds entry 0 (none) and snow entries only`);
    }
    if (entry.kind === 'nordic') flag[id] = 3;
    if (entry.kind !== 'piste') return;
    const m = entry.ref === null ? null : /^seg:(\d+)$/.exec(entry.ref);
    const seg = m ? features.segments[Number(m[1])] : undefined;
    if (!seg) throw new DataError(`features.json: piste paint entry ${id} refers to ${JSON.stringify(entry.ref)}, not a segment`);
    flag[id] = seg.snowmaking ? 2 : isGroomed(seg.difficulty, seg.grooming) ? 1 : 4;
  });
  const cols = Math.ceil((meta.W * meta.mPerPx) / tileSize(2));
  const rows = Math.ceil((meta.H * meta.mPerPx) / tileSize(2));
  const pxW = w * per;
  const pxH = h * per;
  const groomed = new Uint16Array(w * h);
  const guns = new Uint16Array(w * h);
  const pixels: PaintPixels = { piste: 0, snowmaking: 0, nordic: 0, ungroomed: 0 };
  for (let tz = 0; tz < rows; tz++) {
    for (let tx = 0; tx < cols; tx++) {
      const mask = level2Mask(tx, tz);
      if (mask === null) continue;
      if (mask.length !== MASK_SAMPLES * MASK_SAMPLES * 4) {
        throw new DataError(`terrain/2/${tx}_${tz}.mask.zl: ${mask.length} bytes, expected ${MASK_SAMPLES * MASK_SAMPLES * 4}`);
      }
      for (let r = 0; r < TILE_CELLS; r++) {
        const gr = tz * TILE_CELLS + r;
        if (gr >= pxH) break;
        const rowBase = Math.floor(gr / per) * w;
        for (let c = 0; c < TILE_CELLS; c++) {
          const gc = tx * TILE_CELLS + c;
          if (gc >= pxW) break;
          const k = ((r + 1) * MASK_SAMPLES + c + 1) * 4;
          const id = maskSnowId(mask[k], mask[k + 1]);
          if (id === 0) continue;
          if (id >= flag.length) {
            throw new DataError(`terrain/2/${tx}_${tz}.mask.zl: pixel (${c}, ${r}) has snow id ${id}, past ${flag.length} paint entries`);
          }
          const f = flag[id];
          if (mask[k + 2] < SDF_ZERO) continue;
          if (f === 4) { pixels.ungroomed++; continue; }
          const i = rowBase + Math.floor(gc / per);
          groomed[i]++;
          if (f === 3) pixels.nordic++;
          else pixels.piste++;
          if (f === 2) { guns[i]++; pixels.snowmaking++; }
        }
      }
    }
  }
  const pisteShare = new Float32Array(w * h);
  const snowmakingShare = new Float32Array(w * h);
  for (let i = 0; i < w * h; i++) {
    pisteShare[i] = groomed[i] / (per * per);
    snowmakingShare[i] = guns[i] / (per * per);
  }
  return { pisteShare, snowmakingShare, pixels };
}

/**
 * Every map input of the snow bake, read from a baked map directory in the formats of src/data/formats.ts through the
 * app's own loaders: map.json, terrain/logic.bin and terrain/index.json (required: DataError without them),
 * landcover.zl (forest), features.json (pistes, their segments' grooming and snowmaking, cross-country tracks) and the
 * level-2 paint masks (terrain/2/{tx}_{tz}.mask.zl, read as groomedShares says). The one place that knows the map's
 * files: what it cannot find, it does without and lists in `provisional`.
 */
export async function readMapInputs(dir: string): Promise<MapInputs> {
  const base = dir.endsWith('/') ? dir : `${dir}/`;
  const provisional: string[] = [];
  const has = (rel: string) => existsSync(join(dir, rel));
  if (!has('map.json')) throw new DataError(`${join(dir, 'map.json')}: no baked map here (run the map bake first)`);
  const { meta, logic, terrain } = await loadCore(base, fileFetcher);

  let landcover: Uint8Array;
  if (has('landcover.zl')) {
    landcover = await loadLandcover(meta, base, fileFetcher);
    let forest = 0;
    for (let i = 0; i < landcover.length; i += 2) forest += landcover[i];
    if (forest === 0) provisional.push('landcover.zl holds no forest: the snow grid has no forest anywhere');
  } else {
    landcover = new Uint8Array(meta.W * meta.H * 2);
    provisional.push('landcover.zl is missing: the snow grid has no forest anywhere');
  }

  let features: MapFeatures | null = null;
  if (has('features.json')) features = await loadFeatures(base, fileFetcher);
  else provisional.push('features.json is missing: the snow grid has no pistes');
  const masks = new Map<string, Uint8Array>();
  for (const [level, tx, tz, , , hasMask] of terrain.tiles) {
    if (level === 2 && hasMask) masks.set(`${tx}_${tz}`, await fetchMaskTile(2, tx, tz, base, fileFetcher));
  }
  const n = Math.floor(meta.W / SNOW_CELL) * Math.floor(meta.H / SNOW_CELL);
  let shares = { pisteShare: new Float32Array(n) as Float32Array, snowmakingShare: new Float32Array(n) as Float32Array,
    pixels: { piste: 0, snowmaking: 0, nordic: 0, ungroomed: 0 } as PaintPixels };
  if (features) {
    if (features.pistes.length === 0) provisional.push('features.json holds no pistes: the snow grid has no pistes');
    else if (masks.size === 0) provisional.push('the map has no level-2 paint masks: the snow grid has no pistes');
    else if (!features.segments.some((s) => s.snowmaking)) provisional.push('no piste segment in features.json has snowmaking: no snow guns anywhere');
    shares = groomedShares(meta, features, (tx, tz) => masks.get(`${tx}_${tz}`) ?? null);
  }
  return { meta, logic, landcover, ...shares, provisional };
}

// ---------------------------------------------------------------------------------------------- frozen sources

/** One frozen file. `bytes` and `sha256` are of the file as frozen; `trimmed`: not as fetched (see README.md). */
export interface FrozenFile { name: string; url: string; fetchedAt: string; bytes: number; sha256: string; trimmed: boolean }

/** tools/bake/sources/snow/manifest.json. */
export interface SourceManifest {
  format: 'garmisch-snow-sources-1';
  /** When the freeze ended (its last fetch): the start state's builtAt. */
  frozenAt: string;
  files: FrozenFile[];
  /** Files the freeze could not fetch or read, and why. */
  missing: { name: string; url: string; reason: string }[];
  /** Set on sources cut from another freeze (cutSources). */
  cut?: { from: string; forecastHours: number; manifestSha256: string };
}

/** A frozen weather file: the trimmed Bright Sky rows of one station and the first forecast hour among them. */
interface FrozenWeather { url: string; fetchedAt: string; firstForecastAt: string | null; rows: BrightSkyRow[] }

const weatherName = (dwd: string): string => `weather-${dwd}.json`;
const stationUrl = (id: string): string => (STATIONS[id].kind === 'daily' ? dailyUrl(id) : poiUrl(id));
const stationName = (id: string): string => basename(new URL(stationUrl(id)).pathname);

/** A weather file: its header fields, then one row per line (compact, and readable in a diff). */
function weatherJson(w: FrozenWeather): string {
  const head = [`"url": ${JSON.stringify(w.url)},`, `"fetchedAt": ${JSON.stringify(w.fetchedAt)},`,
    `"firstForecastAt": ${JSON.stringify(w.firstForecastAt)},`];
  return `{\n${head.join('\n')}\n"rows": [\n${w.rows.map((r) => JSON.stringify(r)).join(',\n')}\n]}\n`;
}

/** Readings of one station file, checked with the engine's own parser. */
async function stationReadings(id: string, bytes: Uint8Array): Promise<Reading[]> {
  return STATIONS[id].kind === 'daily' ? parseDailyZip(bytes, id) : parsePoiCsv(new TextDecoder('latin1').decode(bytes), id);
}

/** An index file this tool writes into a directory it owns, recognised by its content, not its name alone. */
interface OwnIndex { file: string; check: (path: string, value: unknown) => unknown }
const SOURCES_INDEX: OwnIndex = { file: MANIFEST, check: (path, v) => checkSourcesFormat(path, v) };
const START_INDEX: OwnIndex = { file: 'start.json', check: checkSnowStartMeta };

function checkSourcesFormat(path: string, v: unknown): void {
  const format = v !== null && typeof v === 'object' ? (v as { format?: unknown }).format : undefined;
  if (format !== 'garmisch-snow-sources-1') throw new DataError(`${path}: format is ${JSON.stringify(format)}, not garmisch-snow-sources-1`);
}

/** Whether `dir` holds `own.file` and it parses as this tool's own (unreadable or other content: no). */
function holdsOwnIndex(dir: string, own: OwnIndex): boolean {
  const path = join(dir, own.file);
  try {
    own.check(path, JSON.parse(readFileSync(path, 'utf8')));
    return true;
  } catch {
    return false;
  }
}

/**
 * Throws unless the tool may clear `dir`: it does not exist yet, is empty, or already holds the tool's own index file
 * (snow output: a start.json that load.ts accepts; frozen sources: a manifest.json of format garmisch-snow-sources-1),
 * judged by its content, so another tool's manifest.json or a broken one refuses. With `name`, `dir` must also be named
 * so, whatever it holds: the snow output must be a directory named snow. So `--out public/data`, `--out src/snow`,
 * `--sources src` or `--sources tools/bake/sources/osm` refuses instead of wiping what is there.
 */
export function checkClearable(dir: string, own: OwnIndex, name: string | null = null): void {
  if (name !== null && basename(dir) !== name) {
    throw new Error(`snow bake: refusing to write ${dir}: the directory must be named "${name}"`);
  }
  if (!existsSync(dir) || readdirSync(dir).length === 0 || holdsOwnIndex(dir, own)) return;
  throw new Error(`snow bake: refusing to clear ${dir}: it is not empty and holds no ${own.file} of this tool`);
}

/** Writes `files` into `dir` (each through a .part file and a rename), removes other frozen files, then the manifest. */
function writeSources(dir: string, files: Map<string, Uint8Array | string>, manifest: SourceManifest): void {
  checkClearable(dir, SOURCES_INDEX);
  mkdirSync(dir, { recursive: true });
  for (const [name, content] of files) {
    writeFileSync(join(dir, `${name}.part`), content);
    renameSync(join(dir, `${name}.part`), join(dir, name));
  }
  for (const name of readdirSync(dir)) if (!NOT_FROZEN.has(name) && !files.has(name)) rmSync(join(dir, name), { force: true });
  writeFileSync(join(dir, MANIFEST), `${JSON.stringify(manifest, null, 2)}\n`);
}

const frozenFile = (name: string, url: string, fetchedAt: number, content: Uint8Array | string, trimmed: boolean): FrozenFile => ({
  name, url, fetchedAt: iso(fetchedAt), bytes: typeof content === 'string' ? Buffer.byteLength(content) : content.length,
  sha256: sha256(content), trimmed,
});

/**
 * Freezes the season's sources into `dir`: both stations' Bright Sky rows (the window the app asks for on an empty
 * store, rows.ts fetchWindow: season start to now plus 7 days) and every station file of observations.ts STATIONS.
 * Polite (tools/snow/fetch.ts). Throws, writing nothing, when either station's weather cannot be frozen; a station
 * file that fails is listed in the manifest's `missing` and the rest is written.
 */
export async function freezeSources(dir: string, now = new Date()): Promise<SourceManifest> {
  const files = new Map<string, Uint8Array | string>();
  const entries: FrozenFile[] = [];
  const missing: SourceManifest['missing'] = [];
  const window = fetchWindow({ rows: [], firstForecastAt: null }, now.getTime(), seasonStart(now).getTime());
  for (const station of [VALLEY, SUMMIT]) {
    const url = brightSkyUrl(station.dwd, window.from, window.to);
    const json = await getJson(url);
    const fetchedAt = Date.now();
    const rows = trimRows(json);
    const { first } = forecastStart(json, url);
    const content = weatherJson({ url, fetchedAt: iso(fetchedAt), firstForecastAt: first === null ? null : iso(first), rows });
    files.set(weatherName(station.dwd), content);
    entries.push(frozenFile(weatherName(station.dwd), url, fetchedAt, content, true));
    console.log(`${station.dwd}: ${rows.length} rows, first forecast hour ${first === null ? 'none' : iso(first)}`);
  }
  for (const id of Object.keys(STATIONS)) {
    const url = stationUrl(id);
    const name = stationName(id);
    try {
      const bytes = await getBytes(url);
      const fetchedAt = Date.now();
      const readings = await stationReadings(id, bytes);
      files.set(name, bytes);
      entries.push(frozenFile(name, url, fetchedAt, bytes, false));
      console.log(`${id} ${STATIONS[id].name}: ${readings.length} readings, newest ${readings.length ? iso(readings[readings.length - 1].at) : '-'}`);
    } catch (e) {
      missing.push({ name, url, reason: (e as Error).message });
      console.log(`${id} ${STATIONS[id].name}: NOT FROZEN (${(e as Error).message})`);
    }
  }
  const frozenAt = entries.reduce((m, f) => Math.max(m, Date.parse(f.fetchedAt)), 0);
  const manifest: SourceManifest = { format: 'garmisch-snow-sources-1', frozenAt: iso(frozenAt), files: entries, missing };
  writeSources(dir, files, manifest);
  return manifest;
}

function readManifest(dir: string): SourceManifest {
  const path = join(dir, MANIFEST);
  if (!existsSync(path)) throw new DataError(`${path}: no frozen snow sources here (run npm run bake:snow-freeze)`);
  const m = JSON.parse(readFileSync(path, 'utf8')) as unknown;
  checkSourcesFormat(path, m);
  return m as SourceManifest;
}

/** A frozen file's bytes, checked against the manifest's size and SHA-256. */
function readFrozen(dir: string, f: FrozenFile): Buffer {
  const bytes = readFileSync(join(dir, f.name));
  if (bytes.length !== f.bytes || sha256(bytes) !== f.sha256) {
    throw new DataError(`${join(dir, f.name)}: does not match the manifest (${bytes.length} bytes; changed since the freeze?)`);
  }
  return bytes;
}

function readWeather(dir: string, f: FrozenFile): { rows: BrightSkyRow[]; firstForecastAt: number | null } {
  const w = JSON.parse(readFrozen(dir, f).toString('utf8')) as FrozenWeather;
  return { rows: trimRows({ weather: w.rows }), firstForecastAt: w.firstForecastAt === null ? null : Date.parse(w.firstForecastAt) };
}

/**
 * Cuts the frozen sources of `fromDir` into `toDir`: weather rows from `fromIso` to `forecastHours` after each station's
 * first forecast hour; the station files as they are. The manifest keeps the freeze's time and names what it was cut
 * from.
 */
export function cutSources(fromDir: string, toDir: string, fromIso: string, forecastHours: number): SourceManifest {
  const source = readManifest(fromDir);
  const from = Date.parse(fromIso);
  if (!Number.isFinite(from)) throw new RangeError(`cut: --from ${fromIso} is not a time`);
  const files = new Map<string, Uint8Array | string>();
  const entries: FrozenFile[] = [];
  for (const f of source.files) {
    if (f.name.startsWith('weather-')) {
      const w = JSON.parse(readFrozen(fromDir, f).toString('utf8')) as FrozenWeather;
      const first = w.firstForecastAt === null ? Infinity : Date.parse(w.firstForecastAt);
      const rows = w.rows.filter((r) => {
        const h = floorHour(Date.parse(r.timestamp));
        return h >= from && h < first + forecastHours * HOUR;
      });
      const content = weatherJson({ ...w, rows });
      files.set(f.name, content);
      entries.push({ ...frozenFile(f.name, f.url, Date.parse(f.fetchedAt), content, true) });
    } else {
      const bytes = readFrozen(fromDir, f);
      files.set(f.name, bytes);
      entries.push(f);
    }
  }
  const manifest: SourceManifest = { ...source, files: entries,
    cut: { from: iso(from), forecastHours, manifestSha256: sha256(readFileSync(join(fromDir, MANIFEST))) } };
  writeSources(toDir, files, manifest);
  return manifest;
}

/** The frozen sources as the bake uses them. */
export interface Sources {
  /** Epoch ms of the freeze (manifest frozenAt). */
  builtAt: number;
  rows: StartRows;
  /** Every reading of every frozen station file. */
  readings: Reading[];
  provisional: string[];
}

/** Reads and checks the frozen sources of `dir` (the manifest's sizes and hashes; the engine's parsers). */
export async function readSources(dir: string): Promise<Sources> {
  const manifest = readManifest(dir);
  const byName = new Map(manifest.files.map((f) => [f.name, f]));
  const weather = (dwd: string) => {
    const f = byName.get(weatherName(dwd));
    if (!f) throw new DataError(`${join(dir, MANIFEST)}: no frozen weather of station ${dwd}; the snow cannot be baked without it`);
    return readWeather(dir, f);
  };
  const rows: StartRows = { valley: weather(VALLEY.dwd), summit: weather(SUMMIT.dwd) };
  const provisional: string[] = [];
  const readings: Reading[] = [];
  for (const id of Object.keys(STATIONS)) {
    const name = stationName(id);
    const f = byName.get(name);
    if (!f) {
      const why = manifest.missing.find((m) => m.name === name)?.reason ?? 'not frozen';
      provisional.push(`no snow depths of ${STATIONS[id].name} (${id}): ${name} was not frozen (${why})`);
      continue;
    }
    readings.push(...await stationReadings(id, new Uint8Array(readFrozen(dir, f))));
  }
  return { builtAt: Date.parse(manifest.frozenAt), rows, readings, provisional };
}

/** The rule for the forcing's first forecast hour lives with the app's rows (src/snow/rows.ts). */
export { firstForecastOf };

// ---------------------------------------------------------------------------------------------- the bake

/** One station of the report's table: measured against modelled at computedUntil. */
export interface StationLine { station: string; name: string; elev: number; measuredCm: number | null; modelCm: number }

/** The snow at computedUntil by height band, and on north and south faces (slope over 10°) within the band. */
export interface Band { fromM: number; toM: number; cells: number; meanSweMm: number; meanDepthCm: number; coveredShare: number;
  northDepthCm: number | null; southDepthCm: number | null }

export interface SnowReport {
  builtAt: string; computedUntil: string; seasonStart: string;
  runSeconds: number;
  grid: { w: number; h: number; cell: number; minElevM: number; maxElevM: number; forestShare: number; pisteCells: number;
    snowmakingCells: number;
    /** Level-2 mask pixels (5 m) inside snow paint, by what it is (MapInputs.pixels). */
    paintPixels: PaintPixels };
  files: Record<string, number>; totalBytes: number;
  status: Omit<SnowStatus, 'stations' | 'computedUntil' | 'observedUntil' | 'lastReadingAt' | 'correctedAt'> &
    { observedUntil: string; lastReadingAt: string | null; correctedAt: string | null };
  stations: StationLine[];
  bands: Band[];
  provisional: string[];
}

export interface SnowBake {
  /** The snow directory's files by path relative to it. */
  files: Record<string, Uint8Array>;
  meta: SnowStartMeta;
  grid: SnowGrid;
  frame: SnowFrame;
  report: SnowReport;
}

const BAND_M = 250;

function bandsOf(g: SnowGrid, f: SnowFields): Band[] {
  const sinTen = Math.sin((10 * Math.PI) / 180);
  const out = new Map<number, { cells: number; swe: number; depth: number; covered: number; n: number[]; s: number[] }>();
  for (let i = 0; i < g.w * g.h; i++) {
    const k = Math.floor(g.elev[i] / BAND_M);
    let b = out.get(k);
    if (!b) out.set(k, (b = { cells: 0, swe: 0, depth: 0, covered: 0, n: [0, 0], s: [0, 0] }));
    b.cells++;
    b.swe += f.sweMm[i];
    b.depth += f.depthMm[i] / 10;
    if (coverShare(f.sweMm[i], 0.5) >= 0.5) b.covered++;
    const horizontal = Math.hypot(g.nx[i], g.nz[i]);
    if (horizontal > sinTen) {
      // The normal's horizontal part points the way the slope faces; north is −z.
      if (-g.nz[i] > Math.abs(g.nx[i])) { b.n[0] += f.depthMm[i] / 10; b.n[1]++; }
      if (g.nz[i] > Math.abs(g.nx[i])) { b.s[0] += f.depthMm[i] / 10; b.s[1]++; }
    }
  }
  const r1 = (v: number) => Math.round(v * 10) / 10;
  return [...out.entries()].sort((a, b) => a[0] - b[0]).map(([k, b]) => ({
    fromM: k * BAND_M, toM: (k + 1) * BAND_M, cells: b.cells, meanSweMm: r1(b.swe / b.cells), meanDepthCm: r1(b.depth / b.cells),
    coveredShare: Math.round((100 * b.covered) / b.cells) / 100,
    northDepthCm: b.n[1] > 0 ? r1(b.n[0] / b.n[1]) : null, southDepthCm: b.s[1] > 0 ? r1(b.s[0] / b.s[1]) : null,
  }));
}

/**
 * Bakes the snow grid of the map in `mapDir` and the start state from the frozen sources in `sourcesDir`: the grid
 * (packed, then unpacked again, so the engine runs on exactly the grid the app reads), an engine from the season start
 * (or the first weather hour, if later) run to the freeze's time with every frozen reading, its saved parts, the rows,
 * and the frame at computedUntil. Reads nothing else and not the clock (except for the report's run time).
 */
export async function bakeSnow(mapDir: string, sourcesDir: string): Promise<SnowBake> {
  const t0 = performance.now();
  const map = await readMapInputs(mapDir);
  const src = await readSources(sourcesDir);
  const provisional = [...map.provisional, ...src.provisional];

  const packed = packSnowGrid(buildSnowGrid(map));
  const grid = unpackSnowGrid(packed);

  const { rows } = src;
  const forcing = buildForcing(rows.valley.rows, rows.summit.rows, new Date(firstForecastOf(rows)));
  const season = seasonStart(new Date(src.builtAt)).getTime();
  const start = Math.max(season, forcing.t0);
  if (start > season) {
    provisional.push(`the weather rows start at ${iso(forcing.t0)}, after the season start ${iso(season)}: the snow starts from none then`);
  }
  const engine = new SnowEngine(grid, start);
  const status = engine.update(forcing, src.readings, src.builtAt);
  const saved = engine.save();
  const keepIds = saved.keep.map((k) => k.id).join();
  if (saved.newSnapshots.map((s) => s.id).join() !== keepIds) throw new Error('snow bake: a fresh engine did not return every snapshot it keeps');
  const fields = engine.fieldsNow();
  const frame = encodeFrame(fields);

  const meta: SnowStartMeta = {
    version: 1, fingerprint: saved.grid.fingerprint, w: grid.w, h: grid.h, builtAt: src.builtAt,
    computedUntil: status.computedUntil, provisional, keep: saved.keep,
    rows: { valley: rows.valley.rows.length, summit: rows.summit.rows.length },
  };
  const files: Record<string, Uint8Array> = {
    'grid.zl': deflateSync(packed, ZLEVEL),
    'start.json': new TextEncoder().encode(`${JSON.stringify(meta, null, 2)}\n`),
    'start/current.zl': deflateSync(saved.current, ZLEVEL),
  };
  for (const s of saved.newSnapshots) files[`start/snap-${s.id}.zl`] = deflateSync(s.bytes, ZLEVEL);
  files['start/rows.json.gz'] = gzipSync(JSON.stringify(rows), ZLEVEL);
  files['start/frame.bin'] = frame.rgba;

  let minElev = Infinity, maxElev = -Infinity, forest = 0, pisteCells = 0, snowmakingCells = 0;
  for (let i = 0; i < grid.w * grid.h; i++) {
    minElev = Math.min(minElev, grid.elev[i]);
    maxElev = Math.max(maxElev, grid.elev[i]);
    forest += grid.forest[i];
    if (grid.piste[i] > 0) pisteCells++;
    if (grid.snowmaking[i] > 0) snowmakingCells++;
  }
  const sizes = Object.fromEntries(Object.entries(files).map(([k, v]) => [k, v.length]));
  const at = (t: number | null) => (t === null ? null : iso(t));
  const report: SnowReport = {
    builtAt: iso(src.builtAt), computedUntil: iso(status.computedUntil), seasonStart: iso(start),
    runSeconds: Math.round((performance.now() - t0) / 100) / 10,
    grid: { w: grid.w, h: grid.h, cell: grid.cell, minElevM: Math.round(minElev), maxElevM: Math.round(maxElev),
      forestShare: Math.round((100 * forest) / (grid.w * grid.h)) / 100, pisteCells, snowmakingCells,
      paintPixels: map.pixels },
    files: sizes, totalBytes: Object.values(sizes).reduce((a, b) => a + b, 0),
    status: { observedUntil: iso(status.observedUntil), lastReadingAt: at(status.lastReadingAt), correctedAt: at(status.correctedAt),
      filledHours: status.filledHours, skippedReadings: status.skippedReadings, quietReadings: status.quietReadings,
      pendingReadings: status.pendingReadings },
    stations: status.stations.map((s) => ({ station: s.station, name: STATIONS[s.station].name, elev: s.elev,
      measuredCm: s.measuredCm, modelCm: Math.round(s.modelCm * 10) / 10 })),
    bands: bandsOf(grid, fields),
    provisional,
  };
  return { files, meta, grid, frame, report };
}

/** Replaces `outDir` with the bake's files (written beside it first, then swapped in); see checkClearable. */
export function writeSnowDir(outDir: string, files: Record<string, Uint8Array>): void {
  checkClearable(outDir, START_INDEX, 'snow');
  const tmp = `${outDir}.tmp-${process.pid}`;
  rmSync(tmp, { recursive: true, force: true });
  for (const [rel, bytes] of Object.entries(files)) {
    mkdirSync(dirname(join(tmp, rel)), { recursive: true });
    writeFileSync(join(tmp, rel), bytes);
  }
  rmSync(outDir, { recursive: true, force: true });
  mkdirSync(dirname(outDir), { recursive: true });
  renameSync(tmp, outDir);
}

// ---------------------------------------------------------------------------------------------- the picture

/** A value in 0..1 per cell for the cover's patches (as the shader's noise, not the same pattern). */
function cellNoise(i: number): number {
  let h = Math.imul(i ^ 0x9e3779b9, 0x85ebca6b);
  h ^= h >>> 13;
  h = Math.imul(h, 0xc2b2ae35);
  h ^= h >>> 16;
  return (h >>> 0) / 0xffffffff;
}

/**
 * The start frame as a picture: a hillshade (light from the north-west), forest darker, the cover of the frame's
 * natural snow drawn white over it (of the piste snow on the piste share of a cell), and every edge between a piste
 * cell and a cell without piste drawn as a blue line. Scaled up so the longer side is about 1024 pixels.
 */
export function startPicture(g: SnowGrid, frame: SnowFrame): Uint8Array {
  const s = Math.max(2, Math.floor(1024 / Math.max(g.w, g.h)));
  const png = new PNG({ width: g.w * s, height: g.h * s });
  const L = [-0.5, Math.SQRT1_2, -0.5];
  const colour = new Float32Array(g.w * g.h * 3);
  for (let i = 0; i < g.w * g.h; i++) {
    const shade = 0.35 + 0.65 * Math.max(0, g.nx[i] * L[0] + g.ny[i] * L[1] + g.nz[i] * L[2]);
    const f = g.forest[i];
    const ground = [150 - 95 * f, 140 - 50 * f, 105 - 60 * f];
    const natural = coverShare(decodeValue(frame.rgba[i * 4], FRAME_MAX.sweMm), cellNoise(i));
    const piste = coverShare(decodeValue(frame.rgba[i * 4 + 1], FRAME_MAX.sweMm), cellNoise(i));
    const cover = natural * (1 - g.piste[i]) + piste * g.piste[i];
    for (let k = 0; k < 3; k++) colour[i * 3 + k] = (ground[k] * (1 - cover) + 250 * cover) * shade;
  }
  const isPiste = (c: number, r: number) => c >= 0 && c < g.w && r >= 0 && r < g.h && g.piste[r * g.w + c] > 0;
  for (let r = 0; r < g.h; r++) {
    for (let c = 0; c < g.w; c++) {
      const i = r * g.w + c;
      const p = isPiste(c, r);
      const edgeW = p !== isPiste(c - 1, r), edgeE = p !== isPiste(c + 1, r);
      const edgeN = p !== isPiste(c, r - 1), edgeS = p !== isPiste(c, r + 1);
      for (let y = 0; y < s; y++) {
        for (let x = 0; x < s; x++) {
          const o = (((r * s + y) * g.w * s) + c * s + x) * 4;
          const line = p && ((edgeW && x === 0) || (edgeE && x === s - 1) || (edgeN && y === 0) || (edgeS && y === s - 1));
          const rgb = line ? [40, 90, 230] : [colour[i * 3], colour[i * 3 + 1], colour[i * 3 + 2]];
          png.data[o] = Math.round(rgb[0]);
          png.data[o + 1] = Math.round(rgb[1]);
          png.data[o + 2] = Math.round(rgb[2]);
          png.data[o + 3] = 255;
        }
      }
    }
  }
  return PNG.sync.write(png);
}

// ---------------------------------------------------------------------------------------------- command line

function args(argv: string[]): { command: string; opts: Map<string, string> } {
  const [command = '', ...rest] = argv;
  const opts = new Map<string, string>();
  for (let k = 0; k < rest.length; k += 2) {
    if (!rest[k].startsWith('--') || rest[k + 1] === undefined) throw new Error(`snow bake: cannot read the option "${rest[k]}"`);
    opts.set(rest[k].slice(2), rest[k + 1]);
  }
  return { command, opts };
}

function printStations(report: SnowReport): void {
  console.log(`computed until ${report.computedUntil}; station: measured / model (cm)`);
  for (const s of report.stations) {
    console.log(`  ${s.name.padEnd(34)} ${String(s.elev).padStart(5)} m  ${String(s.measuredCm ?? '-').padStart(6)} / ${String(s.modelCm).padStart(6)}`);
  }
}

async function main(): Promise<void> {
  const { command, opts } = args(process.argv.slice(2));
  const path = (key: string, fallback: string | null) => (opts.has(key) ? resolve(opts.get(key)!) : fallback);
  if (command === 'freeze') {
    const dir = path('sources', DEFAULT_SOURCES_DIR)!;
    const m = await freezeSources(dir);
    console.log(`froze ${m.files.length} files into ${dir} at ${m.frozenAt}${m.missing.length ? `; NOT frozen: ${m.missing.map((x) => x.name).join(', ')}` : ''}`);
    if (m.missing.length > 0) process.exitCode = 2;
  } else if (command === 'bake') {
    const mapDir = path('map', DEFAULT_MAP_DIR)!;
    const sourcesDir = path('sources', DEFAULT_SOURCES_DIR)!;
    const outDir = path('out', join(mapDir, 'snow'))!;
    const reportPath = path('report', mapDir === DEFAULT_MAP_DIR ? DEFAULT_REPORT : null);
    const picture = path('picture', null);
    const bake = await bakeSnow(mapDir, sourcesDir);
    writeSnowDir(outDir, bake.files);
    console.log(`wrote ${outDir} (${bake.report.totalBytes} bytes) in ${bake.report.runSeconds} s`);
    printStations(bake.report);
    if (bake.meta.provisional.length > 0) console.log(`provisional:\n  ${bake.meta.provisional.join('\n  ')}`);
    if (reportPath) {
      mkdirSync(dirname(reportPath), { recursive: true });
      writeFileSync(reportPath, `${JSON.stringify(bake.report, null, 2)}\n`);
      console.log(`wrote ${reportPath}`);
    }
    if (picture) {
      mkdirSync(dirname(picture), { recursive: true });
      writeFileSync(picture, startPicture(bake.grid, bake.frame));
      console.log(`wrote ${picture}`);
    }
  } else if (command === 'cut') {
    const from = opts.get('from');
    const hours = Number(opts.get('forecast-hours'));
    const sourcesDir = path('sources', DEFAULT_SOURCES_DIR)!;
    const outDir = path('out', null);
    if (!from || !Number.isInteger(hours) || hours < 0 || !outDir) throw new Error('snow bake: cut needs --from, --forecast-hours and --out');
    const m = cutSources(sourcesDir, outDir, from, hours);
    console.log(`cut ${m.files.length} files into ${outDir}`);
  } else {
    throw new Error(`snow bake: unknown command "${command}" (freeze, bake or cut)`);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((e: unknown) => {
    console.error(`snow bake failed: ${(e as Error).message}`);
    process.exit(1);
  });
}
