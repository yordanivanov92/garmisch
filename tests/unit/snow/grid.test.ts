import { expect, test } from 'vitest';
import { levelSpacing, type MapFeatures } from '../../../src/data/formats';
import { DataError, fetchMaskTile, loadCore, loadFeatures, loadLandcover } from '../../../src/data/load';
import {
  SECTORS, SNOW_CELL, buildSnowGrid, cellAt, flatPoint, packSnowGrid, pisteShares, unpackSnowGrid, type SnowGrid,
} from '../../../src/snow/grid';
import { FIXTURE } from '../../fixtures/makeFixtures';
import { FIXTURE_BASE, readFileFetcher } from '../../fixtures/serve';
import { synthetic } from './synthetic';

const DEG = Math.PI / 180;

// ---------------------------------------------------------------------------------------------- the fixture map

const core = await loadCore(FIXTURE_BASE, readFileFetcher);
const features = await loadFeatures(FIXTURE_BASE, readFileFetcher);
const landcover = await loadLandcover(core.meta, FIXTURE_BASE, readFileFetcher);
const masks = new Map<string, Uint8Array>();
for (const [level, tx, tz, , , hasMask] of core.terrain.tiles) {
  if (level === 2 && hasMask) masks.set(`${tx}_${tz}`, await fetchMaskTile(2, tx, tz, FIXTURE_BASE, readFileFetcher));
}
const level2Mask = (tx: number, tz: number) => masks.get(`${tx}_${tz}`) ?? null;
const shares = pisteShares(core.meta, features, level2Mask);
const fixtureGrid = buildSnowGrid({ meta: core.meta, logic: core.logic, landcover, ...shares });

/** The fixture's features with one piste's snowmaking flag turned on. */
function withSnowmaking(pisteId: string): MapFeatures {
  return { ...features, pistes: features.pistes.map((p) => (p.id === pisteId ? { ...p, snowmaking: true } : p)) };
}

/** World x, z of snow cell i's centre. */
function centreOf(g: SnowGrid, i: number): [number, number] {
  const c = i % g.w;
  const r = Math.floor(i / g.w);
  return [(c + 0.5) * g.cell - (g.w * g.cell) / 2, (r + 0.5) * g.cell - (g.h * g.cell) / 2];
}

// ---------------------------------------------------------------------------------------------- tests

test('grid sizes and heights', () => {
  const g = fixtureGrid;
  expect([g.w, g.h, g.cell]).toEqual([FIXTURE.W / SNOW_CELL, FIXTURE.H / SNOW_CELL, SNOW_CELL * FIXTURE.mPerPx]);
  expect([g.w, g.h]).toEqual([128, 128]);
  expect([g.originE, g.originN]).toEqual([FIXTURE.originE, FIXTURE.originN]);
  for (const key of ['elev', 'nx', 'ny', 'nz', 'slope', 'forest', 'piste', 'snowmaking', 'skyView'] as const) {
    expect(g[key].length, key).toBe(g.w * g.h);
  }
  expect(g.horizon.length).toBe(g.w * g.h * SECTORS);

  let worst = 0;
  for (let r = 0; r < g.h; r++) {
    for (let c = 0; c < g.w; c++) {
      let sum = 0;
      for (let b = 0; b < SNOW_CELL; b++) {
        for (let a = 0; a < SNOW_CELL; a++) sum += core.logic[(r * SNOW_CELL + b) * FIXTURE.W + c * SNOW_CELL + a] / 10;
      }
      worst = Math.max(worst, Math.abs(g.elev[r * g.w + c] - sum / SNOW_CELL ** 2));
    }
  }
  expect(worst).toBeLessThanOrEqual(0.06);

  // The lake (flat at 1050 m within 220 m of (−1500, 1500)): every cell whose 3 × 3 neighbourhood lies on it is flat.
  let lakeCells = 0;
  for (let i = 0; i < g.w * g.h; i++) {
    const [x, z] = centreOf(g, i);
    if (Math.hypot(x + 1500, z - 1500) > 90) continue;
    lakeCells++;
    expect(g.elev[i]).toBeCloseTo(1050, 1);
    expect(g.slope[i]).toBeLessThan(0.5 * DEG);
  }
  expect(lakeCells).toBeGreaterThanOrEqual(12);

  // Forest is the mean land-cover share, 0..1; the fixture has some.
  expect(Math.min(...g.forest)).toBeGreaterThanOrEqual(0);
  expect(Math.max(...g.forest)).toBeLessThanOrEqual(1);
  expect(g.forest.some((f) => f > 0.5)).toBe(true);

  // A logic grid that does not divide into snow cells is refused.
  const odd = synthetic(SNOW_CELL * 4 + 2, SNOW_CELL * 4, () => 1000);
  expect(() => buildSnowGrid({ ...odd, pisteShare: new Float32Array(16), snowmakingShare: new Float32Array(16) }))
    .toThrow(DataError);
  const short = synthetic(16, 16, () => 1000);
  expect(() => buildSnowGrid({ ...short, pisteShare: new Float32Array(3) })).toThrow(DataError);
});

