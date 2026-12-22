import { expect, test } from 'vitest';
import { PerspectiveCamera, Vector3 } from 'three';
import { Heightfield } from '../../src/geo/heightfield';
import { FOV_DEG, cameraPosition, targetPosition, type CameraState } from '../../src/camera/mapCamera';
import { LABEL_MAX, MARKER_LOOKS_MS, labelCandidates, occludedOn, placeLabels, type MarkerMemory, type PlaceOptions } from '../../src/labels/labelModel';
import { webcamCandidates, webcamGroups } from '../../src/labels/webcamLabels';
import { realMap } from './liftAudit';

// The markers once the camera rests after a move: none is missing that a map just opened on the same view would show.
// The labels are then placed only when labelView.ts looks again (MARKER_LOOKS_MS after a marker went).

const map = realMap();
const DEG = Math.PI / 180, FPS = 30, STEP = 1000 / FPS;

test.skipIf(!map)('a map at rest after a move shows every marker that a fresh start would', () => {
  const hf = new Heightfield(map!.meta, map!.logic);
  const heightAt = (x: number, z: number) => hf.heightAt(x, z);
  const all = [...labelCandidates(map!.features), ...webcamCandidates(webcamGroups(map!.meta, heightAt))];
  const kinds = new Map(all.map((c) => [c.id, c.kind]));
  const isCam = (id: string) => kinds.get(id) === 'webcam';
  const place = (s: CameraState, w: number, h: number, more: Partial<PlaceOptions>) => {
    const e = cameraPosition(s, hf), t = targetPosition(s, hf), v = new Vector3();
    const cam = new PerspectiveCamera(FOV_DEG, w / h, 1, 60_000);
    cam.position.set(e.x, e.y, e.z);
    cam.lookAt(t.x, t.y, t.z);
    cam.updateMatrixWorld();
    return placeLabels(all, {
      project: (x, y, z) => {
        v.set(x, y, z).project(cam);
        return { x: ((v.x + 1) / 2) * w, y: ((1 - v.y) / 2) * h, visible: Math.abs(v.z) <= 1 && Math.abs(v.x) <= 1 && Math.abs(v.y) <= 1 };
      },
      distance: (x, y, z) => Math.hypot(x - e.x, y - e.y, z - e.z),
      occluded: (x, y, z) => occludedOn(heightAt, e, { x, y, z }),
      measure: (text, kind) => (kind === 'webcam' ? { w: /^\d/.test(text) ? 43 : 28, h: 28 } : { w: 7 * text.length + 6, h: 17 }),
      width: w, height: h, safe: { top: 0, right: 0, bottom: 0, left: 0 },
      obstacles: h > w ? [{ x: 348, y: 16, w: 48, h: 160 }, { x: 56, y: 851, w: 300, h: 48 }] : [{ x: 739, y: 16, w: 160, h: 48 }, { x: 308, y: 348, w: 300, h: 48 }],
      max: h > w ? LABEL_MAX.portrait : LABEL_MAX.landscape, ...more,
    });
  };
  let fresh = 0, rested = 0;
  const missing: string[] = [];
  for (const [w, h] of [[412, 915], [915, 412]]) for (const [tx, tz, distance] of [[126, 2291, 2600], [-6520, 5920, 2600], [5144, -4081, 3000], [-300, 2000, 1800], [-7000, 5800, 3200]]) {
    for (const [turn, pan, seconds] of [[12, 0, 6], [-20, 60, 8], [0, 120, 5], [30, 0, 9]]) {
      const mem = new Map<string, MarkerMemory>();
      let now = 1000, s: CameraState = { tx, tz, distance, azimuth: 180 * DEG, tilt: 38 * DEG };
      /** As labelView.ts keeps them; true when a marker went. */
      const look = (): boolean => {
        const kept = new Set([...mem].filter(([, m]) => m.on).map(([id]) => id));
        const placed = new Map(place(s, w, h, { kept, markers: mem, nowMs: now }).map((l) => [l.id, l]));
        let went = false;
        for (const [id, l] of placed) mem.set(id, { on: true, offAt: mem.get(id)?.offAt ?? -Infinity, spot: l.spot ?? 0 });
        for (const [id, m] of mem) if (m.on && !placed.has(id)) { m.on = false; m.offAt = now; went ||= isCam(id); }
        return went;
      };
      let lastWent = -Infinity;
      for (let i = 0; i < seconds * FPS; i++) {
        s = { ...s, azimuth: s.azimuth + turn * DEG / FPS, tx: s.tx + pan / FPS };
        now += STEP;
        if (look()) lastWent = now;
      }
      for (let i = 0; i < MARKER_LOOKS_MS.length; i++) {
        if (lastWent + MARKER_LOOKS_MS[i] <= now) continue;   // looked while it still moved
        now = lastWent + MARKER_LOOKS_MS[i];
        if (look()) { lastWent = now; i = -1; }
      }
      // (a map opened now, but for its names: those shown stay before others, as they always did)
      const names = new Set([...mem].filter(([id, m]) => m.on && !isCam(id)).map(([id]) => id));
      const on = new Set([...mem].filter(([id, m]) => m.on && isCam(id)).map(([id]) => id));
      rested += on.size;
      for (const l of place(s, w, h, { kept: names })) if (l.kind === 'webcam') {
        fresh++;
        if (!on.has(l.id)) missing.push(`${l.id} ${w}x${h} at ${tx} ${tz}, ${turn} ${pan}`);
      }
    }
  }
  expect(fresh).toBeGreaterThan(50);
  expect(rested, `fresh ${fresh}`).toBeGreaterThanOrEqual(fresh);
  expect(missing).toEqual([]);
}, 120_000);
