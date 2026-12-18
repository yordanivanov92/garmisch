import { readFileSync } from 'node:fs';
import { describe, expect, test } from 'vitest';
import type { CarPark, Lift, MapFeatures, Piste, Poi, Support } from '../../src/data/formats';
import { cableY } from '../../src/lifts/cable';
import {
  GENERIC_NAMES, labelCandidates, modelledLabels, occludedOn, placeLabels, SAME_NAME_M, sameText, type LabelCandidate, type LabelKind,
  type PlaceOptions, type PlacedLabel,
} from '../../src/labels/labelModel';

// ------------------------------------------------------------------ candidates

const support = (x: number, z: number, groundY: number, topY: number, kind: Support['kind']): Support =>
  ({ x, z, groundY, topY, kind, osmId: null });

function lift(id: string, name: string, supports: Support[], type: Lift['type'] = 'gondola'): Lift {
  return { id, name, ref: null, type, occupancy: 8, capacityPerHour: null, durationMin: null,
    path: supports.flatMap((s) => [s.x, s.groundY, s.z]), supports, lengthM: 0, riseM: 0,
    stationIds: [`station:${id}:bottom`, `station:${id}:top`] };
}

function piste(id: string, name: string, label: [number, number, number]): Piste {
  return { id, name, ref: null, difficulty: 'easy', segments: [], lengthM: 500, dropM: 100, topY: 1200, bottomY: 1100, label,
    groomed: true, snowmaking: false };
}

const carPark = (id: string, name: string | null, x: number, z: number, nearLiftIds: string[] = [], capacity: number | null = null): CarPark =>
  ({ id, name, x, y: 700, z, capacity, nearLiftIds });

const gondola = lift('lift:g', 'Fixture Gondola', [
  support(0, 0, 1000, 1012, 'station'), support(300, 0, 1100, 1125, 'pylon'), support(1000, 0, 1500, 1512, 'station')]);
const longLift = lift('lift:long', 'Long Bahn', [support(5000, 0, 700, 712, 'station'), support(5000, -3000, 1700, 1712, 'station')], 'cable_car');
const shortLift = lift('lift:short', 'Short Lift', [support(5050, 0, 700, 705, 'station'), support(5050, -300, 800, 805, 'station')], 't-bar');
const genericLift = lift('lift:generic', 'Drag lift', [support(9000, 0, 700, 705, 'station'), support(9000, -300, 800, 805, 'station')], 'drag_lift');

const hut: Poi = { id: 'poi:hut', name: 'Fixture Hut', x: 10, y: 1500, z: 20, ele: null, kind: 'alpine_hut' };

const FEATURES: MapFeatures = {
  format: 'garmisch-features-1', osmTimestamp: '2026-12-01T00:00:00Z',
  pistes: [piste('piste:a', 'Fixture Blue', [100, 1150, 200]), piste('piste:fallback', 'Blue run', [0, 1100, 0]),
    piste('piste:ref', 'Piste 13', [50, 1100, 50])],
  segments: [], nordic: [], lifts: [gondola, longLift, shortLift, genericLift], stations: [],
  pois: [hut, { ...hut, id: 'poi:generic', name: 'Snack bar', kind: 'fast_food' }],
  peaks: [
    { id: 'peak:fixture', name: 'Fixture Peak', x: 800, y: 1797.6, z: -600, ele: 1800, rank: 1 },
    { id: 'peak:noele', name: 'Ridge', x: -1200, y: 1652.4, z: 0, ele: null, rank: 12 },
    { id: 'peak:low', name: 'Hill', x: -1300, y: 900, z: 0, ele: 900, rank: 150 },
    { id: 'peak:half', name: 'Half', x: -1400, y: 2351, z: 0, ele: 2351.5, rank: 40 },
  ],
  places: [
    { id: 'place:town', name: 'Town', kind: 'town', x: 0, y: 700, z: 0 },
    { id: 'place:village', name: 'Village', kind: 'village', x: 0, y: 700, z: 0 },
    { id: 'place:hamlet', name: 'Hamlet', kind: 'hamlet', x: 0, y: 700, z: 0 },
  ],
  carParks: [
    carPark('parking:named', 'Parkplatz Loisachstraße', 2000, 2000),
    carPark('parking:named-twin', 'Parkplatz Loisachstraße', 2080, 2030),
    carPark('parking:unnamed', null, 3000, 3000),
    carPark('parking:lift-a', null, 4980, 30, ['lift:long', 'lift:short'], 20),
    carPark('parking:lift-b', 'P2', 5100, 60, ['lift:short', 'lift:long'], 50),
    carPark('parking:lift-c', null, 4900, 100, ['lift:long'], 10),
    carPark('parking:generic', null, 9000, 30, ['lift:generic']),
    carPark('parking:two-lifts', null, 20, -40, ['lift:g', 'lift:long']),
    carPark('parking:lift-named', 'Parkplatz Volksfest', 5000, -80, ['lift:long']),
    carPark('parking:lot-word', 'Parkplatz 1', 5200, 0, ['lift:long']),
    carPark('parking:bare', 'P3', 7000, 7000),
  ],
  waters: [{ id: 'water:lake', name: 'Fixture Lake', kind: 'lake', x: 1, y: 690, z: 2, level: 690 },
    { id: 'water:river', name: 'Fixture River', kind: 'river', x: 1, y: 690, z: 2, level: null }],
  paint: [{ kind: 'none', ref: null }],
};

