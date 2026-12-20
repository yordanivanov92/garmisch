// The baked whole-map textures (npm run bake:map-textures) against what src/terrain/terrainMaterial.ts buildMapTextures
// computes from the baked logic grid and land cover: byte for byte, as the app reads them. Reads public/data/ only (or
// GARMISCH_DATA_DIR).
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { inflateSync } from 'node:zlib';
import { expect, test } from 'vitest';
import type { MapMeta } from '../../src/data/formats';
import { Heightfield } from '../../src/geo/heightfield';
import { decodeMapTextures, MAP_TEXTURES_VERSION, readMapTexturesHeader } from '../../src/terrain/mapTextures';
import { buildMapTextures, makeMapTextures } from '../../src/terrain/terrainMaterial';
import { DATA_DIR } from '../../tools/bake/lib/dataDir';

function need(rel: string, bake: string): Buffer {
  const path = join(DATA_DIR, rel);
  if (!existsSync(path)) throw new Error(`${path} is missing: run npm run ${bake} first`);
  return readFileSync(path);
}

test('mapTextures.zl holds exactly the textures buildMapTextures computes from the baked logic grid and land cover', () => {
  const meta = JSON.parse(need('map.json', 'bake:pyramid').toString('utf8')) as MapMeta;
  const logic = new Uint16Array(new Uint8Array(need('terrain/logic.bin', 'bake:pyramid')).buffer);
  const landcover = new Uint8Array(inflateSync(need('landcover.zl', 'bake:trees')));
  const file = new Uint8Array(inflateSync(need('mapTextures.zl', 'bake:map-textures')));
  expect(readMapTexturesHeader(file)).toMatchObject({ version: MAP_TEXTURES_VERSION, W: meta.W, H: meta.H, withLandcover: true });
  const baked = decodeMapTextures(file, meta.W, meta.H, logic, landcover);
  if (typeof baked === 'string') throw new Error(`mapTextures.zl does not apply: ${baked} (run npm run bake:map-textures)`);
  const made = makeMapTextures(baked, meta.W, meta.H);
  const computed = buildMapTextures(new Heightfield(meta, logic), landcover);
  for (const k of ['normal', 'cover'] as const) {
    const a = made[k].image.data as Uint8Array, b = computed[k].image.data as Uint8Array;
    expect(a.length).toBe(b.length);
    let first = -1;
    for (let i = 0; i < a.length && first < 0; i++) if (a[i] !== b[i]) first = i;
    expect(first, `${k}: the first byte that differs`).toBe(-1);
  }
});
