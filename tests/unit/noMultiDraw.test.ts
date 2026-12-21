import { readFileSync } from 'node:fs';
import { Matrix4, OrthographicCamera, PerspectiveCamera, type BufferAttribute, type DataTexture, type WebGLRenderer } from 'three';
import { expect, test } from 'vitest';
import { placeCamera } from '../../src/app';
import { BuildingView, MAX_LEVEL_BYTES } from '../../src/buildings/buildingView';
import { packBuildingChunk, type PackWant } from '../../src/buildings/chunkGeometry';
import { clampState, FOV_DEG, presetState, type CameraState } from '../../src/camera/mapCamera';
import type { BuildingIndex, MapFeatures } from '../../src/data/formats';
import { parseBuildingChunk } from '../../src/data/load';
import { cableEnds, LiftView } from '../../src/lifts/liftView';
import type { MergedBatchedMesh } from '../../src/mergedBatch';
import { QUALITY, type Quality } from '../../src/quality';
import { hf, meta } from './terrain';

// Phones without WEBGL_multi_draw: the buildings and the lifts over the map's flights (the towns, the ski area, a fly-in
// from the overview), beside the same views with multi-draw, on the real data. In every frame each mesh takes one draw
// a pass at most, and draws the same triangles; and no frame sends much to the graphics chip.

const DATA = new URL('../../public/data/', import.meta.url);
const index = JSON.parse(readFileSync(new URL('buildings/index.json', DATA), 'utf8')) as BuildingIndex;
const features = JSON.parse(readFileSync(new URL('features.json', DATA), 'utf8')) as MapFeatures;
const chunk = (key: string) => {
  const b = readFileSync(new URL(`buildings/${key}.bin`, DATA));
  return parseBuildingChunk(key, b.buffer.slice(b.byteOffset, b.byteOffset + b.length));
};
const loadChunk = async (key: string, place: Parameters<typeof packBuildingChunk>[1], want?: PackWant | null) =>
  packBuildingChunk(chunk(key), place, want);
const tick = () => new Promise((r) => setTimeout(r, 0));
const DEG = Math.PI / 180;

function cameras(s: CameraState): { view: PerspectiveCamera; shadow: OrthographicCamera } {
  const view = new PerspectiveCamera(FOV_DEG, 412 / 915, 1, 1000);
  const { target: t } = placeCamera(view, s, hf);
  const half = Math.max(800, 1.25 * s.distance);
  const shadow = new OrthographicCamera(-half, half, half, -half, 0, 20_000);
  shadow.position.set(t.x + 3000, t.y + 4000, t.z + 8000);
  shadow.lookAt(t.x, t.y, t.z);
  shadow.updateProjectionMatrix();
  shadow.updateMatrixWorld();
  return { view, shadow };
}

const spot = (lat: number, lon: number, distance: number, az: number, tilt: number): CameraState => {
  const w = hf.proj.toWorld(lat, lon);
  return { tx: w.x, tz: w.z, distance, azimuth: az * DEG, tilt: tilt * DEG };
};
/** `n` states from a to b, eased. */
function between(a: CameraState, b: CameraState, n: number): CameraState[] {
  return Array.from({ length: n }, (_, k) => {
    const t = (k + 1) / n;
    const e = t * t * (3 - 2 * t);
    const mix = (x: number, y: number) => x + (y - x) * e;
    return clampState({ tx: mix(a.tx, b.tx), tz: mix(a.tz, b.tz), distance: a.distance * (b.distance / a.distance) ** e,
      azimuth: mix(a.azimuth, b.azimuth), tilt: mix(a.tilt, b.tilt) }, hf);
  });
}
/** The performance harness's flights, at half its frames: a pan at 1500 m, in to 600 m, out to 3000 m turning. */
function panZoom(from: [number, number], to: [number, number], az: number, az2: number): CameraState[] {
  const a = spot(...from, 1500, az, 25);
  const b = spot(...to, 1500, az, 25);
  const c = { ...b, distance: 600 };
  return [a, ...between(a, b, 90), ...between(b, c, 30), ...between(c, { ...b, distance: 3000, azimuth: az2 * DEG, tilt: 30 * DEG }, 60)];
}
const overview = presetState('overview', hf);
const FLIGHTS: Record<string, CameraState[]> = {
  'the fly-in': [overview, ...between(overview, spot(47.4925, 11.0957, 1200, 180, 25), 40)],
  Garmisch: panZoom([47.4890, 11.0800], [47.4960, 11.1080], 180, 120),
  Farchant: panZoom([47.5420, 11.1190], [47.5220, 11.1060], 200, 260),
  'Kreuzeck and Hausberg': panZoom([47.4450, 11.0750], [47.4370, 11.0200], 200, 250),
};

