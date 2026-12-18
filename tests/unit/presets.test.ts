import { PerspectiveCamera, Vector3 } from 'three';
import { expect, test } from 'vitest';
import { placeCamera } from '../../src/app';
import { clampState, PRESETS, presetState, type PresetName } from '../../src/camera/mapCamera';
import { hf } from './terrain';

const HALF_X = hf.proj.sizeX / 2;
const HALF_Z = hf.proj.sizeZ / 2;

/**
 * Follows a line of sight over the terrain in 10 m steps. Returns whether it meets the ground, whether
 * it first meets the map's side (the camera stands outside it), and, for a line that misses, how far
 * along it leaves the map and where it passes closest over the ground (least angle of clearance).
 */
function sight(o: Vector3, d: Vector3) {
  let entered = false;
  let least = Infinity;
  let grazing = 0;
  for (let t = 1; t < 120_000; t += 10) {
    const x = o.x + t * d.x, y = o.y + t * d.y, z = o.z + t * d.z;
    if (Math.abs(x) > HALF_X || Math.abs(z) > HALF_Z) {
      if (entered) return { hit: false, side: false, exit: t, grazing };
      continue;
    }
    const ground = hf.heightAt(x, z);
    if (y <= ground) return { hit: true, side: !entered, exit: 0, grazing };
    entered = true;
    if ((y - ground) / t < least) { least = (y - ground) / t; grazing = t; }
    if (d.y < 0 && y < hf.meta.minElev) return { hit: false, side: false, exit: t, grazing };
    if (d.y >= 0 && y > hf.meta.maxElev) return { hit: false, side: false, exit: Infinity, grazing };
  }
  return { hit: false, side: false, exit: Infinity, grazing };
}

/**
 * Pixel columns (every 8th, rows every 3rd) in which the picture shows the map's edge: the side of the
 * block, the void below the horizon at the bottom of the view, or a skyline formed by the edge of the
 * map (a line of sight that misses the ground and passes closest to it where it leaves the map)
 * rather than by terrain in front of it.
 */
function edgeColumns(name: PresetName, width: number, height: number): number[] {
  const s = clampState(presetState(name, hf, width / height), hf);
  const cam = new PerspectiveCamera(32, width / height, 1, 1e6);
  placeCamera(cam, s, hf);
  const o = cam.position.clone();
  const columns: number[] = [];
  for (let px = 4; px < width; px += 8) {
    let above: ReturnType<typeof sight> | null = null;
    for (let py = 0; py < height; py += 3) {
      const d = new Vector3((px / width) * 2 - 1, 1 - (py / height) * 2, 0.5).unproject(cam).sub(o).normalize();
      const r = sight(o, d);
      const edgeSkyline = r.hit && above !== null && above.exit !== Infinity
        && above.exit - above.grazing < Math.max(300, 0.03 * above.exit);
      const voidBelow = !r.hit && d.y < 0 && py + 3 >= height;
      if (r.side || edgeSkyline || voidBelow) { columns.push(px); break; }
      above = r.hit ? null : r;
    }
  }
  return columns;
}

// The overview shows the whole map, so the cut edges of the map block are part of its picture.
test('no preset but the overview shows the edge of the map, in portrait or landscape', () => {
  for (const name of Object.keys(PRESETS) as PresetName[]) {
    if (name === 'overview') continue;
    expect(edgeColumns(name, 412, 915), `${name} portrait`).toEqual([]);
    expect(edgeColumns(name, 915, 412), `${name} landscape`).toEqual([]);
  }
}, 120_000);

/** Landmarks the overview must show; the summits are the highest cells of the logic grid there. */
const LANDMARKS = {
  'Zugspitze summit': hf.proj.toWorld(47.42122, 10.98632),
  'Alpspitze summit': hf.proj.toWorld(47.42939, 11.04772),
  'Garmisch centre': hf.proj.toWorld(47.4925, 11.0955),
  'Farchant church': hf.proj.toWorld(47.5290, 11.1110),
  'Eibsee': hf.proj.toWorld(47.4565, 10.9790),
};

/** Whether the terrain hides p from o (the last 150 m before p do not count). */
function hidden(o: Vector3, p: Vector3): boolean {
  const d = p.clone().sub(o);
  const length = d.length();
  d.normalize();
  for (let t = 50; t < length - 150; t += 20) {
    const q = o.clone().addScaledVector(d, t);
    if (Math.abs(q.x) < HALF_X && Math.abs(q.z) < HALF_Z && q.y < hf.heightAt(q.x, q.z)) return true;
  }
  return false;
}

test('the landmarks are where the real map has them', () => {
  const at = (name: keyof typeof LANDMARKS) => hf.heightAt(LANDMARKS[name].x, LANDMARKS[name].z);
  expect(at('Zugspitze summit')).toBeGreaterThan(hf.meta.maxElev - 15);
  expect(at('Alpspitze summit')).toBeGreaterThan(2600);
  expect(at('Garmisch centre')).toBeLessThan(720);
  expect(at('Farchant church')).toBeLessThan(700);
  expect(Math.abs(at('Eibsee') - 973)).toBeLessThan(3); // the lake surface
});

test('the overview shows the Zugspitze, the Alpspitze, Garmisch, Farchant and the Eibsee, in portrait and landscape', () => {
  const s = clampState(presetState('overview', hf), hf);
  for (const [width, height] of [[412, 915], [915, 412]]) {
    const cam = new PerspectiveCamera(32, width / height, 1, 1e6);
    placeCamera(cam, s, hf);
    // Inside the picture with a margin, and above the bar of preset buttons at the bottom.
    const bottom = 1 - (2 * (height - 80)) / height;
    for (const [name, p] of Object.entries(LANDMARKS)) {
      const v = new Vector3(p.x, hf.heightAt(p.x, p.z) + 5, p.z);
      const n = v.clone().project(cam);
      const where = `${name} in ${width}x${height} at (${n.x.toFixed(2)}, ${n.y.toFixed(2)})`;
      expect(Math.abs(n.x), where).toBeLessThan(0.9);
      expect(n.y, where).toBeLessThan(0.9);
      expect(n.y, where).toBeGreaterThan(bottom);
      expect(hidden(cam.position, v), `${where} is hidden`).toBe(false);
    }
  }
});

test('the zugspitze preset looks at the highest point of the map', () => {
  const s = presetState('zugspitze', hf);
  expect(hf.heightAt(s.tx, s.tz)).toBeGreaterThan(hf.meta.maxElev - 15);
});