test('normals point up and downhill', () => {
  const g = fixtureGrid;
  for (let i = 0; i < g.w * g.h; i++) {
    expect(g.ny[i]).toBeGreaterThan(0);
    expect(Math.abs(Math.hypot(g.nx[i], g.ny[i], g.nz[i]) - 1)).toBeLessThan(1e-5);
    expect(Math.abs(Math.cos(g.slope[i]) - g.ny[i])).toBeLessThan(1e-6);
  }

  // A plane rising 30° to the north (north is −z): the normal leans south, edges and corners included.
  const tan30 = Math.tan(30 * DEG);
  const plane = buildSnowGrid(synthetic(64, 64, (_x, z) => 1500 - tan30 * z));
  for (let i = 0; i < plane.w * plane.h; i++) {
    expect(plane.nx[i]).toBeCloseTo(0, 3);
    expect(plane.ny[i]).toBeCloseTo(Math.cos(30 * DEG), 3);
    expect(plane.nz[i]).toBeCloseTo(Math.sin(30 * DEG), 3);
    expect(Math.abs(plane.slope[i] - 30 * DEG)).toBeLessThan(0.05 * DEG);
  }

  // Its sky view is that of a 30° plane, (1 + cos 30°)/2, from the horizons alone (cells with room uphill and aside).
  const wide = buildSnowGrid(synthetic(128, 128, (_x, z) => 1500 - tan30 * z));
  for (let r = 20; r <= 30; r++) {
    for (let c = 10; c <= 21; c++) {
      expect(Math.abs(wide.skyView[r * wide.w + c] - (1 + Math.cos(30 * DEG)) / 2)).toBeLessThanOrEqual(0.01);
    }
  }

  // A plane rising to the east leans west.
  const east = buildSnowGrid(synthetic(64, 64, (x) => 1500 + 0.2 * x));
  const mid = 8 * east.w + 8;
  expect(east.nx[mid]).toBeCloseTo(-0.2 / Math.hypot(0.2, 1), 3);
  expect(east.nz[mid]).toBeCloseTo(0, 3);
});

