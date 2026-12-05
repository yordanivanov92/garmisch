/**
 * npm run bake:probe — looks at every source before the bake depends on it, and freezes what must not drift.
 *
 * 1. Bavarian county metalinks (DGM1, DGM5, LoD2): writes the tile selections tools/bake/sources/{dgm1,dgm5,lod2}.json.
 *    The county list lacks some tiles at the state border that the server has, so for the elevation models every tile
 *    of the selection grid the list lacks is asked for once (see serverTiles).
 * 2. LoD2: downloads the tile holding Garmisch station and records its structure in reports/lod2-probe.json.
 * 3. Copernicus GLO-30: HEAD requests for the two Tyrol tiles, recorded in sources/copernicus.json.
 * 4. OpenStreetMap: runs the queries of osmQueries.ts on the Overpass mirror and freezes each answer as
 *    tools/bake/sources/osm/{name}.json.gz (sorted keys) plus manifest.json (query, data timestamp, size, sha-256),
 *    all or nothing (see freezeOsm). A frozen file that still matches its manifest entry and query is kept: delete it
 *    to fetch it again. Then the tag statistics of the extract go to reports/osm-probe.json.
 * Steps 1-3 run first because the shared Overpass mirror is the source most likely to be down; the script exits
 * non-zero with the reason when any step fails, and can simply be run again (finished downloads are cached).
 */
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';
import { tileSize } from '../../src/data/formats';
import { download } from './lib/download';
import { readDgm1, readDgm5 } from './terrain/decode';
import { parseMetalink, type MetalinkFile } from './lib/metalink';
import { checkOverpassAnswer, freezeTags, OSM_DIR, osmId, readExtract, type OsmElement, type OsmQueryName, type OverpassAnswer } from './lib/osm';
import { DETAIL_AREAS, MAP_BOX } from './lib/world';
import { QUERIES, QUERY_NAMES } from './osmQueries';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
export const CACHE = join(ROOT, '.cache/sources');
const SOURCES = join(ROOT, 'tools/bake/sources');
const REPORTS = join(ROOT, 'tools/bake/reports');

export const OVERPASS = 'https://overpass.kumi.systems/api/interpreter';
/** The mirror is shared: wait between queries, and back off for minutes when it is busy (429 / 504). */
const OVERPASS_PAUSE_MS = 5000;
const OVERPASS_ATTEMPTS = 8;
const OVERPASS_BACKOFF_MS = [15_000, 30_000, 60_000, 120_000, 240_000];

const METALINKS = {
  dgm1: 'https://geodaten.bayern.de/odd/a/dgm/dgm1/meta/metalink/09180.meta4',
  dgm5: 'https://geodaten.bayern.de/odd/a/dgm/dgm5xyz/meta/metalink/09180.meta4',
  lod2: 'https://geodaten.bayern.de/odd/a/lod2/citygml/meta/metalink/09180.meta4',
} as const;
const TILE_HOST = 'https://download1.bayernwolke.de/';
/** Garmisch-Partenkirchen station, UTM 32N. */
const STATION = { E: 657880, N: 5261858 };
const COPERNICUS = [
  'https://copernicus-dem-30m.s3.amazonaws.com/Copernicus_DSM_COG_10_N47_00_E010_00_DEM/Copernicus_DSM_COG_10_N47_00_E010_00_DEM.tif',
  'https://copernicus-dem-30m.s3.amazonaws.com/Copernicus_DSM_COG_10_N47_00_E011_00_DEM/Copernicus_DSM_COG_10_N47_00_E011_00_DEM.tif',
];

const sleep = (ms: number): Promise<void> => new Promise((done) => setTimeout(done, ms));
const sha256 = (data: Buffer): string => createHash('sha256').update(data).digest('hex');

