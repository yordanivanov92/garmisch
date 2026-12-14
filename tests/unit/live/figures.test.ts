import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, test } from 'vitest';
import type { MapFeatures } from '../../../src/data/formats';
import {
  FULL_PISTE_PER_KM, PLAN_FIGURES, QUEUE, pisteLine, pisteLines, planFigures, queueEntrance, queueFigureAt, queueIdentity, queueSpot, shownStatus, skierAt,
  type PisteLine, type XYZ,
} from '../../../src/live/figures';
import type { Busyness } from '../../../src/overlays/hooks';
import { hf } from '../terrain';

// The map's features: the real bake when it is there (not committed), else the fixture map Vitest's global setup writes.
const REAL = join(__dirname, '../../../public/data/features.json');
const FIXTURE = join(__dirname, '../../../.cache/fixtures/map/features.json');
const FEATURES = JSON.parse(readFileSync(existsSync(REAL) ? REAL : FIXTURE, 'utf8')) as MapFeatures;

const busy = (pistes: Record<string, number>, queues: Record<string, number> = {}): Busyness =>
  ({ at: new Date(0), estimate: true, pistes, lifts: {}, queues });

/** Horizontal distance from (x, z) to a polyline of x, y, z points. */
function lineDistance(x: number, z: number, line: ArrayLike<number>): number {
  let d = Infinity;
  for (let k = 0; k + 5 < line.length; k += 3) {
    const ax = line[k], az = line[k + 2], bx = line[k + 3], bz = line[k + 5];
    const ux = bx - ax, uz = bz - az;
    const len2 = ux * ux + uz * uz;
    const t = len2 > 0 ? Math.max(0, Math.min(1, ((x - ax) * ux + (z - az) * uz) / len2)) : 0;
    d = Math.min(d, Math.hypot(x - ax - t * ux, z - az - t * uz));
  }
  return d;
}

/** Whether (x, z) lies inside a closed ring of x, z points (even-odd: a hole is out). */
function inRing(x: number, z: number, ring: ArrayLike<number>): boolean {
  let inside = false;
  for (let i = 0, j = ring.length - 2; i + 1 < ring.length; j = i, i += 2) {
    const ax = ring[j], az = ring[j + 1], bx = ring[i], bz = ring[i + 1];
    if ((az > z) !== (bz > z) && x < ax + ((z - az) * (bx - ax)) / (bz - az)) inside = !inside;
  }
  return inside;
}

/** A made-up piste: a zig-zag down a slope with a hairpin, 30 m wide, and a short bump up in it. */
const ZIGZAG: PisteLine = pisteLine('piste:zigzag', [{
  widthM: 30,
  line: [0, 2000, 0, 200, 1960, 40, 400, 1925, 0, 380, 1930, 80, 150, 1880, 160, 160, 1860, 400, 600, 1780, 420],
}]);

