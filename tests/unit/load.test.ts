import { readFile } from 'node:fs/promises';
import { deflateSync, gunzipSync, gzipSync, inflateSync } from 'node:zlib';
import { expect, test } from 'vitest';
import { CHUNK_SIZE, MASK_SAMPLES, TILE_SAMPLES } from '../../src/data/formats';
import {
  DataError, fetchBuildingChunk, fetchMaskTile, fetchTerrainTile, fetchTreeChunk, loadAttribution, loadBuildingIndex,
  loadCore, loadFeatures, loadLandcover, loadSnowStart, loadSnowStartState, loadTreeIndex, parseBuildingChunk, parseTreeChunk,
  type Fetcher, type SnowStartMeta,
} from '../../src/data/load';
import { SnowEngine } from '../../src/snow/engine';
import { unpackSnowGrid } from '../../src/snow/grid';
import { gridFingerprint } from '../../src/snow/persist';
import { memoryStore } from '../../src/snow/store';
import { FIXTURE } from '../fixtures/makeFixtures';
import { FIXTURE_BASE, readFileFetcher } from '../fixtures/serve';

const HALF = (FIXTURE.W * FIXTURE.mPerPx) / 2;

/** The fixture map, with the files named in `replace` swapped for other contents (null: 404). */
function patched(replace: Record<string, Uint8Array | string | null>): Fetcher {
  return async (path) => {
    const rel = path.slice(FIXTURE_BASE.length);
    if (rel in replace) {
      const body = replace[rel];
      if (body === null) return new Response('not found', { status: 404 });
      return new Response(typeof body === 'string' ? body : new Uint8Array(body));
    }
    return readFileFetcher(path);
  };
}

const fixtureFile = (rel: string) => readFile(FIXTURE_BASE + rel);

async function rejectsWithDataError(p: Promise<unknown>, file: string, rule: RegExp): Promise<void> {
  const e = await p.then(() => null, (err: unknown) => err);
  expect(e).toBeInstanceOf(DataError);
  expect((e as Error).message).toContain(file);
  expect((e as Error).message).toMatch(rule);
}

test('fixture core loads', async () => {
  const core = await loadCore(FIXTURE_BASE, readFileFetcher);
  expect(core.meta.W).toBe(512);
  expect(core.meta.format).toBe('garmisch-map-2');
  expect(core.logic).toBeInstanceOf(Uint16Array);
  expect(core.logic.length).toBe(512 * 512);
  expect(core.terrain.tiles.length).toBe(37);
  expect(core.terrain.detailAreas).toEqual([FIXTURE.detail]);
});

test('every other file loads', async () => {
  const core = await loadCore(FIXTURE_BASE, readFileFetcher);
  const features = await loadFeatures(FIXTURE_BASE, readFileFetcher);
  expect(features.pistes.map((p) => p.name)).toEqual(['Fixture Kandahar', 'Fixture Red Area', 'Fixture Blue']);
  const attribution = await loadAttribution(FIXTURE_BASE, readFileFetcher);
  expect(attribution.lines.map((l) => l.id)).toEqual(['bvv', 'osm', 'copernicus']);
  const landcover = await loadLandcover(core.meta, FIXTURE_BASE, readFileFetcher);
  expect(landcover.length).toBe(512 * 512 * 2);
  const tile = await fetchTerrainTile(3, 2, 2, FIXTURE_BASE, readFileFetcher);
  expect(tile.length).toBe(TILE_SAMPLES ** 2);
  const [level, tx, tz] = core.terrain.tiles.find((t) => t[5] === 1)!;
  const mask = await fetchMaskTile(level, tx, tz, FIXTURE_BASE, readFileFetcher);
  expect(mask.length).toBe(MASK_SAMPLES ** 2 * 4);
});