export function writeJson(path: string, value: unknown): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`);
}

/** A copy with every object's keys in sorted order (arrays keep their order). */
function sortKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortKeys);
  if (value !== null && typeof value === 'object') {
    const obj = value as Record<string, unknown>;
    return Object.fromEntries(Object.keys(obj).sort().map((k) => [k, sortKeys(obj[k])]));
  }
  return value;
}

/** Most frequent first, ties by name. */
const byCount = (counts: Map<string, number>): [string, number][] =>
  [...counts].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));

// ---------------------------------------------------------------------------------------------- OpenStreetMap

export interface ManifestEntry { file: string; query: string; timestamp: string; bytes: number; sha256: string }
export interface Manifest { server: string; bbox: string; queries: Record<string, ManifestEntry> }

/** The download cache file of one query's raw answer. Its name carries the query's hash, so a changed query is
 *  never answered from an old file. */
export function osmCachePath(cacheDir: string, name: OsmQueryName, query: string): string {
  return join(cacheDir, `${name}-${sha256(Buffer.from(query)).slice(0, 12)}.json`);
}

/** One checked Overpass answer as it is frozen: only the tag keys the bake reads (freezeTags), sorted keys, gzip
 *  level 9, and its manifest entry. */
export function frozenAnswer(name: OsmQueryName, data: OverpassAnswer, query: string): { gz: Buffer; entry: ManifestEntry } {
  const gz = gzipSync(JSON.stringify(sortKeys(freezeTags(data))), { level: 9 });
  return { gz, entry: { file: `${name}.json.gz`, query, timestamp: data.osm3s.timestamp_osm_base, bytes: gz.length, sha256: sha256(gz) } };
}

export interface FreezeOptions {
  server?: string;
  /** Where the frozen .json.gz files and manifest.json go. */
  outDir?: string;
  /** Where the raw answers are cached; an answer that passed its checks is reused by the next run. */
  cacheDir?: string;
  queries?: Record<OsmQueryName, string>;
  pauseMs?: number;
  attempts?: number;
  backoffMs?: number[];
}

/**
 * Freezes the OpenStreetMap extract. All-or-nothing: every query is answered and checked (checkOverpassAnswer)
 * before anything is written to outDir, so a failed run leaves the frozen files and manifest as they were.
 * An entry whose frozen file still matches its manifest entry and query text is kept without asking the server.
 * After writing, every file is read back and compared with its manifest entry.
 */
export async function freezeOsm(opts: FreezeOptions = {}): Promise<Manifest> {
  const server = opts.server ?? OVERPASS;
  const outDir = opts.outDir ?? OSM_DIR;
  const cacheDir = opts.cacheDir ?? join(CACHE, 'osm');
  const queries = opts.queries ?? QUERIES;
  const manifestPath = join(outDir, 'manifest.json');
  const old = existsSync(manifestPath) ? (JSON.parse(readFileSync(manifestPath, 'utf8')) as Manifest) : null;
  const manifest: Manifest = { server, bbox: /\[bbox:([^\]]+)\]/.exec(queries.pistes)?.[1] ?? '', queries: {} };
  const fresh = new Map<OsmQueryName, Buffer>();

  for (const name of QUERY_NAMES) {
    const file = `${name}.json.gz`;
    const frozen = join(outDir, file);
    const kept = old?.queries[name];
    if (kept && kept.query === queries[name] && existsSync(frozen) && sha256(readFileSync(frozen)) === kept.sha256) {
      manifest.queries[name] = kept;
      console.log(`osm ${name}: frozen ${kept.timestamp}, kept`);
      continue;
    }
    const raw = osmCachePath(cacheDir, name, queries[name]);
    let how: 'cached' | 'downloaded';
    try {
      how = await download(
        { url: server, dest: raw, post: `data=${queries[name]}`, validate: (p) => void checkOverpassAnswer(readFileSync(p, 'utf8')) },
        { attempts: opts.attempts ?? OVERPASS_ATTEMPTS, backoffMs: opts.backoffMs ?? OVERPASS_BACKOFF_MS });
    } catch (err) {
      throw new Error(`osm ${name}: nothing frozen: ${err instanceof Error ? err.message : String(err)}`);
    }
    const data = checkOverpassAnswer(readFileSync(raw, 'utf8'));
    const { gz, entry } = frozenAnswer(name, data, queries[name]);
    fresh.set(name, gz);
    manifest.queries[name] = entry;
    console.log(`osm ${name}: ${how}, ${data.elements.length} elements, data of ${data.osm3s.timestamp_osm_base}`);
    if (how === 'downloaded') await sleep(opts.pauseMs ?? OVERPASS_PAUSE_MS);
  }

  // Every answer is in: write the new files, then the manifest last.
  mkdirSync(outDir, { recursive: true });
  for (const [name, gz] of fresh) {
    const path = join(outDir, manifest.queries[name].file);
    writeFileSync(`${path}.part`, gz);
    renameSync(`${path}.part`, path);
  }
  writeJson(manifestPath, manifest);
  for (const name of QUERY_NAMES) {
    const entry = manifest.queries[name];
    const bytes = readFileSync(join(outDir, entry.file));
    if (bytes.length !== entry.bytes || sha256(bytes) !== entry.sha256) throw new Error(`osm ${name}: frozen file does not match the manifest`);
    if (readExtract(name, outDir).timestamp !== entry.timestamp) throw new Error(`osm ${name}: frozen timestamp does not match the manifest`);
  }
  return manifest;
}

/** Keys whose values later tasks may depend on; their value counts are reported for every query. */
const VALUE_KEYS = ['piste:difficulty', 'piste:grooming', 'piste:type', 'aerialway', 'area', 'snowmaking', 'piste:snowmaking',
  'aerialway:occupancy', 'height'];
const TOP_KEYS = 60;

function queryReport(name: OsmQueryName, timestamp: string, elements: OsmElement[]): unknown {
  const counts = { node: 0, way: 0, relation: 0 };
  if (name === 'buildingCount') {
    // `out count` answers with a single element of type "count".
    const tags = elements[0]?.tags ?? {};
    return { timestamp, counts: { node: Number(tags.nodes), way: Number(tags.ways), relation: Number(tags.relations) },
      topKeys: [], values: Object.fromEntries(VALUE_KEYS.map((k) => [k, []])), duplicates: 0 };
  }
  const keys = new Map<string, number>();
  const values = new Map(VALUE_KEYS.map((k) => [k, new Map<string, number>()]));
  const seen = new Set<string>();
  let duplicates = 0;
  for (const e of elements) {
    counts[e.type]++;
    const id = osmId(e);
    if (seen.has(id)) duplicates++;
    seen.add(id);
    for (const [k, v] of Object.entries(e.tags)) {
      keys.set(k, (keys.get(k) ?? 0) + 1);
      const vc = values.get(k);
      if (vc) vc.set(v, (vc.get(v) ?? 0) + 1);
    }
  }
  return {
    timestamp,
    counts,
    topKeys: byCount(keys).slice(0, TOP_KEYS),
    values: Object.fromEntries(VALUE_KEYS.map((k) => [k, byCount(values.get(k)!)])),
    duplicates,   // elements listed twice (the huts query has two output statements)
  };
}

export function writeOsmReport(manifest: Manifest): void {
  const queries = Object.fromEntries(QUERY_NAMES.map((name) => {
    const { timestamp, elements } = readExtract(name);
    return [name, queryReport(name, timestamp, elements)];
  }));
  writeJson(join(REPORTS, 'osm-probe.json'), { server: manifest.server, bbox: manifest.bbox, queries });
}

// ------------------------------------------------------------------------------------------ metalink selections

interface Rect { west: number; east: number; south: number; north: number }
interface SourceFile { name: string; size: number; sha256: string; url: string }

const grow = (r: Rect, m: number): Rect => ({ west: r.west - m, east: r.east + m, south: r.south - m, north: r.north + m });

/** The detail areas as UTM rectangles. */
const DETAIL_RECTS: Rect[] = DETAIL_AREAS.map(({ l2: [tx0, tz0, tx1, tz1] }) => ({
  west: MAP_BOX.west + tx0 * tileSize(2),
  east: MAP_BOX.west + (tx1 + 1) * tileSize(2),
  north: MAP_BOX.north - tz0 * tileSize(2),
  south: MAP_BOX.north - (tz1 + 1) * tileSize(2),
}));

/** Lower-left corner of a tile named "{E_km}_{N_km}.ext", in km. */
function tileCorner(name: string): { e: number; n: number } {
  const m = /^(\d+)_(\d+)\./.exec(name);
  if (!m) throw new Error(`unexpected tile name ${name}`);
  return { e: Number(m[1]), n: Number(m[2]) };
}

const gcd = (a: number, b: number): number => (b === 0 ? a : gcd(b, a % b));

/** Tile edge in km: the common spacing of the corner coordinates in the names. */
function tileKmOf(files: MetalinkFile[]): number {
  const corners = files.map((f) => tileCorner(f.name));
  const e0 = Math.min(...corners.map((c) => c.e));
  const n0 = Math.min(...corners.map((c) => c.n));
  const step = corners.reduce((g, c) => gcd(gcd(g, c.e - e0), c.n - n0), 0);
  if (step <= 0) throw new Error('cannot tell the tile size from the names');
  return step;
}

/** Tiles whose square overlaps one of the rectangles (touching edges do not count). */
function selectTiles(files: MetalinkFile[], tileKm: number, rects: Rect[]): SourceFile[] {
  return files
    .filter((f) => {
      const { e, n } = tileCorner(f.name);
      const w = e * 1000, s = n * 1000, size = tileKm * 1000;
      return rects.some((r) => w < r.east && w + size > r.west && s < r.north && s + size > r.south);
    })
    .map((f) => {
      const url = f.urls.find((u) => u.startsWith(TILE_HOST));
      if (!url) throw new Error(`${f.name}: no mirror on ${TILE_HOST}`);
      return { name: f.name, size: f.size, sha256: f.sha256, url };
    })
    .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
}

/** Names of the tiles of a tileKm grid whose square overlaps one of the rectangles (touching edges do not count). */
function gridTiles(tileKm: number, rects: Rect[], ext: string): string[] {
  const size = tileKm * 1000;
  const names = new Set<string>();
  for (const r of rects) {
    for (let e = Math.floor(r.west / size); e * size < r.east; e++) {
      for (let n = Math.floor(r.south / size); n * size < r.north; n++) names.add(`${e * tileKm}_${n * tileKm}${ext}`);
    }
  }
  return [...names].sort();
}

const SERVER_CONCURRENCY = 4;

interface ServerAnswer { status: 'found'; size: number; sha256: string }
type ServerAnswers = Record<string, ServerAnswer | { status: 'absent' } | { status: 'unusable'; reason: string }>;

/**
 * Tiles of the selection the county metalink does not list, asked for on the tile server: one GET per tile, one
 * attempt, at most four at a time. 404 means there is no such tile (the state border); a tile that comes back is
 * decoded as a check, kept in .cache/sources/{key}/ and listed with the size and sha-256 it arrived with; one the
 * decoder refuses is reported as unusable and not listed. Answers are
 * remembered in .cache/sources/meta/{key}-server.json, so later runs ask nothing; delete that file to ask again.
 */
async function serverTiles(key: 'dgm1' | 'dgm5', listed: MetalinkFile[], tileKm: number, rects: Rect[]) {
  const ext = key === 'dgm1' ? '.tif' : '.zip';
  const sample = listed.find((f) => f.urls.some((u) => u.startsWith(TILE_HOST)));
  if (!sample) throw new Error(`${key}: no listed tile on ${TILE_HOST}`);
  const sampleUrl = sample.urls.find((u) => u.startsWith(TILE_HOST))!;
  const base = sampleUrl.slice(0, sampleUrl.length - sample.name.length);
  const known = new Set(listed.map((f) => f.name));
  const candidates = gridTiles(tileKm, rects, ext).filter((n) => !known.has(n));
  const memoPath = join(CACHE, 'meta', `${key}-server.json`);
  const memo: ServerAnswers = existsSync(memoPath) ? (JSON.parse(readFileSync(memoPath, 'utf8')) as ServerAnswers) : {};
  const ask = candidates.filter((n) => memo[n] === undefined);
  let next = 0;
  let failure: unknown = null;
  const worker = async (): Promise<void> => {
    while (failure === null && next < ask.length) {
      const name = ask[next++];
      const dest = join(CACHE, key, name);
      try {
        await download({ url: base + name, dest }, { attempts: 1 });
        try {
          if (key === 'dgm1') await readDgm1(dest);
          else readDgm5(dest);
        } catch (err) {
          // A file the decoder refuses (e.g. a border sliver on a shifted grid) is not used.
          rmSync(dest, { force: true });
          memo[name] = { status: 'unusable', reason: err instanceof Error ? err.message.replace(/^.*[\\/]/, '') : String(err) };
          continue;
        }
        const data = readFileSync(dest);
        memo[name] = { status: 'found', size: data.length, sha256: sha256(data) };
      } catch (err) {
        if (/returned error: 404/.test(err instanceof Error ? err.message : String(err))) memo[name] = { status: 'absent' };
        else failure ??= err;
      }
    }
  };
  await Promise.all(Array.from({ length: SERVER_CONCURRENCY }, worker));
  writeJson(memoPath, Object.fromEntries(Object.keys(memo).sort().map((n) => [n, memo[n]])));
  if (failure !== null) throw new Error(`${key}: asking the server for unlisted tiles: ${failure instanceof Error ? failure.message : String(failure)}`);
  const files: SourceFile[] = [];
  for (const name of candidates) {
    const a = memo[name];
    if (a.status === 'found') files.push({ name, size: a.size, sha256: a.sha256, url: base + name });
  }
  const unusable = candidates.filter((n) => memo[n].status === 'unusable');
  // The manifest gets only what the server answered, not how many were asked this run (memoised answers are not asked
  // again), so a re-run writes the same manifest.
  return { files, asked: ask.length, report: { candidates: candidates.length, found: files.length,
    unusable: unusable.length, absent: candidates.length - files.length - unusable.length,
    foundTiles: files.map((f) => f.name),
    unusableTiles: unusable.map((n) => `${n}: ${(memo[n] as { reason: string }).reason}`) } };
}

export async function writeSelections(): Promise<{ tileKm: number; files: SourceFile[] }> {
  const pick = {
    dgm1: { rects: DETAIL_RECTS.map((r) => grow(r, 1000)), selection: 'tiles overlapping the detail areas grown by 1 km' },
    dgm5: { rects: [grow(MAP_BOX, 1000)], selection: 'tiles overlapping the map box grown by 1 km' },
    lod2: { rects: [grow(MAP_BOX, 1000)], selection: 'tiles overlapping the map box grown by 1 km' },
  };
  let lod2: { tileKm: number; files: SourceFile[] } | null = null;
  for (const key of ['dgm1', 'dgm5', 'lod2'] as const) {
    const dest = join(CACHE, 'meta', `${key}.meta4`);
    await download({ url: METALINKS[key], dest, validate: (p) => void parseMetalink(readFileSync(p, 'utf8')) });
    const meta = parseMetalink(readFileSync(dest, 'utf8'));
    const tileKm = tileKmOf(meta.files);
    let files = selectTiles(meta.files, tileKm, pick[key].rects);
    // The elevation models: tiles at the state border that the county list lacks, from the server.
    const server = key === 'lod2' ? null : await serverTiles(key, meta.files, tileKm, pick[key].rects);
    if (server) files = [...files, ...server.files].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    const bytes = files.reduce((s, f) => s + f.size, 0);
    writeJson(join(SOURCES, `${key}.json`), {
      metalink: METALINKS[key], published: meta.published, countyFiles: meta.files.length, selection: pick[key].selection,
      ...(server ? { serverTiles: server.report } : {}),
      tileKm, count: files.length, bytes, files,
    });
    console.log(`${key}: ${files.length} of ${meta.files.length} tiles (${tileKm} km), ${(bytes / 1e6).toFixed(1)} MB, published ${meta.published}`
      + (server ? `; unlisted tiles: ${server.report.candidates} candidates, ${server.asked} asked now, ${server.report.found} found, ${server.report.absent} absent` : ''));
    if (key === 'lod2') lod2 = { tileKm, files };
  }
  return lod2!;
}

// -------------------------------------------------------------------------------------------------- LoD2 probe

const LOD2_COUNTED = ['Building', 'BuildingPart', 'RoofSurface', 'WallSurface', 'GroundSurface', 'ClosureSurface',
  'lod2Solid', 'lod2MultiSurface', 'measuredHeight', 'roofType', 'function'];
const POSLIST_SAMPLE_NUMBERS = 30;

/** Counts start tags by local name (namespace prefixes ignored). */
function countElements(xml: string): Map<string, number> {
  const counts = new Map<string, number>();
  for (const m of xml.matchAll(/<(?:[A-Za-z_][\w.-]*:)?([A-Za-z_][\w.-]*)[\s/>]/g)) counts.set(m[1], (counts.get(m[1]) ?? 0) + 1);
  return counts;
}

const distinctCounts = (xml: string, re: RegExp): [string, number][] => {
  const counts = new Map<string, number>();
  for (const m of xml.matchAll(re)) counts.set(m[1], (counts.get(m[1]) ?? 0) + 1);
  return byCount(counts);
};

async function probeLod2(lod2: { tileKm: number; files: SourceFile[] }): Promise<void> {
  const step = lod2.tileKm * 1000;
  const name = `${Math.floor(STATION.E / step) * lod2.tileKm}_${Math.floor(STATION.N / step) * lod2.tileKm}.gml`;
  const tile = lod2.files.find((f) => f.name === name);
  if (!tile) throw new Error(`lod2: no tile ${name} for the station`);
  const dest = join(CACHE, 'lod2', name);
  const how = await download({ url: tile.url, dest, size: tile.size, sha256: tile.sha256 });
  console.log(`lod2 ${name}: ${how}`);
  const xml = readFileSync(dest, 'utf8');

  const rootTag = /<(?![?!])([^\s/>]+)([^>]*)>/.exec(xml);
  if (!rootTag) throw new Error(`lod2 ${name}: no root element`);
  const namespaces = Object.fromEntries([...rootTag[2].matchAll(/xmlns(?::([\w.-]+))?="([^"]*)"/g)].map((m) => [m[1] ?? '', m[2]]));
  const cityGml = Object.values(namespaces).map((u) => /citygml\/(\d+\.\d+)$/.exec(u)?.[1]).find((v) => v !== undefined) ?? null;
  const all = countElements(xml);
  const posList = /<(?:[\w.-]+:)?posList[^>]*>([^<]*)</.exec(xml)?.[1].trim().split(/\s+/) ?? [];
  writeJson(join(REPORTS, 'lod2-probe.json'), {
    tile: name, url: tile.url, bytes: tile.size, sha256: tile.sha256, tileKm: lod2.tileKm,
    root: { name: rootTag[1], localName: rootTag[1].replace(/^.*:/, ''), namespaces },
    cityGmlVersion: cityGml,
    srsName: distinctCounts(xml, /srsName="([^"]*)"/g).map(([v]) => v),
    srsNameCounts: distinctCounts(xml, /srsName="([^"]*)"/g),
    srsDimension: distinctCounts(xml, /srsDimension="([^"]*)"/g).map(([v]) => v),
    counts: Object.fromEntries(LOD2_COUNTED.map((k) => [k, all.get(k) ?? 0])),
    present: { measuredHeight: all.has('measuredHeight'), roofType: all.has('roofType'), function: all.has('function') },
    genericAttributes: Object.fromEntries(distinctCounts(xml, /<(?:[\w.-]+:)?\w+Attribute\s+name="([^"]*)"/g)),
    posListSample: { numbers: posList.length, first: posList.slice(0, POSLIST_SAMPLE_NUMBERS).join(' ') },
    elements: Object.fromEntries([...all].sort((a, b) => (a[0] < b[0] ? -1 : 1))),
  });
  console.log(`lod2 ${name}: ${all.get('Building') ?? 0} buildings, CityGML ${cityGml}`);
}

// --------------------------------------------------------------------------------------------------- Copernicus

/** HEAD request through the proxy; returns the headers of the final response (after redirects). */
async function head(url: string): Promise<Record<string, string>> {
  let lastError: unknown;
  for (let attempt = 0; attempt < 5; attempt++) {
    if (attempt > 0) await sleep(2000 * 2 ** (attempt - 1));
    try {
      const out = await new Promise<string>((done, fail) => {
        execFile('curl', ['--silent', '--show-error', '--fail', '--location', '--head', '--max-time', '60', url], (err, stdout, stderr) => {
          if (err) fail(new Error(`curl: ${stderr.trim() || err.message}`));
          else done(stdout);
        });
      });
      const last = out.trim().split(/\r?\n\r?\n/).at(-1)!;
      return Object.fromEntries(last.split(/\r?\n/).slice(1).map((l) => {
        const i = l.indexOf(':');
        return [l.slice(0, i).trim().toLowerCase(), l.slice(i + 1).trim()];
      }));
    } catch (err) {
      lastError = err;
    }
  }
  throw new Error(`HEAD ${url} failed: ${lastError instanceof Error ? lastError.message : String(lastError)}`);
}

async function probeCopernicus(): Promise<void> {
  const files = [];
  for (const url of COPERNICUS) {
    const h = await head(url);
    const size = Number(h['content-length']);
    if (!Number.isSafeInteger(size) || size <= 0) throw new Error(`HEAD ${url}: no Content-Length`);
    files.push({ name: url.slice(url.lastIndexOf('/') + 1), url, size, lastModified: h['last-modified'] ?? null });
    console.log(`copernicus ${files.at(-1)!.name}: ${size} bytes, ${h['last-modified']}`);
  }
  writeJson(join(SOURCES, 'copernicus.json'), { files });
}

async function main(): Promise<void> {
  const lod2 = await writeSelections();
  await probeLod2(lod2);
  await probeCopernicus();
  const manifest = await freezeOsm();
  writeOsmReport(manifest);
}

// Runs only as a script (npm run bake:probe), not when a test imports freezeOsm.
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((err: unknown) => {
    console.error(err instanceof Error ? err.message : err);
    process.exitCode = 1;
  });
}