describe('planFigures', () => {
  test('the plan never exceeds the cap and keeps every busy piste populated', () => {
    const pistes: Record<string, number> = {};
    const lengths: Record<string, number> = {};
    for (let i = 0; i < 40; i++) {
      pistes[`p${i}`] = i % 5 === 0 ? 0 : (i % 7) / 7 + 0.01;
      lengths[`p${i}`] = 300 + 97 * i;
    }
    const queues = { q1: 400, q2: 0, q3: 35, q4: 2 };
    for (const max of [300, 600, 1000, 50, 12]) {
      const plan = planFigures(busy(pistes, queues), max, lengths);
      const total = plan.pistes.reduce((s, p) => s + p.count, 0) + plan.queues.reduce((s, q) => s + q.count, 0);
      expect(total, `max ${max}`).toBeLessThanOrEqual(max);
      expect(plan.pistes.every((p) => Number.isInteger(p.count) && p.count >= 0)).toBe(true);
      expect(plan.queues.every((q) => q.count <= QUEUE.maxFigures)).toBe(true);
      if (max >= 50) {
        // every piste with any skiers has at least one figure; one without has none
        for (const [id, share] of Object.entries(pistes)) {
          const n = plan.pistes.find((p) => p.id === id)?.count ?? 0;
          if (share > 0) expect(n, id).toBeGreaterThanOrEqual(1);
          else expect(n, id).toBe(0);
        }
        expect(plan.queues.find((q) => q.liftId === 'q1')!.count).toBeGreaterThan(plan.queues.find((q) => q.liftId === 'q3')!.count);
        expect(plan.queues.find((q) => q.liftId === 'q4')!.count).toBeGreaterThanOrEqual(1);
        expect(plan.queues.find((q) => q.liftId === 'q2')?.count ?? 0).toBe(0);
      }
    }
    // with room, the counts are the model's (FULL_PISTE_PER_KM a kilometre for a full piste) scaled by the cap over
    // PLAN_FIGURES
    const one = planFigures(busy({ a: 0.5 }), 600, { a: 2000 });
    expect(one.pistes).toEqual([{ id: 'a', count: Math.round((0.5 * 2 * FULL_PISTE_PER_KM * 600) / PLAN_FIGURES) }]);
  });

  test('busier never shows fewer figures in all', () => {
    const lengths: Record<string, number> = {};
    const ids = Array.from({ length: 30 }, (_, i) => `p${i}`);
    for (const id of ids) lengths[id] = 150;
    let last = -1;
    for (const share of [0, 0.02, 0.05, 0.1, 0.2, 0.4, 0.7, 1]) {
      const pistes = Object.fromEntries(ids.map((id) => [id, share]));
      const plan = planFigures(busy(pistes, { l: share * 300 }), 600, lengths);
      const total = plan.pistes.reduce((s, p) => s + p.count, 0) + plan.queues.reduce((s, q) => s + q.count, 0);
      expect(total).toBeGreaterThanOrEqual(last);
      // below a full day the cap does not bind: busier shows more
      if (share > 0 && share < 1) expect(total).toBeGreaterThan(last);
      last = total;
    }
    expect(last).toBe(600);
  });

  test('the plan is made over what is in reach of the eye: weights scale each piste and queue, none outside', () => {
    const lengths = { a: 2000, b: 2000, c: 2000 };
    const b = busy({ a: 0.5, b: 0.5, c: 0.5 }, { l: 200, m: 200 });
    const all = planFigures(b, 600, lengths);
    const near = planFigures(b, 600, lengths, { a: 1, b: 0.5, l: 1 });
    const count = (p: typeof all, id: string) => p.pistes.find((x) => x.id === id)?.count ?? p.queues.find((x) => x.liftId === id)?.count ?? 0;
    expect(count(near, 'a')).toBe(count(all, 'a'));
    expect(count(near, 'b')).toBe(Math.round(count(all, 'b') / 2));
    expect([count(near, 'c'), count(near, 'm')]).toEqual([0, 0]);
    expect(count(near, 'l')).toBe(count(all, 'l'));
    // a busy view fills up to the cap, a quiet one keeps its proportion
    const many = Object.fromEntries(Array.from({ length: 20 }, (_, i) => [`p${i}`, 600]));
    const level = (share: number) => planFigures(busy(Object.fromEntries(Object.keys(many).map((id) => [id, share]))), 600, many,
      Object.fromEntries(Object.keys(many).map((id) => [id, 0.5]))).pistes.reduce((t, p) => t + p.count, 0);
    expect(level(0.9)).toBe(600);
    expect(level(0.05)).toBeLessThan(level(0.2));
    expect(level(0.2)).toBeLessThan(level(0.6));
  });

  test('nothing for no busyness, and the same plan for the same input', () => {
    expect(planFigures(busy({ a: 0, b: 0 }, { l: 0 }), 300)).toEqual({ pistes: [], queues: [] });
    const b = busy({ z: 0.3, a: 0.6, m: 0.1 }, { y: 50, x: 3 });
    expect(planFigures(b, 300)).toEqual(planFigures(b, 300));
    expect(planFigures(b, 300).pistes.map((p) => p.id)).toEqual(['a', 'm', 'z']);
  });
});

