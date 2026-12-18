// The clearings round the models the app adds (npm run bake:trees): the app draws a chalet at every hut and restaurant
// POI and a station building at every lift station that has no building of its own in buildings/index.json `matches`;
// no baked tree may stand in them. Recomputed from features.json and the index, so it holds after any change to the
// matches; none of it reuses the bake's code.
//
// With GARMISCH_TREES_BASE=<dir> (a copy of public/data/trees from the bake before the clearing), the second test also
// checks that the trees now baked are exactly that bake's trees minus the cleared ones: same chunks, same order,
// byte-identical 8-byte records (position, trunk base, height, yaw) and chunk origins. Without it, that test is skipped.
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test } from 'vitest';
import { tileKey, type BuildingIndex, type MapFeatures, type TreeIndex } from '../../src/data/formats';
import { DATA_DIR, TERRAIN_REPORTS_DIR } from '../../tools/bake/lib/dataDir';

/** Clearing radii (m) round the app's models: chalet at a POI, station building at a station. */
const POI_RADIUS_M = 9;
const STATION_RADIUS_M = 11;

const TREES = join(DATA_DIR, 'trees');
const need = (path: string, bake = 'bake:trees'): string => {
  if (!existsSync(path)) throw new Error(`${path} is missing: run npm run ${bake} first`);
  return path;
};
const readJson = <T>(path: string, bake?: string): T => JSON.parse(readFileSync(need(path, bake), 'utf8')) as T;

interface Site { id: string; name: string; x: number; z: number; r: number }
/** The POIs and stations that have no building match: the app adds a model there. */
function unmatchedSites(): Site[] {
  const features = readJson<MapFeatures>(join(DATA_DIR, 'features.json'), 'bake:features');
  const { matches } = readJson<BuildingIndex>(join(DATA_DIR, 'buildings/index.json'), 'bake:buildings');
  return [
    ...features.pois.filter((p) => !(p.id in matches)).map((p) => ({ id: p.id, name: p.name, x: p.x, z: p.z, r: POI_RADIUS_M })),
    ...features.stations.filter((s) => !(s.id in matches)).map((s) => ({ id: s.id, name: s.name, x: s.x, z: s.z, r: STATION_RADIUS_M })),
  ];
}

interface Chunk { key: string; header: Buffer; x0: number; z0: number; records: Buffer[] }
function readChunks(dir: string): Map<string, Chunk> {
  const index = readJson<TreeIndex>(join(dir, 'index.json'));
  const out = new Map<string, Chunk>();
  for (const [tx, tz] of index.chunks) {
    const key = tileKey(tx, tz);
    const buf = readFileSync(need(join(dir, `${key}.bin`)));
    const count = buf.readUInt32LE(8);
    const records: Buffer[] = [];
    for (let i = 0; i < count; i++) records.push(buf.subarray(24 + 8 * i, 32 + 8 * i));
    out.set(key, { key, header: buf.subarray(0, 24), x0: buf.readFloatLE(12), z0: buf.readFloatLE(16), records });
  }
  return out;
}
const posOf = (c: Chunk, rec: Buffer) => ({ x: c.x0 + rec.readUInt16LE(0) / 50, z: c.z0 + rec.readUInt16LE(2) / 50 });
/** The site whose clearing holds the record's tree, if any. */
const clearedBy = (sites: Site[], c: Chunk, rec: Buffer): Site | undefined => {
  const p = posOf(c, rec);
  return sites.find((s) => Math.hypot(s.x - p.x, s.z - p.z) < s.r);
};

test('no tree in the clearing of a hut, restaurant or station the app adds a model for', () => {
  const sites = unmatchedSites();
  expect(sites.length).toBeGreaterThan(0);
  const bad: string[] = [];
  for (const c of readChunks(TREES).values()) {
    for (const rec of c.records) {
      const s = clearedBy(sites, c, rec);
      if (s) {
        const p = posOf(c, rec);
        bad.push(`${s.name} (${s.id}): tree at ${p.x.toFixed(2)}, ${p.z.toFixed(2)}, ${Math.hypot(s.x - p.x, s.z - p.z).toFixed(2)} m`);
      }
    }
  }
  expect(bad).toEqual([]);
  // The bake states the radii it cleared with.
  const report = readJson<{ parameters: { modelClearingM?: { poi: number; station: number } } }>(join(TERRAIN_REPORTS_DIR, 'trees.json'));
  expect(report.parameters.modelClearingM).toEqual({ poi: POI_RADIUS_M, station: STATION_RADIUS_M });
});

const BASE = process.env.GARMISCH_TREES_BASE;
test.runIf(BASE)('the trees are the previous bake\'s minus the cleared ones, byte for byte', () => {
  const sites = unmatchedSites();
  const base = readChunks(BASE!);
  const now = readChunks(TREES);
  const report = readJson<{ clearedAtModels?: Record<string, number> }>(join(TERRAIN_REPORTS_DIR, 'trees.json'));
  const cleared: Record<string, number> = {};
  const diffs: string[] = [];
  for (const b of base.values()) {
    const kept = b.records.filter((rec) => {
      const s = clearedBy(sites, b, rec);
      if (s) cleared[s.id] = (cleared[s.id] ?? 0) + 1;
      return !s;
    });
    const c = now.get(b.key);
    if (kept.length === 0) {
      if (c) diffs.push(`${b.key}: should be gone`);
      continue;
    }
    if (!c) { diffs.push(`${b.key}: missing`); continue; }
    // Header: magic, version, reserved; count; x0, z0, y0.
    if (!c.header.subarray(0, 8).equals(b.header.subarray(0, 8)) || !c.header.subarray(12).equals(b.header.subarray(12))) {
      diffs.push(`${b.key}: header differs`);
    }
    if (c.records.length !== kept.length) diffs.push(`${b.key}: ${c.records.length} trees, expected ${kept.length}`);
    else if (!Buffer.concat(c.records).equals(Buffer.concat(kept))) diffs.push(`${b.key}: records differ`);
  }
  for (const k of now.keys()) if (!base.has(k)) diffs.push(`${k}: new chunk`);
  expect(diffs).toEqual([]);
  expect(Object.values(cleared).reduce((a, n) => a + n, 0)).toBeGreaterThan(0);
  expect(report.clearedAtModels).toEqual(Object.fromEntries(Object.entries(cleared).sort(([a], [b]) => (a < b ? -1 : 1))));
});
