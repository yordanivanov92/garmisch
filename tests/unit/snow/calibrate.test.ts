import { expect, test } from 'vitest';
import { applyCorrection, correctionAt, correctionFor, type Correction } from '../../../src/snow/calibrate';
import { SECTORS, flatPoint, type SnowGrid } from '../../../src/snow/grid';
import { advance, newState, type SnowState } from '../../../src/snow/model';
import { STATIONS, type Reading } from '../../../src/snow/observations';
import { P } from '../../../src/snow/params';
import { steepCapM, type Cell } from '../../../src/snow/point';
import { recordedSeason } from '../../../tools/snow/validate';

const HOUR = 3_600_000;
const T = Date.parse('2026-12-01T06:00:00Z');
const DEG = Math.PI / 180;

const reading = (station: string, depthCm: number, ageH = 0): Reading =>
  ({ station, elev: STATIONS[station].elev, at: T - ageH * HOUR, depthCm });
/** The model's point per station: SWE (mm) and depth (m). */
const model = (points: Record<string, [number, number]>) => (station: string): Cell | null => {
  const p = points[station];
  return p ? { swe: p[0], rho: p[0] > 0 ? p[0] / p[1] : P.rhoEmpty, albedo: 0.7 } : null;
};

/** A row of cells with the given heights; open, flat, no piste unless set. */
function row(elevs: number[]): SnowGrid {
  const n = elevs.length;
  const f = () => new Float32Array(n);
  const g: SnowGrid = { w: n, h: 1, cell: 40, originE: 0, originN: 0, elev: Float32Array.from(elevs), nx: f(), ny: f().fill(1), nz: f(),
    slope: f(), forest: f(), piste: f(), snowmaking: f(), skyView: f().fill(1), horizon: new Float32Array(n * SECTORS) };
  return g;
}

function stateWith(g: SnowGrid, swe: number, rho: number, sweP = 0, rhoP: number = P.rhoEmpty): SnowState {
  const s = newState(g, T);
  s.swe.fill(swe); s.rho.fill(rho); s.albedo.fill(0.7);
  s.sweP.fill(sweP); s.rhoP.fill(rhoP); s.albedoP.fill(0.7);
  return s;
}

function expectSane(s: SnowState): void {
  for (const key of ['swe', 'rho', 'albedo', 'sweP', 'rhoP', 'albedoP'] as const) {
    for (const v of s[key]) {
      expect(Number.isFinite(v), key).toBe(true);
      expect(v, key).toBeGreaterThanOrEqual(0);
    }
  }
  for (let i = 0; i < s.swe.length; i++) {
    if (s.swe[i] === 0) expect(s.rho[i]).toBe(P.rhoEmpty);
    if (s.sweP[i] === 0) expect(s.rhoP[i]).toBe(P.rhoEmpty);
  }
}

test('factor and addition by altitude', () => {
  // Model 100 mm at 719 m and 1800 m (depth 0.40 m each); readings 20 cm and 60 cm.
  const c = correctionFor([reading('01550', 20, 1), reading('Z917_', 60, 2)],
    model({ '01550': [100, 0.4], Z917_: [100, 0.4] }), T) as Correction;
  expect(c.at).toBe(T);
  expect(c.points.map((p) => [p.station, p.elev, p.addMm])).toEqual([['01550', 719, 0], ['Z917_', 1800, 0]]);
  expect(c.points[0].factor).toBeCloseTo(0.5, 12);
  expect(c.points[1].factor).toBeCloseTo(1.5, 12);
  expect(correctionAt(c, 719).factor).toBeCloseTo(0.5, 12);
  expect(correctionAt(c, 1800).factor).toBeCloseTo(1.5, 12);
  expect(correctionAt(c, 1259.5).factor).toBeCloseTo(1.0, 12);
  // Beyond the stations the correction fades to none over P.correctFadeM (the plan holds it: see correctionAt).
  expect(P.correctFadeM).toBe(500);
  expect(correctionAt(c, 500).factor).toBeCloseTo(1 - 0.5 * (1 - 219 / 500), 6);
  expect(correctionAt(c, 2050).factor).toBeCloseTo(1.25, 6);
  expect(correctionAt(c, 2300)).toEqual({ factor: 1, addMm: 0 });
  expect(correctionAt(c, 3000)).toEqual({ factor: 1, addMm: 0 });
  // Continuous in height: no step anywhere.
  for (let e = 0; e < 3500; e += 1) {
    const a = correctionAt(c, e);
    const b = correctionAt(c, e + 1);
    expect(Math.abs(b.factor - a.factor)).toBeLessThan(0.005);
  }
  // The factor is clamped at P.correctFactorMax.
  const big = correctionFor([reading('01550', 300)], model({ '01550': [100, 0.4] }), T) as Correction;
  expect(big.points[0].factor).toBe(P.correctFactorMax);
});