test('broken files are DataErrors', async () => {
  const meta = JSON.parse(await fixtureFile('map.json').then(String));
  const logic = await fixtureFile('terrain/logic.bin');
  const tile = await fixtureFile('terrain/0/0_0.bin');
  const chunk = new Uint8Array(await fixtureFile('buildings/0_0.bin'));
  const badMagic = chunk.slice();
  badMagic[0] = 'X'.charCodeAt(0);

  await rejectsWithDataError(loadCore(FIXTURE_BASE, patched({ 'map.json': null })), 'map.json', /404/);
  await rejectsWithDataError(loadCore(FIXTURE_BASE, patched({ 'map.json': JSON.stringify({ ...meta, format: 'garmisch-map-1' }) })),
    'map.json', /format/);
  await rejectsWithDataError(loadCore(FIXTURE_BASE, patched({ 'map.json': '{"format": "garmisch-map-2", ' })), 'map.json', /JSON/);
  await rejectsWithDataError(loadCore(FIXTURE_BASE, patched({ 'terrain/logic.bin': logic.subarray(0, logic.length - 2) })),
    'terrain/logic.bin', /524288 bytes/);
  await rejectsWithDataError(loadFeatures(FIXTURE_BASE, patched({ 'features.json': '{"format": "garmisch-features-0"}' })),
    'features.json', /format/);
  await rejectsWithDataError(fetchTerrainTile(0, 0, 0, FIXTURE_BASE, patched({ 'terrain/0/0_0.bin': tile.subarray(2) })),
    'terrain/0/0_0.bin', new RegExp(`${TILE_SAMPLES ** 2 * 2} bytes`));
  await rejectsWithDataError(fetchMaskTile(0, 0, 0, FIXTURE_BASE,
    patched({ 'terrain/0/0_0.mask.zl': deflateSync(new Uint8Array(MASK_SAMPLES ** 2 * 4 - 4)) })),
  'terrain/0/0_0.mask.zl', new RegExp(`${MASK_SAMPLES ** 2 * 4} bytes`));
  await rejectsWithDataError(fetchMaskTile(0, 0, 0, FIXTURE_BASE,
    patched({ 'terrain/0/0_0.mask.zl': new Uint8Array([1, 2, 3, 4, 5, 6]) })), 'terrain/0/0_0.mask.zl', /zlib/);
  await rejectsWithDataError(fetchBuildingChunk('0_0', FIXTURE_BASE, patched({ 'buildings/0_0.bin': badMagic })),
    'buildings/0_0.bin', /GBLD/);
  await rejectsWithDataError(fetchBuildingChunk('0_0', FIXTURE_BASE, patched({ 'buildings/0_0.bin': chunk.subarray(0, chunk.length - 1) })),
    'buildings/0_0.bin', /bytes/);
  await rejectsWithDataError(fetchTreeChunk('9_9', FIXTURE_BASE, readFileFetcher), 'trees/9_9.bin', /404/);
  const offline: Fetcher = async (path) => {
    if (path.endsWith('map.json')) throw new TypeError('Failed to fetch');
    return readFileFetcher(path);
  };
  await rejectsWithDataError(loadCore(FIXTURE_BASE, offline), 'map.json', /Failed to fetch/);
});

test('chunk parsers check version and length', () => {
  const tree = new ArrayBuffer(24 + 8);
  const dv = new DataView(tree);
  [...'GTRE'].forEach((ch, i) => dv.setUint8(i, ch.charCodeAt(0)));
  dv.setUint16(4, 1, true);
  dv.setUint32(8, 1, true);
  expect(parseTreeChunk('0_0', tree).count).toBe(1);
  dv.setUint16(4, 2, true);
  expect(() => parseTreeChunk('0_0', tree)).toThrow(DataError);
  expect(() => parseTreeChunk('0_0', tree)).toThrow(/trees\/0_0\.bin.*version/);
  dv.setUint16(4, 1, true);
  expect(() => parseTreeChunk('0_0', tree.slice(0, 31))).toThrow(/trees\/0_0\.bin.*32 bytes/);
  expect(() => parseBuildingChunk('1_1', new ArrayBuffer(10))).toThrow(/buildings\/1_1\.bin/);
});