describe('skierAt', () => {
  // the map's pistes as the app makes them: on the ground (the logic grid)
  const onGround = pisteLines(FEATURES, (x, z) => hf.heightAt(x, z));
  const real = FEATURES.pistes.slice(0, 25).map((p) => onGround.get(p.id)!).filter(Boolean);

  test('a skier stays on its piste and moves downhill: on the ground, never more than 2 m up in a second', () => {
    const out: XYZ = { x: 0, y: 0, z: 0 };
    const before: XYZ = { x: 0, y: 0, z: 0 };
    // the height drawn: the ground's (the made-up piste: its line's)
    const drawnY = (piste: PisteLine, p: XYZ) => (piste === ZIGZAG ? p.y : hf.heightAt(p.x, p.z));
    for (const piste of [ZIGZAG, ...real]) {
      const runs = piste.runs;
      for (let index = 0; index < 12; index++) {
        let prevPresence = skierAt(piste, index, 1000, before);
        let beforeY = drawnY(piste, before);
        let moved = 0, seconds = 0;
        for (let t = 1001; t <= 1600; t++) {
          const presence = skierAt(piste, index, t, out);
          expect(Number.isFinite(out.x) && Number.isFinite(out.y) && Number.isFinite(out.z), piste.id).toBe(true);
          expect(presence).toBeGreaterThanOrEqual(0);
          expect(presence).toBeLessThanOrEqual(1);
          // within its sway of the centre line of one of its runs (the outlines: the next test)
          const off = Math.min(...runs.map((r) => lineDistance(out.x, out.z, r.points) - r.halfWidthM));
          expect(off, `${piste.id} #${index} at ${t}`).toBeLessThanOrEqual(1e-6);
          // never more than 2 m up in a second on the height it is drawn at, except at the loop (where it fades out at
          // the bottom and in at the top)
          const y = drawnY(piste, out);
          if (y - beforeY > 2) expect(Math.min(presence, prevPresence), `${piste.id} #${index} at ${t}: up ${(y - beforeY).toFixed(2)} m`).toBeLessThan(1);
          beforeY = y;
          if (presence === 1 && prevPresence === 1) { moved += Math.hypot(out.x - before.x, out.z - before.z); seconds++; }
          before.x = out.x; before.y = out.y; before.z = out.z;
          prevPresence = presence;
        }
        if (seconds < 20 || runs.some((r) => r.lengthM < 200)) continue;   // runs too short to be whole for long
        // 6 to 14 m/s down the run, a little more with the turns (on the line's bends a little less, seen from above)
        expect(moved / seconds, `${piste.id} #${index}`).toBeGreaterThan(3);
        expect(moved / seconds, `${piste.id} #${index}`).toBeLessThan(14 * 1.5);
      }
    }
  }, 60_000);

  test('every piste of the map: its skiers stay on it, inside an area outline (holes out) or within half a line width', () => {
    const lines = onGround;
    const out: XYZ = { x: 0, y: 0, z: 0 };
    let checked = 0;
    const off: string[] = [];
    for (const p of FEATURES.pistes) {
      const line = lines.get(p.id);
      if (!line) continue;
      const segs = p.segments.map((i) => FEATURES.segments[i]);
      for (let index = 0; index < 8; index++) {
        for (let t = 0; t < 400; t += 3.7) {
          if (skierAt(line, index, t, out) <= 0) continue;
          checked++;
          const on = segs.some((sg) => (sg.area && sg.outline ? inRing(out.x, out.z, sg.outline)
            : lineDistance(out.x, out.z, sg.line) <= sg.widthM / 2 + 1e-6));
          if (!on && off.length < 10) off.push(`${p.name} (${p.id}) #${index} at ${t.toFixed(1)}: ${out.x.toFixed(1)}, ${out.z.toFixed(1)}`);
        }
      }
    }
    expect(checked).toBeGreaterThan(10_000);
    expect(off).toEqual([]);
  }, 60_000);

  test('positions depend on time only', () => {
    const a: XYZ = { x: 0, y: 0, z: 0 };
    const b: XYZ = { x: 0, y: 0, z: 0 };
    const pa = skierAt(ZIGZAG, 7, 123.25, a);
    // other calls in between, other figures, other times: nothing is kept
    for (let i = 0; i < 50; i++) skierAt(ZIGZAG, i, i * 13.7, b);
    const pb = skierAt(ZIGZAG, 7, 123.25, b);
    expect([b.x, b.y, b.z, pb]).toEqual([a.x, a.y, a.z, pa]);
    // a fresh copy of the line gives the same
    const again = pisteLine('piste:zigzag', [{ widthM: 30, line: [...ZIGZAG.runs[0].points] }]);
    skierAt(again, 7, 123.25, b);
    expect([b.x, b.y, b.z]).toEqual([a.x, a.y, a.z]);
    // figures differ from one another
    skierAt(ZIGZAG, 8, 123.25, b);
    expect(Math.hypot(b.x - a.x, b.z - a.z)).toBeGreaterThan(0.1);
  });

  test('moves smoothly: no jump between frames, and turns gently', () => {
    const a: XYZ = { x: 0, y: 0, z: 0 };
    const b: XYZ = { x: 0, y: 0, z: 0 };
    for (let index = 0; index < 20; index++) {
      for (let t = 50; t < 200; t += 1 / 30) {
        const pa = skierAt(ZIGZAG, index, t, a);
        const pb = skierAt(ZIGZAG, index, t + 1 / 30, b);
        if (pa === 1 && pb === 1) expect(Math.hypot(b.x - a.x, b.z - a.z)).toBeLessThan((14 * 1.5) / 30);
        // presence changes slowly too: no figure pops in or out
        expect(Math.abs(pb - pa)).toBeLessThan(0.1);
      }
    }
  });
});