describe('candidates', () => {
  const c = labelCandidates(FEATURES);
  const byId = new Map(c.map((l) => [l.id, l]));

  test('candidates from features', () => {
    const peak = byId.get('peak:fixture')!;
    expect(peak).toMatchObject({ kind: 'peak', text: 'Fixture Peak 1800 m', priority: 99, maxDistance: 40_000 });
    expect([peak.x, peak.y, peak.z]).toEqual([800, 1797.6 + 3, -600]);
    // No elevation: the rounded height of the point.
    expect(byId.get('peak:noele')).toMatchObject({ text: 'Ridge 1652 m', priority: 88, maxDistance: 12_000 });
    // Priority 100 − rank, but never under 60.
    expect(byId.get('peak:low')).toMatchObject({ priority: 60, maxDistance: 12_000 });
    // A height given to the half metre is rounded.
    expect(byId.get('peak:half')?.text).toBe('Half 2352 m');
    expect(byId.get('place:town')).toMatchObject({ kind: 'place', text: 'Town', priority: 90, maxDistance: 30_000, y: 703 });
    expect(byId.get('place:village')).toMatchObject({ priority: 70, maxDistance: 20_000 });
    expect(byId.get('place:hamlet')).toMatchObject({ priority: 40, maxDistance: 8_000 });
    expect(byId.get('water:lake')).toMatchObject({ kind: 'lake', text: 'Fixture Lake', priority: 55, maxDistance: 15_000 });
    expect(byId.has('water:river')).toBe(false);
    expect(byId.get('poi:hut')).toMatchObject({ kind: 'hut', text: 'Fixture Hut', priority: 50, maxDistance: 5_000, y: 1503 });
    expect(byId.get('piste:a')).toMatchObject({ kind: 'piste', text: 'Fixture Blue', priority: 45, maxDistance: 6_000,
      x: 100, y: 1150, z: 200 });
    expect(byId.get('lift:g')).toMatchObject({ kind: 'lift', text: 'Fixture Gondola', priority: 60, maxDistance: 9_000 });
    expect(byId.get('parking:named')).toMatchObject({ kind: 'parking', text: 'P Loisachstraße', priority: 20, maxDistance: 3_000,
      y: 703 });
  });

  test('no label for an unnamed car park, nor for a lift, piste or hut with only the generic name the bake gives', () => {
    expect(byId.has('parking:unnamed')).toBe(false);
    expect(byId.has('poi:generic')).toBe(false);
    expect(byId.has('lift:generic')).toBe(false);
    expect(byId.has('piste:fallback')).toBe(false);
    expect(byId.has('parking:generic')).toBe(false);
    // A piste named after its ref keeps it.
    expect(byId.get('piste:ref')?.text).toBe('Piste 13');
  });

  test('a lift is labelled at the middle of its cable', () => {
    const g = byId.get('lift:g')!;
    // Half of the 1000 m run lies 200 m into the second span (300 m to 1000 m), on its sagging cable.
    expect(g.x).toBeCloseTo(500, 6);
    expect(g.z).toBeCloseTo(0, 6);
    expect(g.y).toBeCloseTo(cableY('gondola', gondola.supports[1], gondola.supports[2], 200 / 700), 6);
  });

  test('car parks keep a usable name of their own; a bare lot number or no name takes the lift\'s name', () => {
    const parking = c.filter((l) => l.kind === 'parking');
    const text = (t: string) => parking.filter((l) => l.text === t);
    // Their own name, "Parkplatz " left off; one label for two lots of one name close together.
    expect(text('P Loisachstraße')).toHaveLength(1);
    expect(text('P Volksfest')).toHaveLength(1);
    // No name of their own, serving the same lift close together: one label, after the longest cable car or gondola
    // they serve (one name only), on the member nearest their middle.
    const lifts = text('P Long Bahn');
    expect(lifts.map((l) => [l.x, l.z])).toEqual(expect.arrayContaining([[4980, 30], [20, -40]]));
    expect(lifts).toHaveLength(2);
    // A bare lot number stays in front of the lift's name.
    expect(text('P2 Long Bahn')).toHaveLength(1);
    expect(text('P1 Long Bahn')).toHaveLength(1);
    // A bare lot number serving no lift: no label.
    expect(byId.has('parking:bare')).toBe(false);
    expect(parking.some((l) => /^P{1,2} ?P?\d$/.test(l.text))).toBe(false);
  });

  test('a name that starts with a lot token gets no second P: the token is the badge', () => {
    const names = ['Parkplatz P1 Zugspitzstraße', 'PP BUS', 'P3 Neuneralmweg', 'P 4 Hotel', 'Pfarrhof', 'Gemeindehaus/Friedhof - P2'];
    const f: MapFeatures = { ...FEATURES, lifts: [], carParks: names.map((n, i) => carPark(`parking:${i}`, n, i * 1000, 0)) };
    const texts = labelCandidates(f).filter((l) => l.kind === 'parking').map((l) => l.text);
    expect(texts.sort()).toEqual(
      ['P1 Zugspitzstraße', 'P BUS', 'P3 Neuneralmweg', 'P4 Hotel', 'P Pfarrhof', 'P Gemeindehaus/Friedhof - P2'].sort());
    // The badge (the label view's /^P\d*[a-z]? /) is never followed by another lot token.
    for (const t of texts) expect(t, t).not.toMatch(/^P\d*[a-z]? +P{1,2}\s*\d*[a-z]?(\s|$)/);
  });

  test('car parks serving a lift have priority 52, the others 20', () => {
    const parking = c.filter((l) => l.kind === 'parking');
    for (const l of parking) {
      expect(l.priority, l.text).toBe(['P Loisachstraße'].includes(l.text) ? 20 : 52);
      expect(l.maxDistance).toBe(3_000);
    }
    expect(parking.map((l) => l.text).sort()).toEqual(
      ['P Long Bahn', 'P Long Bahn', 'P Loisachstraße', 'P Volksfest', 'P1 Long Bahn', 'P2 Long Bahn'].sort());
  });

  test('lift labels wait until the lifts are placed and show only lifts that are drawn; hut labels wait for the huts', () => {
    const before = modelledLabels(c, { hutsKnown: false, hutTop: () => null, liftsKnown: false, liftDrawn: () => true });
    expect(before.filter((l) => l.kind === 'lift' || l.kind === 'hut')).toEqual([]);
    expect(before).toHaveLength(c.filter((l) => l.kind !== 'lift' && l.kind !== 'hut').length);
    const after = modelledLabels(c, { hutsKnown: true, hutTop: (id) => (id === 'poi:hut' ? 1512 : null), liftsKnown: true,
      liftDrawn: (id) => id !== 'lift:long' });
    const ids = new Set(after.map((l) => l.id));
    expect(ids.has('lift:long')).toBe(false);
    expect(ids.has('lift:g')).toBe(true);
    expect(ids.has('lift:short')).toBe(true);
    // A hut's label stands 2 m over its model's top.
    expect(after.find((l) => l.id === 'poi:hut')?.y).toBe(1514);
    // Everything else as it was.
    expect(after.filter((l) => l.kind !== 'lift' && l.kind !== 'hut')).toEqual(before);
  });

  test('the generic names are exactly those the data step gives what has no name', () => {
    const tables: [string, string][] = [['lifts.ts', 'TYPE_NAME'], ['pistes.ts', 'FALLBACK_NAME'], ['points.ts', 'KIND_NAME']];
    const names = new Set<string>();
    for (const [file, table] of tables) {
      const src = readFileSync(new URL(`../../tools/bake/features/${file}`, import.meta.url), 'utf8');
      const body = new RegExp(`const ${table}[^=]*=\\s*\\{([^}]*)\\}`).exec(src);
      expect(body, `${file} ${table}`).not.toBeNull();
      for (const m of body![1].matchAll(/:\s*'([^']*)'/g)) names.add(m[1]);
    }
    expect(names.size).toBeGreaterThan(15);
    expect([...names].sort()).toEqual([...GENERIC_NAMES].sort());
  });
});

