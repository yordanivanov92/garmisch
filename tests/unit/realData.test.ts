import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, test } from 'vitest';
import { CHUNK_SIZE, MASK_SAMPLES, TILE_SAMPLES, type PaintKind } from '../../src/data/formats';
import {
  fetchBuildingChunk, fetchMaskTile, fetchTerrainTile, fetchTreeChunk, loadAttribution, loadBuildingIndex, loadCore, loadFeatures,
  loadLandcover, loadTreeIndex,
} from '../../src/data/load';
import { readFileFetcher } from '../fixtures/serve';

// The real map in public/data/ (the bake's files, not committed), read through the app's own loaders: every file the
// app reads parses, and what the files say of each other holds. Skipped without the real map.

const BASE = `${resolve(__dirname, '../../public/data')}/`;
const real = existsSync(`${BASE}map.json`);

/** n distinct items of a list, picked by a seeded generator (the same every run). */
function seeded<T>(list: readonly T[], n: number, seed: number): T[] {
  let s = seed;
  const rand = () => { s = (s * 16807) % 2147483647; return s / 2147483647; };
  const left = [...list];
  const out: T[] = [];
  while (out.length < n && left.length > 0) out.push(left.splice(Math.floor(rand() * left.length), 1)[0]);
  return out;
}

describe.skipIf(!real)('the real map', () => {
  test('every real file loads through the app loaders', { timeout: 120_000 }, async () => {
    const core = await loadCore(BASE, readFileFetcher);
    expect(core.logic.length).toBe(core.meta.W * core.meta.H);
    const features = await loadFeatures(BASE, readFileFetcher);
    const buildings = await loadBuildingIndex(BASE, readFileFetcher);
    const trees = await loadTreeIndex(BASE, readFileFetcher);
    expect((await loadLandcover(core.meta, BASE, readFileFetcher)).length).toBe(core.meta.W * core.meta.H * 2);
    // attribution.json: the bake's release step writes it; until then the app shows its built-in credits (ui.spec).
    if (existsSync(`${BASE}attribution.json`)) {
      const a = await loadAttribution(BASE, readFileFetcher);
      expect(a.lines.map((l) => l.id).sort()).toEqual(['bvv', 'copernicus', 'dwd', 'osm']);
    }

    // 30 terrain tiles and 30 masks, at every level, picked by a seed.
    const tiles = seeded(core.terrain.tiles, 30, 7);
    for (const [level, tx, tz] of tiles) {
      expect((await fetchTerrainTile(level, tx, tz, BASE, readFileFetcher)).length, `${level}/${tx}_${tz}`).toBe(TILE_SAMPLES ** 2);
    }
    expect(new Set(tiles.map((t) => t[0])).size).toBeGreaterThan(1);
    for (const [level, tx, tz] of seeded(core.terrain.tiles.filter((t) => t[5] === 1), 30, 11)) {
      expect((await fetchMaskTile(level, tx, tz, BASE, readFileFetcher)).length, `${level}/${tx}_${tz}`).toBe(MASK_SAMPLES ** 2 * 4);
    }

    // 10 building chunks and 10 tree chunks: as many buildings and trees as their indexes say, inside their chunk.
    const x0 = -(core.meta.W * core.meta.mPerPx) / 2;
    const z0 = -(core.meta.H * core.meta.mPerPx) / 2;
    for (const c of seeded(buildings.chunks, 10, 13)) {
      const chunk = await fetchBuildingChunk(c.key, BASE, readFileFetcher);
      expect(chunk.count, c.key).toBe(c.buildings);
      expect(chunk.near.index.length / 3, c.key).toBe(c.nearTriangles);
      expect(chunk.far.index.length / 3, c.key).toBe(c.farTriangles);
    }
    for (const [tx, tz, count] of seeded(trees.chunks, 10, 17)) {
      const chunk = await fetchTreeChunk(`${tx}_${tz}`, BASE, readFileFetcher);
      expect(chunk.count, `${tx}_${tz}`).toBe(count);
      const cx = x0 + tx * CHUNK_SIZE;
      const cz = z0 + tz * CHUNK_SIZE;
      for (let i = 0; i < chunk.count; i++) {
        const [x, , z] = chunk.data.subarray(i * 5, i * 5 + 3);
        expect(x >= cx && x < cx + CHUNK_SIZE && z >= cz && z < cz + CHUNK_SIZE, `${tx}_${tz} tree ${i}`).toBe(true);
      }
    }
    expect(trees.chunks.reduce((n, c) => n + c[2], 0)).toBe(trees.total);
    expect(buildings.chunks.reduce((n, c) => n + c.buildings, 0)).toBe(buildings.count);

    // Every paint id in the features exists, and is the paint of what names it.
    const paintOf = (id: number, kind: PaintKind, ref: string, what: string) => {
      expect(Number.isInteger(id) && id > 0 && id < features.paint.length, `${what}: paint id ${id}`).toBe(true);
      expect(features.paint[id], what).toEqual({ kind, ref });
    };
    features.segments.forEach((s, i) => paintOf(s.paintId, 'piste', `seg:${i}`, `segment ${i} (${s.pisteId})`));
    for (const t of features.nordic) paintOf(t.paintId, 'nordic', t.id, t.id);
    expect(features.paint[0]).toEqual({ kind: 'none', ref: null });
    expect(features.paint.length).toBe(1 + features.segments.length + features.nordic.length);
    for (const p of features.pistes) for (const s of p.segments) expect(features.segments[s]?.pisteId, p.id).toBe(p.id);

    // Every match points at an existing building, of a station or hut that exists.
    const things = new Set([...features.stations.map((s) => s.id), ...features.pois.map((p) => p.id)]);
    const chunks = new Map(buildings.chunks.map((c) => [c.key, c]));
    const matches = Object.entries(buildings.matches);
    expect(matches.length).toBeGreaterThan(0);
    for (const [id, m] of matches) {
      expect(things.has(id), id).toBe(true);
      const c = chunks.get(m.chunk);
      expect(c, `${id}: chunk ${m.chunk}`).toBeDefined();
      expect(Number.isInteger(m.index) && m.index >= 0 && m.index < c!.buildings, `${id}: building ${m.index} of ${c!.buildings}`).toBe(true);
    }
    console.log(`real map: ${core.terrain.tiles.length} tiles, ${features.paint.length - 1} paint entries, ${buildings.count} buildings in `
      + `${buildings.chunks.length} chunks, ${trees.total} trees in ${trees.chunks.length} chunks, ${matches.length} matches`);
  });
});
