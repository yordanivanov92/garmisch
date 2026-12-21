import { readFileSync, existsSync } from 'node:fs';
import { PerspectiveCamera } from 'three';
import { expect, test } from 'vitest';
import { clampState, cameraPosition, FOV_DEG, targetPosition, type CameraState } from '../../src/camera/mapCamera';
import type { TerrainIndex } from '../../src/data/formats';
import { QUALITY, type Quality } from '../../src/quality';
import { lodRanges, renderedHeightAt, SurfaceStamps, type TileRef } from '../../src/terrain/cdlod';
import { planChanging, planTerrain, type TerrainPlan } from '../../src/terrain/terrainRenderer';
import { hf, meta } from './terrain';

// The drawn ground's tokens (cdlod.ts SurfaceStamps, TerrainRenderer.surfaceToken) decide where the lifts' models read
// the drawn terrain again (liftView.ts): a token that stays the same from one frame to the next must mean the surface
// there did not change, whatever changed in between. Simulated on the real map as the loop runs it: tiles come in a few
// a frame (as they load), the camera pans, zooms in and out (levels split and merge, nodes fade in, the morph moves
// with the eye) and stands still; at every frame the surface (renderedHeightAt, the CPU mirror of the vertex shader) is
// read at points round the view's target, and wherever a point's token is the one it had the frame before, its height
// must be exactly the one it had.

const DIR = new URL('../../public/data/terrain/', import.meta.url);
const index = JSON.parse(readFileSync(new URL('index.json', DIR), 'utf8')) as TerrainIndex;
const tiles = new Map<string, Uint16Array | null>();
function tileBytes(r: TileRef): Uint16Array | null {
  const key = `${r.level}/${r.tx}_${r.tz}`;
  if (!tiles.has(key)) {
    const url = new URL(`${key}.bin`, DIR);
    const b = existsSync(url) ? readFileSync(url) : null;
    tiles.set(key, b ? new Uint16Array(b.buffer.slice(b.byteOffset, b.byteOffset + b.length)) : null);
  }
  return tiles.get(key)!;
}

function cameraAt(s: CameraState): PerspectiveCamera {
  const c = new PerspectiveCamera(FOV_DEG, 412 / 915, 1, 200_000);
  const e = cameraPosition(s, hf);
  const t = targetPosition(s, hf);
  c.position.set(e.x, e.y, e.z);
  c.lookAt(t.x, t.y, t.z);
  c.near = Math.max(1, s.distance * 0.04);
  c.updateProjectionMatrix();
  c.updateMatrixWorld();
  return c;
}

const DEG = Math.PI / 180;

