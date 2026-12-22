// The clearings round the models the app adds (npm run bake:trees): the app draws a chalet at every hut and restaurant
// POI and a station building at every lift station that has no building of its own in buildings/index.json `matches`;
// no baked tree may stand in them. Recomputed from features.json and the index, so it holds after any change to the
// matches; none of it reuses the bake's code.
//
// And the ledger of the tree chunks that changed since the previous release (fixtures/trees-previous.json).
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test } from 'vitest';
import { tileKey, type BuildingIndex, type LiftType, type MapFeatures, type Poi, type TreeIndex } from '../../src/data/formats';
import { chaletModel, stationModel, type ModelData } from '../../src/lifts/models';
import { DATA_DIR, TERRAIN_REPORTS_DIR } from '../../tools/bake/lib/dataDir';

/** A crown in closed forest reaches at least this far from its trunk as the app draws it, m. */
const CROWN_M = 5;
/** How far a model reaches from its point in plan, m. */
const reachOf = ({ position: p }: ModelData): number => {
  let r = 0;
  for (let i = 0; i < p.length; i += 3) r = Math.max(r, Math.hypot(p[i], p[i + 2]));
  return r;
};

const TREES = join(DATA_DIR, 'trees');
const need = (path: string, bake = 'bake:trees'): string => {
  if (!existsSync(path)) throw new Error(`${path} is missing: run npm run ${bake} first`);
  return path;
};
const readJson = <T>(path: string, bake?: string): T => JSON.parse(readFileSync(need(path, bake), 'utf8')) as T;

interface Site { id: string; name: string; x: number; z: number; r: number }
/** The POIs and stations that have no building match: the app adds a model there. r: that model's reach and a crown. */
function unmatchedSites(): Site[] {
  const features = readJson<MapFeatures>(join(DATA_DIR, 'features.json'), 'bake:features');
  const { matches } = readJson<BuildingIndex>(join(DATA_DIR, 'buildings/index.json'), 'bake:buildings');
  const lift = new Map(features.lifts.map((l) => [l.id, l]));
  /** A station's model at the height its lift's end support has. */
  const stationReach = (id: string, liftId: string): number => {
    const l = lift.get(liftId)!;
    const s = l.supports[l.stationIds[0] === id ? 0 : l.supports.length - 1];
    return reachOf(stationModel(l.type, s.topY - s.groundY));
  };
  return [
    ...features.pois.filter((p) => !(p.id in matches)).map((p) => ({ id: p.id, name: p.name, x: p.x, z: p.z, r: reachOf(chaletModel(p.kind)) + CROWN_M })),
    ...features.stations.filter((s) => !(s.id in matches)).map((s) => ({ id: s.id, name: s.name, x: s.x, z: s.z,
      r: Math.max(...s.liftIds.map((l) => stationReach(s.id, l))) + CROWN_M })),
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
});

test('every kind of model has its own clearing: its farthest corner and a crown', () => {
  const report = readJson<{ parameters: { modelClearingM: { poi: Record<Poi['kind'], number>; station: Record<LiftType, number> } } }>(
    join(TERRAIN_REPORTS_DIR, 'trees.json')).parameters.modelClearingM;
  const poi = Object.entries(report.poi).map(([k, r]) => [k, r, reachOf(chaletModel(k as Poi['kind']))] as const);
  const station = Object.entries(report.station).map(([k, r]) => [k, r, reachOf(stationModel(k as LiftType, 6))] as const);
  expect(poi).toHaveLength(7);
  expect(station).toHaveLength(11);
  for (const [kind, r, reach] of [...poi, ...station]) {
    expect(r, kind).toBeGreaterThanOrEqual(reach + CROWN_M);
    expect(r, kind).toBeLessThanOrEqual(reach + CROWN_M + 1);
  }
});

/**
 * fixtures/trees-previous.json: the sha-256 of every tree chunk of the previous release (`sha256`, from its trees.json),
 * and the chunks a later bake changed on purpose, each with its reason (`changed`). Every other chunk must still be that
 * release's to the byte, so a change to the placement, the masks or the features cannot move trees unnoticed.
 * For the next release: copy its trees.json's sha256 entries of trees/*.bin here and empty `changed`.
 */
test('only the tree chunks listed as changed differ from the previous release', () => {
  const previous = readJson<{ sha256: Record<string, string>; changed: Record<string, string> }>(
    join(import.meta.dirname, 'fixtures/trees-previous.json'));
  const index = readJson<TreeIndex>(join(TREES, 'index.json'));
  const now = Object.fromEntries(index.chunks.map(([tx, tz]) => {
    const key = tileKey(tx, tz);
    return [`trees/${key}.bin`, createHash('sha256').update(readFileSync(need(join(TREES, `${key}.bin`)))).digest('hex')];
  }));
  expect(Object.keys(previous.sha256).length).toBeGreaterThan(280);
  const differ = [...new Set([...Object.keys(previous.sha256), ...Object.keys(now)])].filter((k) => previous.sha256[k] !== now[k]).sort();
  expect(differ).toEqual(Object.keys(previous.changed).sort());
});
