/**
 * How large trees get on screen at the map camera's closest approach, and how many stand above a
 * given screen height there: the measurement behind the tree level-of-detail choices (which pack
 * feeds the mesh level, the impostor frame size, the mesh caps). Reads the baked map (map.json,
 * terrain/logic.bin, trees/*.bin) from a data directory, places the camera at its minimum distance
 * over forested targets at every tilt, and counts the trees in view by projected height, ignoring
 * occlusion (so the counts are an upper bound).
 *
 *   npm run models:measure -- [dataDir]      (default public/data)
 */
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { MapMeta } from '../../src/data/formats';
import { parseTreeChunk } from '../../src/data/load';
import { Heightfield } from '../../src/geo/heightfield';
import { cameraPosition, clampState, FOV_DEG, LIMITS, targetPosition, type CameraState } from '../../src/camera/mapCamera';

const dataDir = process.argv[2] ?? 'public/data';
if (!existsSync(join(dataDir, 'map.json'))) throw new Error(`${dataDir}/map.json is missing: pass the directory holding the baked map`);
const meta: MapMeta = JSON.parse(readFileSync(join(dataDir, 'map.json'), 'utf8'));
const logic = readFileSync(join(dataDir, 'terrain/logic.bin'));
const hf = new Heightfield(meta, new Uint16Array(logic.buffer.slice(logic.byteOffset, logic.byteOffset + logic.length)));

const chunks = readdirSync(join(dataDir, 'trees')).filter((f) => f.endsWith('.bin')).map((f) => {
  const b = readFileSync(join(dataDir, 'trees', f));
  return parseTreeChunk(f.replace('.bin', ''), b.buffer.slice(b.byteOffset, b.byteOffset + b.length) as ArrayBuffer);
});
const all = chunks.filter((c) => c.count > 0);
console.log(`${all.reduce((s, c) => s + c.count, 0)} trees in ${all.length} chunks`);

/** Device-pixel viewports of a typical phone (1080 x 2400) both ways round; within every quality's pixel cap but low's. */
const VIEWPORTS = [{ name: 'portrait', w: 1080, h: 2400 }, { name: 'landscape', w: 2400, h: 1080 }];
const TILTS_DEG = [12, 20, 30, 45, 60, 75, 88];
const THRESHOLDS = [48, 64, 96, 128, 160, 192, 256, 384];
const TAN = Math.tan((FOV_DEG * Math.PI) / 360);
const REACH_M = 6000;

let seed = 12345;
const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647;

interface Result { tilt: number; view: string; maxPx: number; over: number[]; nearest: number }
const results: Result[] = [];
const SAMPLES = 60;
for (let s = 0; s < SAMPLES; s++) {
  // A target on a random tree: the camera's closest approach over forest.
  const c = all[Math.floor(rnd() * all.length)];
  const i = Math.floor(rnd() * c.count);
  const azimuth = rnd() * 2 * Math.PI;
  for (const tiltDeg of TILTS_DEG) {
    const st: CameraState = clampState({ tx: c.data[i * 5], tz: c.data[i * 5 + 2], distance: LIMITS.minDistance, azimuth, tilt: (tiltDeg * Math.PI) / 180 }, hf);
    const cam = cameraPosition(st, hf);
    const tgt = targetPosition(st, hf);
    let f = [tgt.x - cam.x, tgt.y - cam.y, tgt.z - cam.z];
    const fl = Math.hypot(f[0], f[1], f[2]);
    f = f.map((v) => v / fl);
    let r = [-f[2], 0, f[0]];
    const rl = Math.hypot(r[0], r[2]);
    r = r.map((v) => v / rl);
    const u = [r[1] * f[2] - r[2] * f[1], r[2] * f[0] - r[0] * f[2], r[0] * f[1] - r[1] * f[0]];
    for (const vp of VIEWPORTS) {
      const aspect = vp.w / vp.h;
      const focal = vp.h / (2 * TAN);
      const over = THRESHOLDS.map(() => 0);
      let maxPx = 0;
      let nearest = Infinity;
      for (const ch of all) {
        const d = ch.data;
        for (let k = 0; k < ch.count; k++) {
          const dx = d[k * 5] - cam.x, dz = d[k * 5 + 2] - cam.z;
          if (Math.abs(dx) > REACH_M || Math.abs(dz) > REACH_M) { k += 0; continue; }
          const h = d[k * 5 + 3];
          const dyB = d[k * 5 + 1] - cam.y;
          const dyT = dyB + h;
          const z = dx * f[0] + dyB * f[1] + dz * f[2];
          if (z < 1) continue;
          const x = (dx * r[0] + dyB * r[1] + dz * r[2]) / z;
          if (Math.abs(x) > TAN * aspect * 1.02) continue;
          const yB = (dx * u[0] + dyB * u[1] + dz * u[2]) / z;
          const yT = (dx * u[0] + dyT * u[1] + dz * u[2]) / z;
          if (Math.max(yB, yT) < -TAN || Math.min(yB, yT) > TAN) continue;
          const px = (h * focal) / z;
          maxPx = Math.max(maxPx, px);
          nearest = Math.min(nearest, Math.hypot(dx, dyB + h / 2, dz));
          for (let t = 0; t < THRESHOLDS.length; t++) if (px > THRESHOLDS[t]) over[t]++;
        }
      }
      results.push({ tilt: tiltDeg, view: vp.name, maxPx, over, nearest });
    }
  }
}

const pct = (xs: number[], p: number) => { const s = [...xs].sort((a, b) => a - b); return s[Math.min(s.length - 1, Math.floor(p * s.length))]; };
console.log(`camera at ${LIMITS.minDistance} m from ${SAMPLES} forested targets, tilts ${TILTS_DEG.join(', ')}°, FOV ${FOV_DEG}°`);
for (const vp of VIEWPORTS) {
  const rs = results.filter((r) => r.view === vp.name);
  console.log(`\n${vp.name} ${vp.w} x ${vp.h}: largest tree on screen max ${Math.max(...rs.map((r) => r.maxPx)).toFixed(0)} px, median ${pct(rs.map((r) => r.maxPx), 0.5).toFixed(0)} px; nearest tree in view ${Math.min(...rs.map((r) => r.nearest)).toFixed(0)} m`);
  console.log('trees above   ' + THRESHOLDS.map((t) => `${t} px`.padStart(8)).join(''));
  for (const [label, p] of [['median', 0.5], ['95th pct', 0.95], ['max', 1]] as const) {
    console.log(label.padEnd(14) + THRESHOLDS.map((_, t) => String(pct(rs.map((r) => r.over[t]), p)).padStart(8)).join(''));
  }
  for (const tilt of TILTS_DEG) {
    const rt = rs.filter((r) => r.tilt === tilt);
    console.log(`  tilt ${String(tilt).padStart(2)}° max` + THRESHOLDS.map((_, t) => String(Math.max(...rt.map((r) => r.over[t]))).padStart(8)).join(''));
  }
}