test('horizons on a synthetic wall', () => {
  // 4 km square map of 100 × 100 snow cells; rows from 45 on (z ≥ −200 m) are a 500 m high plateau.
  const g = buildSnowGrid(synthetic(400, 400, (_x, z) => (z >= -200 ? 1500 : 1000)));
  expect([g.w, g.h]).toEqual([100, 100]);
  const foot = 20 * g.w + 50;                    // 25 cells = 1000 m north of the wall
  const hz = (i: number, k: number) => g.horizon[i * SECTORS + k];
  expect(Math.abs(hz(foot, 8) - Math.atan(498 / 1000))).toBeLessThan(1.5 * DEG);   // south
  expect(hz(foot, 0)).toBe(0);                                                       // north
  expect(hz(foot, 4)).toBe(0);                                                       // east
  expect(hz(foot, 12)).toBe(0);                                                      // west
  expect(hz(foot, 7)).toBeGreaterThan(15 * DEG);                                     // south-south-east sees the wall further off
  expect(hz(foot, 7)).toBeLessThan(hz(foot, 8));
  for (let k = 0; k < SECTORS; k++) expect(hz(foot, k)).toBeGreaterThanOrEqual(0);

  let sum = 0;
  for (let k = 0; k < SECTORS; k++) sum += Math.cos(hz(foot, k)) ** 2;
  expect(g.slope[foot]).toBeLessThan(0.01 * DEG);
  expect(g.skyView[foot]).toBeCloseTo(sum / SECTORS, 6);
  expect(g.skyView[foot]).toBeLessThan(0.96);                                         // ≈ 0.952 with this wall

  // On the plateau, far from its edge, nothing rises above the cell: open sky.
  const top = 80 * g.w + 50;
  for (let k = 0; k < SECTORS; k++) expect(hz(top, k)).toBe(0);
  expect(g.skyView[top]).toBeCloseTo(1, 6);
  // The wall is 1000 m off; a cell 2000 m off sees it lower.
  const far = 0 * g.w + 50;
  expect(hz(far, 8)).toBeLessThan(hz(foot, 8));
  expect(g.skyView[far]).toBeGreaterThan(g.skyView[foot]);
});

test('piste shares come from the masks', () => {
  const g = fixtureGrid;
  // Pixels are 5 m, a snow cell is SNOW_CELL logic cells: the shares are whole 64ths.
  expect(levelSpacing(2)).toBe(5);
  for (let i = 0; i < g.w * g.h; i++) {
    expect(g.piste[i]).toBeGreaterThanOrEqual(0);
    expect(g.piste[i]).toBeLessThanOrEqual(1);
    expect(Number.isInteger(g.piste[i] * 64)).toBe(true);
  }

  // Fixture Red Area: the rectangle x ∈ [1050, 1350], z ∈ [125, 275]. Every cell wholly inside is piste.
  const inside: number[] = [];
  for (let i = 0; i < g.w * g.h; i++) {
    const [x, z] = centreOf(g, i);
    const h = g.cell / 2;
    if (x - h >= 1050 && x + h <= 1350 && z - h >= 125 && z + h <= 275) inside.push(i);
  }
  expect(inside.length).toBe(12);
  for (const i of inside) expect(g.piste[i]).toBe(1);
  // Cells across its edges get the painted share, not the fringe the paint id reaches beyond the edge:
  // cell x ∈ [1240, 1280], z ∈ [120, 160] is painted from z = 125 (35 of 40 m, 7 of 8 pixel rows);
  // cell x ∈ [1320, 1360], z ∈ [160, 200] up to x = 1350 (30 of 40 m, 6 of 8 pixel columns); their corner cell 6 × 7.
  expect(g.piste[cellAt(g, 1260, 140)]).toBe(7 / 8);
  expect(g.piste[cellAt(g, 1340, 180)]).toBe(6 / 8);
  expect(g.piste[cellAt(g, 1340, 140)]).toBe(42 / 64);
  expect(g.piste[cellAt(g, 1260, 100)]).toBe(0);

  // Off the pistes: open ground, the lake (paint, but not piste) and the Fixture Loipe (nordic does not count).
  for (const [x, z] of [[-2400, 2400], [2400, -2400], [-1500, 1500], [-1200, -2000], [-700, -2000]]) {
    const i = cellAt(g, x, z);
    expect(i).toBeGreaterThanOrEqual(0);
    expect(g.piste[i], `${x}, ${z}`).toBe(0);
  }
  // ...though the lake and the loipe are painted.
  const paintAt = (x: number, z: number) => {
    const half = (FIXTURE.W * FIXTURE.mPerPx) / 2;
    const [gc, gr] = [Math.floor((x + half) / 5), Math.floor((z + half) / 5)];
    const mask = level2Mask(Math.floor(gc / 256), Math.floor(gr / 256))!;
    const k = (((gr % 256) + 1) * 258 + (gc % 256) + 1) * 4;
    return features.paint[mask[k] | (mask[k + 1] << 8)].kind;
  };
  expect(paintAt(-1500, 1500)).toBe('lake');
  expect(paintAt(-1200, -2000)).toBe('nordic');
  expect(paintAt(1300, 200)).toBe('piste');

  // No fixture piste has snowmaking.
  expect(features.pistes.every((p) => !p.snowmaking)).toBe(true);
  expect(g.snowmaking.every((s) => s === 0)).toBe(true);

  // With snowmaking on the Red Area: its cells away from the Fixture Blue (which crosses it at x ≈ 1110–1190) have it,
  // no cell off the Red Area has it, and it never exceeds the piste share.
  const sm = pisteShares(core.meta, withSnowmaking('piste:fixture-red-area'), level2Mask);
  for (const i of inside) {
    const [x] = centreOf(g, i);
    if (x - g.cell / 2 >= 1240) expect(sm.snowmakingShare[i]).toBe(1);
  }
  expect(sm.snowmakingShare[cellAt(g, 1260, 140)]).toBe(7 / 8);
  for (let i = 0; i < g.w * g.h; i++) {
    expect(sm.snowmakingShare[i]).toBeLessThanOrEqual(sm.pisteShare[i]);
    const [x, z] = centreOf(g, i);
    if (x < 1000 || x > 1400 || z < 75 || z > 325) expect(sm.snowmakingShare[i]).toBe(0);
  }
  expect(Array.from(sm.pisteShare)).toEqual(Array.from(shares.pisteShare));

  // A paint id the features do not hold is a DataError.
  const bad = new Uint8Array(258 * 258 * 4);
  bad[(1 * 258 + 1) * 4] = 255;
  bad[(1 * 258 + 1) * 4 + 1] = 255;
  expect(() => pisteShares(core.meta, features, () => bad)).toThrow(DataError);
  // A piste paint entry must name a segment of a known piste.
  const pisteEntry = features.paint.findIndex((e) => e.kind === 'piste');
  for (const ref of ['seg:999', 'w104', 'seg:-1', 'seg:1x', null]) {
    const paint = features.paint.map((e, id) => (id === pisteEntry ? { ...e, ref } : e));
    expect(() => pisteShares(core.meta, { ...features, paint }, level2Mask), String(ref)).toThrow(DataError);
  }
  const orphan = features.segments.map((sg, k) => (k === 0 ? { ...sg, pisteId: 'piste:nowhere' } : sg));
  expect(() => pisteShares(core.meta, { ...features, segments: orphan }, level2Mask)).toThrow(DataError);
});

