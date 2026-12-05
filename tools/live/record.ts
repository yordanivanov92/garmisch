/**
 * Records real live data into tests/fixtures/live/ for the live-data tests. Run:
 *
 *     npx tsx tools/live/record.ts radar
 *     npx tsx tools/live/record.ts weather                       # last 36 h and 48 h of forecast, both stations
 *     npx tsx tools/live/record.ts weather:2026-11-19T00:00Z     # 48 past hours from then
 *     npx tsx tools/live/record.ts satellite                     # newest cloud-mask picture and the cloud-base file
 *     npx tsx tools/live/record.ts satellite:2026-12-04T11:00Z   # the picture nearest that time
 *     npx tsx tools/live/record.ts resort                        # the resort's lift/piste and parking pages
 *
 * The resort's pages are all rights reserved: `resort` saves them only under .cache/live/ (git-ignored), never in
 * tests/fixtures/, and prints only the parsers' counts.
 *
 * One request per run and source, no retries (the recording is a one-off; run it again by hand if it failed), and at
 * most one request a second to a host. Files are written through a ".part" file and a rename, so a failed run leaves
 * nothing half-written. To record another source, add one function to RECORDERS that returns the files it wants written.
 */
import { execFile } from 'node:child_process';
import { mkdirSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { inflateSync } from 'node:zlib';
import { RADAR_URL } from '../../src/live/radar';
import { FACILITIES_URL, PARKING_URL, parseFacilities, parseParking, type ResortResult } from '../../src/live/resort';
import { CLOUD_BASE_URL, SAT, parseCloudBaseCsv, satelliteUrl, trimSkyRows } from '../../src/live/sky';
import { SUMMIT, VALLEY } from '../../src/snow/params';
import { brightSkyUrl } from '../../src/snow/weather';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '../..');
const OUT_DIR = join(ROOT, 'tests/fixtures/live');
/** Where pages that may not be committed are kept (git-ignored). */
const CACHE_DIR = join(ROOT, '.cache/live');
const USER_AGENT = 'garmisch-map-bake/1.0';
const HOUR = 3_600_000;

interface OutFile { name: string; content: string | Uint8Array; dir?: string /* default OUT_DIR */ }
type Recorder = (now: Date, arg?: string) => Promise<OutFile[]>;

/** One GET through curl (which uses the environment's proxy): the HTTP status, the body and the `Warning` header. */
function curlGet(url: string): Promise<{ status: number; body: Buffer; warning: string }> {
  const args = ['--silent', '--show-error', '--location', '--max-time', '120', '--user-agent', USER_AGENT,
    '--write-out', '%{stderr}\n%{http_code} %header{warning}', url];
  return new Promise((resolve, reject) => {
    execFile('curl', args, { maxBuffer: 64 << 20, encoding: 'buffer' }, (err, stdout, stderr) => {
      const tail = stderr.toString('utf8').trimEnd();
      if (err) return reject(new Error(`curl: ${tail || err.message}`));
      const last = tail.slice(tail.lastIndexOf('\n') + 1);
      const cut = last.indexOf(' ');
      resolve({ status: Number(cut < 0 ? last : last.slice(0, cut)), body: stdout, warning: cut < 0 ? '' : last.slice(cut + 1) });
    });
  });
}

/** One GET; throws on any HTTP status but 200. */
async function getOk(url: string): Promise<{ body: Buffer; warning: string }> {
  const res = await curlGet(url);
  if (res.status !== 200) throw new Error(`${url}: HTTP ${res.status}`);
  return res;
}

/** One GET of a JSON document; throws on any HTTP status but 200 or a body that is not JSON. */
async function getJson(url: string): Promise<unknown> {
  const { body } = await getOk(url);
  try {
    return JSON.parse(body.toString('utf8'));
  } catch {
    throw new Error(`${url}: answer is not valid JSON`);
  }
}

const pause = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/** UTC time as yyyymmddThhmm, for file names. */
const stamp = (d: Date): string => d.toISOString().slice(0, 16).replace(/[-:]/g, '');

/** A time argument such as 2026-11-19T00:00Z; throws on anything else. */
function parseTime(arg: string): Date {
  const ms = Date.parse(arg);
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2})?Z$/.test(arg) || Number.isNaN(ms)) throw new Error(`not a UTC time like 2026-11-19T00:00Z: ${arg}`);
  return new Date(ms);
}

