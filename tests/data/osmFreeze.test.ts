import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join, resolve } from 'node:path';
import { afterAll, beforeAll, beforeEach, expect, test, vi } from 'vitest';
import { readExtract, type OsmQueryName } from '../../tools/bake/lib/osm';
import { QUERIES, QUERY_NAMES } from '../../tools/bake/osmQueries';
import { freezeOsm, type Manifest } from '../../tools/bake/probe';

// A local stand-in for the Overpass mirror: it answers each query with one element, or with the mirror's error page.
const DIR = resolve(import.meta.dirname, '../../.cache/test/osmFreeze');
const OUT = join(DIR, 'frozen');
const CACHE = join(DIR, 'cache');
const ERROR_PAGE = readFileSync(resolve(import.meta.dirname, 'fixtures/overpass-error.html'), 'utf8');
const TIMESTAMP = '2026-07-24T10:00:00Z';

let server: Server;
let base = '';
let asked: OsmQueryName[] = [];
/** Queries the server fails, and how. */
let failing = new Map<OsmQueryName, 200 | 500>();

function answer(name: OsmQueryName): unknown {
  const elements = name === 'buildingCount'
    ? [{ type: 'count', id: 0, tags: { nodes: '0', ways: '1234', relations: '0', total: '1234' } }]
    : [{ type: 'node', id: 1, lat: 47.5, lon: 11.1, tags: { name: name } }];
  return { version: 0.6, generator: 'test', osm3s: { timestamp_osm_base: TIMESTAMP, copyright: 'ODbL' }, elements };
}

beforeAll(async () => {
  server = createServer((req, res) => {
    let body = '';
    req.on('data', (c: Buffer) => (body += c.toString('utf8')));
    req.on('end', () => {
      const query = decodeURIComponent(body.replace(/^data=/, '').replace(/\+/g, ' '));
      const name = QUERY_NAMES.find((n) => QUERIES[n] === query);
      if (!name) { res.writeHead(400); res.end('unknown query'); return; }
      asked.push(name);
      const fail = failing.get(name);
      if (fail) { res.writeHead(fail, { 'Content-Type': 'text/html' }); res.end(ERROR_PAGE); return; }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(answer(name)));
    });
  });
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/interpreter`;
});

afterAll(async () => {
  await new Promise<void>((done) => server.close(() => done()));
  rmSync(DIR, { recursive: true, force: true });
});

beforeEach(() => {
  rmSync(DIR, { recursive: true, force: true });
  mkdirSync(DIR, { recursive: true });
  asked = [];
  failing = new Map();
});

const freeze = (): Promise<Manifest> =>
  freezeOsm({ server: base, outDir: OUT, cacheDir: CACHE, pauseMs: 0, attempts: 2, backoffMs: [10] });

/** Runs fn with the freeze's progress lines silenced. */
async function quietly<T>(fn: () => Promise<T>): Promise<T> {
  const log = vi.spyOn(console, 'log').mockImplementation(() => {});
  try { return await fn(); } finally { log.mockRestore(); }
}

test('an error page (status 200 or 500) fails the freeze with its reason and writes nothing', async () => {
  for (const status of [200, 500] as const) {
    failing = new Map([['roads', status]]);
    await expect(quietly(freeze)).rejects.toThrow(/osm roads: nothing frozen: .*runtime error: open64: 2 No such file or directory/);
    expect(existsSync(OUT)).toBe(false);
  }
  // Queries before roads were answered and cached; roads was asked twice per run (2 attempts).
  expect(asked.filter((n) => n === 'roads')).toHaveLength(4);
});

test('a complete freeze writes every file and the manifest, reusing answers cached by a failed run', async () => {
  failing = new Map([['forest', 200]]);
  await expect(quietly(freeze)).rejects.toThrow(/osm forest/);
  failing = new Map();
  asked = [];
  const manifest = await quietly(freeze);
  // Only forest and the queries after it went to the server again.
  expect(asked).toEqual(QUERY_NAMES.slice(QUERY_NAMES.indexOf('forest')));
  expect(readdirSync(OUT).sort()).toEqual([...QUERY_NAMES.map((n) => `${n}.json.gz`), 'manifest.json'].sort());
  expect(JSON.parse(readFileSync(join(OUT, 'manifest.json'), 'utf8'))).toEqual(manifest);
  expect(manifest.server).toBe(base);
  expect(manifest.bbox).toBe('47.353,10.931,47.593,11.217');
  for (const name of QUERY_NAMES) {
    const entry = manifest.queries[name];
    const bytes = readFileSync(join(OUT, entry.file));
    expect(entry).toEqual({ file: `${name}.json.gz`, query: QUERIES[name], timestamp: TIMESTAMP, bytes: bytes.length,
      sha256: createHash('sha256').update(bytes).digest('hex') });
    expect(readExtract(name, OUT).timestamp).toBe(TIMESTAMP);
  }
  expect(readExtract('peaks', OUT).elements[0].tags.name).toBe('peaks');

  // A second run keeps every frozen file without asking the server, and writes the same bytes.
  asked = [];
  rmSync(CACHE, { recursive: true, force: true });
  expect(await quietly(freeze)).toEqual(manifest);
  expect(asked).toEqual([]);
});

test('the frozen files are byte-identical for the same answers', async () => {
  const first = await quietly(freeze);
  rmSync(OUT, { recursive: true, force: true });
  expect(await quietly(freeze)).toEqual(first);
});