test('pack and unpack', () => {
  const g = fixtureGrid;
  const bytes = packSnowGrid(g);
  expect(String.fromCharCode(...bytes.subarray(0, 4))).toBe('GSNW');
  const u = unpackSnowGrid(bytes);
  expect([u.w, u.h, u.cell, u.originE, u.originN]).toEqual([g.w, g.h, g.cell, g.originE, g.originN]);
  const maxDiff = (a: Float32Array, b: Float32Array) => a.reduce((m, v, i) => Math.max(m, Math.abs(v - b[i])), 0);
  expect(maxDiff(u.elev, g.elev)).toBeLessThanOrEqual(0.05 + 1e-4);
  expect(maxDiff(u.nx, g.nx)).toBeLessThanOrEqual(0.01);
  expect(maxDiff(u.ny, g.ny)).toBeLessThanOrEqual(0.01);
  expect(maxDiff(u.nz, g.nz)).toBeLessThanOrEqual(0.01);
  expect(maxDiff(u.slope, g.slope)).toBeLessThanOrEqual(0.01);
  expect(maxDiff(u.horizon, g.horizon)).toBeLessThanOrEqual(0.25 * DEG + 1e-6);
  expect(maxDiff(u.forest, g.forest)).toBeLessThanOrEqual(0.5 / 255 + 1e-6);
  expect(maxDiff(u.piste, g.piste)).toBeLessThanOrEqual(0.5 / 255 + 1e-6);
  expect(maxDiff(u.snowmaking, g.snowmaking)).toBeLessThanOrEqual(0.5 / 255 + 1e-6);
  expect(maxDiff(u.skyView, g.skyView)).toBeLessThanOrEqual(0.01);
  // A second round trip stays within the same bounds (normals are renormalised on unpack, so bytes may move by one).
  const u2 = unpackSnowGrid(packSnowGrid(u));
  expect(maxDiff(u2.elev, g.elev)).toBeLessThanOrEqual(0.05 + 1e-4);
  expect(maxDiff(u2.ny, g.ny)).toBeLessThanOrEqual(0.01);
  expect(maxDiff(u2.horizon, g.horizon)).toBeLessThanOrEqual(0.25 * DEG + 1e-6);

  // A weather station's site round-trips too.
  const station = unpackSnowGrid(packSnowGrid(flatPoint(2956)));
  expect(station.elev[0]).toBeCloseTo(2956, 1);
  expect([station.nx[0], station.ny[0], station.nz[0], station.skyView[0]]).toEqual([0, 1, 0, 1]);

  // Pack refuses what unpack would refuse or what it cannot hold, naming the cell.
  const spoiled = (change: (s: SnowGrid) => void) => {
    const s = flatPoint(1000);
    change(s);
    return () => packSnowGrid(s);
  };
  for (const change of [
    (s: SnowGrid) => { s.elev[0] = Number.NaN; },
    (s: SnowGrid) => { s.elev[0] = -5; },
    (s: SnowGrid) => { s.nx[0] = Number.NaN; },
    (s: SnowGrid) => { s.ny[0] = -1; },
    (s: SnowGrid) => { s.nx[0] = 1; s.ny[0] = 0.001; },            // ny quantises to 0
    (s: SnowGrid) => { s.forest[0] = Number.NaN; },
    (s: SnowGrid) => { s.piste[0] = 1.5; },
    (s: SnowGrid) => { s.snowmaking[0] = -0.1; },
    (s: SnowGrid) => { s.horizon[3] = 100 * DEG; },
    (s: SnowGrid) => { s.horizon[3] = -1 * DEG; },
    (s: SnowGrid) => { s.horizon[3] = Number.NaN; },
  ]) {
    expect(spoiled(change)).toThrow(RangeError);
    expect(spoiled(change)).toThrow(/cell 0/);
  }

  const wrongMagic = bytes.slice();
  wrongMagic[0] = 'X'.charCodeAt(0);
  const wrongVersion = bytes.slice();
  wrongVersion[4] = 2;
  for (const broken of [bytes.subarray(0, bytes.length - 1), bytes.subarray(0, 10), wrongMagic, wrongVersion,
    new Uint8Array([...bytes, 0])]) {
    expect(() => unpackSnowGrid(broken)).toThrow(DataError);
  }
});

test('cells by position and a flat point', () => {
  const g = fixtureGrid;
  const half = (g.w * g.cell) / 2;
  expect(cellAt(g, -half, -half)).toBe(0);
  expect(cellAt(g, half - 0.01, half - 0.01)).toBe(g.w * g.h - 1);
  expect(cellAt(g, half, 0)).toBe(-1);
  expect(cellAt(g, 0, -half - 0.01)).toBe(-1);
  expect(cellAt(g, 0, 0)).toBe((g.h / 2) * g.w + g.w / 2);

  const p = flatPoint(719);
  expect([p.w, p.h]).toEqual([1, 1]);
  expect(p.elev[0]).toBe(719);
  expect([p.nx[0], p.ny[0], p.nz[0], p.slope[0], p.forest[0], p.piste[0], p.snowmaking[0], p.skyView[0]])
    .toEqual([0, 1, 0, 0, 0, 0, 0, 1]);
  expect(p.horizon.length).toBe(SECTORS);
  expect(p.horizon.every((v) => v === 0)).toBe(true);
  expect(cellAt(p, 0, 0)).toBe(0);
  expect(p.cell).toBe(SNOW_CELL * 10);
  expect(flatPoint(719, 25).cell).toBe(25);
});
