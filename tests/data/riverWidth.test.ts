// The painted width of a river line where it meets riverbank polygons (tools/bake/features/riverWidth.ts), on
// synthetic rivers flowing east along z = 0.
import { describe, expect, test } from 'vitest';
import { insideRing } from '../../tools/bake/features/common';
import type { XZ } from '../../tools/bake/lib/osm';
import { EASE_M, riverRibbons, taperedCapsule, type RiverPolygon, type RibbonPiece } from '../../tools/bake/features/riverWidth';

const OWN = 14;
const PIXEL = 5;   // level 2
/** A riverbank polygon x0..x1 wide from z = zn (north) to z = zs (south). */
const bank = (x0: number, x1: number, zn: number, zs: number): RiverPolygon =>
  ({ outer: [[{ x: x0, z: zn }, { x: x1, z: zn }, { x: x1, z: zs }, { x: x0, z: zs }, { x: x0, z: zn }]], inner: [] });
const line = (x0: number, x1: number): XZ[] => {
  const out: XZ[] = [];
  for (let x = x0; x <= x1; x += 50) out.push({ x, z: 0 });
  return out;
};
const widthAt = (p: RibbonPiece, x: number): number => {
  const i = p.centre.findIndex((c) => c.x >= x - 1e-6);
  return 2 * p.halfWidth[i];
};
const monotone = (v: number[], sign: 1 | -1) => v.every((w, i) => i === 0 || sign * (w - v[i - 1]) >= -1e-9);

