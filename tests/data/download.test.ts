import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join, resolve } from 'node:path';
import { afterAll, beforeAll, beforeEach, expect, test, vi } from 'vitest';
import { download, downloadAll } from '../../tools/bake/lib/download';

const DIR = resolve(import.meta.dirname, '../../.cache/test/download');
const SIZE = 1 << 20;

/** 1 MB of seeded pseudo-random bytes (xorshift32). */
function seededBytes(n: number, seed: number): Buffer {
  const out = Buffer.alloc(n);
  let s = seed >>> 0;
  for (let i = 0; i < n; i++) {
    s ^= s << 13; s >>>= 0;
    s ^= s >>> 17;
    s ^= s << 5; s >>>= 0;
    out[i] = s & 255;
  }
  return out;
}
const BODY = seededBytes(SIZE, 1205);
const sha256 = (b: Buffer): string => createHash('sha256').update(b).digest('hex');
const BODY_SHA = sha256(BODY);

let server: Server;
let base = '';
let requests = 0;
/** How many of the next requests are cut after 300 kB. */
let cutNext = 0;

beforeAll(async () => {
  server = createServer((req, res) => {
    requests++;
    if (req.url === '/broken') {
      res.writeHead(500, { 'Content-Type': 'text/html' });
      res.end('<html><body><p>Some preamble.</p><p><strong>Error</strong>: runtime error: database missing</p></body></html>');
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': String(SIZE) });
    if (cutNext > 0) {
      cutNext--;
      res.write(BODY.subarray(0, 300_000), () => res.socket?.destroy());
    } else {
      res.end(BODY);
    }
  });
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  await new Promise<void>((done) => server.close(() => done()));
  rmSync(DIR, { recursive: true, force: true });
});

beforeEach(() => {
  rmSync(DIR, { recursive: true, force: true });
  mkdirSync(DIR, { recursive: true });
  requests = 0;
  cutNext = 0;
});

const fast = { backoffMs: [10] };

test('downloads and verifies', async () => {
  const dest = join(DIR, 'a.bin');
  await expect(download({ url: `${base}/a.bin`, dest, size: SIZE, sha256: BODY_SHA }, fast)).resolves.toBe('downloaded');
  expect(sha256(readFileSync(dest))).toBe(BODY_SHA);
  expect(existsSync(`${dest}.part`)).toBe(false);
  expect(requests).toBe(1);
});

test('second call is cached', async () => {
  const spec = { url: `${base}/a.bin`, dest: join(DIR, 'sub/a.bin'), size: SIZE, sha256: BODY_SHA };
  await expect(download(spec, fast)).resolves.toBe('downloaded');
  await expect(download(spec, fast)).resolves.toBe('cached');
  expect(requests).toBe(1);
});

test('retries a cut transfer', async () => {
  cutNext = 2;
  const dest = join(DIR, 'cut.bin');
  await expect(download({ url: `${base}/cut.bin`, dest, size: SIZE, sha256: BODY_SHA }, fast)).resolves.toBe('downloaded');
  expect(requests).toBe(3);
  expect(sha256(readFileSync(dest))).toBe(BODY_SHA);
  expect(existsSync(`${dest}.part`)).toBe(false);
});

test('rejects a wrong hash', async () => {
  const dest = join(DIR, 'bad.bin');
  const other = sha256(Buffer.from('other bytes'));
  await expect(download({ url: `${base}/bad.bin`, dest, sha256: other }, { attempts: 2, backoffMs: [10] })).rejects.toThrow(/sha-256/);
  expect(requests).toBe(2);
  expect(existsSync(dest)).toBe(false);
  expect(existsSync(`${dest}.part`)).toBe(false);
});

test('validate can refuse a file', async () => {
  const dest = join(DIR, 'refused.bin');
  const validate = (): void => { throw new Error('not a TIFF'); };
  await expect(download({ url: `${base}/refused.bin`, dest, validate }, { attempts: 3, backoffMs: [10] })).rejects.toThrow(/not a TIFF/);
  expect(requests).toBe(3);
  expect(existsSync(dest)).toBe(false);
  expect(existsSync(`${dest}.part`)).toBe(false);
});

test('a cached file that fails its checks is fetched again', async () => {
  const dest = join(DIR, 'stale.bin');
  await download({ url: `${base}/stale.bin`, dest }, fast);
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  try {
    await expect(download({ url: `${base}/stale.bin`, dest, size: SIZE + 1 }, { attempts: 1 })).rejects.toThrow(/size/);
    // One line says why the cached file was dropped.
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0][0])).toMatch(/stale\.bin.*size 1048576, expected 1048577/);
  } finally {
    warn.mockRestore();
  }
  expect(existsSync(dest)).toBe(false);
  expect(requests).toBe(2);
});

test('downloadAll counts downloads and cache hits', async () => {
  const specs = [0, 1, 2, 3, 4].map((i) => ({ url: `${base}/${i}.bin`, dest: join(DIR, `${i}.bin`), sha256: BODY_SHA }));
  await expect(downloadAll(specs.slice(0, 2))).resolves.toEqual({ downloaded: 2, cached: 0 });
  await expect(downloadAll(specs, 2)).resolves.toEqual({ downloaded: 3, cached: 2 });
  expect(requests).toBe(5);
});

test('an error status fails with what the server said', async () => {
  const dest = join(DIR, 'broken.bin');
  await expect(download({ url: `${base}/broken`, dest }, { attempts: 2, backoffMs: [10] }))
    .rejects.toThrow(/500.*server said: .*Error : runtime error: database missing/);
  expect(requests).toBe(2);
  expect(existsSync(dest)).toBe(false);
  expect(existsSync(`${dest}.part`)).toBe(false);
});

test('reports each failed attempt', async () => {
  cutNext = 2;
  const failures: [number, string][] = [];
  const onFailedAttempt = (attempt: number, err: unknown): void => { failures.push([attempt, String(err)]); };
  const dest = join(DIR, 'counted.bin');
  await expect(download({ url: `${base}/counted.bin`, dest, size: SIZE, sha256: BODY_SHA }, { ...fast, onFailedAttempt }))
    .resolves.toBe('downloaded');
  expect(failures.map(([attempt]) => attempt)).toEqual([1, 2]);
  expect(failures[0][1]).toMatch(/curl|size/);
});