test('zero and missing readings', () => {
  // Reading 0 with model 80 mm: factor 0 at that height, the snow there becomes 0, no NaN.
  const zero = correctionFor([reading('01550', 0)], model({ '01550': [80, 0.3] }), T) as Correction;
  expect(zero.points).toEqual([{ elev: 719, factor: 0, addMm: 0, station: '01550' }]);
  const g = flatPoint(719);
  const s = stateWith(g, 80, 80 / 0.3);
  applyCorrection(g, s, zero);
  expect(s.swe[0]).toBe(0);
  expectSane(s);

  // Model 0 with reading 30 cm: 75 mm added.
  const add = correctionFor([reading('Z917_', 30)], model({ Z917_: [0, 0] }), T) as Correction;
  expect(add.points[0]).toMatchObject({ factor: 1, addMm: 75 });
  // Both (almost) 0: nothing to correct.
  expect(correctionFor([reading('01550', 0)], model({ '01550': [0, 0] }), T)).toBeNull();
  expect(correctionFor([reading('01550', 4)], model({ '01550': [10, 0.05] }), T)).toBeNull();
  // ... but that station still keeps another station's addition from reaching its own height.
  const both = correctionFor([reading('01550', 0), reading('Z917_', 30)], model({ '01550': [0, 0], Z917_: [0, 0] }), T) as Correction;
  expect(correctionAt(both, 719)).toEqual({ factor: 1, addMm: 0 });
  expect(correctionAt(both, 600)).toEqual({ factor: 1, addMm: 0 });
  expect(correctionAt(both, 1259.5).addMm).toBeCloseTo(37.5, 9);
  expect(correctionAt(both, 1800).addMm).toBeCloseTo(75, 9);

  // Too old (daily > 30 h, hourly > 3 h), in the future, no model point, or no readings at all: no correction.
  expect(correctionFor([reading('01550', 30, 5 * 24)], model({ '01550': [100, 0.4] }), T)).toBeNull();
  expect(correctionFor([reading('01550', 30, 31)], model({ '01550': [100, 0.4] }), T)).toBeNull();
  expect(correctionFor([reading('01550', 30, 29)], model({ '01550': [100, 0.4] }), T)).not.toBeNull();
  expect(correctionFor([reading('Z914_', 30, 4)], model({ Z914_: [100, 0.4] }), T)).toBeNull();
  expect(correctionFor([reading('Z914_', 30, 2)], model({ Z914_: [100, 0.4] }), T)).not.toBeNull();
  expect(correctionFor([reading('01550', 30, -1)], model({ '01550': [100, 0.4] }), T)).toBeNull();
  expect(correctionFor([reading('01550', 30)], model({}), T)).toBeNull();
  expect(correctionFor([reading('02759', 30)], model({ '02759': [100, 0.4] }), T)).toBeNull();   // a check station
  expect(correctionFor([reading('01734', 30)], model({ '01734': [100, 0.4] }), T)).toBeNull();   // Eibsee: check only
  expect(correctionFor([], model({ '01550': [100, 0.4] }), T)).toBeNull();
  // Only the newest reading of a station counts, even when it says nothing is to be done.
  expect(correctionFor([reading('01550', 30, 10), reading('01550', 20, 1)], model({ '01550': [100, 0.4] }), T)?.points[0].factor)
    .toBeCloseTo(0.5, 12);
  expect(correctionFor([reading('01550', 30, 10), reading('01550', 40, 1)], model({ '01550': [100, 0.4] }), T)).toBeNull();
});

test('two stations at one height give one point, the newer', () => {
  const c = correctionFor([reading('01550', 20, 6), reading('10963', 30, 1)],
    model({ '01550': [100, 0.4], '10963': [100, 0.4] }), T) as Correction;
  expect(c.points).toEqual([{ elev: 719, factor: expect.closeTo(0.75, 12), addMm: 0, station: '10963' }]);
});

