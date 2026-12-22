import { readFileSync } from 'node:fs';
import { DataUtils, OrthographicCamera, PerspectiveCamera, Scene, type InstancedBufferAttribute, type InstancedMesh, type WebGLRenderer } from 'three';
import { describe, expect, it, vi } from 'vitest';
import type { MapMeta, TreeIndex } from '../../src/data/formats';
import type { TreeChunk } from '../../src/data/load';
// Counts the trees whose opacity the forest works out (each tree measured), to bound the planning's work per frame.
const measured = vi.hoisted(() => ({ n: 0 }));
vi.mock('../../src/forest/thinning', async (original) => {
  const m = await original<typeof import('../../src/forest/thinning')>();
  return { ...m, treeOpacity: (...a: Parameters<typeof m.treeOpacity>) => { measured.n++; return m.treeOpacity(...a); } };
});

import {
  ARRIVAL_S, bareShare, CARDS_MOST, CELLS_MOST, SCAN_MOST, UPTAKE_S, LEAVE_S, PLAN_MOST, BARE_HIGH_M, BARE_LOW_M, BARE_SHARE, CROWN_MAX_M, CROWN_PER_HEIGHT, crownRadius, ForestView, MIN_PLAN_PX, TREE_SNOW, treeGirth, treeVariant,
  type ForestSource,
} from '../../src/forest/forestView';
import { FADE_S } from '../../src/forest/thinning';
import { chunkShare, treeOpacity } from '../../src/forest/thinning';
import { ATLAS_SIDE_PX, TREE_PLANS } from '../../src/forest/trees/textureMemory';
import { loadTreeAssets } from '../../src/forest/trees/treeAssets';
import { TREE_VARIANTS } from '../../src/forest/trees/variants';
import { QUALITY, type Quality } from '../../src/quality';

vi.setConfig({ testTimeout: 120_000 });

const meshBytes = readFileSync(new URL('../../src/forest/trees/assets/treeMeshes.zl', import.meta.url));
const fetchBytes = async () => meshBytes.buffer.slice(meshBytes.byteOffset, meshBytes.byteOffset + meshBytes.byteLength) as ArrayBuffer;
const decodeImage = async (url: string) => {
  const side = url.endsWith('-d.png') ? ATLAS_SIDE_PX / 2 : ATLAS_SIDE_PX;
  return { width: side, height: side, data: new Uint8Array(side * side * 4) };
};

/** A renderer that prepares the trees at once (textures and programs are the tree module's tests' business). */
const renderer = {
  initTexture() {}, getContext: () => ({ texSubImage2D() {} }), state: { bindTexture() {}, pixelStorei() {} },
  properties: { get: () => ({ __webglTexture: {} }) }, compileAsync: () => Promise.resolve(),
  compile() {}, getRenderTarget: () => null, setRenderTarget() {}, extensions: { has: () => false }, shadowMap: { enabled: false },
  info: { programs: [] },
} as unknown as WebGLRenderer;

// A map of 2 x 2 chunks (2560 m square), world x and z from −1280 to 1280.
const meta: MapMeta = { format: 'garmisch-map-2', W: 256, H: 256, mPerPx: 10, originE: 0, originN: 0, utmZone: 32, minElev: 600,
  maxElev: 2000, source: 'test' };

interface Tree { x: number; y: number; z: number; h: number; yaw: number }
/** Trees on a jittered grid of `step` metres over [x0, x1) x [z0, z1), in a shuffled (evenly thinning) order. */
function stand(x0: number, z0: number, x1: number, z1: number, step: number, y: (x: number, z: number) => number, seed = 1): Tree[] {
  let s = seed;
  const rand = () => { s = (s * 16807) % 2147483647; return s / 2147483647; };
  const out: Tree[] = [];
  for (let z = z0 + step / 2; z < z1; z += step) {
    for (let x = x0 + step / 2; x < x1; x += step) {
      const px = x + (rand() - 0.5) * step * 0.6;
      const pz = z + (rand() - 0.5) * step * 0.6;
      out.push({ x: px, y: y(px, pz), z: pz, h: 14 + 12 * rand(), yaw: rand() * 2 * Math.PI });
    }
  }
  for (let i = out.length - 1; i > 0; i--) {
    const k = Math.floor(rand() * (i + 1));
    [out[i], out[k]] = [out[k], out[i]];
  }
  return out;
}

function chunkOf(key: string, trees: Tree[]): TreeChunk {
  const data = new Float32Array(trees.length * 5);
  trees.forEach((t, i) => data.set([t.x, t.y, t.z, t.h, t.yaw], i * 5));
  return { key, count: trees.length, data };
}

/** The chunk a tree is in. */
const keyOf = (t: Tree) => `${Math.floor((t.x + 1280) / 1280)}_${Math.floor((t.z + 1280) / 1280)}`;

/** A source holding these trees; a chunk arrives when `gate` lets it (at once by default). */
function source(trees: Tree[], gate: (key: string) => Promise<void> = () => Promise.resolve()): ForestSource {
  const byChunk = new Map<string, Tree[]>();
  for (const t of trees) {
    const list = byChunk.get(keyOf(t));
    if (list) list.push(t); else byChunk.set(keyOf(t), [t]);
  }
  const index: TreeIndex = { format: 'garmisch-trees-1', total: trees.length,
    chunks: [...byChunk].map(([k, ts]) => [...k.split('_').map(Number), ts.length] as [number, number, number]) };
  return {
    index: async () => index,
    chunk: async (key) => { await gate(key); return chunkOf(key, byChunk.get(key)!); },
    assets: (plan, hook) => loadTreeAssets(plan, { hook, fetchBytes, decodeImage, worker: false }),
  };
}

function camera(eye: [number, number, number], target: [number, number, number], aspect = 412 / 915): PerspectiveCamera {
  const c = new PerspectiveCamera(32, aspect, 1, 20000);
  c.position.set(...eye);
  c.lookAt(...target);
  c.updateProjectionMatrix();
  c.updateMatrixWorld();
  return c;
}

const flat = () => 1000;

/** Literal copies of the trees' bounds: draw calls (both passes), and card buffers' bytes (on the graphics chip). */
const TREE_CALLS = { low: 24, medium: 44, high: 64 } as const;
const CARD_BYTES = { low: 16_000_000, medium: 32_000_000, high: 64_000_000 } as const;
/** The reach that keeps every tree within 1 km whole (forestView.ts NEAR_REACH_M, 1000 m / 0.6). */
const NEAR_REACH = 1000 / 0.6;
/**
 * At low over the dense forest, in motion (the test of that name): the most trees within 1 km that may step by more than
 * a half in a frame, and the least share of them drawn (about twice the measured worst, 15 popped, and 0.169 least).
 */
const NEAR_POPPED_MOST = 30;
const NEAR_SHARE_LEAST = 0.15;