// ------------------------------------------------------------------ placement

/** A seeded generator of numbers in [0, 1). */
function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const KINDS: LabelKind[] = ['peak', 'place', 'lift', 'piste', 'hut', 'lake', 'parking'];
type Box = { x: number; y: number; w: number; h: number };
const overlaps = (a: Box, b: Box, pad: number) =>
  a.x - pad < b.x + b.w && b.x < a.x + a.w + pad && a.y - pad < b.y + b.h && b.y < a.y + a.h + pad;

interface Scene {
  candidates: LabelCandidate[];
  /** Screen point of each candidate, by id (the candidate's x, z hold its screen point: y unused). */
  opts: PlaceOptions;
  occluded: Set<string>;
}

/** A random scene: candidates whose x, y are their screen points; some off screen, some occluded, some too far. */
function scene(rand: () => number, n: number, max = 1000): Scene {
  const width = 300 + Math.floor(rand() * 700);
  const height = 300 + Math.floor(rand() * 700);
  const safe = { top: Math.floor(rand() * 40), right: Math.floor(rand() * 40), bottom: Math.floor(rand() * 40), left: Math.floor(rand() * 40) };
  const obstacles = Array.from({ length: Math.floor(rand() * 4) }, () =>
    ({ x: rand() * width, y: rand() * height, w: 20 + rand() * 100, h: 20 + rand() * 60 }));
  const candidates: LabelCandidate[] = [];
  const occluded = new Set<string>();
  for (let i = 0; i < n; i++) {
    const id = `c${i}`;
    // Each text its own (a first letter per candidate), so no two are one name shown twice (SAME_NAME_M).
    const text = String.fromCharCode(0x4e00 + i) + 'x'.repeat(1 + Math.floor(rand() * 20));
    candidates.push({ id, kind: KINDS[Math.floor(rand() * KINDS.length)], text, x: -50 + rand() * (width + 100),
      y: -50 + rand() * (height + 100), z: rand() * 2000, priority: Math.floor(rand() * 100), maxDistance: 1000 + rand() * 1000 });
    if (rand() < 0.15) occluded.add(id);
  }
  const at = new Map(candidates.map((c) => [`${c.x},${c.y},${c.z}`, c]));
  const opts: PlaceOptions = {
    project: (x, y) => ({ x, y, visible: x >= 0 && x <= width && y >= 0 && y <= height }),
    distance: (_x, _y, z) => z,
    occluded: (x, y, z) => occluded.has(at.get(`${x},${y},${z}`)!.id),
    measure: (text, kind) => ({ w: 7 * text.length + (kind === 'parking' ? 14 : 0), h: kind === 'place' ? 19 : 17 }),
    width, height, safe, obstacles, max,
  };
  return { candidates, opts, occluded };
}