test('correction is applied once and station points follow', () => {
  // 4 December 06 UTC: the hourly stations (Garmisch, Osterfelderkopf, Zugspitzplatt) and Garmisch's daily reading of
  // the day before are fresh; Grainau-Eibsee, a check station, takes no part.
  const season = recordedSeason();
  const at = Date.parse('2026-12-04T06:00:00Z');
  const ids = ['01550', '01734', '10963', 'Z917_', 'Z914_'];
  const points = new Map(ids.map((id) => {
    const g = flatPoint(STATIONS[id].elev);
    const s = newState(g, season.start);
    advance(g, season.forcing, s, at);
    return [id, { g, s }];
  }));
  const cellOf = (id: string): Cell | null => {
    const p = points.get(id);
    return p ? { swe: p.s.swe[0], rho: p.s.rho[0], albedo: p.s.albedo[0] } : null;
  };
  const c = correctionFor(season.readings, cellOf, at) as Correction;
  expect(c.points.map((p) => p.station)).toEqual(['10963', 'Z917_', 'Z914_']);
  for (const p of points.values()) applyCorrection(p.g, p.s, c);
  for (const [id, by] of [['10963', '10963'], ['01550', '10963'], ['Z917_', 'Z917_'], ['Z914_', 'Z914_']]) {
    const measured = season.readings.find((r) => r.station === by && r.at === at)?.depthCm as number;
    const s = points.get(id)?.s as SnowState;
    expect(Math.abs((s.swe[0] / s.rho[0]) * 100 - measured), id).toBeLessThanOrEqual(1);
  }

  // Thin model snow: added up to the reading, or scaled down to it where the thin snow is deeper (fresh, light).
  for (const [swe, depth, measured] of [[10, 0.04, 12], [15, 0.3, 8], [0, 0, 6]]) {
    const g = flatPoint(719);
    const s = stateWith(g, swe, swe > 0 ? swe / depth : P.rhoEmpty);
    applyCorrection(g, s, correctionFor([reading('01550', measured)], model({ '01550': [swe, depth] }), T) as Correction);
    expect((s.swe[0] / s.rho[0]) * 100).toBeCloseTo(measured, 6);
    expectSane(s);
  }
});

test('the corrected map stays sane', () => {
  // Heights from 600 m to 3000 m; open, forest, steep and piste cells at every height, all with the same snow.
  const elevs: number[] = [];
  for (let e = 600; e <= 3000; e += 5) elevs.push(e, e, e, e);
  const g = row(elevs);
  for (let i = 0; i < elevs.length; i += 4) {
    g.forest[i + 1] = 1;
    g.slope[i + 2] = 65 * DEG;
    g.piste[i + 3] = 1;
  }
  const corrections: Correction[] = [
    correctionFor([reading('01550', 5), reading('Z917_', 60)], model({ '01550': [40, 0.2], Z917_: [100, 0.4] }), T) as Correction,
    correctionFor([reading('01550', 0), reading('Z917_', 30)], model({ '01550': [60, 0.2], Z917_: [0, 0] }), T) as Correction,
    correctionFor([reading('Z917_', 40), reading('Z914_', 20, 1)], model({ Z917_: [5, 0.02], Z914_: [300, 1] }), T) as Correction,
  ];
  for (const c of corrections) {
    const s = stateWith(g, 60, 250, 120, 450);
    // The steep cells start at their cap, as the model leaves them.
    for (let i = 2; i < elevs.length; i += 4) s.swe[i] = steepCapM(65 * DEG) * 250;
    applyCorrection(g, s, c);
    expectSane(s);
    const depth = (i: number) => s.swe[i] / s.rho[i];
    const lo = c.points[0].elev - P.correctFadeM;
    const hi = c.points[c.points.length - 1].elev + P.correctFadeM;
    for (let i = 0; i < elevs.length; i += 4) {
      // Far from every station, nothing changes.
      if (elevs[i] <= lo || elevs[i] >= hi) {
        expect(s.swe[i]).toBeCloseTo(60, 4);
        expect(s.sweP[i + 3]).toBeCloseTo(120, 4);
      }
      // The forest gets no more than the open, steep ground keeps its cap, the piste keeps its lead.
      expect(s.swe[i + 1]).toBeLessThanOrEqual(s.swe[i] + 1e-3);
      expect(depth(i + 2)).toBeLessThanOrEqual(steepCapM(65 * DEG) * (1 + 1e-6));
      expect(s.sweP[i + 3]).toBeGreaterThanOrEqual(s.swe[i + 3] - 1e-3);
      expect(s.sweP[i + 3] / s.rhoP[i + 3]).toBeGreaterThanOrEqual(depth(i + 3) * 0.999);
      // No step in height: 5 m higher, the depth changes by little.
      if (i + 4 < elevs.length) {
        expect(Math.abs(depth(i + 4) - depth(i))).toBeLessThan(0.01);
        expect(Math.abs(s.sweP[i + 7] / s.rhoP[i + 7] - s.sweP[i + 3] / s.rhoP[i + 3])).toBeLessThan(0.01);
      }
    }
  }
  // A state of another size is refused.
  expect(() => applyCorrection(g, newState(flatPoint(700), T), corrections[0])).toThrow(RangeError);
});
