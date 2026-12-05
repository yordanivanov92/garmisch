/**
 * Records real live data into tests/fixtures/live/ for the live-data tests. Run:
 *
 *     npx tsx tools/live/record.ts radar
 *
 * One request per run and source, no retries (the recording is a one-off; run it again by hand if it failed).
 * Files are written through a ".part" file and a rename, so a failed run leaves nothing half-written.
 * To record another source, add one function to RECORDERS that returns the files it wants written.
 */
import { execFile } from 'node:child_process';
import { mkdirSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { RADAR_URL } from '../../src/live/radar';

const OUT_DIR = join(dirname(fileURLToPath(import.meta.url)), '../../tests/fixtures/live');
const USER_AGENT = 'garmisch-map-bake/1.0';

interface OutFile { name: string; content: string }
type Recorder = (now: Date) => Promise<OutFile[]>;

/** One GET through curl (which uses the environment's proxy): the HTTP status and the body. */
function curlGet(url: string): Promise<{ status: number; body: string }> {
  const args = ['--silent', '--show-error', '--location', '--max-time', '120',
    '--user-agent', USER_AGENT, '--write-out', '\n%{http_code}', url];
  return new Promise((resolve, reject) => {
    execFile('curl', args, { maxBuffer: 64 << 20 }, (err, stdout, stderr) => {
      if (err) return reject(new Error(`curl: ${stderr.trim() || err.message}`));
      const cut = stdout.lastIndexOf('\n');
      resolve({ status: Number(stdout.slice(cut + 1)), body: stdout.slice(0, cut) });
    });
  });
}

/** One GET of a JSON document; throws on any HTTP status but 200 or a body that is not JSON. */
async function getJson(url: string): Promise<unknown> {
  const res = await curlGet(url);
  if (res.status !== 200) throw new Error(`${url}: HTTP ${res.status}`);
  try {
    return JSON.parse(res.body);
  } catch {
    throw new Error(`${url}: answer is not valid JSON`);
  }
}

/** UTC time as yyyymmddThhmm, for file names. */
const stamp = (d: Date): string => d.toISOString().slice(0, 16).replace(/[-:]/g, '');

const RECORDERS: Record<string, Recorder> = {
  /** Bright Sky radar over the map, the response unchanged but re-serialised compactly. */
  async radar(now) {
    const json = await getJson(RADAR_URL);
    return [{ name: `radar-${stamp(now)}.json`, content: JSON.stringify(json) }];
  },
};

async function main(): Promise<void> {
  const which = process.argv.slice(2);
  if (which.length === 0 || which.some((w) => !(w in RECORDERS))) {
    console.error(`usage: npx tsx tools/live/record.ts <${Object.keys(RECORDERS).join('|')}>...`);
    process.exit(2);
  }
  const now = new Date();
  const files: OutFile[] = [];
  for (const w of which) files.push(...await RECORDERS[w](now));
  mkdirSync(OUT_DIR, { recursive: true });
  for (const f of files) {
    const path = join(OUT_DIR, f.name);
    writeFileSync(`${path}.part`, f.content);
    renameSync(`${path}.part`, path);
    console.log(`wrote ${path} (${f.content.length} bytes)`);
  }
}

main().catch((e: unknown) => {
  console.error((e as Error).message);
  process.exit(1);
});