/**
 * The pixels of a PNG as RGBA. Only what the cloud mask has been seen to send is accepted: 8-bit RGB or RGBA,
 * not interlaced; anything else is refused with what it is.
 */
function decodePng(png: Buffer): { width: number; height: number; rgba: Uint8Array } {
  if (png.subarray(0, 8).toString('hex') !== '89504e470d0a1a0a') throw new Error('picture: not a PNG');
  let p = 8;
  let header: { width: number; height: number; depth: number; colour: number; interlace: number } | undefined;
  const data: Buffer[] = [];
  while (p + 8 <= png.length) {
    const len = png.readUInt32BE(p);
    const type = png.toString('latin1', p + 4, p + 8);
    const chunk = png.subarray(p + 8, p + 8 + len);
    if (type === 'IHDR') {
      header = { width: chunk.readUInt32BE(0), height: chunk.readUInt32BE(4), depth: chunk[8], colour: chunk[9], interlace: chunk[12] };
    } else if (type === 'IDAT') data.push(chunk);
    else if (type === 'IEND') break;
    p += 12 + len;
  }
  if (!header) throw new Error('picture: PNG without a header');
  const { width, height, depth, colour, interlace } = header;
  const channels = colour === 2 ? 3 : colour === 6 ? 4 : 0;
  if (depth !== 8 || channels === 0 || interlace !== 0) {
    throw new Error(`picture: PNG of ${depth}-bit colour type ${colour}${interlace ? ', interlaced' : ''}; only 8-bit RGB or RGBA, not interlaced, is understood`);
  }
  const raw = inflateSync(Buffer.concat(data));
  const stride = width * channels;
  if (raw.length !== height * (stride + 1)) throw new Error(`picture: ${raw.length} bytes of pixels, expected ${height * (stride + 1)}`);
  const px = new Uint8Array(height * stride);
  for (let y = 0; y < height; y++) {
    const filter = raw[y * (stride + 1)];
    for (let x = 0; x < stride; x++) {
      const v = raw[y * (stride + 1) + 1 + x];
      const left = x >= channels ? px[y * stride + x - channels] : 0;
      const up = y > 0 ? px[(y - 1) * stride + x] : 0;
      const upLeft = x >= channels && y > 0 ? px[(y - 1) * stride + x - channels] : 0;
      let pred: number;
      switch (filter) {
        case 0: pred = 0; break;
        case 1: pred = left; break;
        case 2: pred = up; break;
        case 3: pred = (left + up) >> 1; break;
        case 4: {
          const e = left + up - upLeft, a = Math.abs(e - left), b = Math.abs(e - up), c = Math.abs(e - upLeft);
          pred = a <= b && a <= c ? left : b <= c ? up : upLeft;
          break;
        }
        default: throw new Error(`picture: unknown PNG filter ${filter}`);
      }
      px[y * stride + x] = (v + pred) & 255;
    }
  }
  const rgba = new Uint8Array(width * height * 4);
  for (let i = 0; i < width * height; i++) {
    rgba.set(px.subarray(i * channels, i * channels + 3), i * 4);
    rgba[i * 4 + 3] = channels === 4 ? px[i * channels + 3] : 255;
  }
  return { width, height, rgba };
}

