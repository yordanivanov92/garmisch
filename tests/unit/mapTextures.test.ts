import { createHash } from 'node:crypto';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { inflateSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import type { MapMeta } from '../../src/data/formats';
import { loadCore, loadLandcover, loadMapTextures } from '../../src/data/load';
import { Heightfield } from '../../src/geo/heightfield';
import { decodeMapTextures, encodeMapTextures, inputsHash, MAP_TEXTURES_VERSION, readMapTexturesHeader } from '../../src/terrain/mapTextures';
import { buildMapTextures, makeMapTextures, mapTextureData } from '../../src/terrain/terrainMaterial';
import { mapTexturesProblem } from '../../tools/android/checkMapTextures';
import { mapTexturesFile } from '../../tools/bake/mapTextures';
import { FIXTURE_BASE, readFileFetcher } from '../fixtures/serve';

/** mulberry32: a small seeded generator, uniform in [0, 1). */
function seeded(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * A small made-up map that reaches every part of buildMapTextures: a valley and a knife ridge (crests, gullies, steep
 * and flat ground) on rough ground, forest, a town with a hole in it and scattered houses.
 */
function madeUpMap(): { meta: MapMeta; logic: Uint16Array; landcover: Uint8Array } {
  const W = 160, H = 120;
  const meta: MapMeta = { format: 'garmisch-map-2', W, H, mPerPx: 10, originE: 0, originN: 0, utmZone: 32, minElev: 600,
    maxElev: 2400, source: 'test' };
  const rnd = seeded(11);
  const logic = new Uint16Array(W * H);
  const landcover = new Uint8Array(W * H * 2);
  for (let j = 0; j < H; j++) {
    for (let i = 0; i < W; i++) {
      const valley = 700 + 0.08 * (i - 50) ** 2 + 3 * j;
      const ridge = 2300 - 45 * Math.abs(i - 120);
      const h = Math.max(valley, ridge) + 6 * rnd();
      logic[j * W + i] = Math.round(h * 10);
      const k = j * W + i;
      landcover[k * 2] = i > 70 && i < 110 ? Math.round(200 * rnd()) : 0;
      const town = Math.hypot(i - 40, j - 60) < 28 && Math.hypot(i - 45, j - 58) > 4;
      landcover[k * 2 + 1] = town ? 120 + Math.round(100 * rnd()) : rnd() < 0.01 ? 255 : 0;
    }
  }
  return { meta, logic, landcover };
}

const digest = (d: { normal: Uint8Array; cover: Uint8Array }): string =>
  createHash('sha256').update(d.normal).update(d.cover).digest('hex').slice(0, 16);

describe('the baked map textures (mapTextures.zl)', () => {
  it('are byte for byte what buildMapTextures computes, on the fixture map as the app loads it', async () => {
    const core = await loadCore(FIXTURE_BASE, readFileFetcher);
    const landcover = await loadLandcover(core.meta, FIXTURE_BASE, readFileFetcher);
    const bytes = await loadMapTextures(FIXTURE_BASE, readFileFetcher);
    const baked = decodeMapTextures(bytes, core.meta.W, core.meta.H, core.logic, landcover);
    if (typeof baked === 'string') throw new Error(baked);
    const computed = buildMapTextures(new Heightfield(core.meta, core.logic), landcover);
    const made = makeMapTextures(baked, core.meta.W, core.meta.H);
    for (const k of ['normal', 'cover'] as const) {
      expect(Buffer.from(made[k].image.data as Uint8Array).equals(Buffer.from(computed[k].image.data as Uint8Array))).toBe(true);
      for (const p of ['format', 'type', 'magFilter', 'minFilter', 'generateMipmaps', 'anisotropy', 'unpackAlignment'] as const) {
        expect(made[k][p]).toBe(computed[k][p]);
      }
      expect([made[k].image.width, made[k].image.height]).toEqual([computed[k].image.width, computed[k].image.height]);
    }
  });

  it('round trip exactly on a made-up map, with and without land cover, clamped predictions included', () => {
    const { meta, logic, landcover } = madeUpMap();
    for (const lc of [landcover, null]) {
      const data = mapTextureData(new Heightfield(meta, logic), lc);
      const file = new Uint8Array(inflateSync(mapTexturesFile(meta, logic, lc)));
      const back = decodeMapTextures(file, meta.W, meta.H, logic, lc);
      if (typeof back === 'string') throw new Error(back);
      expect(Buffer.from(back.normal).equals(Buffer.from(data.normal))).toBe(true);
      expect(Buffer.from(back.cover).equals(Buffer.from(data.cover))).toBe(true);
    }
    // noise: every prediction clamps somewhere
    const rnd = seeded(3);
    const W = 37, H = 23;
    const noise = { normal: Uint8Array.from({ length: W * H * 2 }, () => Math.floor(256 * rnd())),
      cover: Uint8Array.from({ length: W * H * 4 }, () => Math.floor(256 * rnd())) };
    const lc = Uint8Array.from({ length: W * H * 2 }, (_, k) => (k % 2 === 0 ? noise.cover[(k / 2) * 4 + 1] : 0));
    const lg = new Uint16Array(W * H);
    const back = decodeMapTextures(encodeMapTextures(noise, W, H, inputsHash(lg, lc), true), W, H, lg, lc);
    if (typeof back === 'string') throw new Error(back);
    expect(Buffer.from(back.normal).equals(Buffer.from(noise.normal))).toBe(true);
    expect(Buffer.from(back.cover).equals(Buffer.from(noise.cover))).toBe(true);
  });

  it('do not apply to another logic grid, land cover, map size, version or file', () => {
    const { meta, logic, landcover } = madeUpMap();
    const file = new Uint8Array(inflateSync(mapTexturesFile(meta, logic, landcover)));
    const otherLogic = logic.slice();
    otherLogic[5000] += 1;
    const otherCover = landcover.slice();
    otherCover[777] ^= 1;
    expect(decodeMapTextures(file, meta.W, meta.H, otherLogic, landcover)).toMatch(/another logic grid/);
    expect(decodeMapTextures(file, meta.W, meta.H, logic, otherCover)).toMatch(/another logic grid or land cover/);
    expect(decodeMapTextures(file, meta.W, meta.H, logic, null)).toMatch(/land cover, which is not loaded/);
    expect(decodeMapTextures(file, meta.W + 1, meta.H, logic, landcover)).toMatch(/cells, the map has/);
    const old = file.slice();
    old[4] = MAP_TEXTURES_VERSION + 1;
    expect(decodeMapTextures(old, meta.W, meta.H, logic, landcover)).toMatch(/^version /);
    expect(decodeMapTextures(file.subarray(0, file.length - 1), meta.W, meta.H, logic, landcover)).toMatch(/expected \d+ bytes/);
    const bad = file.slice();
    bad[0] = 0;
    expect(readMapTexturesHeader(bad)).toMatch(/magic/);
  });

  it('hash their inputs alike whatever the bytes\' alignment', () => {
    const { logic, landcover } = madeUpMap();
    const shifted = new Uint8Array(landcover.length + 1).subarray(1);
    shifted.set(landcover);
    expect(inputsHash(logic, shifted)).toBe(inputsHash(logic, landcover));
    expect(inputsHash(logic, null)).not.toBe(inputsHash(logic, landcover));
  });

  // buildMapTextures' output for fixed inputs. When it changes, the baked files no longer match the code: bump
  // MAP_TEXTURES_VERSION (src/terrain/mapTextures.ts), so the app stops taking the old files, update this digest, and
  // re-run npm run bake:map-textures (and the data test, npm run test:data).
  it(`are version ${MAP_TEXTURES_VERSION} of buildMapTextures' output`, () => {
    const { meta, logic, landcover } = madeUpMap();
    const out = buildMapTextures(new Heightfield(meta, logic), landcover);
    expect(MAP_TEXTURES_VERSION).toBe(1);
    expect(digest({ normal: out.normal.image.data as Uint8Array, cover: out.cover.image.data as Uint8Array })).toBe('05ed0c0625f819f9');
  });

  it('are checked before an APK is built or shipped: missing or stale, the check says so', () => {
    expect(mapTexturesProblem(FIXTURE_BASE)).toBeNull();
    const dir = mkdtempSync(join(tmpdir(), 'maptex-'));
    try {
      for (const rel of ['map.json', 'landcover.zl', 'terrain/logic.bin']) {
        mkdirSync(join(dir, dirname(rel)), { recursive: true });
        copyFileSync(join(FIXTURE_BASE, rel), join(dir, rel));
      }
      expect(mapTexturesProblem(dir)).toMatch(/mapTextures\.zl is missing/);
      // baked before the terrain was baked again
      const meta = JSON.parse(readFileSync(join(dir, 'map.json'), 'utf8')) as MapMeta;
      const logic = new Uint16Array(new Uint8Array(readFileSync(join(dir, 'terrain/logic.bin'))).buffer);
      const landcover = new Uint8Array(inflateSync(readFileSync(join(dir, 'landcover.zl'))));
      const old = logic.slice();
      old[100] += 10;
      writeFileSync(join(dir, 'mapTextures.zl'), mapTexturesFile(meta, old, landcover));
      expect(mapTexturesProblem(dir)).toMatch(/stale/);
      writeFileSync(join(dir, 'mapTextures.zl'), mapTexturesFile(meta, logic, landcover));
      expect(mapTexturesProblem(dir)).toBeNull();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