/** Every texture and buffer already on the chip and up to date: what a frame sends is its marked ranges. */
const renderer = { properties: { get: () => ({ __webglTexture: {}, __version: -1 }) } } as unknown as WebGLRenderer;

interface Internals { _indirectTexture: DataTexture; _multiDrawStarts: Int32Array; _multiDrawCounts: Int32Array; _multiDrawCount: number }

/** What the mesh's draws draw now: draws, triangles, and a sum over the corners' places on the map, the same in any order. */
function drawn(mesh: MergedBatchedMesh, exact: boolean): { draws: number; triangles: number; sum: number } {
  const b = mesh as unknown as Internals;
  const index = mesh.geometry.index;
  let sized = 0;
  let sum = 0;
  let triangles = 0;
  const pos = mesh.geometry.getAttribute('position');
  const copy = mesh.geometry.getAttribute('aCopy');
  const list = b._indirectTexture.image.data as Uint32Array;
  const m = new Matrix4();
  for (let d = 0; d < b._multiDrawCount; d++) {
    triangles += b._multiDrawCounts[d] / 3;
    if (!exact) continue;
    const from = b._multiDrawStarts[d] / (index ? index.array.BYTES_PER_ELEMENT : 1);
    let at = -1;
    for (let i = from; i < from + b._multiDrawCounts[d]; i += 3) {
      const v = index ? index.getX(i) : i;
      if (index && v === index.getX(i + 1) && v === index.getX(i + 2)) continue;
      sized++;
      const instance = list[copy ? copy.getX(v) : d];
      if (instance !== at) mesh.getMatrixAt((at = instance), m);
      for (let k = 0; k < 3; k++) {
        const c = index ? index.getX(i + k) : i + k;
        // (Whole centimetres, so that the sum is exact whatever its order.)
        sum += Math.round(100 * (m.elements[12] + pos.getX(c))) * (k + 1) + Math.round(100 * (m.elements[14] + pos.getZ(c))) * 7
          + Math.round(100 * (m.elements[13] + pos.getY(c))) * 13;
      }
    }
  }
  return { draws: b._multiDrawCount, triangles: exact ? sized : triangles, sum };
}

/** Bytes the mesh's buffers send at the next draw; cleared, as three does. */
function sent(mesh: MergedBatchedMesh): number {
  const g = mesh.geometry;
  let bytes = 0;
  for (const a of [...Object.values(g.attributes), ...(g.index ? [g.index] : [])] as BufferAttribute[]) {
    for (const r of a.updateRanges) bytes += r.count * a.array.BYTES_PER_ELEMENT;
    a.clearUpdateRanges();
  }
  return bytes;
}

