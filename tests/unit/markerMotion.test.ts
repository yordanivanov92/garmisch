import { expect, test } from 'vitest';
import { PerspectiveCamera, Vector3 } from 'three';
import { Heightfield } from '../../src/geo/heightfield';
import { FOV_DEG, cameraPosition, targetPosition, type CameraState } from '../../src/camera/mapCamera';
import { LABEL_MAX, labelCandidates, occludedOn, placeLabels, type PlaceOptions } from '../../src/labels/labelModel';
import { webcamCandidates, webcamGroups } from '../../src/labels/webcamLabels';
import { realMap } from './liftAudit';

// The markers while the camera moves steadily over the real map, frame by frame at 60 a second, their memory kept as
// labelView.ts keeps it: how often one goes and is soon back, and how often it changes its place, seen or while away.

const map = realMap();
const DEG = Math.PI / 180, FPS = 60, SECONDS = 12;
const MOVES: readonly (readonly [string, CameraState, (s: CameraState, t: number) => CameraState])[] = (() => {
  const from = (tx: number, tz: number, distance: number, azimuth: number, tilt: number): CameraState => ({ tx, tz, distance, azimuth: azimuth * DEG, tilt: tilt * DEG });
  const orbit = (s: CameraState, t: number) => ({ ...s, azimuth: s.azimuth + 12 * DEG * t });
  const zoom = (s: CameraState, t: number) => ({ ...s, distance: s.distance * 2 ** (t / 8) });
  const tilt = (s: CameraState, t: number) => ({ ...s, tilt: s.tilt + 3 * DEG * t });
  const pan = (s: CameraState, t: number) => ({ ...s, tx: s.tx + 90 * t, tz: s.tz + 45 * t });
  return [
    ['pan', from(-300, 2000, 2600, 190, 38), pan], ['pan', from(-7000, 5800, 3200, 30, 35), pan],
    ['orbit', from(126, 2291, 2600, 160, 38), orbit], ['orbit', from(-6520, 5920, 2600, 0, 38), orbit], ['orbit', from(5144, -4081, 3000, 200, 35), orbit],
    ['zoom', from(126, 2291, 1200, 180, 38), zoom], ['zoom', from(-6520, 5920, 1500, 32, 38), zoom],
    ['tilt', from(126, 2291, 3000, 200, 20), tilt], ['tilt', from(-6520, 5920, 3000, 32, 20), tilt],
  ];
})();

test.skipIf(!map)('markers do not blink or hop in a steady pan, orbit, zoom or tilt', () => {
  const hf = new Heightfield(map!.meta, map!.logic);
  const heightAt = (x: number, z: number) => hf.heightAt(x, z);
  const all = [...labelCandidates(map!.features), ...webcamCandidates(webcamGroups(map!.meta, heightAt))];
  const kinds = new Map(all.map((c) => [c.id, c.kind]));
  // (soon: back within 1.5 s, a hold that only just passes would show here; elsewhere: back at another place)
  const zero = () => ({ shown: 0, back: 0, soon: 0, moved: 0, elsewhere: 0, went: 0 });
  const count = { cams: zero(), names: zero() };
  for (const [w, h] of [[412, 915], [915, 412]]) for (const [, start, move] of MOVES) {
    const mem = new Map<string, { on: boolean; offAt: number; spot: number }>();
    for (let i = 0; i < FPS * SECONDS; i++) {
      const s = move(start, i / FPS), nowMs = 1000 + (i * 1000) / FPS;
      const e = cameraPosition(s, hf), t = targetPosition(s, hf);
      const cam = new PerspectiveCamera(FOV_DEG, w / h, 1, 60_000);
      cam.position.set(e.x, e.y, e.z);
      cam.lookAt(t.x, t.y, t.z);
      cam.updateMatrixWorld();
      const v = new Vector3();
      const kept = new Set<string>();
      for (const [id, m] of mem) if (m.on) kept.add(id);
      const o = {
        project: (x: number, y: number, z: number) => {
          v.set(x, y, z).project(cam);
          return { x: ((v.x + 1) / 2) * w, y: ((1 - v.y) / 2) * h, visible: Math.abs(v.z) <= 1 && Math.abs(v.x) <= 1 && Math.abs(v.y) <= 1 };
        },
        distance: (x: number, y: number, z: number) => Math.hypot(x - e.x, y - e.y, z - e.z),
        occluded: (x: number, y: number, z: number) => occludedOn(heightAt, e, { x, y, z }),
        measure: (text: string, kind: string) => (kind === 'webcam' ? { w: /^\d/.test(text) ? 43 : 28, h: 28 } : { w: 7 * text.length + 6, h: 17 }),
        width: w, height: h, safe: { top: 0, right: 0, bottom: 0, left: 0 },
        obstacles: h > w ? [{ x: 348, y: 16, w: 48, h: 160 }, { x: 56, y: 851, w: 300, h: 48 }] : [{ x: 739, y: 16, w: 160, h: 48 }, { x: 308, y: 348, w: 300, h: 48 }],
        max: h > w ? LABEL_MAX.portrait : LABEL_MAX.landscape, kept, nowMs, markers: mem,
      } satisfies PlaceOptions;
      const showing = new Set<string>();
      for (const l of placeLabels(all, o)) {
        showing.add(l.id);
        const c = l.kind === 'webcam' ? count.cams : count.names;
        c.shown++;
        const m = mem.get(l.id);
        if (!m) { mem.set(l.id, { on: true, offAt: -Infinity, spot: l.spot ?? 0 }); continue; }
        if (!m.on && nowMs - m.offAt <= 500) c.back++;
        if (!m.on && nowMs - m.offAt <= 1500) c.soon++;
        if (!m.on && (l.spot ?? 0) !== m.spot) c.elsewhere++;
        if (m.on && l.spot !== undefined && l.spot !== m.spot) c.moved++;
        m.on = true;
        m.spot = l.spot ?? 0;
      }
      for (const [id, m] of mem) if (m.on && !showing.has(id)) { m.on = false; m.offAt = nowMs; (kinds.get(id) === 'webcam' ? count.cams : count.names).went++; }
    }
  }
  const perMinute = (c: typeof count.cams) => { const min = c.shown / FPS / 60; return { min, back: c.back / min, soon: c.soon / min, moved: c.moved / min, elsewhere: c.elsewhere / min, went: c.went / min }; };
  const cams = perMinute(count.cams), names = perMinute(count.names);
  // Per minute that a marker is shown, before a marker kept its place, and since: back within half a second 1.6 and 0,
  // within 1.5 s 2.5 and 1.1 (a name: 0.6 and 1.1); at another place 16.9 (13.7 of them hops while shown) and 2.5.
  // What it costs: 4.7 minutes shown in these moves, of 5.6.
  expect(cams.back).toBeLessThanOrEqual(names.back);
  expect(cams.soon).toBeLessThanOrEqual(1.15 * names.soon);
  expect(cams.moved).toBe(0);
  expect(cams.elsewhere).toBeLessThan(3.5);
  expect(cams.min).toBeGreaterThan(4.4);
  // nor do they go more often than the names do
  expect(cams.went).toBeLessThanOrEqual(1.15 * names.went);
}, 120_000);
