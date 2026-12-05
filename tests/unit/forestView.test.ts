import { readFileSync } from 'node:fs';
import { PerspectiveCamera, Scene, type InstancedBufferAttribute, type InstancedMesh, type WebGLRenderer } from 'three';
import { describe, expect, it, vi } from 'vitest';
import type { MapMeta, TreeIndex } from '../../src/data/formats';
import type { TreeChunk } from '../../src/data/load';
import {
  ARRIVAL_S, bareShare, BARE_HIGH_M, BARE_LOW_M, BARE_SHARE, ForestView, MIN_PLAN_PX, TREE_SNOW, treeGirth, treeVariant,
  type ForestSource,
} from '../../src/forest/forestView';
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
const scene = new Scene();
const tick = () => new Promise((r) => setTimeout(r, 0));
const step = (f: ForestView, cam: PerspectiveCamera, dt: number) => f.update({ camera: cam, renderer, scene, heightPx: 915, dt, pitchDeg: 30 });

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
 * Per tree drawn (by where it stands), the sets that draw it: a non-empty window, and an opacity (its rank's at its
 * distance, times its cell's arrival, as the shaders work it out) of at least `least`.
 */
function drawnSets(f: ForestView, least = 0.02): Map<string, Set<string>> {
  const out = new Map<string, Set<string>>();
  const sets = f.drawSets;
  if (!sets) return out;
  const alpha = f.tint.cellAlpha.value.image.data as Uint8Array;
  const cells = f.tint.cells.value;
  const eye = f.tint.eye.value;
  const fade = f.tint.fade.value;
  const add = (m: InstancedMesh, name: string) => {
    const mat = m.instanceMatrix.array as Float32Array;
    const win = (m.geometry.getAttribute('treeInstance') as InstancedBufferAttribute).array as Float32Array;
    const col = m.instanceColor!.array as Float32Array;
    for (let i = 0; i < m.count; i++) {
      if (col[i * 3] > 1 || !(win[i * 3 + 1] < win[i * 3 + 2])) continue;
      const x = mat[i * 16 + 12];
      const z = mat[i * 16 + 14];
      const cell = Math.floor((z - cells.y) * cells.z) * cells.w + Math.floor((x - cells.x) * cells.z);
      const d = Math.hypot(x - eye.x, mat[i * 16 + 13] - eye.y, z - eye.z);
      const opacity = treeOpacity(col[i * 3], 1, chunkShare(d, fade.y)) * (alpha[cell] / 255);
      if (opacity < least) continue;
      const key = `${x.toFixed(2)},${z.toFixed(2)}`;
      out.set(key, (out.get(key) ?? new Set()).add(name));
    }
  };
  add(sets.far, 'far');
  if (sets.near) add(sets.near, 'near');
  for (const [v, m] of sets.meshes) add(m, `mesh${v}`);
  return out;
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
    expect(f.drawSets!.far.count % 32).toBe(0);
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

  it('draw calls stay the tree module\'s: 8 / 7 / 4 at high / medium / low, shadow pass included', async () => {
    // Close over a stand low down (bare trees among the spruces): every set has trees in it.
    const trees = stand(-700, -700, -300, -300, 6, () => 700, 3);
    const most: Record<Quality, number> = { high: 8, medium: 7, low: 4 };
    for (const q of ['low', 'medium', 'high'] as Quality[]) {
      const f = new ForestView(meta, q, true, source(trees));
      const frame = await settle(f, camera([-500, 760, -380], [-500, 700, -560]));
      expect(frame.calls, q).toBe(most[q]);
      f.dispose();
    }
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
    const far = f.drawSets!.far;
    const mat = far.instanceMatrix.array as Float32Array;
    const win = (far.geometry.getAttribute('treeInstance') as InstancedBufferAttribute).array as Float32Array;
    const col = far.instanceColor!.array as Float32Array;
    const focal = 915 / (2 * Math.tan((16 * Math.PI) / 180));
    let small = 0;
    let large = 0;
    for (let i = 0; i < far.count; i++) {
      if (col[i * 3] > 1) continue;
      const d = Math.hypot(mat[i * 16 + 12] - cam.position.x, mat[i * 16 + 13] - cam.position.y, mat[i * 16 + 14] - cam.position.z);
      const px = ((mat[i * 16 + 5] * focal) / d) * treeOpacity(col[i * 3], 1, chunkShare(d, f.reachNow.reach));
      if (px < MIN_PLAN_PX) { small++; expect([win[i * 3 + 1], win[i * 3 + 2]]).toEqual([0, 1]); } else large++;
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
});