test.each(['low', 'medium'] as Quality[])('%s: where a point\'s token stays, the drawn surface there stayed; standing still, it stays', (q) => {
  const ranges = lodRanges(QUALITY[q].lodD0);
  const grid = QUALITY[q].terrainGrid;
  const resident = new Set<string>(['0/0_0']);
  const keyOf = (r: TileRef) => `${r.level}/${r.tx}_${r.tz}`;
  const has = (r: TileRef) => resident.has(keyOf(r)) && tileBytes(r) !== null;
  const tile = (r: TileRef) => (has(r) ? tileBytes(r) : null);
  const stamps = new SurfaceStamps();
  const garmisch = hf.proj.toWorld(47.4925, 11.0955);
  let s: CameraState = clampState({ tx: garmisch.x, tz: garmisch.z, distance: 6000, azimuth: 200 * DEG, tilt: 35 * DEG }, hf);
  let now = 100;
  let previous: TerrainPlan | null = null;
  // Points round the target, out to the camera's distance: they move with the view.
  const points: [number, number][] = [];
  for (let i = -12; i <= 12; i++) for (let j = -12; j <= 12; j++) points.push([i / 12, j / 12]);
  let tokens = new Float64Array(points.length).fill(NaN);
  let heights = new Float64Array(points.length).fill(NaN);
  let anchor = { x: s.tx, z: s.tz, r: s.distance };
  /** The points move with the view: tokens and heights are compared from here on. */
  const moveAnchor = () => {
    anchor = { x: s.tx, z: s.tz, r: s.distance };
    tokens.fill(NaN);
    heights.fill(NaN);
  };
  const counts = { broken: [] as string[] };
  let restKept = 0;
  let restAll = 0;
  const restMissed: string[] = [];
  // Tokens kept and changed from one frame to the next, by part of the flight.
  const phase = { load: [0, 0], flyin: [0, 0], rest: [0, 0], pan: [0, 0], out: [0, 0] };
  let phaseName: keyof typeof phase = 'load';
  let settling = false;
  const frame = (resting: boolean) => {
    now += 1 / 30;
    const camera = cameraAt(s);
    const plan = planTerrain({ index, meta, quality: q, camera, shadowCamera: null, resident: has, now, still: false, previous });
    previous = plan;
    // Tiles come in a few a frame, nearest first, as the cache loads them (at rest, all of them at once).
    for (const r of plan.main.wanted.slice(0, settling ? Infinity : 3)) resident.add(keyOf(r));
    const eye = { x: camera.position.x, y: camera.position.y, z: camera.position.z };
    stamps.update(plan.main, eye, ranges, grid, now, has);
    const t = new Float64Array(points.length);
    const h = new Float64Array(points.length);
    for (let k = 0; k < points.length; k++) {
      const x = anchor.x + points[k][0] * anchor.r;
      const z = anchor.z + points[k][1] * anchor.r;
      t[k] = stamps.token(x, z);
      h[k] = renderedHeightAt(plan.main, x, z, eye, ranges, grid, now, tile);
      if (t[k] === tokens[k]) {
        phase[phaseName][0]++;
        if (!Object.is(h[k], heights[k])) counts.broken.push(`${q} at ${x.toFixed(1)}, ${z.toFixed(1)}: token ${t[k]} kept, height ${heights[k]} -> ${h[k]}`);
      } else phase[phaseName][1]++;
      if (resting) {
        restAll++;
        if (t[k] === tokens[k]) restKept++;
        else if (restMissed.length < 5) restMissed.push(`${x.toFixed(0)}, ${z.toFixed(0)}: ${tokens[k]} -> ${t[k]}`);
      }
    }
    tokens = t;
    heights = h;
  };
  // At rest: every tile wanted comes in, the fades end; then nothing changes, and every token must stay.
  const rest = () => {
    settling = true;
    for (let k = 0; k < 600 && (k < 2 || planChanging(previous!, now)); k++) frame(false);
    for (let k = 0; k < 20; k++) frame(true);
    settling = false;
  };
  const go = (n: number, move: (s: CameraState) => CameraState) => {
    for (let k = 0; k < n; k++) {
      s = clampState(move(s), hf);
      frame(false);
    }
  };
  // Loading from the overview-like height, then a fly-in, pans, a zoom in and out, and rests in between (fades end).
  go(40, (c) => c);
  phaseName = 'flyin';
  go(60, (c) => ({ ...c, distance: c.distance * 0.97, azimuth: c.azimuth + 0.002 }));
  moveAnchor();
  phaseName = 'rest';
  rest();
  phaseName = 'pan';
  go(90, (c) => ({ ...c, tx: c.tx + 6, tz: c.tz - 3 }));
  phaseName = 'rest';
  rest();
  phaseName = 'out';
  go(60, (c) => ({ ...c, distance: c.distance * 1.02, tilt: c.tilt + 0.001 }));
  moveAnchor();
  phaseName = 'rest';
  rest();
  expect(counts.broken.slice(0, 5), `${counts.broken.length} points kept their token while the surface there changed`).toEqual([]);
  // The tokens do their job: through a pan many points keep theirs from frame to frame (the rest are within a level's
  // morph band, where the surface moves with the eye), and at rest every one does.
  expect(phase.pan[0] / (phase.pan[0] + phase.pan[1]), 'tokens kept from frame to frame in a pan').toBeGreaterThan(0.3);
  expect(restMissed, `${restAll - restKept} of ${restAll} tokens changed at rest`).toEqual([]);
}, 120_000);
