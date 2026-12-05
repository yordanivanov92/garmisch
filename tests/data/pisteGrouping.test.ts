// Piste segments and their grouping into pistes (tools/bake/features/pistes.ts), on synthetic OpenStreetMap elements
// over a synthetic terrain: a plane falling 0.2 m per metre towards the east, so "downhill" means "eastwards".
import { describe, expect, test } from 'vitest';
import type { PisteSegment } from '../../src/data/formats';
import { insideRing, interiorPath, length3, pointLineDistance } from '../../tools/bake/features/common';
import { bakePistes, longestRun, RUN_CLIMB_M } from '../../tools/bake/features/pistes';
import type { LatLon, OsmElement } from '../../tools/bake/lib/osm';
import { latLonToWorld } from '../../tools/bake/lib/world';

const BASE = { lat: 47.45, lon: 11.05 };
/** A point dx metres east and dz metres south of BASE (to well under a metre over a few km). */
const at = (dx: number, dz: number): LatLon => ({
  lat: BASE.lat - dz / 111_200,
  lon: BASE.lon + dx / (111_200 * Math.cos((BASE.lat * Math.PI) / 180)),
});
const terrain = { heightAt: (x: number, _z: number) => 1500 - 0.2 * x };

let nextNode = 1;
function way(id: number, tags: Record<string, string>, points: [number, number][]): OsmElement {
  const geometry = points.map(([dx, dz]) => at(dx, dz));
  return { type: 'way', id, tags: { 'piste:type': 'downhill', ...tags }, nodes: geometry.map(() => nextNode++), geometry };
}
function route(id: number, tags: Record<string, string>, members: OsmElement[]): OsmElement {
  return { type: 'relation', id, tags: { 'piste:type': 'downhill', type: 'route', route: 'piste', ...tags },
    members: members.map((m) => ({ type: 'way', ref: m.id, role: '', geometry: m.geometry })) };
}
const pisteOf = (bake: ReturnType<typeof bakePistes>, osmId: string) => {
  const seg = bake.segments.findIndex((s) => s.osmId === osmId);
  return bake.pistes.find((p) => p.segments.includes(seg))!;
};
const xs = (s: PisteSegment): number[] => s.line.filter((_, i) => i % 3 === 0);

