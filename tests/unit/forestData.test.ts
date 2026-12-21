import { existsSync, readFileSync } from 'node:fs';
import { inflateSync } from 'node:zlib';
import { PerspectiveCamera, Scene, type WebGLRenderer } from 'three';
import { describe, expect, it, vi } from 'vitest';
import {
  CHUNK_SIZE, INFRA_KINDS, levelSpacing, MASK_SAMPLES, maskInfraKind, maskSnowId, paintThresholdM, SDF_UNIT, SDF_ZERO,
  TILE_SAMPLES, tileSize, type MapFeatures, type TreeIndex,
} from '../../src/data/formats';
import { parseTreeChunk } from '../../src/data/load';
import { ForestView, SEAT_GRIDS, unpackSeat, type ForestSource } from '../../src/forest/forestView';
import { ATLAS_SIDE_PX } from '../../src/forest/trees/textureMemory';
import { loadTreeAssets } from '../../src/forest/trees/treeAssets';
import { QUALITY, type Quality } from '../../src/quality';
import { hf, meta } from './terrain';

// Real data: the baked trees against the ground paint they must keep off, and the surface they stand on.
vi.setConfig({ testTimeout: 300_000 });

const DATA = new URL('../../public/data/', import.meta.url);
const bytesOf = (path: string) => {
  const b = readFileSync(new URL(path, DATA));
  return b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength) as ArrayBuffer;
};
const index: TreeIndex = JSON.parse(readFileSync(new URL('trees/index.json', DATA), 'utf8'));
const features: MapFeatures = JSON.parse(readFileSync(new URL('features.json', DATA), 'utf8'));
const HX = (meta.W * meta.mPerPx) / 2;
const HZ = (meta.H * meta.mPerPx) / 2;

const meshBytes = readFileSync(new URL('../../src/forest/trees/assets/treeMeshes.zl', import.meta.url));
const source: ForestSource = {
  index: async () => index,
  chunk: async (key) => parseTreeChunk(key, bytesOf(`trees/${key}.bin`)),
  assets: (plan, hook) => loadTreeAssets(plan, {
    hook, worker: false,
    fetchBytes: async () => meshBytes.buffer.slice(meshBytes.byteOffset, meshBytes.byteOffset + meshBytes.byteLength) as ArrayBuffer,
    decodeImage: async (url: string) => {
      const side = url.endsWith('-d.png') ? ATLAS_SIDE_PX / 2 : ATLAS_SIDE_PX;
      return { width: side, height: side, data: new Uint8Array(side * side * 4) };
    },
  }),
};
const renderer = {
  initTexture() {}, getContext: () => ({ texSubImage2D() {} }), state: { bindTexture() {}, pixelStorei() {} },
  properties: { get: () => ({ __webglTexture: {} }) }, compileAsync: () => Promise.resolve(),
  compile() {}, getRenderTarget: () => null, setRenderTarget() {}, extensions: { has: () => false }, shadowMap: { enabled: false },
  info: { programs: [] },
} as unknown as WebGLRenderer;

// ------------------------------------------------------------------------------------------ the paint
const masks = new Map<string, Uint8Array | null>();
/** The level-2 mask (5 m pixels) of the tile holding (x, z), or null where the tile has no paint. */
function maskAt(x: number, z: number): { m: Uint8Array; x0: number; z0: number } | null {
  const tx = Math.floor((x + HX) / CHUNK_SIZE);
  const tz = Math.floor((z + HZ) / CHUNK_SIZE);
  const key = `${tx}_${tz}`;
  if (!masks.has(key)) {
    const path = new URL(`terrain/2/${key}.mask.zl`, DATA);
    masks.set(key, existsSync(path) ? new Uint8Array(inflateSync(readFileSync(path))) : null);
  }
  const m = masks.get(key);
  return m ? { m, x0: -HX + tx * CHUNK_SIZE, z0: -HZ + tz * CHUNK_SIZE } : null;
}