test('building and tree chunks parse', async () => {
  const buildings = await loadBuildingIndex(FIXTURE_BASE, readFileFetcher);
  expect(buildings.chunks.map((c) => c.key)).toEqual(['0_0', '2_1']);
  let total = 0;
  for (const c of buildings.chunks) {
    const chunk = await fetchBuildingChunk(c.key, FIXTURE_BASE, readFileFetcher);
    expect(chunk.key).toBe(c.key);
    expect(chunk.count).toBe(c.buildings);
    expect(chunk.flags.length).toBe(c.buildings);
    total += chunk.count;
    const x0 = -HALF + c.tx * CHUNK_SIZE;
    const z0 = -HALF + c.tz * CHUNK_SIZE;
    for (const [lod, triangles] of [[chunk.near, c.nearTriangles], [chunk.far, c.farTriangles]] as const) {
      expect(lod.index.length).toBe(triangles * 3);
      const n = lod.part.length;
      expect(lod.position.length).toBe(n * 3);
      expect(lod.normal.length).toBe(n * 3);
      expect(lod.building.length).toBe(n);
      for (let v = 0; v < n; v++) {
        const [x, y, z] = lod.position.subarray(v * 3, v * 3 + 3);
        expect(x).toBeGreaterThanOrEqual(x0 - 384); expect(x).toBeLessThanOrEqual(x0 + CHUNK_SIZE + 384);
        expect(z).toBeGreaterThanOrEqual(z0 - 384); expect(z).toBeLessThanOrEqual(z0 + CHUNK_SIZE + 384);
        expect(y).toBeGreaterThanOrEqual(c.minY - 0.05); expect(y).toBeLessThanOrEqual(c.maxY + 0.05);
        expect(Math.hypot(...lod.normal.subarray(v * 3, v * 3 + 3))).toBeCloseTo(1, 2);
        expect([0, 1]).toContain(lod.part[v]);
        expect(lod.building[v]).toBeLessThan(chunk.count);
      }
      expect(Math.max(...lod.index)).toBeLessThan(n);
    }
  }
  expect(total).toBe(buildings.count);
  const hut = buildings.matches['poi:fixture-hut'];
  expect(hut.chunk).toBe('2_1');
  const hutChunk = await fetchBuildingChunk(hut.chunk, FIXTURE_BASE, readFileFetcher);
  expect(hutChunk.flags[hut.index] & 1).toBe(1);

  const trees = await loadTreeIndex(FIXTURE_BASE, readFileFetcher);
  let treeTotal = 0;
  for (const [tx, tz, count] of trees.chunks) {
    const chunk = await fetchTreeChunk(`${tx}_${tz}`, FIXTURE_BASE, readFileFetcher);
    expect(chunk.count).toBe(count);
    expect(chunk.data.length).toBe(count * 5);
    treeTotal += count;
    const x0 = -HALF + tx * CHUNK_SIZE;
    const z0 = -HALF + tz * CHUNK_SIZE;
    for (let i = 0; i < count; i++) {
      const [x, y, z, h, yaw] = chunk.data.subarray(i * 5, i * 5 + 5);
      expect(x).toBeGreaterThanOrEqual(x0); expect(x).toBeLessThanOrEqual(x0 + CHUNK_SIZE);
      expect(z).toBeGreaterThanOrEqual(z0); expect(z).toBeLessThanOrEqual(z0 + CHUNK_SIZE);
      expect(y).toBeGreaterThan(1100); expect(y).toBeLessThan(1600);
      expect(h).toBeGreaterThanOrEqual(10); expect(h).toBeLessThanOrEqual(35.5);
      expect(yaw).toBeGreaterThanOrEqual(0); expect(yaw).toBeLessThan(2 * Math.PI);
    }
  }
  expect(treeTotal).toBe(trees.total);
  expect(trees.total).toBeGreaterThan(1000);
});

// ---------------------------------------------------------------------------------------------- the baked snow start

test('the fixture snow start loads', async () => {
  const start = await loadSnowStart(FIXTURE_BASE, readFileFetcher);
  const { meta, frame } = start;
  expect(meta.version).toBe(1);
  expect([meta.w, meta.h]).toEqual([FIXTURE.W / 4, FIXTURE.H / 4]);
  expect(meta.computedUntil % 3_600_000).toBe(0);
  expect(meta.computedUntil).toBeLessThanOrEqual(meta.builtAt);
  expect(meta.keep.length).toBeGreaterThan(0);
  expect(meta.rows.valley).toBeGreaterThan(0);
  expect(meta.rows.summit).toBeGreaterThan(0);
  expect([frame.at, frame.w, frame.h, frame.rgba.length]).toEqual([meta.computedUntil, meta.w, meta.h, meta.w * meta.h * 4]);
  const grid = unpackSnowGrid(start.grid);
  expect([grid.w, grid.h]).toEqual([meta.w, meta.h]);
  expect(gridFingerprint(grid)).toBe(meta.fingerprint);

  const { parts, rows } = await loadSnowStartState(FIXTURE_BASE, meta, readFileFetcher);
  expect(rows.valley.rows.length).toBe(meta.rows.valley);
  expect(rows.summit.rows.length).toBe(meta.rows.summit);
  for (const s of [rows.valley, rows.summit]) {
    expect(s.firstForecastAt).not.toBeNull();
    expect(s.rows.some((r) => Date.parse(r.timestamp) >= s.firstForecastAt!)).toBe(true);
  }
  expect(parts.grid).toEqual({ w: meta.w, h: meta.h, fingerprint: meta.fingerprint });
  expect(parts.snapshots.map(({ at, id }) => ({ at, id }))).toEqual(meta.keep);

  // As restore() takes it, and as the store takes it, without conversion.
  const engine = SnowEngine.restore(grid, parts);
  expect(engine.fieldsNow().at).toBe(meta.computedUntil);
  const store = memoryStore();
  await store.writeState(parts);
  const back = await store.readState();
  expect(back).not.toBeNull();
  expect(SnowEngine.restore(grid, back!.parts).save().current).toEqual(engine.save().current);
});