describe('piste grouping', () => {
  test('relation members form one piste', () => {
    const a = way(10, { name: 'Oben', 'piste:difficulty': 'easy' }, [[0, 0], [300, 0]]);
    const b = way(11, { name: 'Unten', 'piste:difficulty': 'easy' }, [[300, 0], [600, 0]]);
    // Not connected to the others at all: membership alone groups it.
    const c = way(12, { 'piste:difficulty': 'easy' }, [[5000, 0], [5300, 0]]);
    const d = way(13, { name: 'Oben', 'piste:difficulty': 'easy' }, [[0, 2000], [300, 2000]]);
    const bake = bakePistes([a, b, c, d, route(500, { name: 'Skiweg', ref: '12' }, [a, b, c])], terrain);
    const p = pisteOf(bake, 'w10');
    expect(p.id).toBe('piste:r500');
    expect(p.name).toBe('Skiweg');
    expect(p.ref).toBe('12');
    expect(p.segments.map((i) => bake.segments[i].osmId).sort()).toEqual(['w10', 'w11', 'w12']);
    expect(pisteOf(bake, 'w13').id).toBe('piste:w13');
    expect(bake.pistes).toHaveLength(2);
    expect(bake.segments.every((s) => s.pisteId === bake.pistes.find((q) => q.segments.includes(bake.segments.indexOf(s)))!.id)).toBe(true);
    expect(bake.account.kept).toBe(5);
  });

  test('same name joins only when connected', () => {
    const far = bakePistes([
      way(20, { name: 'Familienabfahrt', 'piste:difficulty': 'easy' }, [[0, 0], [400, 0]]),
      way(21, { name: 'Familienabfahrt', 'piste:difficulty': 'easy' }, [[2400, 0], [2800, 0]]),
    ], terrain);
    expect(far.pistes.map((p) => p.id).sort()).toEqual(['piste:w20', 'piste:w21']);

    const touching = bakePistes([
      way(20, { name: 'Familienabfahrt', 'piste:difficulty': 'easy' }, [[0, 0], [400, 0]]),
      way(21, { name: 'Familienabfahrt', 'piste:difficulty': 'easy' }, [[2400, 0], [2800, 0]]),
      // Bridges the two within 50 m at each end (40 m gaps), named with other spacing and case.
      way(22, { 'piste:name': '  familienABFAHRT ', name: 'Something else', 'piste:difficulty': 'intermediate' }, [[440, 0], [2360, 0]]),
      // Same name, 110 m away: not connected.
      way(23, { name: 'Familienabfahrt', 'piste:difficulty': 'easy' }, [[0, 110], [400, 110]]),
    ], terrain);
    expect(touching.pistes.map((p) => p.id).sort()).toEqual(['piste:w20', 'piste:w23']);
    const joined = pisteOf(touching, 'w20');
    expect(joined.segments).toHaveLength(3);
    // The longest segment's difficulty covers the most length; the name comes from piste:name before name.
    expect(joined.difficulty).toBe('intermediate');
    expect(joined.name).toBe('familienABFAHRT');
  });

  test('same name and same difficulty join over gaps up to 100 m; other difficulties within 50 m only', () => {
    const bake = bakePistes([
      way(24, { name: 'Neue Welt', 'piste:difficulty': 'expert' }, [[0, 0], [400, 0]]),
      way(25, { name: 'Neue Welt', 'piste:difficulty': 'expert' }, [[474, 0], [900, 0]]),          // 74 m gap
      way(26, { name: 'Neue Welt', 'piste:difficulty': 'freeride' }, [[974, 0], [1300, 0]]),       // 74 m gap, other difficulty
      way(27, { name: 'Neue Welt', 'piste:difficulty': 'expert' }, [[1405, 0], [1800, 0]]),        // 105 m gap
    ], terrain);
    expect(pisteOf(bake, 'w25').id).toBe('piste:w24');
    expect(pisteOf(bake, 'w26').id).toBe('piste:w26');
    expect(pisteOf(bake, 'w27').id).toBe('piste:w27');
  });

  test('an unnamed group joins the one named piste of its difficulty within 50 m', () => {
    const bake = bakePistes([
      way(90, { name: 'Hexenkessel', 'piste:difficulty': 'intermediate' }, [[0, 0], [600, 0]]),
      way(91, { 'piste:difficulty': 'intermediate' }, [[200, 30], [400, 60]]),                   // a red connector beside it
      way(92, { 'piste:difficulty': 'easy' }, [[200, -30], [400, -60]]),                         // blue: no blue named piste near
      way(93, { 'piste:difficulty': 'intermediate' }, [[200, 500], [400, 500]]),                 // 500 m away: alone
    ], terrain);
    expect(pisteOf(bake, 'w91').id).toBe('piste:w90');
    expect(pisteOf(bake, 'w92').id).toBe('piste:w92');
    expect(pisteOf(bake, 'w93').id).toBe('piste:w93');
    expect(pisteOf(bake, 'w90').name).toBe('Hexenkessel');
  });

  test('of several named pistes, an unnamed group joins the one nearest an end of its lines; never across refs', () => {
    const bake = bakePistes([
      way(94, { name: 'Ost', 'piste:difficulty': 'easy' }, [[0, 0], [600, 0]]),
      way(95, { name: 'West', 'piste:difficulty': 'easy' }, [[0, 80], [600, 80]]),
      // Between the two, 40 m from each line; its lower end is 10 m from West.
      way(96, { 'piste:difficulty': 'easy' }, [[100, 40], [500, 70]]),
      // An unnamed ref 4 whose lower end is nearest Nord (ref 5): it joins Süd (no ref) instead.
      way(97, { name: 'Nord', ref: '5', 'piste:difficulty': 'intermediate' }, [[0, 2000], [600, 2000]]),
      way(98, { name: 'Süd', 'piste:difficulty': 'intermediate' }, [[0, 2080], [600, 2080]]),
      way(99, { ref: '4', 'piste:difficulty': 'intermediate' }, [[100, 2040], [500, 2030]]),
    ], terrain);
    expect(pisteOf(bake, 'w96').id).toBe('piste:w95');
    expect(pisteOf(bake, 'w94').segments).toHaveLength(1);
    expect(pisteOf(bake, 'w99').id).toBe('piste:w98');
    expect(pisteOf(bake, 'w97').segments).toHaveLength(1);
  });

  test('an unnamed area joins the named piste that runs on it, not one that touches its corner', () => {
    // A red area from x 0 to 1000, z 0 to 200; "Bernadein" runs down its middle; "Osterfelder" passes its north-east
    // corner 3 m away and ends there. The area's outline starts at that corner, so its first vertex is nearest Osterfelder.
    const area = way(130, { area: 'yes', 'piste:difficulty': 'intermediate' }, [[1000, -0], [1000, 200], [0, 200], [0, 0], [1000, 0]]);
    const bake = bakePistes([
      area,
      way(131, { name: 'Bernadein', 'piste:difficulty': 'intermediate' }, [[20, 100], [500, 100], [980, 100]]),
      way(132, { name: 'Osterfelder', 'piste:difficulty': 'intermediate' }, [[1003, -600], [1003, -3]]),
    ], terrain);
    expect(pisteOf(bake, 'w130').id).toBe('piste:w131');
    expect(pisteOf(bake, 'w132').segments).toHaveLength(1);
    // With no named line inside it, the area goes by the distance from its line's top and bottom points.
    const off = bakePistes([
      way(133, { area: 'yes', 'piste:difficulty': 'intermediate' }, [[1000, 0], [1000, 200], [0, 200], [0, 0], [1000, 0]]),
      way(134, { name: 'West', 'piste:difficulty': 'intermediate' }, [[-30, 300], [-30, 0]]),    // 30 m west of the area's top edge
      way(135, { name: 'Ost', 'piste:difficulty': 'intermediate' }, [[600, 230], [700, 230]]),    // 30 m off its long side, mid-way
    ], terrain);
    expect(pisteOf(off, 'w133').id).toBe('piste:w134');
  });

  test('a named piste keeps its id when an unnamed connector with a smaller way id joins it', () => {
    const named = way(140, { name: 'Hochalmweg', 'piste:difficulty': 'easy' }, [[0, 0], [600, 0]]);
    const connector = way(139, { 'piste:difficulty': 'easy' }, [[300, 20], [500, 200]]);
    const bake = bakePistes([connector, named], terrain);
    expect(pisteOf(bake, 'w139').id).toBe('piste:w140');
    expect(pisteOf(bake, 'w140').segments).toHaveLength(2);
    expect(bakePistes([named], terrain).pistes[0].id).toBe('piste:w140');
  });

  test('ref joins only with the same difficulty', () => {
    const bake = bakePistes([
      way(30, { ref: '7', 'piste:difficulty': 'easy' }, [[0, 0], [300, 0]]),
      way(31, { 'piste:ref': '7', 'piste:difficulty': 'easy' }, [[320, 0], [600, 0]]),
      way(32, { ref: '7', 'piste:difficulty': 'intermediate' }, [[620, 0], [900, 0]]),
      // Same ref and difficulty but 500 m away.
      way(33, { ref: '7', 'piste:difficulty': 'easy' }, [[1500, 0], [1800, 0]]),
    ], terrain);
    expect(pisteOf(bake, 'w30').id).toBe('piste:w30');
    expect(pisteOf(bake, 'w31').id).toBe('piste:w30');
    expect(pisteOf(bake, 'w32').id).toBe('piste:w32');
    expect(pisteOf(bake, 'w33').id).toBe('piste:w33');
    expect(pisteOf(bake, 'w30').name).toBe('Piste 7');
  });

  test('an unnamed segment never joins two differently named pistes', () => {
    const bake = bakePistes([
      way(40, { name: 'Nord', ref: '3', 'piste:difficulty': 'easy' }, [[0, 0], [300, 0]]),
      way(41, { ref: '3', 'piste:difficulty': 'easy' }, [[320, 0], [600, 0]]),
      way(42, { name: 'Süd', ref: '3', 'piste:difficulty': 'easy' }, [[620, 0], [900, 0]]),
    ], terrain);
    expect(pisteOf(bake, 'w40').id).not.toBe(pisteOf(bake, 'w42').id);
    expect([pisteOf(bake, 'w40').id, pisteOf(bake, 'w42').id]).toContain(pisteOf(bake, 'w41').id);
  });

  test('fallback names and downhill orientation', () => {
    const bake = bakePistes([
      // Drawn uphill (east to west): stored downhill (west to east).
      way(50, { 'piste:difficulty': 'intermediate' }, [[600, 0], [300, 0], [0, 0]]),
      way(51, { 'piste:difficulty': 'advanced' }, [[0, 1000], [300, 1000]]),
      way(52, { 'piste:difficulty': 'freeride' }, [[0, 2000], [300, 2000]]),
      way(53, { 'piste:difficulty': 'novice' }, [[0, 3000], [300, 3000]]),
      way(54, {}, [[0, 4000], [300, 4000]]),
      way(55, { 'piste:difficulty': 'extreme', width: '60' }, [[3000, 0], [3300, 0]]),
    ], terrain);
    const names = Object.fromEntries(bake.pistes.map((p) => [p.id, p.name]));
    expect(names).toEqual({ 'piste:w50': 'Red run', 'piste:w51': 'Black run', 'piste:w52': 'Ski route', 'piste:w53': 'Blue run',
      'piste:w54': 'Piste', 'piste:w55': 'Black run' });
    const s50 = bake.segments.find((s) => s.osmId === 'w50')!;
    const x50 = xs(s50);
    expect(x50[0]).toBeLessThan(x50[x50.length - 1]);
    expect(s50.line[1]).toBeGreaterThan(s50.line[s50.line.length - 2]);
    expect(s50.widthM).toBe(30);
    const widths = Object.fromEntries(bake.segments.map((s) => [s.osmId, [s.difficulty, s.widthM]]));
    expect(widths).toMatchObject({ w51: ['advanced', 25], w52: ['freeride', 15], w53: ['novice', 35], w54: ['unknown', 25], w55: ['expert', 60] });
    const p50 = bake.pistes.find((p) => p.id === 'piste:w50')!;
    // About 600 m at 0.2 m/m: a drop of a fifth of the run; label at 40 % of the way down.
    const [dx, dz] = [s50.line[s50.line.length - 3] - s50.line[0], s50.line[s50.line.length - 1] - s50.line[2]];
    expect(dx).toBeCloseTo(600, -1);
    expect(p50.dropM).toBeCloseTo(0.2 * dx, 0);
    expect(p50.lengthM).toBeCloseTo(Math.hypot(dx, dz, 0.2 * dx), 0);
    expect(p50.label[0]).toBeCloseTo(latLonToWorld(at(240, 0).lat, at(240, 0).lon).x, 0);
  });

  test('an area is a segment with its outline, and its line runs inside it from the highest point to the lowest', () => {
    const square: [number, number][] = [[0, 0], [200, 0], [200, 200], [0, 200], [0, 0]];   // clockwise seen from above (z is south)
    const bake = bakePistes([way(60, { area: 'yes', name: 'Übungshang', 'piste:difficulty': 'easy', 'piste:snowmaking': 'yes',
      'piste:grooming': 'classic' }, square)], terrain);
    const s = bake.segments[0];
    expect(s.area).toBe(true);
    expect(s.snowmaking).toBe(true);
    expect(s.grooming).toBe('classic');
    expect(bake.pistes[0].groomed).toBe(true);
    expect(s.outline).not.toBeNull();
    const o = s.outline!;
    expect([o[0], o[1]]).toEqual([o[o.length - 2], o[o.length - 1]]);
    let sum = 0;   // east / north shoelace: positive = counter-clockwise seen from above
    for (let i = 0; i + 3 < o.length; i += 2) sum += o[i] * -o[i + 3] - o[i + 2] * -o[i + 1];
    expect(sum).toBeGreaterThan(0);
    // From the highest outline point (west) to the lowest (east), every point inside the square.
    const ys = s.line.filter((_, k) => k % 3 === 1);
    const ring = [];
    for (let k = 0; k < o.length; k += 2) ring.push({ x: o[k], z: o[k + 1] });
    const hiY = Math.max(...ring.map((p) => terrain.heightAt(p.x, p.z)));
    const loY = Math.min(...ring.map((p) => terrain.heightAt(p.x, p.z)));
    expect(ys[0]).toBeCloseTo(hiY, 0);
    expect(ys[ys.length - 1]).toBeCloseTo(loY, 0);
    for (let k = 0; k < s.line.length; k += 3) {
      const p = { x: s.line[k], z: s.line[k + 2] };
      expect(insideRing(p, ring) || pointLineDistance(p, ring) < 0.2).toBe(true);
    }
    expect(bake.pistes[0].lengthM).toBeCloseTo(length3(s.line), 0);
  });

  test('groomed and snowmaking follow the tags; unknown is not "no"', () => {
    const bake = bakePistes([
      way(70, { name: 'A', 'piste:difficulty': 'easy', 'piste:grooming': 'backcountry' }, [[0, 0], [300, 0]]),
      way(71, { name: 'B', 'piste:difficulty': 'freeride' }, [[0, 1000], [300, 1000]]),
      way(72, { name: 'C', 'piste:difficulty': 'easy', snowmaking: 'yes' }, [[0, 2000], [300, 2000]]),
      way(73, { name: 'D', 'piste:difficulty': 'easy', 'piste:snowmaking': 'no', 'piste:grooming': 'no' }, [[0, 1000], [300, 1000]]),
    ], terrain);
    const by = (id: string) => bake.pistes.find((p) => p.id === id)!;
    expect([by('piste:w70').groomed, by('piste:w71').groomed, by('piste:w72').groomed, by('piste:w73').groomed]).toEqual([false, false, true, false]);
    expect(bake.segments.map((s) => s.snowmaking)).toEqual([false, false, true, false]);
    expect(bake.flags).toEqual({ segments: 4, groomed: 1, snowmaking: 1, snowmakingNo: 1, snowmakingUntagged: 2, groomingUntagged: 2, neitherTag: 1 });
  });
});

