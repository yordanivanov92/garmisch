/**
 * Every download of the bake goes through here: curl through the environment's proxy into "dest.part", then size,
 * sha-256 and a caller's decode check, then an atomic rename. A file already at dest that passes the same checks is
 * used as is, without network.
 */
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream, existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync } from 'node:fs';
import { dirname } from 'node:path';

export interface DownloadSpec {
  url: string;
  dest: string;
  size?: number;
  sha256?: string;
  /** Form body for curl --data-urlencode; the request becomes a POST. */
  post?: string;
  /** Throws when the file is unusable (for sources without a published hash: a decode check). */
  validate?: (path: string) => void | Promise<void>;
}

const DEFAULT_ATTEMPTS = 5;
const DEFAULT_BACKOFF_MS = [2000, 4000, 8000, 16000];
const LOCAL_HOSTS = '127.0.0.1,localhost';

function sha256File(path: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const hash = createHash('sha256');
    createReadStream(path)
      .on('data', (chunk) => hash.update(chunk))
      .on('error', reject)
      .on('end', () => resolve(hash.digest('hex')));
  });
}

/** Throws with the reason when the file at path fails a check of the spec. */
async function check(spec: DownloadSpec, path: string): Promise<void> {
  if (spec.size !== undefined) {
    const size = statSync(path).size;
    if (size !== spec.size) throw new Error(`size ${size}, expected ${spec.size}`);
  }
  if (spec.sha256 !== undefined) {
    const hash = await sha256File(path);
    if (hash !== spec.sha256.toLowerCase()) throw new Error(`sha-256 ${hash}, expected ${spec.sha256.toLowerCase()}`);
  }
  if (spec.validate) await spec.validate(path);
}

function withLocalNoProxy(value: string | undefined): string {
  return value ? `${value},${LOCAL_HOSTS}` : LOCAL_HOSTS;
}

const EXCERPT_CHARS = 200;

/** The end of an error body as one line of text (markup dropped): servers put the reason last. Empty when there is none. */
function bodyExcerpt(part: string): string {
  if (!existsSync(part)) return '';
  const text = readFileSync(part).subarray(-16384).toString('utf8').replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim();
  return text.length > EXCERPT_CHARS ? `…${text.slice(-EXCERPT_CHARS)}` : text;
}

/**
 * Runs curl asynchronously (the caller's event loop keeps running, so a local test server can answer). An HTTP error
 * status fails the attempt; the message then ends with what the server said.
 */
function curl(spec: DownloadSpec, part: string): Promise<void> {
  const args = ['--silent', '--show-error', '--fail-with-body', '--location', '--max-time', '600', '--output', part];
  if (spec.post !== undefined) args.push('--data-urlencode', spec.post);
  args.push(spec.url);
  const env = { ...process.env, NO_PROXY: withLocalNoProxy(process.env.NO_PROXY), no_proxy: withLocalNoProxy(process.env.no_proxy) };
  return new Promise((resolve, reject) => {
    execFile('curl', args, { env, maxBuffer: 1 << 20 }, (err, _stdout, stderr) => {
      if (err) {
        const body = bodyExcerpt(part);
        reject(new Error(`curl: ${stderr.trim() || err.message}${body ? `; server said: ${body}` : ''}`));
      }
      else resolve();
    });
  });
}

const sleep = (ms: number): Promise<void> => new Promise((done) => setTimeout(done, ms));

export interface DownloadOptions {
  attempts?: number;
  backoffMs?: number[];
  /** Called after each failed attempt (1-based), before the back-off; lets a caller count retries. */
  onFailedAttempt?: (attempt: number, error: unknown) => void;
}

export async function download(spec: DownloadSpec, opts: DownloadOptions = {}): Promise<'cached' | 'downloaded'> {
  const attempts = Math.max(1, opts.attempts ?? DEFAULT_ATTEMPTS);
  const backoff = opts.backoffMs ?? DEFAULT_BACKOFF_MS;
  const part = `${spec.dest}.part`;

  if (existsSync(spec.dest)) {
    try {
      await check(spec, spec.dest);
      return 'cached';
    } catch (err) {
      console.warn(`cached ${spec.dest} fails its checks (${err instanceof Error ? err.message : String(err)}), fetching again`);
      rmSync(spec.dest, { force: true });
    }
  }
  mkdirSync(dirname(spec.dest), { recursive: true });

  let lastError: unknown;
  for (let attempt = 0; attempt < attempts; attempt++) {
    if (attempt > 0 && backoff.length > 0) await sleep(backoff[Math.min(attempt - 1, backoff.length - 1)]);
    rmSync(part, { force: true });
    try {
      await curl(spec, part);
      await check(spec, part);
      renameSync(part, spec.dest);
      return 'downloaded';
    } catch (err) {
      lastError = err;
      rmSync(part, { force: true });
      opts.onFailedAttempt?.(attempt + 1, err);
    }
  }
  const reason = lastError instanceof Error ? lastError.message : String(lastError);
  throw new Error(`download failed after ${attempts} attempt(s): ${spec.url}: ${reason}`);
}

/** Downloads specs with at most `concurrency` transfers at a time. After a failure no new transfer starts; the first error is thrown once the running ones end. */
export async function downloadAll(specs: DownloadSpec[], concurrency = 4): Promise<{ downloaded: number; cached: number }> {
  const counts = { downloaded: 0, cached: 0 };
  let next = 0;
  let failure: unknown = null;
  const worker = async (): Promise<void> => {
    while (failure === null && next < specs.length) {
      const spec = specs[next++];
      try {
        counts[await download(spec)]++;
      } catch (err) {
        failure ??= err;
      }
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, Math.min(concurrency, specs.length)) }, worker));
  if (failure !== null) throw failure;
  return counts;
}