/** What the paint rule draws at (x, z) on the level-2 mask: a snow kind, an infrastructure kind, or neither. */
function paintAt(x: number, z: number): string | null {
  const t = maskAt(x, z);
  if (!t) return null;
  const s = levelSpacing(2);
  const fc = (x - t.x0) / s - 0.5;
  const fr = (z - t.z0) / s - 0.5;
  const c0 = Math.floor(fc);
  const r0 = Math.floor(fr);
  const u = fc - c0;
  const v = fr - r0;
  const px = (c: number, r: number) => ((r + 1) * MASK_SAMPLES + (c + 1)) * 4;
  const bil = (ch: number) => {
    const a = t.m[px(c0, r0) + ch] * (1 - u) + t.m[px(c0 + 1, r0) + ch] * u;
    const b = t.m[px(c0, r0 + 1) + ch] * (1 - u) + t.m[px(c0 + 1, r0 + 1) + ch] * u;
    return ((a * (1 - v) + b * v) - SDF_ZERO) * SDF_UNIT;
  };
  const n = px(Math.round(fc), Math.round(fr));
  const snow = features.paint[maskSnowId(t.m[n], t.m[n + 1])]?.kind ?? 'none';
  const infra = INFRA_KINDS[maskInfraKind(t.m[n + 1])];
  if (snow !== 'none' && bil(2) > paintThresholdM(snow, s)) return snow;
  if (infra !== 'none' && bil(3) > paintThresholdM(infra, s)) return infra;
  return null;
}

// ------------------------------------------------------------------------------------------ the drawn surface
const tiles = new Map<string, Uint16Array | null>();
/** Bilinear height of the level-l terrain tiles at (x, z) (the samples the terrain's grid vertices take). */
function tileHeight(l: number, x: number, z: number): number {
  const ts = tileSize(l);
  const s = levelSpacing(l);
  const tx = Math.floor((x + HX) / ts);
  const tz = Math.floor((z + HZ) / ts);
  const key = `${l}/${tx}_${tz}`;
  if (!tiles.has(key)) {
    const path = new URL(`terrain/${key}.bin`, DATA);
    tiles.set(key, existsSync(path) ? new Uint16Array(bytesOf(`terrain/${key}.bin`)) : null);
  }
  const t = tiles.get(key)!;
  const c = (x + HX - tx * ts) / s;
  const r = (z + HZ - tz * ts) / s;
  const c0 = Math.min(Math.floor(c), 255);
  const r0 = Math.min(Math.floor(r), 255);
  const at = (cc: number, rr: number) => t[(rr + 1) * TILE_SAMPLES + cc + 1] / 10;
  const u = c - c0;
  const v = r - r0;
  return (at(c0, r0) * (1 - u) + at(c0 + 1, r0) * u) * (1 - v) + (at(c0, r0 + 1) * (1 - u) + at(c0 + 1, r0 + 1) * u) * v;
}
/** The terrain as a render level with grid spacing s draws it (its vertices on data level l), at (x, z). */
function drawnHeight(s: number, l: number, x: number, z: number): number {
  const fx = (x + HX) / s;
  const fz = (z + HZ) / s;
  const i = Math.floor(fx);
  const j = Math.floor(fz);
  const u = fx - i;
  const v = fz - j;
  const g = (a: number, b: number) => tileHeight(l, -HX + (i + a) * s, -HZ + (j + b) * s);
  return u >= v ? g(0, 0) + u * (g(1, 0) - g(0, 0)) + v * (g(1, 1) - g(1, 0)) : g(0, 0) + v * (g(0, 1) - g(0, 0)) + u * (g(1, 1) - g(0, 1));
}

const pct = (xs: number[], q: number) => [...xs].sort((a, b) => a - b)[Math.floor(q * (xs.length - 1))];

/** Every n-th tree of every chunk, as stored. */
function storedTrees(n: number): { x: number; y: number; z: number }[] {
  const out: { x: number; y: number; z: number }[] = [];
  for (const [tx, tz] of index.chunks) {
    const c = parseTreeChunk(`${tx}_${tz}`, bytesOf(`trees/${tx}_${tz}.bin`));
    for (let i = 0; i < c.count; i += n) out.push({ x: c.data[i * 5], y: c.data[i * 5 + 1], z: c.data[i * 5 + 2] });
  }
  return out;
}