// Lines for longestRun: [x, z] points on a slope falling 0.1 m per metre eastwards (plus a lift for climbs).
const line = (pts: [number, number][], lift = 0): number[] => pts.flatMap(([x, z]) => [x, 1000 - 0.1 * x + lift, z]);
const len3 = (l: number[]): number => {
  let s = 0;
  for (let k = 3; k < l.length; k += 3) s += Math.hypot(l[k] - l[k - 3], l[k + 1] - l[k - 2], l[k + 2] - l[k - 1]);
  return s;
};
const part = (l: number[], from: number, to: number): number => len3(l.slice(3 * from, 3 * to + 3));

describe('longest run (report runM)', () => {
  const main = line([[0, 0], [200, 0], [400, 0], [600, 0], [800, 0], [1000, 0]]);

  test('one segment: its length', () => {
    expect(longestRun([main])).toBeCloseTo(len3(main), 6);
  });

  test('a variant that branches off and merges back counts once, by the longer way', () => {
    // Starts 30 m from the main line's vertex at x 200, rejoins within 30 m of its vertex at x 800.
    const variant = line([[200, 30], [500, 400], [800, 30]]);
    const run = longestRun([main, variant]);
    expect(run).toBeCloseTo(part(main, 0, 1) + len3(variant) + part(main, 4, 5), 6);
    expect(run).toBeLessThan(len3(main) + len3(variant));
  });

  test('a chain of segments end to start, gaps not counted', () => {
    const a = line([[0, 0], [500, 0]]);
    const b = line([[520, 20], [1000, 20]]);
    const c = line([[1000, 60], [1400, 60]]);   // 40 m from b's end: joined
    expect(longestRun([c, a, b])).toBeCloseTo(len3(a) + len3(b) + len3(c), 6);
  });

  test('segments further apart than 50 m are separate runs: the longest counts', () => {
    const a = line([[0, 0], [500, 0]]);
    const b = line([[560, 0], [1400, 0]]);
    expect(longestRun([a, b])).toBeCloseTo(len3(b), 6);
  });

  test(`a passage never climbs more than ${RUN_CLIMB_M} m`, () => {
    const a = line([[0, 0], [500, 0]]);
    const b = line([[500, 10], [1000, 10]], RUN_CLIMB_M + 1);
    expect(longestRun([a, b])).toBeCloseTo(Math.max(len3(a), len3(b)), 6);
    const c = line([[500, 10], [1000, 10]], RUN_CLIMB_M - 1);
    expect(longestRun([a, c])).toBeCloseTo(len3(a) + len3(c), 6);
  });

  test('a loop of passages ends, and uses no segment twice', () => {
    // Flat segments whose ends meet each other's starts: a -> b -> a would loop.
    const flat = (pts: [number, number][]) => pts.flatMap(([x, z]) => [x, 1000, z]);
    const a = flat([[0, 0], [300, 0]]);
    const b = flat([[300, 0], [300, 300], [0, 0]]);
    const run = longestRun([a, b]);
    expect(run).toBeCloseTo(len3(a) + len3(b), 6);
    expect(longestRun([])).toBe(0);
  });
});

