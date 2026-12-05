/**
 * Records real data into tests/fixtures/snow/ for the snow model's tests. Run: npx tsx tools/snow/record.ts
 *
 * Re-runnable: it overwrites the fixtures. Every source is fetched and checked first; files are written only when all
 * of them succeeded, each through a ".part" file and a rename, so a failed run leaves the old fixtures as they were.
 * To record another source, add one function to SOURCES that returns the files it wants written.
 */
import { execFile } from 'node:child_process';
import { mkdirSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { SUMMIT, VALLEY, seasonStart } from '../../src/snow/params';
import { brightSkyUrl, trimRows, type BrightSkyRow } from '../../src/snow/weather';

const OUT_DIR = join(dirname(fileURLToPath(import.meta.url)), '../../tests/fixtures/snow');
const USER_AGENT = 'garmisch-map-bake/1.0';
const MIN_GAP_MS = 1000;                       // at most one request a second per host
const BACKOFF_MS = [2000, 4000, 8000, 16000];  // waits before the retries
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const FORECAST_DAYS = 10;

interface OutFile { name: string; content: string }
type Source = (now: Date) => Promise<OutFile[]>;

const sleep = (ms: number): Promise<void> => new Promise((done) => setTimeout(done, ms));
const isoZ = (ms: number): string => new Date(ms).toISOString().replace(/\.\d{3}Z$/, 'Z');

const lastRequest = new Map<string, number>();

/** One GET through curl (which uses the environment's proxy): the HTTP status and the body. */
function curlGet(url: string): Promise<{ status: number; body: string }> {
  const args = ['--silent', '--show-error', '--location', '--compressed', '--max-time', '120',
    '--user-agent', USER_AGENT, '--write-out', '\n%{http_code}', url];
  return new Promise((resolve, reject) => {
    execFile('curl', args, { maxBuffer: 256 << 20 }, (err, stdout, stderr) => {
      if (err) return reject(new Error(`curl: ${stderr.trim() || err.message}`));
      const cut = stdout.lastIndexOf('\n');
      resolve({ status: Number(stdout.slice(cut + 1)), body: stdout.slice(0, cut) });
    });
  });
}

/** GETs a JSON document politely (rate limit per host, retries with back-off on network errors, 429 and 5xx). */
async function getJson(url: string): Promise<unknown> {
  const host = new URL(url).host;
  let lastError = '';
  for (let attempt = 0; attempt <= BACKOFF_MS.length; attempt++) {
    if (attempt > 0) await sleep(BACKOFF_MS[attempt - 1]);
    const wait = (lastRequest.get(host) ?? -Infinity) + MIN_GAP_MS - Date.now();
    if (wait > 0) await sleep(wait);
    lastRequest.set(host, Date.now());
    let res: { status: number; body: string };
    try {
      res = await curlGet(url);
    } catch (e) {
      lastError = (e as Error).message;
      continue;
    }
    if (res.status === 200) {
      try {
        return JSON.parse(res.body);
      } catch {
        throw new Error(`${url}: answer is not valid JSON`);
      }
    }
    lastError = `HTTP ${res.status}`;
    if (res.status !== 429 && res.status < 500) break;
  }
  throw new Error(`${url}: ${lastError}`);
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
    const observedUntil = firstForecastHour(json, url);
    console.log(`${station.dwd}: ${rows.length} rows, observed until ${isoZ(observedUntil)}`);
    files.push({
      name: `weather-${station.dwd}.json`,
      content: fixtureJson({ recordedAt: isoZ(now.getTime()), url, observedUntil: isoZ(observedUntil) }, rows),
    });
  }
  return files;
};

const SOURCES: Source[] = [brightSkyWeather];

async function main(): Promise<void> {
  const now = new Date();
  const files: OutFile[] = [];
  for (const source of SOURCES) files.push(...await source(now));
  mkdirSync(OUT_DIR, { recursive: true });
  for (const f of files) {
    const path = join(OUT_DIR, f.name);
    writeFileSync(`${path}.part`, f.content);
    renameSync(`${path}.part`, path);
    console.log(`wrote ${path} (${f.content.length} bytes)`);
  }
}

main().catch((e: unknown) => {
  console.error(`record failed: ${(e as Error).message}`);
  process.exit(1);
});