describe('river width where a line leaves a riverbank polygon', () => {
  test('one polygon: the polygon\'s width at the exit, then monotone to the own width within EASE_M', () => {
    const polys = [bank(0, 1000, -20, 20)];   // 40 m wide
    const pieces = riverRibbons(line(500, 2500), polys, OWN);
    expect(pieces).toHaveLength(1);           // nothing painted inside the polygon
    const p = pieces[0];
    expect(p.centre[0].x).toBeCloseTo(1000, 6);
    expect(Math.abs(2 * p.halfWidth[0] - 40)).toBeLessThanOrEqual(PIXEL);
    const easing = p.halfWidth.filter((_, i) => p.centre[i].x <= 1000 + EASE_M);
    expect(monotone(easing, -1)).toBe(true);
    for (let i = 0; i < p.centre.length; i++) if (p.centre[i].x >= 1000 + EASE_M) expect(2 * p.halfWidth[i]).toBeCloseTo(OWN, 9);
    // Smooth: no step between neighbouring points (10 m apart) bigger than the steepest smoothstep slope allows.
    for (let i = 1; i < p.halfWidth.length; i++) expect(Math.abs(p.halfWidth[i] - p.halfWidth[i - 1]) * 2).toBeLessThanOrEqual(1.5 * (40 - OWN) * 10 / EASE_M + 1e-9);
  });

  test('an off-centre line: the ribbon\'s edges meet the polygon\'s edges at the exit, then the centre returns to the line', () => {
    const polys = [bank(0, 1000, -10, 30)];   // 40 m wide, the line 10 m north of its middle
    const p = riverRibbons(line(500, 2500), polys, OWN)[0];
    const north = p.centre[0].z - p.halfWidth[0], south = p.centre[0].z + p.halfWidth[0];
    expect(Math.abs(north - -10)).toBeLessThanOrEqual(PIXEL / 2);
    expect(Math.abs(south - 30)).toBeLessThanOrEqual(PIXEL / 2);
    expect(p.centre.at(-1)!.z).toBeCloseTo(0, 9);
  });

  test('two polygons less than 2 * EASE_M apart: the width runs from one polygon\'s to the other\'s', () => {
    const polys = [bank(0, 1000, -20, 20), bank(1500, 2500, -15, 15)];   // 40 m, then 30 m wide, 500 m apart
    const pieces = riverRibbons(line(500, 3000), polys, OWN);
    expect(pieces).toHaveLength(2);
    const p = pieces[0];
    expect(p.centre[0].x).toBeCloseTo(1000, 6);
    expect(p.centre.at(-1)!.x).toBeCloseTo(1500, 6);
    expect(Math.abs(2 * p.halfWidth[0] - 40)).toBeLessThanOrEqual(PIXEL);
    expect(Math.abs(2 * p.halfWidth.at(-1)! - 30)).toBeLessThanOrEqual(PIXEL);
    expect(monotone(p.halfWidth, -1)).toBe(true);
    expect(Math.min(...p.halfWidth) * 2).toBeGreaterThan(30 - PIXEL);   // never dips to the own width between them
    // After the second polygon: eases from its width to the own width.
    expect(Math.abs(widthAt(pieces[1], 2500) - 30)).toBeLessThanOrEqual(PIXEL);
    expect(widthAt(pieces[1], 2500 + EASE_M + 10)).toBeCloseTo(OWN, 9);
  });

  test('polygons far apart: each end eases on its own and the middle keeps the own width', () => {
    const polys = [bank(0, 1000, -20, 20), bank(2500, 3000, -20, 20)];
    const p = riverRibbons(line(500, 3000), polys, OWN)[0];
    expect(widthAt(p, 1750)).toBeCloseTo(OWN, 9);
    expect(Math.abs(widthAt(p, 2500) - 40)).toBeLessThanOrEqual(PIXEL);
  });

  test('a line that starts on the polygon\'s edge (a shared node) eases from the polygon\'s width too', () => {
    const polys = [bank(0, 1000, -20, 20)];
    const [p] = riverRibbons(line(1000, 2500), polys, OWN);
    expect(Math.abs(2 * p.halfWidth[0] - 40)).toBeLessThanOrEqual(PIXEL);
    const [q] = riverRibbons(line(1000, 2500).reverse(), polys, OWN);   // ends there instead
    expect(Math.abs(2 * q.halfWidth.at(-1)! - 40)).toBeLessThanOrEqual(PIXEL);
    // Off-centre, from the shared node: the ribbon's edges still meet the polygon's.
    const [r] = riverRibbons(line(1000, 2500).reverse(), [bank(0, 1000, -10, 30)], OWN);
    expect(Math.abs(r.centre.at(-1)!.z - r.halfWidth.at(-1)! - -10)).toBeLessThanOrEqual(PIXEL / 2);
    expect(Math.abs(r.centre.at(-1)!.z + r.halfWidth.at(-1)! - 30)).toBeLessThanOrEqual(PIXEL / 2);
  });

  test('a polygon narrower than the paint minimum: the ribbon starts at the minimum, never narrower', () => {
    const [p] = riverRibbons(line(500, 2500), [bank(0, 1000, -4, 4)], OWN, EASE_M, OWN);   // 8 m wide
    expect(Math.min(...p.halfWidth) * 2).toBeCloseTo(OWN, 9);
    // Still covers the polygon's cross-section where it leaves it.
    expect(p.centre[0].z - p.halfWidth[0]).toBeLessThanOrEqual(-4);
    expect(p.centre[0].z + p.halfWidth[0]).toBeGreaterThanOrEqual(4);
  });

  test('tributaries: a line named unlike the polygon\'s river starts at its own width; same name or no name eases', () => {
    const polys: RiverPolygon[] = [{ ...bank(0, 1000, -20, 20), rivers: ['Loisach'] }];
    const exitWidth = (name?: string) => 2 * riverRibbons(line(1000, 2500), polys, OWN, EASE_M, 0, name)[0].halfWidth[0];
    expect(Math.abs(exitWidth('Loisach') - 40)).toBeLessThanOrEqual(PIXEL);   // the polygon's own river: eases
    expect(Math.abs(exitWidth() - 40)).toBeLessThanOrEqual(PIXEL);            // unnamed line: eases
    const side = riverRibbons(line(1000, 2500), polys, OWN, EASE_M, 0, 'Lahnenwiesgraben')[0];
    expect(side.halfWidth.every((h) => h === OWN / 2)).toBe(true);           // tributary: its own width throughout
    expect(side.centre.every((c) => Math.abs(c.z) < 1e-9)).toBe(true);
    expect(side.atPolygon).toEqual([true, false]);
    expect(side.eased).toEqual([false, false]);
    // A polygon with no named centreline inside: every line eases.
    const unnamed = riverRibbons(line(1000, 2500), [bank(0, 1000, -20, 20)], OWN, EASE_M, 0, 'Lahnenwiesgraben')[0];
    expect(Math.abs(2 * unnamed.halfWidth[0] - 40)).toBeLessThanOrEqual(PIXEL);
  });

  test('a stub shorter than EASE_M with a free end eases over its own length: no wide blob at the end', () => {
    const [p] = riverRibbons(line(1000, 1100), [bank(0, 1000, -30, 30)], OWN);   // 100 m stub from a 60 m polygon
    expect(Math.abs(2 * p.halfWidth[0] - 60)).toBeLessThanOrEqual(PIXEL);
    expect(2 * p.halfWidth.at(-1)!).toBeCloseTo(OWN, 9);
    expect(monotone(p.halfWidth, -1)).toBe(true);
  });

  test('a line away from any polygon keeps its own width', () => {
    const [p] = riverRibbons(line(0, 1000), [bank(5000, 6000, -20, 20)], 20);
    expect(p.halfWidth.every((h) => h === 10)).toBe(true);
  });
});

test('a tapered capsule holds both discs and the band between them, and no more', () => {
  const ring = taperedCapsule({ x: 0, z: 0 }, 20, { x: 100, z: 0 }, 7);
  const inside = (x: number, z: number) => insideRing({ x, z }, ring);
  expect(ring[0]).toEqual(ring.at(-1));
  expect(inside(-19.5, 0)).toBe(true);
  expect(inside(106.5, 0)).toBe(true);
  expect(inside(50, 13)).toBe(true);     // the band is about 13.5 m half wide midway
  expect(inside(50, 15)).toBe(false);
  expect(inside(-21, 0)).toBe(false);
  expect(inside(108, 0)).toBe(false);
  // One disc inside the other: just the larger disc.
  const disc = taperedCapsule({ x: 0, z: 0 }, 20, { x: 5, z: 0 }, 7);
  expect(Math.max(...disc.map((p) => Math.hypot(p.x, p.z)))).toBeCloseTo(20, 6);
});