describe('pistes outside the detail areas (report)', () => {
  test('length outside, top in detail, groomed, Bavarian side and detail per piste', () => {
    const x0 = latLonToWorld(BASE.lat, BASE.lon).x;
    const areaAt = (x: number, _z: number) => (x < x0 + 1000 ? 'classic' as const : null);   // detail west of x0 + 1000
    const bavariaAt = (x: number, _z: number) => x < x0 + 1500;                               // Bavarian data west of x0 + 1500
    const bake = bakePistes([
      way(80, { name: 'Inside', 'piste:difficulty': 'easy' }, [[0, 0], [500, 0]]),
      way(81, { name: 'Leaving', 'piste:difficulty': 'easy' }, [0, 250, 500, 750, 1000, 1250, 1500, 1750, 2000].map((dx) => [dx, 1000])),
      way(82, { name: 'Outside', 'piste:difficulty': 'freeride' }, [[1200, 2000], [1800, 2000]]),
    ], terrain, areaAt, bavariaAt);
    const out = new Map(bake.outsideDetail.map((o) => [o.pisteId, o]));
    expect([...out.keys()]).toEqual(['piste:w81', 'piste:w82']);   // longest outside first
    const leaving = out.get('piste:w81')!;
    // Counted in pieces of at most 10 m: the part east of x0 + 1000 lies outside (the line starts about 130 m east of
    // x0: lat/lon placement), the part east of x0 + 1500 off Bavarian data.
    const l = bake.segments.find((x) => x.osmId === 'w81')!.line;
    const span = (from: number) => {
      let sum = 0;
      for (let k = 3; k < l.length; k += 3) {
        const d = Math.hypot(l[k] - l[k - 3], l[k + 1] - l[k - 2], l[k + 2] - l[k - 1]);
        const n = Math.ceil(Math.hypot(l[k] - l[k - 3], l[k + 2] - l[k - 1]) / 10);
        for (let m = 0; m < n; m++) if (l[k - 3] + ((m + 0.5) / n) * (l[k] - l[k - 3]) >= from) sum += d / n;
      }
      return sum;
    };
    expect(Math.abs(leaving.lengthM - span(x0 + 1000))).toBeLessThan(0.2);
    expect(Math.abs(leaving.offBavarianDataM! - span(x0 + 1500))).toBeLessThan(0.2);
    expect([leaving.topInDetail, leaving.groomed]).toEqual([true, true]);
    const outside = out.get('piste:w82')!;
    expect([outside.topInDetail, outside.groomed]).toEqual([false, false]);
    expect(bake.notes.map((n) => [n.pisteId, n.detail])).toEqual([['piste:w80', 'full'], ['piste:w81', 'partial'], ['piste:w82', 'none']]);
    expect(bake.notes[1].runM).toBeCloseTo(bake.pistes[1].lengthM, 0);
    const withoutLookup = bakePistes([way(81, { name: 'Leaving', 'piste:difficulty': 'easy' }, [[0, 1000], [2000, 1000]])], terrain, areaAt);
    expect(withoutLookup.outsideDetail[0].offBavarianDataM).toBeNull();
  });
});