describe('the real forest', () => {
  it('no stored tree stands on a piste, a track, a road, a railway, a car park or water', () => {
    const trees = storedTrees(29);
    expect(trees.length).toBeGreaterThan(130_000);
    const on = new Map<string, number>();
    for (const t of trees) {
      const k = paintAt(t.x, t.z);
      if (k) on.set(k, (on.get(k) ?? 0) + 1);
    }
    expect(Object.fromEntries(on)).toEqual({});
    // The check sees paint: points spread over the same chunks find every kind of it.
    const kinds = new Map<string, number>();
    for (const t of trees) {
      const k = paintAt(t.x + 37, t.z + 23);
      if (k) kinds.set(k, (kinds.get(k) ?? 0) + 1);
    }
    expect([...kinds.keys()].sort()).toEqual(['lake', 'nordic', 'parking', 'piste', 'railway', 'river', 'road_major', 'road_minor', 'road_street']);
  });

  // Over the Kandahar run and the Kreuzeck slopes, the Eibsee, the Hausberg car parks, and the railway at Farchant.
  const views: { name: string; lat: number; lon: number; quality: Quality }[] = [
    { name: 'Kandahar', lat: 47.4625, lon: 11.062, quality: 'high' },
    { name: 'Kreuzeck', lat: 47.455, lon: 11.07, quality: 'medium' },
    { name: 'Eibsee', lat: 47.457, lon: 10.98, quality: 'medium' },
    { name: 'Hausberg', lat: 47.476, lon: 11.083, quality: 'low' },
    { name: 'Farchant', lat: 47.531, lon: 11.112, quality: 'medium' },
  ];
  for (const view of views) {
    it(`the trees drawn round ${view.name} stand where the data puts them, none on paint`, async () => {
      const t = hf.proj.toWorld(view.lat, view.lon);
      const ground = hf.heightAt(t.x, t.z);
      const f = new ForestView(meta, view.quality, true, source, (x, z) => hf.heightAt(x, z));
      const cam = new PerspectiveCamera(32, 412 / 915, 1, 30000);
      cam.position.set(t.x, ground + 900, t.z + 900);
      cam.lookAt(t.x, ground, t.z);
      cam.updateProjectionMatrix();
      cam.updateMatrixWorld();
      const scene = new Scene();
      let frame = f.frame;
      for (let i = 0; i < 2000; i++) {
        await new Promise((r) => setTimeout(r, 0));
        frame = f.update({ camera: cam, renderer, scene, heightPx: 915, dt: Infinity, pitchDeg: 45 });
        if (!frame.pending && !frame.changing) break;
      }
      expect(frame.pending).toBe(false);
      expect(frame.trees).toBeGreaterThan(200);
      expect(frame.trees).toBeLessThanOrEqual(QUALITY[view.quality].treeCap);
      const drawn = f.sample(20_000);
      expect(drawn.length).toBeGreaterThan(Math.min(500, frame.trees / 14));
      const on: string[] = [];
      for (const d of drawn) {
        expect(d.placed).toEqual(d.stored);
        const k = paintAt(d.placed[0], d.placed[2]);
        if (k) on.push(`${k} at ${d.placed[0].toFixed(1)}, ${d.placed[2].toFixed(1)}`);
      }
      expect(on).toEqual([]);
      f.dispose();
    });
  }

  it('seated on the coarse grids the terrain draws far off: within a metre or so, where unseated they float or sink by metres', () => {
    // The 20 m grid on level-2 data (render level 4) and the 40 m grid on level-1 data (render level 3).
    const grids: [number, number][] = [[SEAT_GRIDS[0], 2], [SEAT_GRIDS[1], 1]];
    const trees = storedTrees(211).filter((t) => Math.abs(t.x) < HX - 100 && Math.abs(t.z) < HZ - 100);
    // The forest's own seat offsets, through a view's far set.
    const f = new ForestView(meta, 'low', true, source, (x, z) => hf.heightAt(x, z));
    for (const [k, [s, l]] of grids.entries()) {
      const unseated: number[] = [];
      const seated: number[] = [];
      for (const t of trees) {
        const drawnBase = drawnHeight(s, l, t.x, t.z) - 0.5;
        unseated.push(Math.abs(t.y - drawnBase));
        seated.push(Math.abs(t.y + f.seatOf(t.x, t.y, t.z)[k] - drawnBase));
      }
      const label = `${s} m grid: unseated p90 ${pct(unseated, 0.9).toFixed(2)} p99 ${pct(unseated, 0.99).toFixed(2)}, `
        + `seated p90 ${pct(seated, 0.9).toFixed(2)} p99 ${pct(seated, 0.99).toFixed(2)}`;
      console.info(label);
      expect(pct(seated, 0.99), label).toBeLessThan(0.5 * pct(unseated, 0.99));
      expect(pct(seated, 0.9), label).toBeLessThan(1);
    }
    expect(unpackSeat(0)).toEqual([-25, -25]);
    f.dispose();
  });
});
