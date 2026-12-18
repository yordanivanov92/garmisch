import { appendFileSync, readFileSync } from 'node:fs';
import { PerspectiveCamera } from 'three';
import { expect, test } from 'vitest';
import { clampState, cameraPosition, FOV_DEG, targetPosition, type CameraState } from '../../src/camera/mapCamera';
import type { MapMeta, TerrainIndex } from '../../src/data/formats';
import { Heightfield } from '../../src/geo/heightfield';
import type { Quality } from '../../src/quality';
import { BORN_SETTLED, FADE_SECONDS } from '../../src/terrain/cdlod';
import { planChanging, planTerrain, type TerrainPlan } from '../../src/terrain/terrainRenderer';
import { FIXTURE_BASE } from '../fixtures/serve';

// The live loop sleeps once a frame is drawn with nothing loading and planChanging false (TerrainRenderer.isSettled).
// That is only right if the picture then stays as drawn: a plan made later with the same camera must draw the same
// nodes, with the same edge and corner morphs and fades. Simulated here as the loop runs it, at 30 frames a second,
// with every tile at hand: the camera pans for a few frames and stops, frames are drawn while planChanging holds,
// and then, as at the next touch, one more plan is made 5 s later from where the camera stopped.

const BASE = process.env.SLEEP_MAP_DIR ?? FIXTURE_BASE;
const read = (rel: string) => readFileSync(BASE + rel);
const meta = JSON.parse(read('map.json').toString('utf8')) as MapMeta;
const index = JSON.parse(read('terrain/index.json').toString('utf8')) as TerrainIndex;
const logic = read('terrain/logic.bin');
const hf = new Heightfield(meta, new Uint16Array(logic.buffer.slice(logic.byteOffset, logic.byteOffset + logic.length)));
const HALF_X = hf.proj.sizeX / 2;
const HALF_Z = hf.proj.sizeZ / 2;
const DT = 1 / 30;

function cameraAt(s: CameraState, aspect: number): PerspectiveCamera {
  const c = new PerspectiveCamera(FOV_DEG, aspect, 1, 200_000);
  const e = cameraPosition(s, hf);
  const t = targetPosition(s, hf);
  c.position.set(e.x, e.y, e.z);
  c.lookAt(t.x, t.y, t.z);
  c.near = Math.max(1, s.distance * 0.04);
  c.updateProjectionMatrix();
  c.updateMatrixWorld();
  return c;
}

/** What a plan draws, as of `now`: each drawn node's level and cell, edge and corner morphs, and fade. */
function picture(plan: TerrainPlan, now: number): string[] {
  return plan.drawn.map((n) => {
    const fade = n.bornAt === BORN_SETTLED ? 1 : Math.min(1, (now - n.bornAt) / FADE_SECONDS);
    return `L${n.n} ${n.ix},${n.iz} edge ${n.edgeMorph.join(' ')} corner ${n.cornerMorph.join(' ')} fade ${fade.toFixed(3)}`;
  }).sort();
}

interface Outcome { stops: number; stranded: string[]; framesAwake: number[] }

/** Camera stops over the map: `starts` random places, each followed by `pans` short pans that stop. */
function simulate(quality: Quality, starts: number, pans: number, seed: number): Outcome {
  let r = seed;
  const rnd = () => { r = (r * 1103515245 + 12345) % 2147483648; return r / 2147483648; };
  const out: Outcome = { stops: 0, stranded: [], framesAwake: [] };
  for (let start = 0; start < starts; start++) {
    const aspect = start % 2 === 0 ? 412 / 915 : 915 / 412;
    let s = clampState({ tx: (rnd() * 2 - 1) * HALF_X * 0.8, tz: (rnd() * 2 - 1) * HALF_Z * 0.8, distance: 400 + rnd() * 3000,
      azimuth: rnd() * 2 * Math.PI, tilt: 0.5 + rnd() * 0.7 }, hf);
    let now = 100;
    let previous: TerrainPlan | null = null;
    const step = (): TerrainPlan => {
      const plan = planTerrain({ index, meta, quality, camera: cameraAt(s, aspect), shadowCamera: null, resident: () => true,
        now, still: false, previous });
      previous = plan;
      return plan;
    };
    let last = step();
    for (let k = 0; k < 120; k++) { now += DT; last = step(); }
    for (let pan = 0; pan < pans; pan++) {
      const dx = (rnd() * 2 - 1) * 40;
      const dz = (rnd() * 2 - 1) * 40;
      const da = (rnd() * 2 - 1) * 0.01;
      const frames = 3 + Math.floor(rnd() * 30);
      for (let k = 0; k < frames; k++) {
        s = clampState({ ...s, tx: s.tx + dx, tz: s.tz + dz, azimuth: s.azimuth + da }, hf);
        now += DT;
        last = step();
      }
      // Stopped: frames follow while the plan still changes by itself.
      let awake = 0;
      while (planChanging(last, now) && awake < 600) { now += DT; last = step(); awake++; }
      out.stops++;
      out.framesAwake.push(awake);
      const asleep = picture(last, now);
      // The loop sleeps; the next touch draws a frame 5 s later, the camera where it stopped.
      now += 5;
      const later = picture(step(), now);
      if (later.join('\n') !== asleep.join('\n')) {
        const gone = asleep.filter((l) => !later.includes(l));
        const came = later.filter((l) => !asleep.includes(l));
        out.stranded.push(`start ${start} pan ${pan}: ${gone.slice(0, 2).join('; ')} -> ${came.slice(0, 2).join('; ')}`);
      }
    }
  }
  return out;
}

test('once the terrain says it has settled, the picture stays as drawn until the camera moves', () => {
  const quality = (process.env.SLEEP_QUALITY ?? 'medium') as Quality;
  const o = simulate(quality, Number(process.env.SLEEP_STARTS ?? 40), 6, 11);
  const sorted = [...o.framesAwake].sort((a, b) => a - b);
  const mean = o.framesAwake.reduce((a, b) => a + b, 0) / o.framesAwake.length;
  // SLEEP_REPORT=<file>: appends the wake time after a stop (frames at 30 a second until asleep) to that file.
  if (process.env.SLEEP_REPORT) {
    appendFileSync(process.env.SLEEP_REPORT, `${JSON.stringify({ map: BASE, quality, stops: o.stops, stranded: o.stranded.length,
      meanFrames: +mean.toFixed(1), p50: sorted[Math.floor(sorted.length * 0.5)], p90: sorted[Math.floor(sorted.length * 0.9)],
      max: sorted[sorted.length - 1] })}\n`);
  }
  expect(o.stops).toBe(240);
  expect(o.stranded, `${o.stranded.length} of ${o.stops} stops left a change undrawn`).toEqual([]);
  // The loop never stays awake for good with the camera still.
  expect(Math.max(...o.framesAwake)).toBeLessThan(600);
}, 120_000);