describe('outside length along the run', () => {
  test('a slope mapped as a line and as an area counts once along the run, twice summed', () => {
    const x0 = latLonToWorld(BASE.lat, BASE.lon).x;
    const areaAt = (x: number, _z: number) => (x < x0 + 1500 ? 'classic' as const : null);
    const pts = (z: number): [number, number][] => [0, 250, 500, 750, 1000, 1250, 1500, 1750, 2000].map((dx) => [dx, z]);
    const bake = bakePistes([
      way(120, { name: 'Doppelt', 'piste:difficulty': 'easy' }, pts(5000)),
      way(121, { area: 'yes', name: 'Doppelt', 'piste:difficulty': 'easy' }, [[0, 4980], [2000, 4980], [2000, 5020], [0, 5020], [0, 4980]]),
    ], terrain, areaAt);
    expect(bake.pistes).toHaveLength(1);
    const o = bake.outsideDetail[0];
    // Along the run: the line's outside length once (give or take the area's last few metres); summed: line and area.
    const l = bake.segments.find((x) => x.osmId === 'w120')!.line;
    let lineOut = 0;
    for (let k = 3; k < l.length; k += 3) {
      const d = Math.hypot(l[k] - l[k - 3], l[k + 1] - l[k - 2], l[k + 2] - l[k - 1]);
      const n = Math.ceil(Math.hypot(l[k] - l[k - 3], l[k + 2] - l[k - 1]) / 10);   // pieces of at most 10 m
      for (let m = 0; m < n; m++) if (areaAt(l[k - 3] + ((m + 0.5) / n) * (l[k] - l[k - 3]), 0) === null) lineOut += d / n;
    }
    expect(lineOut).toBeGreaterThan(400);
    expect(Math.abs(o.lengthM - lineOut)).toBeLessThan(10);
    expect(o.allSegmentsM).toBeGreaterThan(1.9 * o.lengthM);
    expect(bake.notes[0].detail).toBe('partial');
  });
});