describe('queues', () => {
  test('queue spots do not overlap and stay outside the station building', () => {
    const station = { x: 100, y: 800, z: -50 };
    for (const footprint of [0, 6, 18]) {
      for (const bearing of [0, 1, 2.5, -2]) {
        const entrance: XYZ = { x: 0, y: 0, z: 0 };
        queueEntrance(station, footprint, bearing, entrance);
        const spots: XYZ[] = [];
        for (let i = 0; i < QUEUE.maxFigures; i++) {
          const s: XYZ = { x: 0, y: 0, z: 0 };
          queueSpot(entrance, bearing, i, s);
          spots.push(s);
        }
        for (const s of spots) {
          expect(Math.hypot(s.x - station.x, s.z - station.z)).toBeGreaterThan(footprint + QUEUE.clearM - 1e-9);
          expect(s.y).toBe(station.y);
        }
        let nearest = Infinity;
        for (let i = 0; i < spots.length; i++) {
          for (let j = i + 1; j < spots.length; j++) nearest = Math.min(nearest, Math.hypot(spots[i].x - spots[j].x, spots[i].z - spots[j].z));
        }
        expect(nearest).toBeGreaterThanOrEqual(QUEUE.spotM - 1e-9);
        // a tidy snake: each spot next to the one before it
        for (let i = 1; i < spots.length; i++) {
          expect(Math.hypot(spots[i].x - spots[i - 1].x, spots[i].z - spots[i - 1].z)).toBeLessThanOrEqual(QUEUE.rowM + 1e-9);
        }
      }
    }
  });

  test('a queue shuffles forward: the front one boards, a new one joins at the back, nobody jumps', () => {
    const spots: number[] = [];
    const s: XYZ = { x: 0, y: 0, z: 0 };
    for (let i = 0; i < 30; i++) {
      queueSpot({ x: 0, y: 0, z: 0 }, 0, i, s);
      spots.push(s.x, s.y, s.z);
    }
    const flat = Float64Array.from(spots);
    const a: XYZ = { x: 0, y: 0, z: 0 };
    const b: XYZ = { x: 0, y: 0, z: 0 };
    const n = 20;
    // over many steps, every person's position and presence change by little from frame to frame (a person keeps its
    // identity as it moves up a place)
    const dt = 1 / 30;
    for (let t = 10; t < 60; t += dt) {
      let shown = 0;
      for (let k = 0; k <= n; k++) {
        const pb = queueFigureAt(flat, n, k, t + dt, 6, b);
        const who = queueIdentity(k, t + dt, 6);
        const before = Array.from({ length: n + 1 }, (_, j) => j).find((j) => queueIdentity(j, t, 6) === who);
        if (before === undefined) {
          expect(pb, 'a person joining fades in').toBeLessThan(0.2);
          continue;
        }
        const pa = queueFigureAt(flat, n, before, t, 6, a);
        if (pa > 0 && pb > 0) expect(Math.hypot(b.x - a.x, b.z - a.z)).toBeLessThan(0.2);
        expect(Math.abs(pb - pa)).toBeLessThan(0.2);
      }
      for (let k = 0; k <= n; k++) shown += queueFigureAt(flat, n, k, t, 6, a);
      // n people in the queue, give or take the one boarding and the one joining
      expect(shown).toBeGreaterThan(n - 1.001);
      expect(shown).toBeLessThan(n + 1.001);
    }
    // standing still most of the time
    const p1: XYZ = { x: 0, y: 0, z: 0 };
    queueFigureAt(flat, n, 5, 60.5, 6, p1);
    queueFigureAt(flat, n, 5, 61.5, 6, a);
    expect(Math.hypot(p1.x - a.x, p1.z - a.z)).toBe(0);
  });
});