for (const q of ['low', 'medium', 'high'] as Quality[]) {
  test(`${q}: without multi-draw every mesh takes one draw a pass, of the same triangles, on every flight`, async () => {
    const views = [true, false].map((multiDraw) => ({
      buildings: new BuildingView(meta, q, false, { loadIndex: async () => index, loadChunk, liftEnds: cableEnds(features), multiDraw }),
      lifts: new LiftView(features, q, { groundAt: (x, z) => hf.heightAt(x, z), meta, loadIndex: async () => index, loadChunk: async (k) => chunk(k), multiDraw }),
    }));
    for (let k = 0; k < 6000 && !views.every((v) => v.lifts.liftsKnown); k++) await new Promise((r) => setTimeout(r, 10));
    expect(views.every((v) => v.lifts.liftsKnown)).toBe(true);
    let most = { bytes: 0, where: '' };
    let mostDraws = 0;
    let mostFilled = 0;
    let mostWith = 0;
    for (const [name, states] of Object.entries(FLIGHTS)) {
      for (let k = 0; k < states.length + 20; k++) {
        const cam = cameras(states[Math.min(k, states.length - 1)]);
        const exact = k % 15 === 0;
        const seen = views.map(({ buildings, lifts }) => {
          const frame = buildings.update(cam.view, cam.shadow, 0, 1 / 30);
          lifts.update(cam.view, cam.shadow, { timeMs: Date.parse('2026-12-21T11:15:00Z') + 33 * k, clockRuns: true,
            pxPerRad: 2402 / (2 * Math.tan((FOV_DEG * Math.PI) / 360)), width: 1081, height: 2402, windows: 0, heightAt: () => NaN,
            dt: 1 / 30, jumped: buildings.jumped });
          const meshes = [...buildings.meshesMade, ...['lift-models', 'lift-carriers'].map((n) => lifts.object.getObjectByName(n)!)] as unknown as MergedBatchedMesh[];
          let bytes = 0;
          let counted = 0;
          const passes = meshes.map((m, which) => {
            if (!m.visible) return [];
            const out = [];
            if (m.castShadow) {
              m.onBeforeShadow(renderer, m as never, cam.view, cam.shadow, m.geometry, m.customDepthMaterial!, null as never);
              if (which < 2) counted += drawn(m, false).triangles;
              out.push(drawn(m, exact));
            }
            bytes += sent(m);
            (m.onAfterShadow as () => void)();
            m.onBeforeRender(renderer, null as never, cam.view, m.geometry, m.material, null as never);
            if (which < 2) counted += drawn(m, false).triangles;
            out.push(drawn(m, exact));
            bytes += sent(m);
            return out;
          });
          return { passes, bytes, asked: frame.triangles, counted };
        });
        const [many, one] = seen;
        const draws = one.passes.flat().map((p) => p.draws);
        expect(Math.max(0, ...draws), `${name}, frame ${k}: draws of a mesh in a pass`).toBeLessThanOrEqual(1);
        mostDraws = Math.max(mostDraws, many.passes.flat().reduce((n, p) => n + p.draws, 0));
        if (exact) {
          const what = (s: typeof one) => s.passes.map((m) => m.map(({ triangles, sum }) => ({ triangles, sum })));
          mostFilled = Math.max(mostFilled, one.counted - one.passes.slice(0, 2).flat().reduce((n, p) => n + p.triangles, 0));
          expect(what(one), `${name}, frame ${k}: what each mesh draws`).toEqual(what(many));
        }
        // The trees' room is reckoned from what the view says it draws: no less than the renderer counts.
        expect(one.asked, `${name}, frame ${k}: triangles said, against those drawn`).toBeGreaterThanOrEqual(one.counted);
        mostWith = Math.max(mostWith, many.bytes);
        if (one.bytes > most.bytes) most = { bytes: one.bytes, where: `${name}, frame ${k}` };
        await tick();
      }
    }
    if (process.env.STEP_REPORT) console.log(`${q}: at most ${mostDraws} sub-draws a frame with multi-draw; most sent without ${(most.bytes / 1e6).toFixed(2)} MB (${most.where}; with ${(mostWith / 1e6).toFixed(2)} MB), at most ${mostFilled} triangles of no size`);
    // The pages' filling up takes little of the budget.
    expect(mostFilled).toBeLessThanOrEqual(0.02 * QUALITY[q].budget.triangles);
    // The flights do draw many cells (else one draw a pass would say nothing).
    expect(mostDraws).toBeGreaterThan(60);
    // The buildings' own limit a frame (buildingView.ts UPLOAD_VERTICES_PER_FRAME; 31 bytes a vertex, 1.9 indices of 4).
    expect(most.bytes, most.where).toBeLessThanOrEqual(120_000 * (31 + 1.9 * 4) + MAX_LEVEL_BYTES);
    for (const v of views) v.buildings.dispose();
  }, 900_000);
}