const RECORDERS: Record<string, Recorder> = {
  /** Bright Sky radar over the map, the response unchanged but re-serialised compactly. */
  async radar(now) {
    const json = await getJson(RADAR_URL);
    return [{ name: `radar-${stamp(now)}.json`, content: JSON.stringify(json) }];
  },

  /**
   * Both stations' hourly rows, trimmed to the fields the sky and the snow model read: by default the last 36 hours
   * and 48 hours of forecast; with a time, the 48 hours from then.
   */
  async weather(now, arg) {
    const hourNow = Math.floor(now.getTime() / HOUR) * HOUR;
    const from = arg ? parseTime(arg) : new Date(hourNow - 36 * HOUR);
    const to = arg ? new Date(from.getTime() + 47 * HOUR) : new Date(hourNow + 48 * HOUR);
    const valley = trimSkyRows(await getJson(brightSkyUrl(VALLEY.dwd, from, to)));
    await pause(1100);
    const summit = trimSkyRows(await getJson(brightSkyUrl(SUMMIT.dwd, from, to)));
    const last = Math.max(...[...valley.rows, ...summit.rows].map((r) => Date.parse(r.timestamp)));
    const observedUntilMs = Math.min(valley.forecastFromMs, summit.forecastFromMs, last + HOUR);
    const content = JSON.stringify({ recordedMs: now.getTime(), observedUntilMs, valley: valley.rows, summit: summit.rows });
    return [{ name: `weather-${stamp(arg ? from : now)}.json`, content }];
  },

  /**
   * The EUMETSAT cloud-mask picture as { timeMs, cols, rows, rgba: base64 } (the picture's time from the server's
   * answer), and, without a time, DWD's observation file for Garmisch with the measured cloud base, as it is.
   */
  async satellite(now, arg) {
    const asked = arg ? parseTime(arg).getTime() : undefined;
    const { body, warning } = await getOk(satelliteUrl(asked));
    const m = /time=(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z)/.exec(warning);
    const timeMs = m ? Date.parse(m[1]) : asked;
    if (timeMs === undefined) throw new Error(`satellite: the answer does not say the picture's time (Warning: "${warning}")`);
    const png = decodePng(body);
    if (png.width !== SAT.cols || png.height !== SAT.rows) throw new Error(`satellite: picture is ${png.width} × ${png.height}, asked for ${SAT.cols} × ${SAT.rows}`);
    const files: OutFile[] = [{
      name: `satellite-${stamp(new Date(timeMs))}.json`,
      content: JSON.stringify({ timeMs, cols: png.width, rows: png.height, rgba: Buffer.from(png.rgba).toString('base64') }),
    }];
    if (!arg) {
      const csv = (await getOk(CLOUD_BASE_URL)).body;
      console.log(`cloud base: ${parseCloudBaseCsv(csv.toString('latin1')).length} readings`);
      files.push({ name: `cloudbase-${stamp(now)}.csv`, content: csv });
    }
    return files;
  },

  /**
   * The resort's lift/piste page and its parking page, as they are, into .cache/live/ (never into the repository: the
   * pages are all rights reserved). One request each; a page that fails is not retried. Prints what the parsers make
   * of them: counts only.
   */
  async resort() {
    const files: OutFile[] = [];
    const pages: [string, string, (html: string) => ResortResult][] = [
      ['anlagen.html', FACILITIES_URL, parseFacilities], ['parken.html', PARKING_URL, parseParking]];
    for (const [i, [name, url, parse]] of pages.entries()) {
      if (i > 0) await pause(1100);
      const { body } = await getOk(url);
      const res = parse(body.toString('utf8'));
      console.log(`${name}: ${res.ok ? `${res.items.length} items, ${res.counters.map((c) => `${c.area}/${c.group} ${c.open}/${c.total}`).join(', ')}` : `refused: ${res.reason}`}`);
      files.push({ name, content: body, dir: CACHE_DIR });
    }
    return files;
  },
};

async function main(): Promise<void> {
  const which = process.argv.slice(2).map((w) => {
    const cut = w.indexOf(':');
    return cut < 0 ? { name: w, arg: undefined } : { name: w.slice(0, cut), arg: w.slice(cut + 1) };
  });
  if (which.length === 0 || which.some((w) => !(w.name in RECORDERS) || ((w.name === 'radar' || w.name === 'resort') && w.arg !== undefined))) {
    console.error(`usage: npx tsx tools/live/record.ts <${Object.keys(RECORDERS).join('|')}>[:<UTC time>]...`);
    process.exit(2);
  }
  const now = new Date();
  const files: OutFile[] = [];
  for (const w of which) files.push(...await RECORDERS[w.name](now, w.arg));
  for (const f of files) {
    const dir = f.dir ?? OUT_DIR;
    mkdirSync(dir, { recursive: true });
    const path = join(dir, f.name);
    writeFileSync(`${path}.part`, f.content);
    renameSync(`${path}.part`, path);
    console.log(`wrote ${path} (${f.content.length} bytes)`);
  }
}

main().catch((e: unknown) => {
  console.error((e as Error).message);
  process.exit(1);
});