describe('a queue whose length changes', () => {
  test('grows and shrinks one person at a time, through fractional lengths: nobody pops', () => {
    const spots: number[] = [];
    const s: XYZ = { x: 0, y: 0, z: 0 };
    for (let i = 0; i < 30; i++) {
      queueSpot({ x: 0, y: 0, z: 0 }, 0, i, s);
      spots.push(s.x, s.y, s.z);
    }
    const a: XYZ = { x: 0, y: 0, z: 0 };
    // at a standing moment and in the middle of a move up
    for (const t of [1, 5.6]) {
      for (const [from, to] of [[5.9, 6.1], [6.1, 5.9], [0, 1.5], [1.5, 0]]) {
        let last: number[] | null = null;
        for (let i = 0; i <= 100; i++) {
          const n = from + ((to - from) * i) / 100;
          const p = Array.from({ length: 10 }, (_, k) => queueFigureAt(spots, n, k, t, 6, a));
          if (last) for (let k = 0; k < 10; k++) expect(Math.abs(p[k] - last[k]), `n ${n} k ${k}`).toBeLessThanOrEqual((2 * Math.abs(to - from)) / 100 + 1e-9);
          // as many in it as its length (from one person on)
          if (n >= 1) expect(p.reduce((x, y) => x + y, 0)).toBeCloseTo(n, 6);
          last = p;
        }
      }
    }
  });
});

describe('shownStatus', () => {
  test('closed only where the status says so; unknown and switched off are not closed', () => {
    const states = new Map([['a', 'open'], ['b', 'closed'], ['c', 'limited'], ['d', 'unknown']] as const);
    expect(['a', 'b', 'c', 'd', 'e'].map((id) => shownStatus(states, id))).toEqual(['open', 'closed', 'open', 'unknown', 'unknown']);
    expect(shownStatus(null, 'b')).toBe('unknown');
  });
});

describe('snow under the figures', () => {
  test('cover from the snow frame: none on a bare piste, full on a deep one, smooth between', async () => {
    const { snowCoverAt } = await import('../../../src/live/figureView');
    const meta = { W: 40, H: 40, mPerPx: 10 } as Parameters<typeof snowCoverAt>[1];
    // 10 x 10 cells of 40 m: the west half bare, the east half 60 mm of water on the pistes
    const rgba = new Uint8Array(10 * 10 * 4);
    for (let r = 0; r < 10; r++) for (let c = 5; c < 10; c++) rgba[(r * 10 + c) * 4 + 1] = Math.ceil(Math.sqrt(60 / 2000) * 255);
    const frames = [{ at: 0, w: 10, h: 10, rgba }];
    expect(snowCoverAt(frames, meta, -150, 0, 0)).toBe(0);
    expect(snowCoverAt(frames, meta, 150, 0, 0)).toBe(1);
    let last = 0;
    for (let x = -60; x <= 60; x += 0.5) {
      const c = snowCoverAt(frames, meta, x, 0, 0);
      expect(c).toBeGreaterThanOrEqual(last);
      expect(c - last).toBeLessThan(0.1);
      last = c;
    }
    // no frames (the snow is off): covered
    expect(snowCoverAt([], meta, 0, 0, 0)).toBe(1);
  });
});