// A map of 12 x 12 chunks (15,360 m square), world x and z from −7680 to 7680, forest all over it.
const bigMeta: MapMeta = { ...meta, W: 1536, H: 1536 };
/** Every chunk of bigMeta a stand on a `step` m grid (1280 / step squared trees), made when it is asked for. */
function bigSource(step: number): ForestSource {
  const per = (1280 / step) ** 2;
  const chunks: [number, number, number][] = [];
  for (let tz = 0; tz < 12; tz++) for (let tx = 0; tx < 12; tx++) chunks.push([tx, tz, per]);
  const index: TreeIndex = { format: 'garmisch-trees-1', total: per * 144, chunks };
  return {
    index: async () => index,
    chunk: async (key) => {
      const [tx, tz] = key.split('_').map(Number);
      const x0 = -7680 + tx * 1280;
      const z0 = -7680 + tz * 1280;
      return chunkOf(key, stand(x0, z0, x0 + 1280, z0 + 1280, step, flat, 1 + tx + 12 * tz));
    },
    assets: (plan, hook) => loadTreeAssets(plan, { hook, fetchBytes, decodeImage, worker: false }),
  };
}

/** The sun's shadow camera: square, `side` m across, straight down onto `at`. */
function shadowCamera(at: [number, number, number], side: number): OrthographicCamera {
  const c = new OrthographicCamera(-side / 2, side / 2, side / 2, -side / 2, 1, 10_000);
  c.position.set(at[0], at[1] + 3000, at[2] + 1);
  c.lookAt(...at);
  c.updateProjectionMatrix();
  c.updateMatrixWorld();
  return c;
}

/** Each loaded chunk's arrival (the R of its texel, a half float), by chunk id, where it has one. */
function arrivals(f: ForestView): Map<number, number> {
  const data = f.tint.arrival.value.image.data as Uint16Array;
  const out = new Map<number, number>();
  for (let id = 0; id < data.length / 4; id++) if (data[id * 4] > 0) out.set(id, DataUtils.fromHalfFloat(data[id * 4]));
  return out;
}

/** Bytes the chunks' card buffers hold: matrix, instanceColor and window (on the graphics chip; no other copy is kept). */
function cardMemory(f: ForestView): number {
  let bytes = 0;
  f.object.traverse((o) => {
    if (!o.name.startsWith('trees-far-')) return;
    const m = o as InstancedMesh;
    const win = m.geometry.getAttribute('treeInstance') as InstancedBufferAttribute;
    bytes += m.instanceMatrix.array.byteLength + m.instanceColor!.array.byteLength + win.array.byteLength;
  });
  return bytes;
}
const scene = new Scene();
const tick = () => new Promise((r) => setTimeout(r, 0));
const step = (f: ForestView, cam: PerspectiveCamera, dt: number, extra: { room?: number; callRoom?: number } = {}) =>
  f.update({ camera: cam, renderer, scene, heightPx: 915, dt, pitchDeg: 30, ...extra });

/** Steps the forest a frame at a time (each after the promises before it) until its picture is complete and still. */
async function settle(f: ForestView, cam: PerspectiveCamera, dt = Infinity, most = 600) {
  for (let i = 0; i < most; i++) {
    await tick();
    const frame = step(f, cam, dt);
    if (!frame.pending && !frame.changing) return frame;
  }
  throw new Error('the forest never settled');
}

/**
 * A drawn tree's opacity as the shaders work it out: its rank's, with the share at it now and FADE_S ago each within its
 * chunk's limit of the time, times its chunk's arrival.
 */
function opacityOf(f: ForestView, x: number, y: number, z: number, rank: number): number {
  const tex = f.tint.arrival.value.image;
  const data = tex.data as Uint16Array;
  const half = (k: number) => DataUtils.fromHalfFloat(data[k]);
  const ch = f.tint.chunks.value;
  const eye = f.tint.eye.value;
  const then = f.tint.eyeThen.value;
  const fade = f.tint.fade.value;
  const tx = Math.floor((x - ch.x) * ch.z);
  const tz = Math.floor((z - ch.y) * ch.z);
  // R: the chunk's arrival; G: its limit; B: its limit FADE_S ago (half floats).
  const o = (tz * tex.width + tx) * 4;
  const arrival = half(o);
  const now = Math.min(chunkShare(Math.hypot(x - eye.x, y - eye.y, z - eye.z), fade.y), half(o + 1));
  const before = Math.min(chunkShare(Math.hypot(x - then.x, y - then.y, z - then.z), fade.w), half(o + 2));
  return treeOpacity(rank, now, before) * arrival;
}

/** Calls fn for each tree a set draws (a non-empty window): where it stands, its rank and its window. */
function eachDrawn(m: InstancedMesh, fn: (x: number, y: number, z: number, rank: number, w0: number, w1: number) => void): void {
  const mat = m.instanceMatrix.array as Float32Array;
  const win = (m.geometry.getAttribute('treeInstance') as InstancedBufferAttribute).array as Float32Array;
  const col = m.instanceColor!.array as Float32Array;
  for (let i = 0; i < m.count; i++) {
    if (!(win[i * 3 + 1] < win[i * 3 + 2])) continue;
    fn(mat[i * 16 + 12], mat[i * 16 + 13], mat[i * 16 + 14], col[i * 3], win[i * 3 + 1], win[i * 3 + 2]);
  }
}

/** Every set drawn this frame, by name. */
function allSets(f: ForestView): [string, InstancedMesh][] {
  const sets = f.drawSets;
  if (!sets) return [];
  const out: [string, InstancedMesh][] = sets.far.map((m) => ['far', m]);
  if (sets.near) out.push(['near', sets.near]);
  for (const [v, m] of sets.meshes) out.push([`mesh${v}`, m]);
  return out;
}

/**
 * Per tree drawn (by where it stands), the sets that draw it: a non-empty window, and an opacity (its rank's at its
 * distance now and then, times its chunk's arrival, as the shaders work it out) of at least `least`.
 */
function drawnSets(f: ForestView, least = 0.02): Map<string, Set<string>> {
  const out = new Map<string, Set<string>>();
  for (const [name, m] of allSets(f)) {
    eachDrawn(m, (x, y, z, rank) => {
      if (opacityOf(f, x, y, z, rank) < least) return;
      const key = `${x.toFixed(2)},${z.toFixed(2)}`;
      out.set(key, (out.get(key) ?? new Set()).add(name));
    });
  }
  return out;
}

/** The trees drawn at a level finer than a far card: where each stands, and which sets draw it. */
function levelsOf(f: ForestView): string[] {
  return [...drawnSets(f)].filter(([, sets]) => [...sets].some((n) => n !== 'far')).map(([k, sets]) => `${k} ${[...sets].sort().join('+')}`).sort();
}

/** Trees drawn part way: a window neither empty nor whole, or an opacity strictly between 0 and 1. */
function partway(f: ForestView): number {
  let n = 0;
  const windows = new Map<string, number>();
  for (const [, m] of allSets(f)) {
    eachDrawn(m, (x, y, z, rank, w0, w1) => {
      const o = opacityOf(f, x, y, z, rank);
      if (o > 1e-6 && o < 1 - 1e-6) n++;
      const key = `${x.toFixed(2)},${z.toFixed(2)}`;
      windows.set(key, (windows.get(key) ?? 0) + (w1 - w0));
      if (w0 > 0 || w1 < 1) n++;
    });
  }
  return n;
}

/** Trees drawn in both frames by sets that have none in common: a change of set without a cross-fade. */
function jumps(before: Map<string, Set<string>>, now: Map<string, Set<string>>): number {
  let n = 0;
  for (const [k, sets] of now) {
    const b = before.get(k);
    if (b && b.size > 0 && ![...sets].some((s) => b.has(s))) n++;
  }
  return n;
}

