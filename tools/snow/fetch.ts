/**
 * Polite downloads for the snow tools (tools/snow/record.ts, tools/bake/snow.ts): one GET through curl, which uses the
 * environment's proxy, at most one request a second per host, retries with back-off on network errors, 429 and 5xx,
 * and a generic User-Agent. Nothing personal goes into a request.
 */
import { execFile } from 'node:child_process';

export const USER_AGENT = 'garmisch-map-bake/1.0';
const MIN_GAP_MS = 1000;                       // at most one request a second per host
const BACKOFF_MS = [2000, 4000, 8000, 16000];  // waits before the retries

const sleep = (ms: number): Promise<void> => new Promise((done) => setTimeout(done, ms));
const lastRequest = new Map<string, number>();

/** One GET through curl: the HTTP status and the body's bytes. */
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
export async function getBytes(url: string): Promise<Uint8Array> {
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
      // The proxy refusing the host is a policy answer: do not retry it.
      if (/CONNECT tunnel failed|response 403|response 407/.test(lastError)) break;
      continue;
    }
    if (res.status === 200) return new Uint8Array(res.body);
    lastError = `HTTP ${res.status}`;
    if (res.status !== 429 && res.status < 500) break;
  }
  throw new Error(`${url}: ${lastError}`);
}

/** GETs a JSON document politely (as getBytes). */
export async function getJson(url: string): Promise<unknown> {
  const body = new TextDecoder().decode(await getBytes(url));
  try {
    return JSON.parse(body);
  } catch {
    throw new Error(`${url}: answer is not valid JSON`);
  }
}

/** The rule for where an answer's forecast rows begin lives with the app's rows (src/snow/rows.ts). */
export { forecastStart } from '../../src/snow/rows';
