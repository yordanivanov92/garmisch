/**
 * Records real data into tests/fixtures/snow/ for the snow model's tests. Run: npx tsx tools/snow/record.ts [source…]
 * with sources `weather` (Bright Sky hourly weather), `daily` (DWD daily snow depth and precipitation) and `poi` (DWD
 * hourly snow depth, the last 25 hours); all of them when none is named.
 *
 * Re-runnable: it overwrites the fixtures of the sources it runs. Every source is fetched and checked first; files are
 * written only when all of them succeeded, each through a ".part" file and a rename, so a failed run leaves the old
 * fixtures as they were. To record another source, add one named function to SOURCES that returns the files it wants
 * written.
 */
import { execFile } from 'node:child_process';
import { mkdirSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { STATIONS, dailyUrl, parseDailyRows, parsePoiCsv, poiUrl, type DailyRow, type Reading } from '../../src/snow/observations';
import { SUMMIT, VALLEY, seasonStart } from '../../src/snow/params';
import { brightSkyUrl, trimRows, type BrightSkyRow } from '../../src/snow/weather';

const OUT_DIR = join(dirname(fileURLToPath(import.meta.url)), '../../tests/fixtures/snow');
const USER_AGENT = 'garmisch-map-bake/1.0';
const MIN_GAP_MS = 1000;                       // at most one request a second per host
const BACKOFF_MS = [2000, 4000, 8000, 16000];  // waits before the retries
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const FORECAST_DAYS = 10;

interface OutFile { name: string; content: string | Uint8Array }
type Source = (now: Date) => Promise<OutFile[]>;

const sleep = (ms: number): Promise<void> => new Promise((done) => setTimeout(done, ms));
const isoZ = (ms: number): string => new Date(ms).toISOString().replace(/\.\d{3}Z$/, 'Z');

const lastRequest = new Map<string, number>();

/** One GET through curl (which uses the environment's proxy): the HTTP status and the body's bytes. */
function curlGet(url: string): Promise<{ status: number; body: Buffer }> {
  const args = ['--silent', '--show-error', '--location', '--compressed', '--max-time', '120',
    '--user-agent', USER_AGENT, '--write-out', '\n%{http_code}', url];
  return new Promise((resolve, reject) => {
    execFile('curl', args, { maxBuffer: 256 << 20, encoding: 'buffer' }, (err, stdout, stderr) => {
      if (err) return reject(new Error(`curl: ${stderr.toString().trim() || err.message}`));
      const cut = stdout.lastIndexOf(0x0a);
      resolve({ status: Number(stdout.subarray(cut + 1).toString()), body: stdout.subarray(0, cut) });
    });
  });
}

/** GETs a file politely (rate limit per host, retries with back-off on network errors, 429 and 5xx): its bytes. */
async function getBytes(url: string): Promise<Uint8Array> {
  const host = new URL(url).host;
  let lastError = '';
  for (let attempt = 0; attempt <= BACKOFF_MS.length; attempt++) {
    if (attempt > 0) await sleep(BACKOFF_MS[attempt - 1]);
    const wait = (lastRequest.get(host) ?? -Infinity) + MIN_GAP_MS - Date.now();
    if (wait > 0) await sleep(wait);
    lastRequest.set(host, Date.now());
    let res: { status: number; body: Buffer };
    try {
      res = await curlGet(url);
    } catch (e) {
      lastError = (e as Error).message;
      continue;
    }
    if (res.status === 200) return new Uint8Array(res.body);
    lastError = `HTTP ${res.status}`;
    if (res.status !== 429 && res.status < 500) break;
  }
  throw new Error(`${url}: ${lastError}`);
}

/** GETs a JSON document politely (as getBytes). */
async function getJson(url: string): Promise<unknown> {
  const body = new TextDecoder().decode(await getBytes(url));
  try {
    return JSON.parse(body);
  } catch {
    throw new Error(`${url}: answer is not valid JSON`);
  }
}

/**
 * Start of the first hour of a station whose row comes from a forecast source (MOSMIX); the hour after the last row
 * when there is none. Throws when the response's `sources` do not describe its rows.
 */
function firstForecastHour(json: unknown, url: string): number {
  const { weather, sources } = json as { weather: { timestamp: string; source_id?: unknown }[]; sources?: unknown };
  if (!Array.isArray(sources)) throw new Error(`${url}: "sources" is not an array`);
  const types = new Map<unknown, unknown>(sources.map((s: { id?: unknown; observation_type?: unknown }) => [s?.id, s?.observation_type]));
  let first = Infinity;
  let last = -Infinity;
  for (const row of weather) {
    const type = types.get(row.source_id);
    if (typeof type !== 'string') throw new Error(`${url}: row ${row.timestamp} has unknown source ${JSON.stringify(row.source_id)}`);
    const hour = Math.floor(Date.parse(row.timestamp) / HOUR) * HOUR;
    if (type === 'forecast') first = Math.min(first, hour);
    last = Math.max(last, hour);
  }
  if (last === -Infinity) throw new Error(`${url}: no rows`);
  return first === Infinity ? last + HOUR : first;
}

/** A fixture file: the header fields first, then one row per line (compact, and readable in a diff). */
function fixtureJson(head: Record<string, string>, rows: BrightSkyRow[]): string {
  const lines = Object.entries(head).map(([k, v]) => `${JSON.stringify(k)}: ${JSON.stringify(v)},`);
  return `{\n${lines.join('\n')}\n"rows": [\n${rows.map((r) => JSON.stringify(r)).join(',\n')}\n]}\n`;
}

/** Hourly weather of the valley and the summit station from the season start to ten days ahead (Bright Sky). */
const brightSkyWeather: Source = async (now) => {
  const from = seasonStart(now);
  const to = new Date(Math.floor(now.getTime() / DAY) * DAY + FORECAST_DAYS * DAY);
  const files: OutFile[] = [];
  for (const station of [VALLEY, SUMMIT]) {
    const url = brightSkyUrl(station.dwd, from, to);
    const json = await getJson(url);
    let rows: BrightSkyRow[];
    try {
      rows = trimRows(json);
    } catch (e) {
      throw new Error(`${url}: ${(e as Error).message}`);
    }
    const firstForecastAt = firstForecastHour(json, url);
    console.log(`${station.dwd}: ${rows.length} rows, first forecast row ${isoZ(firstForecastAt)}`);
    files.push({
      name: `weather-${station.dwd}.json`,
      content: fixtureJson({ recordedAt: isoZ(now.getTime()), url, firstForecastAt: isoZ(firstForecastAt) }, rows),
    });
  }
  return files;
};

/** A readings fixture: the header fields first, then one row per line under `readings`. */
function readingsJson(head: Record<string, string | number>, rows: object[]): string {
  const lines = Object.entries(head).map(([k, v]) => `${JSON.stringify(k)}: ${JSON.stringify(v)},`);
  return `{\n${lines.join('\n')}\n"readings": [\n${rows.map((r) => JSON.stringify(r)).join(',\n')}\n]}\n`;
}

/** Stations whose raw file is also kept, as fetched, as a sample for the parsers' tests. */
const RAW_SAMPLES = new Set(['01550', 'Z914_']);

/** Snow-depth stations of one kind, each fetched and turned into its fixture rows by `rows`. */
function stationSource(kind: 'daily' | 'poi', rows: (bytes: Uint8Array, id: string, from: number) => Promise<object[]>,
  describe: (r: object[]) => string): Source {
  return async (now) => {
    const from = seasonStart(now).getTime();
    const files: OutFile[] = [];
    for (const [id, station] of Object.entries(STATIONS)) {
      if (station.kind !== kind) continue;
      const url = kind === 'daily' ? dailyUrl(id) : poiUrl(id);
      const bytes = await getBytes(url);
      let out: object[];
      try {
        out = await rows(bytes, id, from);
      } catch (e) {
        throw new Error(`${url}: ${(e as Error).message}`);
      }
      if (out.length === 0) throw new Error(`${url}: no readings`);
      console.log(`${id} ${station.name}: ${describe(out)}`);
      files.push({
        name: `${kind}-${id}.json`,
        content: readingsJson({ recordedAt: isoZ(now.getTime()), url, station: id, name: station.name, elev: station.elev }, out),
      });
      if (RAW_SAMPLES.has(id)) files.push({ name: `raw/${new URL(url).pathname.split('/').pop()}`, content: bytes });
    }
    return files;
  };
}

/**
 * Daily stations, from the season start: per day the snow depth and new snow at 06 UTC, and the precipitation and its
 * form of the 24 hours from then (null where missing).
 */
const dwdDaily = stationSource('daily', async (bytes, id, from) =>
  (await parseDailyRows(bytes, id)).filter((r: DailyRow) => r.at >= from).map((r) => ({
    at: isoZ(r.at), depthCm: r.depthCm, newSnowCm: r.newSnowCm, precipMm: r.precipMm, precipForm: r.precipForm,
  })), (r) => `${r.length} days, to ${(r[r.length - 1] as { at: string }).at}`);

/** Hourly POI stations: the snow depths of the last 25 hours. */
const dwdPoi = stationSource('poi', async (bytes, id) =>
  parsePoiCsv(new TextDecoder('latin1').decode(bytes), id).map((r: Reading) => ({ at: isoZ(r.at), depthCm: r.depthCm })),
(r) => `${r.length} readings, newest ${JSON.stringify(r[r.length - 1])}`);

const SOURCES: Record<string, Source> = { weather: brightSkyWeather, daily: dwdDaily, poi: dwdPoi };

async function main(): Promise<void> {
  const now = new Date();
  const names = process.argv.slice(2);
  for (const n of names) if (!(n in SOURCES)) throw new Error(`unknown source "${n}" (sources: ${Object.keys(SOURCES).join(', ')})`);
  const files: OutFile[] = [];
  for (const name of names.length > 0 ? names : Object.keys(SOURCES)) files.push(...await SOURCES[name](now));
  for (const f of files) {
    const path = join(OUT_DIR, f.name);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(`${path}.part`, f.content);
    renameSync(`${path}.part`, path);
    console.log(`wrote ${path} (${f.content.length} bytes)`);
  }
}

main().catch((e: unknown) => {
  console.error(`record failed: ${(e as Error).message}`);
  process.exit(1);
});