describe('the forest', () => {
  it('draws the trees where the data puts them; spruces, and bare trees only low down', async () => {
    const trees = stand(-1000, -1000, -400, -400, 9, (x) => 700 + (x + 1000));
    const f = new ForestView(meta, 'high', true, source(trees));
    const frame = await settle(f, camera([-700, 1500, 0], [-700, 1000, -700]));
    expect(frame.trees).toBeGreaterThan(0);
    const byPos = new Map(trees.map((t) => [`${Math.fround(t.x)},${Math.fround(t.z)}`, t]));
    const sample = f.sample(4000);
    expect(sample.length).toBeGreaterThan(100);
    let bare = 0;
    for (const s of sample) {
      const t = byPos.get(`${s.placed[0]},${s.placed[2]}`)!;
      expect(t).toBeDefined();
      expect(s.placed).toEqual([Math.fround(t.x), Math.fround(t.y), Math.fround(t.z)]);
      expect(s.stored).toEqual(s.placed);
      if (TREE_VARIANTS[s.variant].kind === 'bare') {
        bare++;
        expect(t.y).toBeLessThan(BARE_HIGH_M);
      }
    }
    expect(bare).toBeGreaterThan(0);
    f.dispose();
  });

  it('the mix: a bare share by height, at most 15 % low down and none from 1300 m; spruce variants by the same hash', () => {
    expect(bareShare(600)).toBe(BARE_SHARE);
    expect(bareShare(BARE_LOW_M)).toBe(BARE_SHARE);
    expect(bareShare(1050)).toBeCloseTo(BARE_SHARE / 2, 6);
    expect(bareShare(BARE_HIGH_M)).toBe(0);
    for (const q of ['low', 'medium', 'high'] as Quality[]) {
      const plan = TREE_PLANS[q];
      const counts = new Map<number, number>();
      const n = 20_000;
      for (let k = 0; k < n; k++) {
        const v = treeVariant(plan, 700, (k + 0.5) / n);
        counts.set(v, (counts.get(v) ?? 0) + 1);
        expect(plan.impostors).toContain(v);
        expect(TREE_VARIANTS[treeVariant(plan, 1400, (k + 0.5) / n)].kind).toBe('spruce');
      }
      const bare = [...counts].filter(([v]) => TREE_VARIANTS[v].kind === 'bare').reduce((s, [, c]) => s + c, 0);
      expect(bare / n).toBeCloseTo(BARE_SHARE, 2);
      const spruces = plan.impostors.filter((v) => TREE_VARIANTS[v].kind === 'spruce');
      for (const v of spruces) expect(counts.get(v)! / n).toBeCloseTo((1 - BARE_SHARE) / spruces.length, 2);
    }
  });

  it('girth: ± 12 % by hash', () => {
    for (const h of [14, 20, 26]) expect(treeGirth(h, 0.4, 1) / treeGirth(h, 0.4, 0)).toBeCloseTo(1.12 / 0.88, 6);
  });

  it('crown width by the spacing round a tree: a stand at the data\'s 7.8 m closes, a dense one does not run into one mass', () => {
    // Crown cover of a stand of 25 m trees at spacing s (one tree per s x s): the crowns' area over the ground's.
    const cover = (s: number) => Math.PI * crownRadius(25, s, 0.5) ** 2 / (s * s);
    expect(cover(7.8)).toBeGreaterThan(0.9); // Kreuzeck and Hausberg: about 160 trees per forested hectare
    for (const s of [3, 4, 5, 6]) expect(cover(s)).toBeLessThan(1.25); // never one mass
    expect(crownRadius(25, 100, 0.5)).toBe(CROWN_MAX_M); // a lone tree: its own width, at most CROWN_MAX_M
    expect(crownRadius(10, 100, 0.5)).toBeCloseTo(CROWN_PER_HEIGHT * 10, 6);
  });

  it('never more trees than the cap: the reach comes in until they fit', async () => {
    // A dense forest over the whole map, seen from above its middle.
    const trees = stand(-1280, -1280, 1280, 1280, 4.5, flat, 7);
    for (const q of ['low', 'medium'] as Quality[]) {
      const f = new ForestView(meta, q, true, source(trees));
      const frame = await settle(f, camera([0, 1300, 900], [0, 1000, 0], 915 / 412));
      expect(frame.trees).toBeLessThanOrEqual(QUALITY[q].treeCap);
      expect(frame.trees).toBeGreaterThan(0.5 * QUALITY[q].treeCap);
      expect(f.reachNow.reach).toBeLessThan(QUALITY[q].treeDistance);
      f.dispose();
    }
  });

  it("draw calls: a chunk's cards are one call a pass, the sets one each; and never more than the frame's room", async () => {
    // Close over a stand low down (bare trees among the spruces), across four chunks: every set has trees in it.
    const trees = stand(-300, -300, 300, 300, 6, () => 700, 3);
    for (const q of ['low', 'medium', 'high'] as Quality[]) {
      const f = new ForestView(meta, q, true, source(trees));
      const cam = camera([0, 900, 300], [0, 700, -100]);
      const frame = await settle(f, cam);
      const sets = f.drawSets!;
      const expected = sets.far.length + (sets.near && sets.near.count > 0 ? 1 : 0) + [...sets.meshes.values()].filter((m) => m.count > 0).length;
      // No shadow camera given: no chunk is drawn in a shadow pass.
      expect(sets.far.every((m) => !m.castShadow)).toBe(true);
      expect(frame.calls, q).toBe(expected);
      expect(sets.far.length, q).toBe(4);
      // With room for fewer calls, the farthest chunks are left to the tint until the rest fit.
      const tight = new ForestView(meta, q, true, source(trees));
      for (let i = 0; i < 200; i++) { await tick(); const fr = step(tight, cam, Infinity, { callRoom: expected - 2 }); if (!fr.pending && !fr.changing) break; }
      expect(tight.frame.calls, q).toBeLessThanOrEqual(expected - 2);
      expect(tight.frame.trees, q).toBeGreaterThan(0);
      tight.dispose();
      f.dispose();
    }
  });

  it('draw calls in motion, shadow pass included: never past 24 / 44 / 64; the farthest chunks fade to the tint, none cut at once', async () => {
    // An open forest (a tree to 40 m square) over a 12 x 12 chunk map, seen low from the middle of a chunk, turning a
    // full circle in 12 s, with the sun's shadow pass over 6 km round the eye at low and medium, and over 16 km at high
    // (the app's shadow box reaches 1.25 × the camera's distance each way, at any quality, skyRig.ts: 16 km across is a
    // camera about 6.4 km out; with the whole map casting, the high quality's 64 calls bind too): far more chunks within
    // the reach than the calls allow, and few enough trees that the cap does not bind first.
    const SHADOW_SIDE = { low: 6000, medium: 6000, high: 16_000 } as const;
    for (const q of ['low', 'medium', 'high'] as Quality[]) {
      const f = new ForestView(bigMeta, q, false, bigSource(40));
      const sun = shadowCamera([640, 1000, 640], SHADOW_SIDE[q]);
      const dt = 1 / 30;
      const at = (deg: number) => {
        const a = (deg * Math.PI) / 180;
        return camera([640, 1300, 640], [640 + Math.sin(a) * 3000, 1000, 640 - Math.cos(a) * 3000], 915 / 412);
      };
      const go = (cam: PerspectiveCamera) => f.update({ camera: cam, renderer, scene, heightPx: 1830, dt, pitchDeg: 5, shadow: { camera: sun, mapSize: QUALITY[q].shadowMap } });
      for (let i = 0; i < 600; i++) { await tick(); const fr = go(at(0)); if (!fr.pending && !fr.changing) break; }
      let most = 0;
      let left = 0;
      let cutFrames = 0;
      let cutMost = 0;
      let before = arrivals(f);
      for (let k = 1; k <= 360; k++) {
        await tick();
        const fr = go(at(k));
        most = Math.max(most, fr.calls);
        expect(fr.calls, `${q} at ${k}°`).toBeLessThanOrEqual(TREE_CALLS[q]);
        if (f.stats().cut > 0) { cutFrames++; cutMost = Math.max(cutMost, f.stats().cut); }
        expect(f.stats().cut, `${q} at ${k}°: trees cut at once`).toBe(0);
        // Every chunk's arrival moves by one frame's fade at most (those whose cards were let go aside: out of view).
        const now = arrivals(f);
        for (const [id, a] of now) {
          const b = before.get(id) ?? 0;
          if (a < b) left++;
          if (a > 0) expect(Math.abs(a - b), `${q} chunk ${id} at ${k}°`).toBeLessThanOrEqual(dt / LEAVE_S + 1.5 / 255);
        }
        before = now;
      }
      console.log(`${q}: at most ${most} tree calls turning, ${left} chunk-frames fading out, ${cutFrames} frames with trees cut (at most ${cutMost})`);
      // The calls bind (the exercise) at every quality: nearly all are used, and the farthest chunks fade out for them.
      expect(most, q).toBeGreaterThan(TREE_CALLS[q] - 8);
      expect(left, q).toBeGreaterThan(0);
      f.dispose();
    }
  });

  it('card memory over a long pan across the whole map: never past 16 / 32 / 64 MB on the graphics chip', async () => {
    for (const q of ['low', 'medium', 'high'] as Quality[]) {
      const f = new ForestView(bigMeta, q, false, bigSource(10));
      const sun = shadowCamera([0, 1000, 0], 4000);
      const dt = 1 / 30;
      let most = 0;
      let drawn = 0;
      // West to east at 1 km a second, 1 km above the forest, looking ahead: 14 km, every chunk of four rows.
      for (let k = 0; k <= 420; k++) {
        await tick();
        const x = -7200 + (14_400 * k) / 420;
        const cam = camera([x - 600, 1600, 300 * Math.sin(k / 40)], [x + 1400, 1000, 0], 412 / 915);
        sun.position.set(x, 3000, 0);
        sun.lookAt(x, 1000, 0);
        sun.updateMatrixWorld();
        const fr = f.update({ camera: cam, renderer, scene, heightPx: 1830, dt, pitchDeg: 17, shadow: { camera: sun, mapSize: QUALITY[q].shadowMap } });
        const bytes = cardMemory(f);
        expect(bytes, `${q} at ${k}`).toBeLessThanOrEqual(CARD_BYTES[q]);
        most = Math.max(most, bytes);
        drawn = Math.max(drawn, fr.trees);
      }
      console.log(`${q}: at most ${(most / 1e6).toFixed(1)} MB of cards (bound ${CARD_BYTES[q] / 1e6} MB), up to ${drawn} trees drawn`);
      // The forest's own count is the same.
      expect(f.stats().cardBytes, q).toBe(cardMemory(f));
      // Exercised: at low and medium the pan fills the cards to the bound (cards are let go); at high it makes about 50 of
      // the 64 MB, so there only that it comes near. And trees were drawn.
      expect(most, q).toBeGreaterThan({ low: 0.95, medium: 0.95, high: 0.75 }[q] * CARD_BYTES[q]);
      expect(drawn, q).toBeGreaterThan(0.3 * QUALITY[q].treeCap);
      f.dispose();
    }
  });

  it('at low, where the trees within 1 km pass the cap alone: the reach stays at NEAR_REACH_M or farther, and they are thinned evenly by rank, cross-faded, never cut', async () => {
    // A dense forest (a tree to 7 m square, 33,489 a chunk) over the 12 x 12 chunk map, looked at from 1 km away and
    // 500 m up: the chunks within 1 km hold far more trees in view than the cap.
    const per = 183 * 183;
    const f = new ForestView(bigMeta, 'low', false, bigSource(7));
    const dt = 1 / 20;
    const view = (az: number, x = 0) => camera([x + Math.sin(az) * 866, 1500, Math.cos(az) * 866], [x, 1000, 0]);
    const go = (cam: PerspectiveCamera) => f.update({ camera: cam, renderer, scene, heightPx: 915, dt, pitchDeg: 30 });
    for (let i = 0; i < 1200; i++) { await tick(); const fr = go(view(0)); if (!fr.pending && !fr.changing) break; }
    const near = NEAR_REACH;
    const rest = f.stats();
    console.log(`at rest: reach ${Math.round(rest.reach)} m, ${rest.trees} trees, near share ${rest.nearShare.toFixed(3)}`);
    // Exercised: the trees within 1 km are thinned.
    expect(rest.nearShare).toBeLessThan(0.9);
    expect(rest.reach).toBeGreaterThanOrEqual(near - 1);
    // Evenly: every chunk drawn draws the same share of its trees (each a prefix by rank).
    const shares = f.drawSets!.far.filter((m) => m.count > 0).map((m) => m.count / per);
    expect(Math.max(...shares) - Math.min(...shares)).toBeLessThanOrEqual(0.02);
    const paths: [string, (k: number) => PerspectiveCamera][] = [
      ['orbit', (k) => view((Math.PI / 2) * (k / 40))],
      ['pan', (k) => view(Math.PI / 2, 1200 * (k / 40))],
    ];
    for (const [name, at] of paths) {
      let lo = 1;
      let hi = 0;
      let prev = f.stats().nearShare;
      let worstStep = 0;
      let poppedMost = 0;
      for (let k = 1; k <= 40; k++) {
        await tick();
        const fr = go(at(k));
        const s = f.stats();
        const where = `${name} frame ${k}: reach ${Math.round(s.reach)}, ${fr.trees} trees, near share ${s.nearShare.toFixed(3)}, lost ${s.nearLoss.toFixed(4)}, popped ${s.nearPopped}, arriving ${s.arriving}, chunks ${s.chunks}, cut ${s.cut}`;
        // Never by distance: the reach stays at NEAR_REACH_M or farther, so every tree within 1 km keeps its share.
        expect(s.reach, where).toBeGreaterThanOrEqual(near - 1);
        // Never a cut without a fade, and never past the cap.
        expect(s.cut, where).toBe(0);
        expect(fr.trees, where).toBeLessThanOrEqual(QUALITY.low.treeCap);
        // Cross-faded: a frame takes away little of what was drawn within 1 km, and few trees there step by more than half.
        expect(s.nearLoss, where).toBeLessThanOrEqual(0.03);
        expect(s.nearPopped, where).toBeLessThanOrEqual(NEAR_POPPED_MOST);
        poppedMost = Math.max(poppedMost, s.nearPopped);
        // No swing: the share drawn within 1 km stays in a narrow band and moves a little a frame.
        lo = Math.min(lo, s.nearShare);
        hi = Math.max(hi, s.nearShare);
        worstStep = Math.max(worstStep, Math.abs(s.nearShare - prev));
        expect(Math.abs(s.nearShare - prev), where).toBeLessThanOrEqual(0.05);
        prev = s.nearShare;
      }
      console.log(`low ${name}: near share ${lo.toFixed(3)} to ${hi.toFixed(3)}, worst step ${worstStep.toFixed(3)} a frame, at most ${poppedMost} popped`);
      expect(hi - lo, name).toBeLessThanOrEqual(0.25);
      expect(lo, name).toBeGreaterThan(NEAR_SHARE_LEAST);
    }
    f.dispose();
  });

  it('the stand-in\'s crown pattern gives way only under chunks taken up: a chunk\'s uptake (the tint\'s A) reaches 1 before its trees arrive and leaves after they have gone, never by a step; one left to the tint within the reach keeps 0', async () => {
    // The dense forest at low, looked at from 1 km: the chunks beyond 1 km are left to the tint, within the reach.
    const f = new ForestView(bigMeta, 'low', false, bigSource(7));
    const dt = 1 / 20;
    const view = (az: number, x = 0) => camera([x + Math.sin(az) * 866, 1500, Math.cos(az) * 866], [x, 1000, 0]);
    const texel = () => {
      const data = f.tint.arrival.value.image.data as Uint16Array;
      return (id: number) => [DataUtils.fromHalfFloat(data[id * 4]), DataUtils.fromHalfFloat(data[id * 4 + 3])];
    };
    const ids = 144;
    let last: number[] | null = null;
    let rose = 0;
    let fell = 0;
    const check = (label: string) => {
      const at = texel();
      const now: number[] = [];
      for (let id = 0; id < ids; id++) {
        const [arrival, uptake] = at(id);
        now.push(uptake);
        // Its trees show only where the pattern under them has given way.
        if (arrival > 0) expect(uptake, `${label}: chunk ${id} arriving ${arrival.toFixed(3)}`).toBe(1);
        // And the pattern comes and goes as a fade, never at once.
        if (last) {
          expect(Math.abs(uptake - last[id]), `${label}: chunk ${id}, uptake ${last[id]} -> ${uptake}`).toBeLessThanOrEqual(dt / UPTAKE_S + 1e-3);
          if (uptake > last[id]) rose++;
          if (uptake < last[id]) fell++;
        }
      }
      last = now;
    };
    let frames = 0;
    for (let i = 0; i < 1200; i++) {
      await tick();
      const fr = f.update({ camera: view(0), renderer, scene, heightPx: 915, dt, pitchDeg: 30 });
      check(`arriving, frame ${i}`);
      frames++;
      if (!fr.pending && !fr.changing) break;
    }
    // At rest: the chunks within the reach and in view that draw no tree are not taken up (their pattern is the far
    // forest's), and those that draw trees are wholly.
    const s = f.stats();
    const at = texel();
    const eye = view(0).position;
    let left = 0;
    let drawn = 0;
    for (let id = 0; id < ids; id++) {
      const [arrival, uptake] = at(id);
      const tx = id % 12;
      const tz = Math.floor(id / 12);
      const dx = Math.max(-7680 + tx * 1280 - eye.x, 0, eye.x - (-7680 + (tx + 1) * 1280));
      const dz = Math.max(-7680 + tz * 1280 - eye.z, 0, eye.z - (-7680 + (tz + 1) * 1280));
      const d = Math.hypot(dx, dz, eye.y - 1000);
      if (arrival > 0) { drawn++; expect(uptake).toBe(1); }
      else if (d < s.reach && d > 1000) { expect(uptake, `chunk ${id} at ${Math.round(d)} m, left to the tint`).toBe(0); left++; }
    }
    console.log(`at rest after ${frames} frames: reach ${Math.round(s.reach)} m, ${drawn} chunks drawn, ${left} left to the tint within the reach; uptake rose in ${rose} steps, fell in ${fell}`);
    expect(drawn).toBeGreaterThan(0);
    expect(left).toBeGreaterThan(0);
    // Backing away, 2.4 km in 6 s: chunks come into view and are taken up, and the farther ones are left to the tint
    // (their uptake falls once their trees have gone).
    for (let k = 1; k <= 120; k++) {
      await tick();
      f.update({ camera: view(Math.PI / 2, 20 * k), renderer, scene, heightPx: 915, dt, pitchDeg: 30 });
      check(`backing away, frame ${k}`);
    }
    console.log(`after backing away: uptake rose in ${rose} steps, fell in ${fell}`);
    expect(rose).toBeGreaterThan(0);
    expect(fell).toBeGreaterThan(0);
    f.dispose();
  });

  it('the work of a frame, counted: none at rest; in a steady pan and as chunks arrive at most 4,000 cards written (a long frame too), a plan every other frame of at most 4,000 trees, at most 512 KB uploaded; a chunk\'s card buffer made once', async () => {
    // An open forest (a tree to 10 m square) over the 12 x 12 chunk map, seen from 120 m up: trees large on screen.
    const f = new ForestView(bigMeta, 'medium', false, bigSource(10));
    const at = (x: number) => camera([x - 300, 1120, 0], [x + 700, 1000, 0], 412 / 915);
    const go = (x: number, dt: number) => f.update({ camera: at(x), renderer, scene, heightPx: 915, dt, pitchDeg: 7 });
    for (let i = 0; i < 1200; i++) { await tick(); const fr = go(-3000, 1 / 60); if (!fr.pending && !fr.changing) break; }
    const still = async (label: string) => {
      for (let k = 0; k < 10; k++) {
        await tick();
        go(x, 1 / 60);
        const s = f.stats();
        expect([s.uploaded, s.wrote, s.plannedNow], `${label}: at rest, frame ${k}`).toEqual([0, 0, 0]);
      }
    };
    let x = -3000;
    await still('before');
    // A steady pan: 200 m a second east for 4 s at 60 frames a second, into chunks not yet loaded; one frame takes 0.3 s.
    let plans = 0;
    const most = { wrote: 0, uploaded: 0, planned: 0 };
    for (let k = 1; k <= 240; k++) {
      await tick();
      const dt = k === 120 ? 0.3 : 1 / 60;
      x += 200 * dt;
      go(x, dt);
      const s = f.stats();
      const where = `frame ${k}: ${s.wrote} cards, ${s.uploaded} bytes uploaded, ${s.plannedNow} trees planned`;
      expect(s.wrote, where).toBeLessThanOrEqual(4000);
      expect(s.uploaded, where).toBeLessThanOrEqual(512 * 1024);
      expect(s.plannedNow, where).toBeLessThanOrEqual(4000);
      if (s.plannedNow > 0) plans++;
      most.wrote = Math.max(most.wrote, s.wrote);
      most.uploaded = Math.max(most.uploaded, s.uploaded);
      most.planned = Math.max(most.planned, s.plannedNow);
      // Each chunk's buffer is sized once: none is made again to grow.
      expect(s.cardGrowths, where).toBe(0);
    }
    console.log(`medium pan: at most ${most.wrote} cards, ${most.uploaded} bytes uploaded, ${most.planned} trees planned in a frame; ${plans} of 240 frames planned; ${f.stats().cardBuffers} card buffers made`);
    // Planned every other frame in motion (and exercised).
    expect(plans).toBeGreaterThan(0);
    expect(plans).toBeLessThanOrEqual(121);
    expect(most.wrote).toBeGreaterThan(0);
    for (let i = 0; i < 1200; i++) { await tick(); const fr = go(x, 1 / 60); if (!fr.pending && !fr.changing) break; }
    await still('after');
    f.dispose();
  });

  it('where more trees than PLAN_MOST may take a finer level, the live loop plans at most PLAN_MOST, the largest on screen, and at rest draws each tree at the level it would with no bound', async () => {
    // A dense stand seen from 60 m up: tens of thousands of trees larger on screen than MIN_PLAN_PX.
    const trees = stand(-1270, -1270, -10, -10, 4, flat, 29);
    const cam = camera([-640, 1060, -100], [-640, 1000, -500]);
    const run = async (most: number) => {
      const f = new ForestView(meta, 'medium', false, source(trees));
      f.setPlanMost(most);
      let planned = 0;
      for (let i = 0; i < 1200; i++) {
        await tick();
        const fr = step(f, cam, 1 / 60);
        planned = Math.max(planned, f.stats().plannedNow);
        if (!fr.pending && !fr.changing) break;
      }
      const levels = levelsOf(f);
      f.dispose();
      return { planned, levels };
    };
    const all = await run(Infinity);
    expect(all.planned, 'trees planned in a frame with no bound').toBeGreaterThan(PLAN_MOST);
    const bound = await run(PLAN_MOST);
    expect(bound.planned).toBeLessThanOrEqual(PLAN_MOST);
    expect(bound.levels.length).toBeGreaterThan(100);
    expect(bound.levels).toEqual(all.levels);
  });

  it('the planning\'s work, counted per frame, live, as a dense stand arrives and in motion over it: at most SCAN_MOST trees looked at and measured besides those planned last time, CELLS_MOST cells, a bounded number of comparisons, PLAN_MOST planned', async () => {
    // The stand of the test above (a tree to 4 m square, 79,000 in one chunk) arriving, then flown over 60 m up at 30 m
    // a second and turned: tens of thousands of trees larger on screen than MIN_PLAN_PX; the first plan (with no last
    // plan to bound the sizes that matter) meets over 20,000 of them.
    const trees = stand(-1270, -1270, -10, -10, 4, flat, 29);
    const at = (k: number) => camera([-900 + 0.5 * k, 1060, -100], [-900 + 0.5 * k + 400 * Math.sin(k / 120), 1000, -100 - 400 * Math.cos(k / 120)]);
    // Comparisons: the runs (two to a cell) sorted by a heap sort (twice the runs to make the heap, two a level for each
    // taken off it); then per run one test whether to stop, and per tree looked at one more, and one to keep it and a
    // sift down or up the kept heap (two comparisons a level).
    const levels = (n: number) => Math.ceil(Math.log2(n));
    const runs = 2 * CELLS_MOST;
    const compareMost = 2 * runs + 2 * runs * levels(runs) + runs + SCAN_MOST * (2 + 2 * levels(PLAN_MOST));
    const run = async (most: number) => {
      const f = new ForestView(meta, 'medium', false, source(trees));
      f.setPlanMost(most);
      const worst = { measured: 0, scanned: 0, cells: 0, compared: 0, planned: 0, plans: 0 };
      const frame = (k: number, label: string) => {
        measured.n = 0;
        const fr = step(f, at(k), 1 / 60);
        const n = measured.n;
        const s = f.stats();
        const where = `${label} ${k}: ${n} trees measured, ${s.scanned} looked at by the scan (${s.visited} in all), ${s.cellsSeen} cells, ${s.compared} comparisons, ${s.plannedNow} planned, ${s.wrote} cards, ${s.uploaded} bytes`;
        if (most !== Infinity) {
          expect.soft(n, where).toBeLessThanOrEqual(SCAN_MOST + PLAN_MOST);
          expect.soft(s.scanned, where).toBeLessThanOrEqual(SCAN_MOST);
          expect.soft(s.visited - s.scanned, where).toBeLessThanOrEqual(PLAN_MOST);
          expect.soft(s.cellsSeen, where).toBeLessThanOrEqual(CELLS_MOST);
          expect.soft(s.compared, where).toBeLessThanOrEqual(compareMost);
          expect.soft(s.plannedNow, where).toBeLessThanOrEqual(PLAN_MOST);
          expect.soft(s.wrote, where).toBeLessThanOrEqual(CARDS_MOST);
          expect.soft(s.uploaded, where).toBeLessThanOrEqual(512 * 1024);
        }
        worst.measured = Math.max(worst.measured, n);
        worst.scanned = Math.max(worst.scanned, s.scanned ?? 0);
        worst.cells = Math.max(worst.cells, s.cellsSeen ?? 0);
        worst.compared = Math.max(worst.compared, s.compared ?? 0);
        worst.planned = Math.max(worst.planned, s.plannedNow);
        if (s.plannedNow > 0) worst.plans++;
        return fr;
      };
      for (let i = 0; i < 1200; i++) { await tick(); const fr = frame(i, 'arriving, frame'); if (!fr.pending && !fr.changing) break; }
      const settled = worst.plans;
      for (let k = 1; k <= 240; k++) { await tick(); frame(k, 'in motion, frame'); }
      f.dispose();
      return { ...worst, moving: worst.plans - settled };
    };
    // Exercised: with no bound, a frame measures more trees than the bound allows.
    const all = await run(Infinity);
    console.log(`no bound, a frame at most: ${all.measured} trees measured, ${all.scanned} looked at, ${all.planned} planned`);
    expect(all.measured).toBeGreaterThan(SCAN_MOST + PLAN_MOST);
    const bound = await run(PLAN_MOST);
    console.log(`bounded, a frame at most: ${bound.measured} trees measured, ${bound.scanned} looked at by the scan, ${bound.cells} cells, ${bound.compared} comparisons (bound ${compareMost}), ${bound.planned} planned; planned in ${bound.moving} of 240 frames in motion`);
    expect(bound.moving).toBeGreaterThan(60);
  });

  it("a chunk's cards are written a slice a frame, and it fades in once written as far as it needs", async () => {
    // One chunk of 40,000 trees, all within reach, coming in live.
    const trees = stand(-1270, -1270, -10, -10, 6.2, flat, 21);
    const f = new ForestView(meta, 'high', false, source(trees));
    const cam = camera([-640, 1400, -100], [-640, 1000, -640]);
    let frames = 0;
    let shown = -1;
    for (let i = 0; i < 600; i++) {
      await tick();
      const fr = step(f, cam, 1 / 60);
      const s = f.stats();
      expect(s.wrote, `frame ${i}`).toBeLessThanOrEqual(CARDS_MOST);
      if (s.wrote > 0) frames++;
      // Nothing shows until its cards are written as far as it draws.
      if (shown < 0 && fr.trees > 0) { shown = i; expect(fr.trees).toBe(trees.length); }
      if (!fr.pending && !fr.changing) break;
    }
    expect(frames).toBeGreaterThanOrEqual(Math.ceil(trees.length / CARDS_MOST));
    expect(shown).toBeGreaterThan(0);
    expect(f.frame.trees).toBe(trees.length);
    f.dispose();
  });

  it('never more triangles than the room: the reach comes in until they fit', async () => {
    const trees = stand(-1280, -1280, 1280, 1280, 6, flat, 9);
    const cam = camera([0, 1300, 900], [0, 1000, 0], 915 / 412);
    for (const room of [400_000, 150_000]) {
      const f = new ForestView(meta, 'medium', true, source(trees));
      for (let i = 0; i < 300; i++) { await tick(); const fr = step(f, cam, Infinity, { room }); if (!fr.pending && !fr.changing) break; }
      expect(f.frame.triangles).toBeLessThanOrEqual(room);
      expect(f.frame.trees).toBeGreaterThan(0);
      f.dispose();
    }
  });

  it("holds a chunk's far cards in one buffer made once for all its trees: every card finite and where its tree is", async () => {
    // One chunk holding 40,000 trees, all within reach.
    const trees = stand(-1270, -1270, -10, -10, 6.2, flat, 21);
    expect(trees.length).toBeGreaterThan(40_000);
    const f = new ForestView(meta, 'high', true, source(trees));
    await settle(f, camera([-640, 1400, -100], [-640, 1000, -640]));
    const far = f.drawSets!.far;
    expect(far.length).toBe(1);
    const m = far[0];
    expect(m.count).toBe(trees.length);
    expect(m.instanceMatrix.count).toBe(trees.length);
    expect(f.stats()).toMatchObject({ cardBuffers: 1, cardGrowths: 0 });
    const mat = m.instanceMatrix.array as Float32Array;
    const col = m.instanceColor!.array as Float32Array;
    const byPos = new Set(trees.map((t) => `${Math.fround(t.x)},${Math.fround(t.z)}`));
    for (let i = 0; i < m.count; i++) {
      for (let k = 0; k < 16; k++) expect(Number.isFinite(mat[i * 16 + k])).toBe(true);
      expect(col[i * 3]).toBeCloseTo(i / trees.length, 6);
      expect(byPos.has(`${mat[i * 16 + 12]},${mat[i * 16 + 14]}`)).toBe(true);
    }
    f.dispose();
  });

  it('snow on the trees is set in one place', async () => {
    let snow = -1;
    const s = source(stand(-700, -700, -600, -600, 10, flat));
    const f = new ForestView(meta, 'low', true, { ...s, assets: async (p, h) => {
      const a = await s.assets(p, h);
      setTimeout(() => { snow = a.uniforms.uTreeSnow.value; });
      return a;
    } });
    await settle(f, camera([-650, 1100, -500], [-650, 1000, -650]));
    await tick();
    expect(snow).toBe(TREE_SNOW);
    expect(TREE_SNOW).toBe(0.5);
    f.dispose();
  });

  it('a chunk of 200 large trees arriving close up fades in, and no frame has more than a few trees change set without a cross-fade', async () => {
    // A stand already drawn 190 to 310 m from the camera (chunk 0_0, west of x = 0), and 200 large trees arriving in
    // front of it (chunk 1_0), 90 to 150 m away: 200 to 450 px on screen. Where the meshes cannot take them all (low and
    // medium), the newcomers take the meshes from the trees behind.
    const old = stand(-200, -560, 0, -440, 11, flat, 3);
    const arriving = stand(0, -400, 200, -340, 6, flat, 11).slice(0, 200);
    expect(arriving.length).toBe(200);
    const isNew = (k: string) => Number(k.split(',')[0]) >= 0;
    const meshedOld = (m: Map<string, Set<string>>) => [...m].filter(([k, s]) => !isNew(k) && [...s].some((n) => n.startsWith('mesh'))).length;
    for (const q of ['high', 'medium', 'low'] as Quality[]) {
      let open: () => void = () => {};
      const gate = new Promise<void>((r) => { open = r; });
      const f = new ForestView(meta, q, false, source([...old, ...arriving], (key) => (key === '1_0' ? gate : Promise.resolve())));
      const cam = camera([0, 1030, -250], [0, 1000, -600], 915 / 412);
      const dt = 1 / 30;
      // The old stand settles first (its fades and boundaries done), with the new chunk held back.
      for (let i = 0; i < 300; i++) { await tick(); step(f, cam, dt); }
      expect(f.stats().arriving).toBe(0);
      const before = drawnSets(f);
      expect([...before.keys()].some(isNew)).toBe(false);
      const meshedBefore = meshedOld(before);
      open();
      let prev = before;
      let worst = 0;
      let firstFrame = -1;
      for (let i = 0; i < Math.ceil((ARRIVAL_S + 4) / dt); i++) {
        await tick();
        step(f, cam, dt);
        const now = drawnSets(f);
        worst = Math.max(worst, jumps(prev, now));
        // The newcomers come in faded: the first frame that shows any shows only some, at least as far as a near view goes.
        if (firstFrame < 0 && [...now.keys()].some(isNew)) {
          firstFrame = i;
          expect(drawnSets(f, 0.5).size - before.size, q).toBeLessThan(10);
        }
        prev = now;
      }
      expect(worst, q).toBeLessThanOrEqual(3);
      expect([...prev.keys()].filter(isNew).length, q).toBeGreaterThan(100);
      // The case is exercised: meshes were drawn before and, where they bind, the newcomers took some of them over.
      expect(meshedBefore, q).toBeGreaterThan(10);
      if (q !== 'high') expect(meshedOld(prev), q).toBeLessThan(meshedBefore);
      expect(f.frame.changing, q).toBe(false);
      f.dispose();
    }
  });

  it('tilting up through 55 degrees, the pruned bare trees give way to their cards with cross-fades, never at once', async () => {
    // Bare trees low down, close up: a steep view (70 degrees) draws the pruned mesh down to a smaller size than a
    // shallow one (40 degrees), so tilting up raises its floor.
    const trees = stand(-650, -620, -350, -480, 5, () => 700, 3);
    const f = new ForestView(meta, 'high', false, source(trees));
    const cam = camera([-500, 900, -300], [-500, 700, -560], 915 / 412);
    const dt = 1 / 30;
    const at = (pitchDeg: number) => f.update({ camera: cam, renderer, scene, heightPx: 915, dt, pitchDeg });
    for (let i = 0; i < 300; i++) { await tick(); at(70); }
    const middle = f.drawSets!.meshes.get(TREE_PLANS.high.middle!.variant)!;
    const before = middle.count;
    expect(before).toBeGreaterThan(5);
    const start = drawnSets(f);
    let prev = start;
    let worst = 0;
    let frames = 0;
    for (let i = 0; i < 300; i++) {
      await tick();
      const fr = at(40);
      const now = drawnSets(f);
      worst = Math.max(worst, jumps(prev, now));
      prev = now;
      frames++;
      if (!fr.changing) break;
    }
    expect(worst).toBeLessThanOrEqual(3);
    // It eased, over more than a few frames, and trees did move between the pruned mesh and the card.
    expect(frames).toBeGreaterThan(5);
    const moved = [...prev].filter(([k, sets]) => {
      const was = start.get(k);
      return was && [...sets].sort().join() !== [...was].sort().join();
    }).length;
    expect(moved).toBeGreaterThan(20);
    f.dispose();
  });

  it('plans only the trees larger on screen than MIN_PLAN_PX: the far set draws the rest whole', async () => {
    const trees = stand(-1200, -1200, 0, 0, 12, flat, 5);
    const f = new ForestView(meta, 'medium', true, source(trees));
    const cam = camera([-600, 1150, -100], [-600, 1000, -500]);
    await settle(f, cam);
    const focal = 915 / (2 * Math.tan((16 * Math.PI) / 180));
    let small = 0;
    let large = 0;
    for (const far of f.drawSets!.far) {
      const mat = far.instanceMatrix.array as Float32Array;
      const win = (far.geometry.getAttribute('treeInstance') as InstancedBufferAttribute).array as Float32Array;
      const col = far.instanceColor!.array as Float32Array;
      for (let i = 0; i < far.count; i++) {
        const d = Math.hypot(mat[i * 16 + 12] - cam.position.x, mat[i * 16 + 13] - cam.position.y, mat[i * 16 + 14] - cam.position.z);
        const px = ((mat[i * 16 + 5] * focal) / d) * treeOpacity(col[i * 3], chunkShare(d, f.reachNow.reach));
        if (px < MIN_PLAN_PX) { small++; expect([win[i * 3 + 1], win[i * 3 + 2]]).toEqual([0, 1]); } else large++;
      }
    }
    expect(small).toBeGreaterThan(100);
    expect(large).toBeGreaterThan(10);
    f.dispose();
  });

  it('a quality change fades the trees out, swaps the models and fades them in, without trees changing set unfaded', async () => {
    const trees = stand(-640, -640, -460, -460, 9, flat, 13);
    const f = new ForestView(meta, 'high', false, source(trees));
    const cam = camera([-550, 1060, -420], [-550, 1000, -560]);
    const dt = 1 / 30;
    await settle(f, cam, dt);
    expect(f.frame.trees).toBeGreaterThan(0);
    f.setQuality('medium');
    let prev = drawnSets(f);
    let worst = 0;
    let gone = false;
    for (let i = 0; i < 600; i++) {
      await tick();
      const fr = step(f, cam, dt);
      const now = drawnSets(f);
      if (now.size === 0) gone = true;
      worst = Math.max(worst, jumps(prev, now));
      prev = now;
      if (gone && !fr.pending && !fr.changing) break;
    }
    expect(gone).toBe(true);
    expect(worst).toBeLessThanOrEqual(3);
    expect(f.frame.trees).toBeGreaterThan(0);
    f.dispose();
  });

  it('if the tree models cannot be loaded, no trees are drawn, nothing is pending and a warning says so', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const s = source(stand(-700, -700, -600, -600, 10, flat));
    const f = new ForestView(meta, 'medium', true, { ...s, assets: () => Promise.reject(new Error('no atlas')) });
    const frame = await settle(f, camera([-650, 1100, -500], [-650, 1000, -650]));
    expect(frame.trees).toBe(0);
    expect(frame.pending).toBe(false);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('no atlas'));
    warn.mockRestore();
    f.dispose();
  });

  it('live, the fades keep it changing until they are done, then it rests; still, everything at once', async () => {
    const trees = stand(-800, -800, -400, -400, 10, flat, 17);
    const cam = camera([-600, 1300, -200], [-600, 1000, -600]);
    const live = new ForestView(meta, 'medium', false, source(trees));
    let changing = 0;
    for (let i = 0; i < 600; i++) {
      await tick();
      const fr = step(live, cam, 1 / 60);
      if (fr.changing) changing++;
      if (!fr.pending && !fr.changing) break;
    }
    // The arrival alone took ARRIVAL_S of frames.
    expect(changing).toBeGreaterThanOrEqual(ARRIVAL_S * 60 - 2);
    const at = live.frame;
    expect(at.trees).toBeGreaterThan(0);
    const before = drawnSets(live);
    await tick();
    expect(step(live, cam, 1 / 60).changing).toBe(false);
    expect(drawnSets(live)).toEqual(before);
    live.dispose();

    const still = new ForestView(meta, 'medium', true, source(trees));
    expect((await settle(still, cam)).trees).toBe(at.trees);
    still.dispose();
  });

  it('a camera at rest shows no tree part way: after a move and a rest every tree is wholly one level, wholly in or out', async () => {
    const trees = stand(-1000, -1000, 0, 0, 7, flat, 23);
    const f = new ForestView(meta, 'medium', false, source(trees));
    const cam = camera([-500, 1080, -150], [-500, 1000, -500]);
    const dt = 1 / 30;
    await settle(f, cam, dt);
    expect(partway(f)).toBe(0);
    // Fly in over a second (trees change level and fade in and out as they pass their thresholds), then rest.
    let sawPartway = 0;
    let sawPartial = 0;
    for (let i = 1; i <= 30; i++) {
      await tick();
      cam.position.set(-500, 1080 - 2 * i, -150 - 8 * i);
      cam.lookAt(-500, 1000, -500);
      cam.updateMatrixWorld();
      step(f, cam, dt);
      sawPartway = Math.max(sawPartway, partway(f));
      sawPartial = Math.max(sawPartial, f.stats().partial);
    }
    // The case is exercised: trees were part way while the camera moved.
    expect(sawPartway).toBeGreaterThan(0);
    expect(sawPartial).toBeGreaterThan(0);
    let frames = 0;
    while (step(f, cam, dt).changing) { await tick(); frames++; expect(frames).toBeLessThan(300); }
    // It reported changing until it was done, and no longer than the fades take (and the boundaries ease).
    expect(frames).toBeGreaterThan(0);
    expect(f.stats().partial).toBe(0);
    expect(f.stats().lagging).toBe(false);
    expect(partway(f)).toBe(0);
    f.dispose();
  });

  it('the thinning follows the eye of FADE_S ago: a tree that crosses its threshold fades over FADE_S, the tint with it', async () => {
    const trees = stand(-1280, -1280, 0, 0, 10, flat, 29);
    const f = new ForestView(meta, 'medium', false, source(trees));
    const cam = camera([-640, 1300, -100], [-640, 1000, -640]);
    const dt = 1 / 60;
    await settle(f, cam, dt);
    // Bring the reach in: trees past it thin out, each over FADE_S, and nothing is part way once FADE_S has passed.
    f.setReachLimit(600);
    let frames = 0;
    let sawFade = false;
    while (step(f, cam, dt).changing) {
      await tick();
      frames++;
      if (partway(f) > 0) sawFade = true;
      expect(frames).toBeLessThan(600);
    }
    expect(sawFade).toBe(true);
    expect(frames).toBeGreaterThanOrEqual(Math.floor(FADE_S / dt) - 1);
    expect(partway(f)).toBe(0);
    const fade = f.tint.fade.value;
    expect([fade.x, fade.y]).toEqual([fade.z, fade.w]);
    f.dispose();
  });
});