/** Whether a candidate could be kept on its own: in range, on screen, inside the safe area, off the obstacles, not occluded. */
function eligible(s: Scene, c: LabelCandidate): Box | null {
  const o = s.opts;
  if (o.distance(c.x, c.y, c.z) > c.maxDistance) return null;
  const p = o.project(c.x, c.y, c.z);
  if (!p.visible) return null;
  const { w, h } = o.measure(c.text, c.kind);
  // Centred over the anchor, or slid sideways to stay on screen with the anchor still under it.
  const x = Math.max(o.safe.left + 8, Math.min(o.width - o.safe.right - 8 - w, p.x - w / 2));
  const box = { x, y: p.y - h - 2, w, h };
  if (box.x < o.safe.left + 8 || box.y < o.safe.top + 8 || box.x + box.w > o.width - o.safe.right - 8
    || box.y + box.h > o.height - o.safe.bottom - 8 || p.x < box.x || p.x > box.x + w) return null;
  if (o.obstacles.some((b) => overlaps(box, b, 6))) return null;
  if (s.occluded.has(c.id)) return null;
  return box;
}

/** A clear view of the given size: candidates' x, y are their screen points and z their distance; nothing occluded. */
function clear(width: number, height: number): PlaceOptions {
  return { project: (x, y) => ({ x, y, visible: x >= 0 && x <= width && y >= 0 && y <= height }), distance: (_x, _y, z) => z,
    occluded: () => false, measure: (text, kind) => ({ w: 7 * text.length + (kind === 'parking' ? 14 : 0), h: kind === 'place' ? 19 : 17 }),
    width, height, safe: { top: 0, right: 0, bottom: 0, left: 0 }, obstacles: [], max: 18 };
}