test('broken snow start files are DataErrors', async () => {
  const meta = JSON.parse(await fixtureFile('snow/start.json').then(String)) as SnowStartMeta;
  const gridBytes = inflateSync(await fixtureFile('snow/grid.zl'));
  const frame = await fixtureFile('snow/start/frame.bin');
  const json = (m: object) => JSON.stringify(m);

  await rejectsWithDataError(loadSnowStart(FIXTURE_BASE, patched({ 'snow/start.json': null })), 'snow/start.json', /404/);
  await rejectsWithDataError(loadSnowStart(FIXTURE_BASE, patched({ 'snow/start.json': json({ ...meta, version: 2 }) })),
    'snow/start.json', /version/);
  await rejectsWithDataError(loadSnowStart(FIXTURE_BASE, patched({ 'snow/start.json': json({ ...meta, keep: [] }) })),
    'snow/start.json', /keep/);
  await rejectsWithDataError(loadSnowStart(FIXTURE_BASE, patched({ 'snow/start.json': json({ ...meta, computedUntil: 'soon' }) })),
    'snow/start.json', /computedUntil/);
  await rejectsWithDataError(loadSnowStart(FIXTURE_BASE, patched({ 'snow/start/frame.bin': frame.subarray(4) })),
    'snow/start/frame.bin', new RegExp(`${meta.w * meta.h * 4} bytes`));
  const wrongMagic = gridBytes.slice();
  wrongMagic[0] = 'X'.charCodeAt(0);
  await rejectsWithDataError(loadSnowStart(FIXTURE_BASE, patched({ 'snow/grid.zl': deflateSync(wrongMagic) })), 'snow/grid.zl', /GSNW/);
  await rejectsWithDataError(loadSnowStart(FIXTURE_BASE, patched({ 'snow/start.json': json({ ...meta, w: meta.w + 1 }) })),
    'snow/grid.zl', /start\.json says/);

  const snap = `snow/start/snap-${meta.keep[0].id}.zl`;
  await rejectsWithDataError(loadSnowStartState(FIXTURE_BASE, meta, patched({ [snap]: null })), snap, /404/);
  await rejectsWithDataError(loadSnowStartState(FIXTURE_BASE, meta, patched({ 'snow/start/current.zl': deflateSync(new Uint8Array(40)) })),
    'snow/start/current.zl', /GSNC/);
  const rows = JSON.parse(inflateGzip(await fixtureFile('snow/start/rows.json.gz')));
  await rejectsWithDataError(loadSnowStartState(FIXTURE_BASE, meta,
    patched({ 'snow/start/rows.json.gz': gzipSync(json({ ...rows, valley: { ...rows.valley, rows: rows.valley.rows.slice(1) } })) })),
  'snow/start/rows.json.gz', /valley has \d+ rows/);
  await rejectsWithDataError(loadSnowStartState(FIXTURE_BASE, meta,
    patched({ 'snow/start/rows.json.gz': gzipSync(json({ ...rows, summit: { ...rows.summit, firstForecastAt: 'now' } })) })),
  'snow/start/rows.json.gz', /summit firstForecastAt/);
});

test('the start rows are read by their content: gzip as baked, or already decoded by a server that sent Content-Encoding: gzip', async () => {
  const meta = JSON.parse(await fixtureFile('snow/start.json').then(String)) as SnowStartMeta;
  const gz = await fixtureFile('snow/start/rows.json.gz');
  expect([gz[0], gz[1]]).toEqual([0x1f, 0x8b]);
  const asBaked = await loadSnowStartState(FIXTURE_BASE, meta, readFileFetcher);
  const decoded = await loadSnowStartState(FIXTURE_BASE, meta, patched({ 'snow/start/rows.json.gz': gunzipSync(gz) }));
  expect(decoded.rows).toEqual(asBaked.rows);
  expect(decoded.rows.valley.rows.length).toBe(meta.rows.valley);
  // A gzip stream cut short, and a body that is neither gzip nor JSON: DataErrors naming the file.
  const truncated = gz.subarray(0, gz.length >> 1);
  await rejectsWithDataError(loadSnowStartState(FIXTURE_BASE, meta, patched({ 'snow/start/rows.json.gz': truncated })),
    'snow/start/rows.json.gz', /not a valid gzip stream/);
  for (const body of [new Uint8Array([1, 2, 3]), '<html>not found</html>']) {
    await rejectsWithDataError(loadSnowStartState(FIXTURE_BASE, meta, patched({ 'snow/start/rows.json.gz': body })),
      'snow/start/rows.json.gz', /not valid JSON/);
  }
});

function inflateGzip(bytes: Uint8Array): string {
  return new TextDecoder().decode(gunzipSync(bytes));
}