describe('areas: labels and the line they are measured on', () => {
  // A U-shaped area (concave): its centroid lies in the notch, outside the outline.
  const u: [number, number][] = [[0, 0], [600, 0], [600, 400], [400, 400], [400, 100], [200, 100], [200, 400], [0, 400], [0, 0]];

  test('the measured path stays inside a concave area; the centroid would not', () => {
    const ring = u.map(([x, z]) => ({ x, z }));
    const path = interiorPath(ring, { x: 0, z: 400 }, { x: 600, z: 400 });
    expect(insideRing({ x: 300, z: 250 }, ring)).toBe(false);   // the centroid's neighbourhood: the notch
    for (let i = 1; i < path.length; i++) {
      for (let k = 0; k <= 20; k++) {
        const p = { x: path[i - 1].x + ((path[i].x - path[i - 1].x) * k) / 20, z: path[i - 1].z + ((path[i].z - path[i - 1].z) * k) / 20 };
        expect(insideRing(p, ring) || pointLineDistance(p, ring) < 2.5, `(${p.x}, ${p.z})`).toBe(true);
      }
    }
    // Down one leg, across the base, up the other: about 3 x 300 m, never across the notch.
    const len = path.slice(1).reduce((sum, p, i) => sum + Math.hypot(p.x - path[i].x, p.z - path[i].z), 0);
    expect(len).toBeGreaterThan(800);
    expect(len).toBeLessThan(1100);
  });

  test('an area-only piste is labelled at its pole of inaccessibility, and its lengthM follows the inside path', () => {
    const bake = bakePistes([way(110, { area: 'yes', name: 'U', 'piste:difficulty': 'easy' }, u)], terrain);
    const p = bake.pistes[0];
    const outline = bake.segments[0].outline!;
    const ring = [];
    for (let k = 0; k < outline.length; k += 2) ring.push({ x: outline[k], z: outline[k + 1] });
    const label = { x: p.label[0], z: p.label[2] };
    expect(insideRing(label, ring)).toBe(true);
    expect(pointLineDistance(label, ring)).toBeGreaterThan(40);   // the pole: deep inside a leg or the base
    // Highest point at the west, lowest at the east (the slope falls eastwards): the path runs round the U.
    expect(p.lengthM).toBeGreaterThan(700);
    expect(Math.abs(p.label[1] - terrain.heightAt(p.label[0], p.label[2]))).toBeLessThan(0.06);
  });

  test('a piste with a line and an area is labelled on its longest line, even when the area is longer', () => {
    const bake = bakePistes([
      way(111, { area: 'yes', name: 'Hang', 'piste:difficulty': 'easy' }, [[0, 0], [900, 0], [900, 200], [0, 200], [0, 0]]),
      way(112, { name: 'Hang', 'piste:difficulty': 'easy' }, [[100, 100], [400, 100]]),
    ], terrain);
    expect(bake.pistes).toHaveLength(1);
    const line = bake.segments.find((s) => s.osmId === 'w112')!;
    const xsLine = xs(line);
    expect(bake.pistes[0].label[0]).toBeCloseTo(xsLine[0] + 0.4 * (xsLine[xsLine.length - 1] - xsLine[0]), 0);
  });
});