describe('placement', () => {
  test('labels never overlap or clip', () => {
    const rand = mulberry32(1);
    let kept = 0;
    for (let k = 0; k < 500; k++) {
      const s = scene(rand, 5 + Math.floor(rand() * 60));
      const placed = placeLabels(s.candidates, s.opts);
      kept += placed.length;
      const { width, height, safe, obstacles } = s.opts;
      for (const [i, a] of placed.entries()) {
        expect(a.x).toBeGreaterThanOrEqual(safe.left + 8);
        expect(a.y).toBeGreaterThanOrEqual(safe.top + 8);
        expect(a.x + a.w).toBeLessThanOrEqual(width - safe.right - 8);
        expect(a.y + a.h).toBeLessThanOrEqual(height - safe.bottom - 8);
        for (const b of obstacles) expect(overlaps(a, b, 6)).toBe(false);
        for (const b of placed.slice(i + 1)) expect(overlaps(a, b, 6)).toBe(false);
      }
    }
    // The case is exercised: plenty of labels were kept.
    expect(kept).toBeGreaterThan(2000);
  });

  test('priority wins: a label is never dropped for one of lower priority', () => {
    const rand = mulberry32(2);
    let blocked = 0;
    for (let k = 0; k < 500; k++) {
      const s = scene(rand, 5 + Math.floor(rand() * 60));
      const placed = placeLabels(s.candidates, s.opts);
      const keptIds = new Set(placed.map((p) => p.id));
      const priority = new Map(s.candidates.map((c) => [c.id, c.priority]));
      for (const c of s.candidates) {
        if (keptIds.has(c.id)) continue;
        const box = eligible(s, c);
        if (!box) continue;
        // Dropped though it could stand alone: some kept label of no lower priority is in its way.
        const blockers = placed.filter((p) => overlaps(box, p, 6));
        expect(blockers.length).toBeGreaterThan(0);
        expect(blockers.some((p) => priority.get(p.id)! >= c.priority)).toBe(true);
        blocked++;
      }
    }
    expect(blocked).toBeGreaterThan(500);
  });

  test('occluded and too-far labels are dropped', () => {
    const rand = mulberry32(3);
    let dropped = 0;
    for (let k = 0; k < 200; k++) {
      const s = scene(rand, 30);
      const placed = new Set(placeLabels(s.candidates, s.opts).map((p) => p.id));
      for (const c of s.candidates) {
        const far = s.opts.distance(c.x, c.y, c.z) > c.maxDistance;
        if (far || s.occluded.has(c.id)) {
          expect(placed.has(c.id)).toBe(false);
          dropped++;
        }
      }
    }
    expect(dropped).toBeGreaterThan(1000);
    // One label alone, in the middle of a clear screen: kept, then dropped when occluded, then when too far.
    const one: LabelCandidate = { id: 'one', kind: 'peak', text: 'Alone', x: 200, y: 200, z: 500, priority: 80, maxDistance: 1000 };
    const opts = clear(400, 400);
    expect(placeLabels([one], { ...opts, occluded: () => false })).toHaveLength(1);
    expect(placeLabels([one], { ...opts, occluded: () => true })).toHaveLength(0);
    expect(placeLabels([{ ...one, z: 1001 }], { ...opts, occluded: () => false })).toHaveLength(0);
  });

  test('max is respected', () => {
    const rand = mulberry32(5);
    for (const max of [18, 26, 3]) {
      for (let k = 0; k < 50; k++) {
        const s = scene(rand, 200, max);
        const placed = placeLabels(s.candidates, s.opts);
        expect(placed.length).toBeLessThanOrEqual(max);
        // The highest-priority eligible labels are the ones kept: with room for all, max of them.
        const all = placeLabels(s.candidates, { ...s.opts, max: 1000 });
        if (all.length >= max) expect(placed).toHaveLength(max);
      }
    }
  });

  test('the box sits centred over its anchor, and carries the label\'s kind and text', () => {
    const c: LabelCandidate = { id: 'a', kind: 'hut', text: 'Hut', x: 200, y: 100, z: 10, priority: 50, maxDistance: 100 };
    const [p] = placeLabels([c], clear(400, 400));
    expect(p).toEqual<PlacedLabel>({ id: 'a', kind: 'hut', text: 'Hut', x: 200 - 21 / 2, y: 100 - 17 - 2, w: 21, h: 17 });
  });

  test('near the side of the screen a label slides to stay on it, its anchor still under it', () => {
    const c: LabelCandidate = { id: 'a', kind: 'peak', text: 'A long peak name 2000 m', x: 30, y: 100, z: 10, priority: 80, maxDistance: 100 };
    const w = 7 * c.text.length;
    expect(placeLabels([c], clear(400, 400))[0]).toMatchObject({ x: 8, w });
    expect(placeLabels([{ ...c, x: 390 }], clear(400, 400))[0]).toMatchObject({ x: 400 - 8 - w });
    // Its anchor in the margin, outside any box that fits: dropped.
    expect(placeLabels([{ ...c, x: 5 }], clear(400, 400))).toHaveLength(0);
    // A label too wide for the screen is dropped.
    expect(placeLabels([{ ...c, x: 200 }], clear(w + 10, 400))).toHaveLength(0);
  });

  test('a label shown before keeps its place against a newcomer of the same priority', () => {
    const opts = clear(600, 400);
    // Two labels of one priority that overlap; the nearer one wins unless the other was shown before.
    const near: LabelCandidate = { id: 'near', kind: 'piste', text: 'Near piste', x: 300, y: 200, z: 100, priority: 45, maxDistance: 6000 };
    const far: LabelCandidate = { id: 'far', kind: 'piste', text: 'Far piste', x: 320, y: 205, z: 900, priority: 45, maxDistance: 6000 };
    expect(placeLabels([far, near], opts).map((p) => p.id)).toEqual(['near']);
    expect(placeLabels([far, near], { ...opts, kept: new Set(['far']) }).map((p) => p.id)).toEqual(['far']);
    // A label of higher priority still takes the place.
    const peak: LabelCandidate = { ...near, id: 'peak', kind: 'peak', priority: 80 };
    expect(placeLabels([far, peak], { ...opts, kept: new Set(['far']) }).map((p) => p.id)).toEqual(['peak']);
  });

  describe('one label per name', () => {
    /**
     * A plan view, every point 1000 m away: world x, z map to a 1000 px screen round (0, 0) at mPerPx metres a pixel
     * (default 20), so labels a few metres apart can stand clear of one another on screen.
     */
    const plan = (mPerPx = 20): PlaceOptions => ({
      ...clear(1000, 1000),
      project: (x, _y, z) => ({ x: 500 + x / mPerPx, y: 500 + z / mPerPx, visible: Math.abs(x / mPerPx) <= 450 && Math.abs(z / mPerPx) <= 450 }),
      distance: () => 1000,
    });
    const at = (id: string, kind: LabelKind, text: string, x: number, z: number, priority = 45): LabelCandidate =>
      ({ id, kind, text, x, y: 0, z, priority, maxDistance: 6000 });

    test('folding: case, ß as ss and white space do not count', () => {
      expect(sameText('Weißes  Tal')).toBe(sameText('weisses tal'));
      expect(sameText('Das Graseck')).toBe(sameText('Das Graseck '));
      expect(sameText('Wankbahn')).not.toBe(sameText('Wankbahn 2'));
    });

    test('the pairs of the map data: shown once', () => {
      // The pairs features.json holds, at their distances apart: the lift's own name over the pistes', a lift's two
      // sections, two pieces of a piste, a hut mapped twice.
      const pairs: LabelCandidate[][] = [
        [at('lift:wt', 'lift', 'Weisses Tal', 0, 0, 60), at('piste:wt1', 'piste', 'Weißes Tal', 150, 30), at('piste:wt2', 'piste', 'Weisses Tal', 460, -60)],
        [at('lift:w1', 'lift', 'Wankbahn', 0, 0, 60), at('lift:w2', 'lift', 'Wankbahn', 1000, 1000, 60)],
        [at('lift:b1', 'lift', 'Bernadeinlift', 0, 0, 60), at('lift:b2', 'lift', 'Bernadeinlift', 529, 0, 60)],
        [at('piste:p1', 'piste', 'Panoramaabfahrt', -1640, 0), at('piste:p2', 'piste', 'Panoramaabfahrt', 1640, 0)],
        [at('poi:g1', 'hut', 'Das Graseck', 0, 0, 50), at('poi:g2', 'hut', 'Das Graseck', 37, 13, 50)],
        [at('poi:o1', 'hut', 'Oberreintalhütte', 0, 0, 50), at('poi:o2', 'hut', 'Oberreintalhütte', 3, 3, 50)],
      ];
      for (const pair of pairs) {
        // Zoomed so the pair stands 400 px apart: each alone is shown, and none is in another's way on screen.
        const span = Math.max(...pair.flatMap((a) => pair.map((b) => Math.hypot(a.x - b.x, a.z - b.z))));
        const view = plan(span / 400);
        for (const c of pair) expect(placeLabels([c], view)).toHaveLength(1);
        expect(placeLabels(pair.map((c) => ({ ...c, text: `${c.id} ${c.text}` })), view), `${pair[0].text}, apart`).toHaveLength(pair.length);
        // Under one name: only the name's first is shown.
        expect(placeLabels(pair, view).map((p) => p.id), pair[0].text).toEqual([pair[0].id]);
      }
    });

    test('the first that can be shown carries the name; another name, or the same far apart, is still shown', () => {
      const lift = at('lift:wt', 'lift', 'Weisses Tal', 0, 0, 60);
      const piste = at('piste:wt', 'piste', 'Weißes Tal', 2000, 0);
      // The lift's label first (higher priority); where the lift's cannot be shown, the piste's.
      expect(placeLabels([piste, lift], plan()).map((p) => p.id)).toEqual(['lift:wt']);
      expect(placeLabels([piste, lift], { ...plan(), occluded: (x) => x === 0 }).map((p) => p.id)).toEqual(['piste:wt']);
      expect(placeLabels([piste, { ...lift, z: 20_000 }], plan()).map((p) => p.id)).toEqual(['piste:wt']);
      // Two peaks of one name differ by their height; two places of one name far apart are two places.
      const peaks = [at('peak:a', 'peak', 'Schafkopf 1380 m', 0, 0, 70), at('peak:b', 'peak', 'Schafkopf 1164 m', 2000, 2000, 70)];
      expect(placeLabels(peaks, plan())).toHaveLength(2);
      const far = [at('place:a', 'place', 'Wamberg', -3000, 0, 70), at('place:b', 'place', 'Wamberg', SAME_NAME_M - 2999, 0, 70)];
      expect(placeLabels(far, plan())).toHaveLength(2);
    });
  });
});

describe('occlusion', () => {
  // A ridge 1000 m high between x = 400 and 600; flat ground at 0 elsewhere.
  const ground = (x: number) => (x > 400 && x < 600 ? 1000 : 0);
  test('a ray passing more than 5 m under the ground is occluded; one grazing it within 5 m is not', () => {
    expect(occludedOn((x) => ground(x), { x: 0, y: 100, z: 0 }, { x: 1000, y: 100, z: 0 })).toBe(true);
    expect(occludedOn((x) => ground(x), { x: 0, y: 1100, z: 0 }, { x: 1000, y: 1100, z: 0 })).toBe(false);
    expect(occludedOn((x) => ground(x), { x: 0, y: 996, z: 0 }, { x: 1000, y: 996, z: 0 })).toBe(false);
    expect(occludedOn((x) => ground(x), { x: 0, y: 994, z: 0 }, { x: 1000, y: 994, z: 0 })).toBe(true);
    // The anchor itself 3 m over flat ground, seen from far above: visible.
    expect(occludedOn(() => 0, { x: 0, y: 2000, z: 0 }, { x: 5000, y: 3, z: 0 })).toBe(false);
  });
});
