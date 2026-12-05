import { expect, test } from 'vitest';
import { DataError } from '../../../src/data/load';
import { applyCorrection, correctionAt, correctionFor, exposureShare, newSnowRhoFrom, replayHorizonH, type Correction }
  from '../../../src/snow/calibrate';
import { SnowEngine } from '../../../src/snow/engine';
import { SECTORS, buildSnowGrid, flatPoint, type SnowGrid } from '../../../src/snow/grid';
import { advance, newState, type SnowState } from '../../../src/snow/model';
import { STATIONS, type Reading } from '../../../src/snow/observations';
import { P } from '../../../src/snow/params';
import { newSnowDensity, steepCapM, type Cell } from '../../../src/snow/point';
import type { Forcing } from '../../../src/snow/weather';
import { recordedSeason } from '../../../tools/snow/validate';
import { synthetic } from './synthetic';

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
  const c = correctionFor([reading('01550', 20), reading('Z917_', 60, 0.5)],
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
  expect(correctionAt(c, 2300)).toMatchObject({ factor: 1, addMm: 0, newMm: 0 });
  expect(correctionAt(c, 3000)).toMatchObject({ factor: 1, addMm: 0, newMm: 0 });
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
  expect(zero.points).toEqual([{ elev: 719, factor: 0, addMm: 0, newMm: 0, newRho: P.freshShowRho, stationMm: 0, station: '01550' }]);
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
  expect(correctionFor([reading('01550', 4)], model({ '01550': [10, 0.04] }), T)).toBeNull();
  // Any reading above the model is added in full: 3 cm over bare model ground is 3 cm of white ground, 2 cm over 1 cm
  // adds 1 cm.
  for (const [cm, swe, depth] of [[1, 0, 0], [2, 3, 0.01], [3, 0, 0], [4, 0, 0]]) {
    const add = correctionFor([reading('01550', cm)], model({ '01550': [swe, depth] }), T) as Correction;
    expect(add.points[0].addMm, `${cm} cm`).toBeCloseTo((cm / 100 - depth) * P.correctAddRho, 9);
    const g = flatPoint(719);
    const st = stateWith(g, swe, swe > 0 ? swe / depth : P.rhoEmpty);
    applyCorrection(g, st, add);
    expect((st.swe[0] / st.rho[0]) * 100, `${cm} cm`).toBeCloseTo(cm, 4);
  }
  // ... but that station still keeps another station's addition from reaching its own height.
  const both = correctionFor([reading('01550', 0), reading('Z917_', 30)], model({ '01550': [0, 0], Z917_: [0, 0] }), T) as Correction;
  expect(correctionAt(both, 719)).toMatchObject({ factor: 1, addMm: 0, newMm: 0 });
  expect(correctionAt(both, 600)).toMatchObject({ factor: 1, addMm: 0, newMm: 0 });
  expect(correctionAt(both, 1259.5).addMm).toBeCloseTo(37.5, 9);
  expect(correctionAt(both, 1800).addMm).toBeCloseTo(75, 9);

  // Only a reading of the hour ending at the correction's time counts: an older one was applied at its own time.
  for (const id of ['01550', 'Z914_']) {
    expect(correctionFor([reading(id, 30, 1)], model({ [id]: [100, 0.4] }), T), id).toBeNull();
    expect(correctionFor([reading(id, 30, 0.99)], model({ [id]: [100, 0.4] }), T), id).not.toBeNull();
    expect(correctionFor([reading(id, 30, 5 * 24)], model({ [id]: [100, 0.4] }), T), id).toBeNull();
  }
  // In the future, no model point, a check station, no readings at all: no correction.
  expect(correctionFor([reading('01550', 30, -1)], model({ '01550': [100, 0.4] }), T)).toBeNull();
  expect(correctionFor([reading('01550', 30)], model({}), T)).toBeNull();
  expect(correctionFor([reading('02759', 30)], model({ '02759': [100, 0.4] }), T)).toBeNull();   // a check station
  expect(correctionFor([reading('01734', 30)], model({ '01734': [100, 0.4] }), T)).toBeNull();   // Eibsee: check only
  expect(correctionFor([], model({ '01550': [100, 0.4] }), T)).toBeNull();
  // A reading that is not a depth is skipped (and nothing throws later).
  for (const bad of [-3, NaN, Infinity]) {
    expect(correctionFor([reading('01550', bad)], model({ '01550': [50, 0.2] }), T), String(bad)).toBeNull();
    const c = correctionFor([reading('01550', bad), reading('Z917_', 60)], model({ '01550': [50, 0.2], Z917_: [100, 0.4] }), T) as Correction;
    expect(c.points.map((p) => p.station)).toEqual(['Z917_']);
  }
  // Only the newest reading of a station in that hour counts, even when it says nothing is to be done.
  expect(correctionFor([reading('01550', 30, 0.5), reading('01550', 20, 0.25)], model({ '01550': [100, 0.4] }), T)?.points[0].factor)
    .toBeCloseTo(0.5, 12);
  expect(correctionFor([reading('01550', 30, 0.5), reading('01550', 40, 0.25)], model({ '01550': [100, 0.4] }), T)).toBeNull();
  // How far back the engine may go to apply a late reading.
  expect([replayHorizonH('01550'), replayHorizonH('10963'), replayHorizonH('Z914_')]).toEqual([P.correctMaxAgeDailyH, P.correctMaxAgeHourlyH, P.correctMaxAgeHourlyH]);
  expect([P.correctMaxAgeDailyH, P.correctMaxAgeHourlyH]).toEqual([78, 3]);   // daily: 78 h since Task 5, fix round 1
  expect([replayHorizonH('01734'), replayHorizonH('02759'), replayHorizonH('nowhere')]).toEqual([null, null, null]);
});

test('a reading is applied once: an earlier one does not erase snow that fell since', () => {
  // Garmisch read 5 cm at 06 UTC (applied then); 10 cm of model snow fell since; the hourly Garmisch station has had no
  // reading since 08 UTC; Osterfelderkopf reports at 12 UTC (50 cm against 40 in the model). The 12 UTC correction is
  // Osterfelderkopf's alone.
  const at = T + 6 * HOUR;
  const readings = [
    { station: '01550', elev: 719, at: T, depthCm: 5 },
    { station: '10963', elev: 719, at: T + 2 * HOUR, depthCm: 5 },
    { station: 'Z917_', elev: 1800, at, depthCm: 50 },
  ];
  const cells: Record<string, Cell> = {
    '01550': { swe: 22, rho: 147, albedo: 0.85 }, '10963': { swe: 22, rho: 147, albedo: 0.85 }, Z917_: { swe: 100, rho: 250, albedo: 0.8 },
  };
  const c = correctionFor(readings, (id) => cells[id] ?? null, at);
  expect(c?.points.map((p) => p.station)).toEqual(['Z917_']);
  expect(correctionAt(c as Correction, 719)).toMatchObject({ factor: 1, addMm: 0, newMm: 0 });
  expect(correctionFor(readings, (id) => cells[id] ?? null, at + HOUR)).toBeNull();

  // One station alone: its change fades to none 500 m below and above it, continuously.
  const one = correctionFor([reading('Z917_', 60)], model({ Z917_: [100, 0.4] }), T) as Correction;
  expect(one.points).toHaveLength(1);
  expect(correctionAt(one, 1800).factor).toBeCloseTo(1.5, 12);
  expect(correctionAt(one, 1550).factor).toBeCloseTo(1.25, 12);
  expect(correctionAt(one, 2050).factor).toBeCloseTo(1.25, 12);
  expect(correctionAt(one, 1300)).toMatchObject({ factor: 1, addMm: 0, newMm: 0 });
  expect(correctionAt(one, 2300)).toMatchObject({ factor: 1, addMm: 0, newMm: 0 });
  for (let e = 1000; e < 2600; e += 0.5) {
    expect(Math.abs(correctionAt(one, e + 0.5).factor - correctionAt(one, e).factor)).toBeLessThanOrEqual(0.5 / 500 * 0.5 + 1e-12);
  }
  const oneAdd = correctionFor([reading('Z917_', 30)], model({ Z917_: [0, 0] }), T) as Correction;
  for (let e = 1000; e < 2600; e += 0.5) {
    expect(Math.abs(correctionAt(oneAdd, e + 0.5).addMm - correctionAt(oneAdd, e).addMm)).toBeLessThanOrEqual(75 / 500 * 0.5 + 1e-9);
  }
});

test('shallow snow is corrected by depth, without a step in the reading', () => {
  // Fixed model states at Garmisch (SWE mm, depth m): none, thin and light, thin and dense, at the factor threshold, deep.
  // In the hand-over from millimetres to the factor (P.correctFactorMinSwe to P.correctFactorFullSwe) too.
  const states: [number, number][] = [[0, 0], [3, 0.03], [10, 0.03], [19, 0.25], [19.99, 0.1], [20, 0.1], [30, 0.1], [60, 0.3], [5, 0.02]];
  const step = 0.01;                                                      // cm of reading
  for (const [swe, depth] of states) {
    let prev: { factor: number; addMm: number; depth: number } | null = null;
    for (let k = 0; k <= 3000; k++) {
      const m = k * step;
      const c = correctionFor([reading('01550', m)], model({ '01550': [swe, depth] }), T);
      const ch = c ? correctionAt(c, 719) : { factor: 1, addMm: 0 };
      const g = flatPoint(719);
      const s = stateWith(g, swe, swe > 0 ? swe / depth : P.rhoEmpty);
      if (c) applyCorrection(g, s, c);
      const now = { ...ch, depth: s.swe[0] > 0 ? (s.swe[0] / s.rho[0]) * 100 : 0 };
      if (prev) {
        const what = `${swe} mm, ${depth} m, reading ${m.toFixed(2)} cm`;
        // The steepest the correction may move: the factor by β / d per cm (d ≥ 10 cm where β > 0), a removal by
        // s / d ≤ 3.4 mm and an addition by 2.5 mm per cm, the station's depth as the reading.
        expect(Math.abs(now.factor - prev.factor), what).toBeLessThanOrEqual(step * 0.1 + 1e-9);
        expect(Math.abs(now.addMm - prev.addMm), what).toBeLessThanOrEqual(step * 3.4 + 1e-9);
        expect(Math.abs(now.depth - prev.depth), what).toBeLessThanOrEqual(step * 1.001 + 1e-6);
      }
      prev = now;
      // The station ends at the reading (the factor's cap is not reached in this sweep).
      expect(now.depth, `${swe} mm, ${depth} m, reading ${m} cm`).toBeCloseTo(m, 4);
    }
  }
  // A reading of 0 removes the model's snow at the station, deep or thin, light or dense.
  for (const [swe, depth] of [[19, 0.25], [3, 0.03], [80, 0.3], [0.5, 0.01]]) {
    const g = flatPoint(719);
    const s = stateWith(g, swe, swe / depth);
    applyCorrection(g, s, correctionFor([reading('01550', 0)], model({ '01550': [swe, depth] }), T) as Correction);
    expect(s.swe[0], `${swe} mm`).toBe(0);
    expectSane(s);
  }
  // Thin snow is removed by its amount, not by a factor of 0 that would spread to the deep snow above.
  const c = correctionFor([reading('01550', 0), reading('Z917_', 40)], model({ '01550': [3, 0.03], Z917_: [100, 0.4] }), T) as Correction;
  expect(c.points[0]).toEqual({ elev: 719, factor: 1, addMm: -3, newMm: 0, newRho: P.freshShowRho, stationMm: 0, station: '01550' });
  expect(correctionAt(c, 1259.5)).toMatchObject({ factor: 1, addMm: 0, newMm: 0 });
});

test('a removal stays near its station', () => {
  // Garmisch reads 0 against 19.99 mm lying 25 cm deep; Osterfelderkopf agrees with the model. Thin real snow at 1260 m
  // and 1500 m (a snow line above the valley) is kept; the valley's is removed.
  const c = correctionFor([reading('01550', 0), reading('Z917_', 40)], model({ '01550': [19.99, 0.25], Z917_: [100, 0.4] }), T) as Correction;
  expect(c.points.map((p) => [p.station, p.factor])).toEqual([['01550', 1], ['Z917_', 1]]);
  expect(c.points[0].addMm).toBeCloseTo(-19.99, 9);
  const g = row([719, 900, 1260, 1500]);
  const s = stateWith(g, 10, 100);
  s.swe[0] = 19.99; s.rho[0] = 19.99 / 0.25;
  applyCorrection(g, s, c);
  expect(s.swe[0]).toBe(0);
  expect(correctionAt(c, 900).addMm).toBeCloseTo(-19.99 * (1 - (181 / 500) ** 2 * (3 - 2 * 181 / 500)), 9);
  expect(s.swe[1]).toBeCloseTo(Math.max(0, 10 + correctionAt(c, 900).addMm), 4);
  expect([s.swe[2], s.swe[3]]).toEqual([10, 10]);
  // C¹-smooth to none at P.correctFadeM from the station, on both sides; continuous everywhere.
  const near = (e: number) => correctionAt(c, e).addMm;
  expect(near(719 + P.correctFadeM)).toBe(0);
  expect(near(719 - P.correctFadeM)).toBe(0);
  expect(Math.abs(near(719 + P.correctFadeM - 1))).toBeLessThan(19.99 * 1e-4);
  expect(Math.abs(near(719 - P.correctFadeM + 1))).toBeLessThan(19.99 * 1e-4);
  for (let e = 0; e < 2500; e += 0.5) expect(Math.abs(near(e + 0.5) - near(e)), `${e} m`).toBeLessThan(0.05);
  // Towards a point closer than P.correctFadeM it falls linearly to none at that point, as before.
  const close: Correction = { at: T, points: [{ elev: 719, factor: 1, addMm: -10, newMm: 0, newRho: 100, stationMm: 0, station: 'a' },
    { elev: 1008, factor: 1, addMm: 0, newMm: 0, newRho: 100, stationMm: 0, station: 'b' }] };
  expect(correctionAt(close, 863.5).addMm).toBeCloseTo(-5, 9);
  expect(correctionAt(close, 1008).addMm).toBe(0);
  expect(correctionAt(close, 1100).addMm).toBe(0);
  expect(correctionAt(close, 619).addMm).toBeCloseTo(-10 * (1 - 0.2 * 0.2 * (3 - 0.4)), 9);
  // Additions keep their interpolation across the whole gap.
  const add = correctionFor([reading('01550', 0), reading('Z917_', 30)], model({ '01550': [3, 0.03], Z917_: [0, 0] }), T) as Correction;
  expect(correctionAt(add, 1259.5).addMm).toBeCloseTo(37.5, 9);
  expect(correctionAt(add, 800).addMm).toBeCloseTo(75 * 81 / 1081 - 3 * (1 - (81 / 500) ** 2 * (3 - 2 * 81 / 500)), 9);
});

test('the hand-over from millimetres to the factor is continuous in the model\'s snow', () => {
  // Model SWE at Garmisch 0…60 mm (at 150 kg/m³) against fixed readings; the field at the station's height and 300 m
  // above (40 mm of its own) moves by little for each 0.01 mm, with Osterfelderkopf agreeing with the model or absent.
  const g = row([719, 1019]);
  for (const cm of [0, 5, 20]) {
    for (const withTop of [false, true]) {
      let prev: number[] | null = null;
      for (let k = 0; k <= 6000; k++) {
        const swe = k * 0.01;
        const readings = withTop ? [reading('01550', cm), reading('Z917_', 40)] : [reading('01550', cm)];
        const c = correctionFor(readings, model({ '01550': [swe, swe / 150], Z917_: [100, 0.4] }), T);
        const s = stateWith(g, 40, 200);
        s.swe[0] = swe; s.rho[0] = swe > 0 ? 150 : P.rhoEmpty;
        if (c) applyCorrection(g, s, c);
        const now = [s.swe[0], s.swe[1]];
        if (prev) {
          for (const j of [0, 1]) {
            expect(Math.abs(now[j] - prev[j]), `${cm} cm, ${swe.toFixed(2)} mm, cell ${j}`).toBeLessThan(0.05);
          }
        }
        prev = now;
        // The station ends at the reading.
        expect(s.swe[0] > 0 ? (s.swe[0] / s.rho[0]) * 100 : 0, `${cm} cm, ${swe} mm`).toBeCloseTo(cm, 4);
      }
    }
  }
  expect([P.correctFactorMinSwe, P.correctFactorFullSwe]).toEqual([20, 40]);
});

test('two stations at one height give one point, the newer', () => {
  const c = correctionFor([reading('01550', 20, 0.5), reading('10963', 30, 0.25)],
    model({ '01550': [100, 0.4], '10963': [100, 0.4] }), T) as Correction;
  expect(c.points).toEqual([{ elev: 719, factor: expect.closeTo(0.75, 12), addMm: 0, newMm: 0,
    newRho: P.freshShowRho, stationMm: expect.closeTo(75, 12), station: '10963' }]);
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
  for (const [swe, depth, measured] of [[10, 0.04, 12], [15, 0.3, 8], [0, 0, 10], [3, 0.03, 0]]) {
    const g = flatPoint(719);
    const s = stateWith(g, swe, swe > 0 ? swe / depth : P.rhoEmpty);
    applyCorrection(g, s, correctionFor([reading('01550', measured)], model({ '01550': [swe, depth] }), T) as Correction);
    expect(s.swe[0] > 0 ? (s.swe[0] / s.rho[0]) * 100 : 0).toBeCloseTo(measured, 6);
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
    correctionFor([reading('Z917_', 40), reading('Z914_', 20, 0.5)], model({ Z917_: [5, 0.02], Z914_: [300, 1] }), T) as Correction,
    correctionFor([reading('01550', 0), reading('Z917_', 40)], model({ '01550': [12, 0.1], Z917_: [100, 0.4] }), T) as Correction,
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
      // The forest gets the forest's share of the change, steep ground keeps its cap, the piste keeps its lead. An
      // addition (none measured as new here) lifts a layer no higher than the stations' water content.
      const { factor, addMm, stationMm } = correctionAt(c, elevs[i]);
      const scaled = 60 * factor;
      const pisteScaled = 120 + scaled - 60;
      const addN = addMm > 0 ? Math.min(addMm, Math.max(0, stationMm - scaled)) : addMm;
      const addP = addMm > 0 ? Math.min(addMm, Math.max(0, stationMm - pisteScaled)) : addMm;
      const open = Math.max(0, scaled + addN);
      const forest = Math.max(0, scaled + addN * (1 - P.forestSnowHeld));
      expect(s.swe[i]).toBeCloseTo(open, 3);
      expect(s.swe[i + 1]).toBeCloseTo(forest, 3);
      if (addMm > 0) expect(s.swe[i] - s.swe[i + 1]).toBeCloseTo(P.forestSnowHeld * addN, 3);
      expect(s.sweP[i + 3]).toBeCloseTo(Math.max(0, pisteScaled + addP), 3);
      expect(depth(i + 2)).toBeLessThanOrEqual(steepCapM(65 * DEG) * (1 + 1e-6));
      expect(s.sweP[i + 3]).toBeGreaterThanOrEqual(s.swe[i + 3]);                      // pistes: by water content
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

test('a correction that is not well formed is refused; a cell without a height is left alone', () => {
  const g = row([700, 1000, 1500]);
  const pt = (elev: number, factor = 0.5, addMm = 0, newMm = 0, stationMm = 100, newRho = 100) =>
    ({ elev, factor, addMm, newMm, newRho, stationMm, station: `${elev}` });
  const bad: Correction[] = [
    { at: T, points: [pt(1800), pt(719)] },                              // not sorted by height
    { at: T, points: [pt(719), pt(719)] },                               // two at one height
    { at: T, points: [pt(719), pt(719.5)] },                             // within a metre
    { at: T, points: [pt(719, -0.1)] },                                  // a negative factor
    { at: T, points: [pt(719, NaN)] },
    { at: T, points: [pt(NaN)] },
    { at: T, points: [pt(719, 1, Infinity)] },
    { at: T, points: [pt(719, 1, 5, -1)] },                              // negative new snow
    { at: T, points: [pt(719, 1, 5, NaN)] },
    { at: T, points: [pt(719, 1, 5, 0, -1)] },                           // a negative water content
    { at: T, points: [pt(719, 1, 5, 0, NaN)] },
    { at: T, points: [pt(719, 1, 5, 1, 100, 0)] },                       // new snow without density
    { at: T, points: [pt(719, 1, 5, 1, 100, NaN)] },
  ];
  for (const c of bad) {
    const s = stateWith(g, 60, 250);
    expect(() => applyCorrection(g, s, c), JSON.stringify(c.points)).toThrow(DataError);
    expect(Array.from(s.swe)).toEqual([60, 60, 60]);
  }
  g.elev[1] = NaN;
  const s = stateWith(g, 60, 250, 120, 450);
  applyCorrection(g, s, { at: T, points: [pt(719, 0.5)] });
  expect(s.swe[0]).toBeCloseTo(30 * (1 + 19 / 500), 3);
  expect([s.swe[1], s.rho[1], s.sweP[1], s.rhoP[1]]).toEqual([60, 250, 120, 450]);
  expect(correctionAt({ at: T, points: [pt(719, 0.5)] }, NaN)).toEqual({ factor: 1, addMm: 0, newMm: 0, newRho: P.freshShowRho, stationMm: 0 });
});

test('machine-made and groomed piste snow is not scaled by a station', () => {
  // Spring: Garmisch reads 0 against 30 mm in the model; Osterfelderkopf agrees with the model. A 200 mm groomed base
  // (40 cm) loses what the natural snow beside it loses, no more.
  const c = correctionFor([reading('10963', 0), reading('Z917_', 100)],
    model({ '10963': [30, 0.1], Z917_: [400, 1] }), T) as Correction;
  // 30 mm is halfway through the hand-over: half by a factor of 0, half removed in millimetres.
  expect(c.points.map((p) => [p.station, p.factor, p.addMm])).toEqual([['10963', 0.5, -15], ['Z917_', 1, 0]]);
  for (const elev of [719, 750, 900, 1000, 1200]) {
    const g = row([elev]);
    g.piste[0] = 1;
    const s = stateWith(g, 30, 300, 200, 500);
    applyCorrection(g, s, c);
    const lost = 30 - s.swe[0];
    expect(s.sweP[0], `${elev} m`).toBeCloseTo(200 - lost, 3);
    expect(s.sweP[0], `${elev} m`).toBeGreaterThanOrEqual(170 - 1e-9);
    expect(s.rhoP[0]).toBe(500);
    expectSane(s);
  }
  // Natural snow added (none of it measured as new): the station is brought to 75 mm. A thin piste is lifted to it, a
  // 200 mm base already holds more and gets none; the natural snow beside both gets the 75 mm.
  const add = correctionFor([reading('Z917_', 30)], model({ Z917_: [0, 0] }), T) as Correction;
  expect(add.points.map((p) => [p.addMm, p.newMm, p.stationMm])).toEqual([[75, 0, 75]]);
  const g = row([1800]);
  g.piste[0] = 1;
  const s = stateWith(g, 0, P.rhoEmpty, 200, 500);
  applyCorrection(g, s, add);
  expect(s.swe[0]).toBeCloseTo(75, 6);
  expect(s.sweP[0]).toBe(200);
  const sThin = stateWith(g, 0, P.rhoEmpty, 20, 500);
  applyCorrection(g, sThin, add);
  expect(sThin.swe[0]).toBeCloseTo(75, 6);
  expect(sThin.sweP[0]).toBeCloseTo(75, 6);
  // A factor above 1 gives the piste the natural snow's gain, not its own SWE × the factor.
  const up = correctionFor([reading('Z917_', 60)], model({ Z917_: [100, 0.4] }), T) as Correction;
  const s2 = stateWith(g, 100, 250, 200, 500);
  applyCorrection(g, s2, up);
  expect(s2.swe[0]).toBeCloseTo(150, 6);
  expect(s2.sweP[0]).toBeCloseTo(250, 6);
  // A loss never leaves the piste with less water than the natural snow beside it: a light piste in a forest cell, thin
  // snow removed (the forest's natural snow loses only its share).
  const thin = correctionFor([reading('01550', 0)], model({ '01550': [15, 0.15] }), T) as Correction;
  const gf = row([719]);
  gf.piste[0] = 1;
  gf.forest[0] = 1;
  const sf = stateWith(gf, 15, 100, 16, 100);
  applyCorrection(gf, sf, thin);
  expect(sf.swe[0]).toBeCloseTo(15 - 15 * (1 - P.forestSnowHeld), 6);
  expect(sf.sweP[0]).toBe(sf.swe[0]);
  expect(sf.rhoP[0]).toBe(100);                                                       // its own density
  // The same where a factor above 1 comes with a removal: the forest's natural snow ends with more than the piste's
  // absolute change would leave.
  const mixed: Correction = { at: T, points: [{ elev: 719, factor: 1.1, addMm: -12, newMm: 0, newRho: 100, stationMm: 98, station: '01550' }] };
  const sm = stateWith(gf, 100, 250, 100, 450);
  applyCorrection(gf, sm, mixed);
  expect(sm.swe[0]).toBeCloseTo(110 - 12 * (1 - P.forestSnowHeld), 4);
  expect(sm.sweP[0]).toBe(sm.swe[0]);
  expectSane(sf);
  // A removal takes from the piste no more than the natural snow beside it has: bare natural ground, nothing; 5 mm, 5 mm.
  const removal = correctionFor([reading('01550', 0)], model({ '01550': [19.99, 0.25] }), T) as Correction;
  const gr = row([719, 800, 800]);
  gr.piste.fill(1);
  const sr = stateWith(gr, 0, P.rhoEmpty, 200, 500);
  sr.swe[2] = 5; sr.rho[2] = 100;
  applyCorrection(gr, sr, removal);
  expect(correctionAt(removal, 800).addMm).toBeLessThan(-5);
  expect(Array.from(sr.sweP)).toEqual([200, 200, 195]);
  expect(sr.swe[2]).toBe(0);
});

// ---------------------------------------------------------------------------------------------- exposure

const DAY = 24 * HOUR;
/**
 * A ridge running east–west in the west half, 30° on both sides, its foot at 661 m; flat open ground at 719 m (the
 * height of Garmisch's station) in the east half, joined over x = 0…200 m. 40 × 40 snow cells. Three cells at one
 * height (719 m) as buildSnowGrid makes them: the flat ground, and one cell on each flank two cells above its foot, whose
 * 3 × 3 plane fit lies wholly on the flank.
 */
const TAN30 = Math.tan(30 * DEG);
const ridgeAt = (z: number) => 661 + TAN30 * Math.max(0, 400 - Math.abs(z));
const ridge = buildSnowGrid(synthetic(160, 160,
  (x, z) => (x <= 0 ? ridgeAt(z) : x >= 200 ? 719 : ridgeAt(z) + ((719 - ridgeAt(z)) * x) / 200)));
/** World centres of the three cells, and their indices. */
const AT_XZ = { flat: [580, 20], south: [-380, 300], north: [-380, -300] } as const;
const cellOf = ([x, z]: readonly [number, number]) => ((z + 780) / 40) * ridge.w + (x + 780) / 40;
const [FLAT, SOUTH, NORTH] = [cellOf(AT_XZ.flat), cellOf(AT_XZ.south), cellOf(AT_XZ.north)];
const SPRING = Date.parse('2027-04-12T06:00:00Z');
/** The station point at 06 UTC: bare, whatever the reading. */
const bare = model({ '01550': [0, 0] });
/** Garmisch's daily reading at `at`. */
const garmisch = (depthCm: number, at = SPRING): Reading => ({ ...reading('01550', depthCm), at });
/** The whole addition of `c` at cell i's height (the slope cells stand 0.3 m below the flat one). */
const added = (c: Correction, i: number) => correctionAt(c, ridge.elev[i]).addMm;

test('the ridge has the cells the exposure tests need', () => {
  for (const i of [FLAT, SOUTH, NORTH]) expect(ridge.elev[i]).toBeCloseTo(719, 0);
  for (const i of [SOUTH, NORTH]) expect(ridge.slope[i] / DEG).toBeCloseTo(30, 0);
  expect(ridge.slope[FLAT]).toBe(0);
  expect(ridge.nz[SOUTH]).toBeGreaterThan(0.45);                                     // facing south (+z)
  expect(ridge.nz[NORTH]).toBeLessThan(-0.45);
});

test('a positive correction leaves a bare sunny slope bare', () => {
  // All three bare; Garmisch reads 10 cm against a bare model point, as it did the day before: nothing new fell.
  const c = correctionFor([garmisch(10, SPRING - DAY), garmisch(10)], bare, SPRING) as Correction;
  expect(c.points[0].addMm).toBeCloseTo(0.1 * P.correctAddRho, 9);
  expect(c.points[0].newMm).toBe(0);
  const s = newState(ridge, SPRING);
  s.fresh[SOUTH] = 5;                                                       // the model's own new snow does not count
  applyCorrection(ridge, s, c);
  expect(s.swe[FLAT]).toBeCloseTo(added(c, FLAT), 3);
  expect(s.swe[NORTH]).toBeCloseTo(added(c, NORTH), 3);                     // shadier than flat: all of it
  expect(s.swe[SOUTH]).toBe(0);
  expectSane(s);
  // A piste on the sunny slope: bare, it stays bare. With groomed snow on bare natural ground only the piste gains, and
  // no more than lifts it to the station's water content: a 100 mm base gets nothing, a 10 mm one rises to it.
  const withPiste: SnowGrid = { ...ridge, piste: ridge.piste.slice() };
  withPiste.piste[SOUTH] = 1;
  const p = newState(withPiste, SPRING);
  applyCorrection(withPiste, p, c);
  expect([p.swe[SOUTH], p.sweP[SOUTH]]).toEqual([0, 0]);
  p.sweP[SOUTH] = 100;
  p.rhoP[SOUTH] = 500;
  applyCorrection(withPiste, p, c);
  expect(p.swe[SOUTH]).toBe(0);
  expect(p.sweP[SOUTH]).toBe(100);
  p.sweP[SOUTH] = 10;
  applyCorrection(withPiste, p, c);
  expect(p.swe[SOUTH]).toBe(0);
  expect(p.sweP[SOUTH]).toBeCloseTo(correctionAt(c, ridge.elev[SOUTH]).stationMm, 3);
});

test('a measured rise reaches a bare sunny slope; the rest goes by exposure', () => {
  // The station rose from 0 to 10 cm since yesterday's reading: all of the addition is measured new snow.
  const rose = correctionFor([garmisch(0, SPRING - DAY), garmisch(10)], bare, SPRING) as Correction;
  expect(rose.points[0].newMm).toBeCloseTo(rose.points[0].addMm, 9);
  const s = newState(ridge, SPRING);
  applyCorrection(ridge, s, rose);
  expect(s.swe[SOUTH]).toBeGreaterThan(0);
  expect(s.swe[SOUTH]).toBeCloseTo(added(rose, SOUTH), 3);
  // A rise of 4 cm of the 10 the model lacks: 4 cm is new snow (of P.freshShowRho without a forcing) and reaches the
  // sunny slope; the other 6 cm (of P.correctAddRho) do not.
  const part = correctionFor([garmisch(6, SPRING - DAY), garmisch(10)], bare, SPRING) as Correction;
  expect(part.points[0].newMm).toBeCloseTo(0.04 * P.freshShowRho, 9);
  expect(part.points[0].addMm).toBeCloseTo(0.04 * P.freshShowRho + 0.06 * P.correctAddRho, 9);
  const t = newState(ridge, SPRING);
  applyCorrection(ridge, t, part);
  expect(t.swe[SOUTH]).toBeCloseTo(correctionAt(part, ridge.elev[SOUTH]).newMm, 3);
  expect(t.swe[FLAT]).toBeCloseTo(added(part, FLAT), 3);
  expect(t.swe[FLAT] / t.rho[FLAT]).toBeCloseTo(0.1, 3);                     // the flat cell reaches the reading
  // A previous reading older than P.correctRiseGapDailyH does not count: no rise, nothing on the sunny slope.
  const old = correctionFor([garmisch(0, SPRING - (P.correctRiseGapDailyH + 1) * HOUR), garmisch(10)], bare, SPRING) as Correction;
  expect(old.points[0].newMm).toBe(0);
  const u = newState(ridge, SPRING);
  applyCorrection(ridge, u, old);
  expect(u.swe[SOUTH]).toBe(0);
  // A sunny slope that still has snow is lifted to the station's water content, whatever its exposure; a removal
  // takes from it as from any other.
  const v = newState(ridge, SPRING);
  v.swe[SOUTH] = 10;
  v.rho[SOUTH] = 300;
  applyCorrection(ridge, v, old);
  expect(v.swe[SOUTH]).toBeCloseTo(correctionAt(old, ridge.elev[SOUTH]).stationMm, 3);
  const off = correctionFor([garmisch(0)], model({ '01550': [10, 0.04] }), SPRING) as Correction;
  const w = newState(ridge, SPRING);
  w.swe.fill(10);
  w.rho.fill(250);
  applyCorrection(ridge, w, off);
  expect(w.swe[SOUTH]).toBeLessThan(10);
  expect(w.swe[SOUTH]).toBeCloseTo(w.swe[NORTH], 3);
});

/** Synthetic forcing of n hours from t0, flat in height; `hour` gives each hour's values over dry, clear, rh 0.6. */
function forcingOf(t0: number, n: number, hour: (ms: number) => { t: number; precip?: number; cloud?: number; rh?: number }): Forcing {
  const f = (): Float32Array => new Float32Array(n);
  const out: Forcing = { t0, n, tV: f(), tS: f(), rhV: f(), rhS: f(), precipV: f(), cloudV: f(), cloudS: f(),
    solarS: f().fill(NaN), windS: f().fill(3), filled: new Uint8Array(n), observedUntil: t0 + n * HOUR };
  for (let k = 0; k < n; k++) {
    const h = hour(t0 + k * HOUR);
    out.tV[k] = out.tS[k] = h.t;
    out.rhV[k] = out.rhS[k] = h.rh ?? 0.6;
    out.precipV[k] = h.precip ?? 0;
    out.cloudV[k] = out.cloudS[k] = h.cloud ?? 0;
  }
  return out;
}

test('a measured snowfall the model missed whitens the sunny slope too', () => {
  // December: the model rained through the night (+3 °C), the station measured 12 cm of new snow by the morning.
  const t0 = Date.parse('2026-12-09T00:00:00Z');
  const at = t0 + 6 * HOUR;
  const s = newState(ridge, t0);
  const forcing = forcingOf(t0, 6, () => ({ t: 3, precip: 2, cloud: 1, rh: 0.95 }));
  advance(ridge, forcing, s, at);
  expect(s.swe[SOUTH]).toBe(0);
  expect(s.fresh[SOUTH]).toBe(0);
  const c = correctionFor([garmisch(0, at - DAY), garmisch(12, at)], bare, at, newSnowRhoFrom(forcing, at)) as Correction;
  applyCorrection(ridge, s, c);
  for (const i of [FLAT, SOUTH, NORTH]) expect(s.swe[i]).toBeCloseTo(added(c, i), 3);
  // All of it new snow, at the model's snowfall density (the forcing's +3 °C held to P.snowAllTw, as snow fell): about
  // 12 mm of water, not 12 cm at P.correctAddRho's 30 mm.
  expect(c.points[0].newRho).toBeCloseTo(newSnowDensity(P.snowAllTw), 9);
  expect(s.swe[FLAT]).toBeCloseTo(0.12 * newSnowDensity(P.snowAllTw), 3);
  expect(Math.abs(s.swe[FLAT] - 12)).toBeLessThanOrEqual(0.3 * 12);
  expect(s.swe[FLAT] / s.rho[FLAT]).toBeCloseTo(0.12, 3);
  // Colder air gives lighter snow, by the model's own rule.
  expect(newSnowRhoFrom(forcingOf(t0, 6, () => ({ t: -8 })), at)('01550')).toBeCloseTo(newSnowDensity(-8), 9);
  expect(newSnowRhoFrom(forcing, t0 + 20 * HOUR)('01550')).toBe(P.freshShowRho);    // no forcing for that hour
});

test('an hourly station counts the snow that built up while it was quiet as new', () => {
  // December night, the model rains through (+3 °C) while Garmisch's hourly gauge rises 1 cm an hour. Its deadband
  // keeps it quiet at 1 and 2 cm and it corrects from about 3 cm on, each time measuring the rise from its lowest
  // reading of the last P.correctRiseGapHourlyH: all new snow, so the sunny slope (exposure share 0 in December)
  // whitens like the flat ground.
  const t0 = Date.parse('2026-12-09T00:00:00Z');
  const n = 12;
  const forcing = forcingOf(t0, n, (ms) => (ms < t0 + 8 * HOUR ? { t: 3, precip: 1.5, cloud: 1, rh: 0.95 } : { t: -2, cloud: 1 }));
  const readings: Reading[] = [];
  for (let h = 0; h <= 8; h++) readings.push({ ...reading('10963', h), at: t0 + h * HOUR });     // 0 cm at midnight
  const engine = new SnowEngine(ridge, t0);
  let corrections = 0;
  for (let t = t0 + HOUR; t <= t0 + 9 * HOUR; t += HOUR) {
    if (engine.update(forcing, readings.filter((r) => r.at <= t), t).correctedAt === t) corrections++;
  }
  expect(corrections).toBeGreaterThanOrEqual(2);
  const f = engine.fieldsNow();
  expect(f.sweMm[FLAT]).toBeGreaterThan(3);
  expect(f.sweMm[SOUTH]).toBeGreaterThanOrEqual(0.8 * f.sweMm[FLAT]);
  // The reverse: a falling hourly series measures no new snow, a rise from the window's lowest reading does.
  const hourly = (cms: number[]) => cms.map((cm, k) => ({ ...reading('10963', cm), at: T - (cms.length - 1 - k) * HOUR }));
  const falling = correctionFor(hourly([8, 7, 6]), model({ '10963': [0, 0] }), T) as Correction;
  expect(falling.points[0].addMm).toBeGreaterThan(0);
  expect(falling.points[0].newMm).toBe(0);
  const rising = correctionFor(hourly([0, 1, 2, 3]), model({ '10963': [0, 0] }), T) as Correction;
  expect(rising.points[0].newMm).toBeCloseTo(rising.points[0].addMm, 9);
  const older = correctionFor(hourly([0, 1, 2, 3, 4]), model({ '10963': [0, 0] }), T) as Correction;
  expect(older.points[0].newMm).toBeCloseTo(0.03 * P.freshShowRho, 9);              // the 0 is 4 h old: from 1 cm
});

test('no daily white flash in a melt-out', () => {
  // Five clear spring days, +8 °C by day and a light frost at night; each morning at 06 UTC Garmisch reads 8 cm while
  // the model point is bare. The last thin snow melts on the morning of the first day, before the next reading.
  const t0 = Date.parse('2027-04-11T07:00:00Z');
  const day2 = Date.parse('2027-04-12T00:00:00Z');
  const n = (day2 - t0) / HOUR + 4 * 24;
  const forcing = forcingOf(t0, n, (ms) => {
    const h = new Date(ms).getUTCHours();
    return { t: h >= 7 && h < 17 ? 8 : -1 };
  });
  const s = newState(ridge, t0);
  s.swe.fill(3);
  s.rho.fill(350);
  s.albedo.fill(0.6);
  const readings: Reading[] = [garmisch(8, t0 - HOUR)];
  const south: { at: number; swe: number }[] = [];
  let corrections = 0;
  let flatMost = 0;
  for (let k = 0; k < n; k++) {
    advance(ridge, forcing, s, t0 + (k + 1) * HOUR);
    if (new Date(s.hour).getUTCHours() === 6) {
      readings.push(garmisch(8, s.hour));
      applyCorrection(ridge, s, correctionFor(readings, bare, s.hour) as Correction);
      corrections++;
    }
    south.push({ at: s.hour, swe: s.swe[SOUTH] });
    flatMost = Math.max(flatMost, s.swe[FLAT]);
  }
  expectSane(s);
  expect(corrections).toBe(4);
  expect(south.find((x) => x.swe === 0)?.at).toBeLessThan(day2);                     // melted out on the first day
  expect(flatMost).toBeGreaterThan(10);                                               // the corrections were applied
  const days2to5 = south.filter((x) => x.at >= day2 && x.at < day2 + 4 * DAY);
  expect(days2to5.length).toBe(4 * 24);
  for (const x of days2to5) expect(x.swe, new Date(x.at).toISOString()).toBe(0);
});

test('after a spring snowfall the sunny slope melts out once and stays out', () => {
  // The engine on the ridge, with Garmisch's daily 06 UTC readings: 12 cm of new snow on 9 April, then six clear days
  // (+6 °C by day, −1 °C at night) while the station's snow falls by a centimetre a day and the model's flat point
  // melts out faster. Fed on time, and fed as DWD publishes them, a day late (re-runs): the same snow.
  const t0 = Date.parse('2027-04-08T00:00:00Z');
  const snowFrom = t0 + DAY;
  const clearFrom = snowFrom + 6 * HOUR;
  const n = 8 * DAY / HOUR + 12;
  const forcing = forcingOf(t0, n, (ms) => {
    if (ms < snowFrom) return { t: -3, cloud: 1 };
    if (ms < clearFrom) return { t: -2, precip: 2, cloud: 1, rh: 0.95 };
    const h = new Date(ms).getUTCHours();
    return { t: h >= 7 && h < 17 ? 6 : -1 };
  });
  const readings = [0, 12, 11, 10, 9, 8, 7, 6].map((cm, d) => garmisch(cm, t0 + d * DAY + 6 * HOUR));
  const onTime = new SnowEngine(ridge, t0);
  const late = new SnowEngine(ridge, t0);
  const south: { at: number; m: number }[] = [];
  let bareMornings = 0;
  for (let t = t0 + HOUR; t <= t0 + n * HOUR; t += HOUR) {
    const reading = readings.find((r) => r.at === t);
    if (reading) {
      // The flat point before this morning's correction: bare while the station still has snow.
      const before = onTime.update(forcing, readings.filter((r) => r.at < t), t);
      if (before.stations[0].modelCm === 0 && reading.depthCm > 0) bareMornings++;
    }
    onTime.update(forcing, readings.filter((r) => r.at <= t), t);
    late.update(forcing, readings.filter((r) => r.at <= t - DAY - HOUR), t);
    south.push({ at: t, m: onTime.depthAt(AT_XZ.south[0], AT_XZ.south[1], false) });
  }
  expect(bareMornings).toBeGreaterThanOrEqual(2);
  const snowy = south.findIndex((x) => x.m > 0.05);
  expect(snowy).toBeGreaterThanOrEqual(0);                                            // the snowfall reached it
  const out = south.findIndex((x, k) => k > snowy && x.m === 0);
  expect(out).toBeGreaterThan(snowy);
  for (const x of south.slice(out)) expect(x.m, new Date(x.at).toISOString()).toBe(0);
  // Re-runs split the corrections as on time: the same fields at the end.
  const [a, b] = [onTime.fieldsNow(), late.fieldsNow()];
  expect(a.at).toBe(b.at);
  for (const key of ['depthMm', 'pisteDepthMm', 'sweMm', 'pisteSweMm', 'freshMm'] as const) expect(b[key], key).toEqual(a[key]);
});

test('a shady slope does not grow in a melt-out', () => {
  // The spring scenario above. Each morning's correction finds the station holding snow the model lost; the 30° north
  // slope, shadier than the station's meadow, must not be topped up beyond what the station holds. Only 9 April's
  // reading measures new snow (0 to 12 cm). The model melts the north slope too, so a morning may repair it, but only up
  // to the station's own water content: never above the flat open cell beside it (the station's meadow, corrected),
  // never deeper than the reading, less each morning while the readings fall, and at the end no more than it started
  // with plus the measured snowfall.
  const t0 = Date.parse('2027-04-08T00:00:00Z');
  const snowFrom = t0 + DAY;
  const clearFrom = snowFrom + 6 * HOUR;
  const n = 8 * DAY / HOUR + 12;
  const forcing = forcingOf(t0, n, (ms) => {
    if (ms < snowFrom) return { t: -3, cloud: 1 };
    if (ms < clearFrom) return { t: -2, precip: 2, cloud: 1, rh: 0.95 };
    const h = new Date(ms).getUTCHours();
    return { t: h >= 7 && h < 17 ? 6 : -1 };
  });
  const readings = [0, 12, 11, 10, 9, 8, 7, 6].map((cm, d) => garmisch(cm, t0 + d * DAY + 6 * HOUR));
  const engine = new SnowEngine(ridge, t0);
  const mornings: { at: number; north: number; flat: number; northDepth: number; readingCm: number }[] = [];
  let first = NaN;
  let last = NaN;
  for (let t = t0 + HOUR; t <= t0 + n * HOUR; t += HOUR) {
    const status = engine.update(forcing, readings.filter((r) => r.at <= t), t);
    const f = engine.fieldsNow();
    if (t === t0 + HOUR) first = f.sweMm[NORTH];
    last = f.sweMm[NORTH];
    const reading = readings.find((r) => r.at === t);
    if (reading && status.correctedAt === t) {
      mornings.push({ at: t, north: f.sweMm[NORTH], flat: f.sweMm[FLAT], northDepth: f.depthMm[NORTH], readingCm: reading.depthCm });
    }
  }
  expect(mornings.length).toBeGreaterThanOrEqual(6);                                // the mornings were corrected
  for (const m of mornings) {
    const at = new Date(m.at).toISOString();
    expect(m.north, at).toBeLessThanOrEqual(m.flat + 1);                             // + 1: whole millimetres
    expect(m.northDepth, at).toBeLessThanOrEqual(10 * m.readingCm + 1);
  }
  const falling = mornings.filter((m) => m.at > readings[1].at);
  for (let k = 1; k < falling.length; k++) expect(falling[k].north).toBeLessThanOrEqual(falling[k - 1].north);
  const snowfall = mornings.find((m) => m.at === readings[1].at);
  expect(snowfall).toBeDefined();
  expect(last).toBeLessThanOrEqual(first + (snowfall as { flat: number }).flat + 1);
});

test('the cap only takes away from a correction', () => {
  // The ridge with pistes, forest and snow of several amounts, under Garmisch's corrections: none, part or all of the
  // addition measured as new snow, a bare or a snowy station point. Against the same corrections with no cap (the
  // stations' water content out of reach), no layer of any cell ends with more water, some end with less, and an
  // addition lifts no layer above the station's water content but by measured new snow.
  const g: SnowGrid = { ...ridge, piste: ridge.piste.slice(), forest: ridge.forest.slice() };
  for (let i = 0; i < g.elev.length; i++) {
    if (i % 3 === 0) g.piste[i] = 1;
    if (i % 7 === 0) g.forest[i] = i % 2 ? 1 : 0.5;
  }
  const fill = (): SnowState => {
    const st = newState(g, SPRING);
    for (let i = 0; i < g.elev.length; i++) {
      st.swe[i] = [0, 5, 20, 60, 200][i % 5];
      st.rho[i] = st.swe[i] > 0 ? 300 : P.rhoEmpty;
      st.sweP[i] = g.piste[i] > 0 ? Math.max(st.swe[i], [0, 10, 100, 300][(i >> 3) % 4]) : 0;
      st.rhoP[i] = st.sweP[i] > 0 ? 450 : P.rhoEmpty;
    }
    return st;
  };
  const cases: Correction[] = [
    correctionFor([garmisch(10, SPRING - DAY), garmisch(10)], bare, SPRING) as Correction,
    correctionFor([garmisch(6, SPRING - DAY), garmisch(10)], bare, SPRING) as Correction,
    correctionFor([garmisch(0, SPRING - DAY), garmisch(10)], bare, SPRING) as Correction,
    correctionFor([garmisch(20, SPRING - DAY), garmisch(20)], model({ '01550': [10, 0.1] }), SPRING) as Correction,
    correctionFor([garmisch(30, SPRING - DAY), garmisch(30)], model({ '01550': [30, 0.2] }), SPRING) as Correction,
  ];
  let bound = 0;
  for (const c of cases) {
    const free: Correction = { at: c.at, points: c.points.map((p) => ({ ...p, stationMm: 1e9 })) };
    const [capped, ref] = [fill(), fill()];
    applyCorrection(g, capped, c);
    applyCorrection(g, ref, free);
    expectSane(capped);
    const start = fill();
    let [sum, sumRef] = [0, 0];
    for (let i = 0; i < g.elev.length; i++) {
      expect(capped.swe[i], `${i}`).toBeLessThanOrEqual(ref.swe[i] + 1e-4);
      expect(capped.sweP[i], `${i}`).toBeLessThanOrEqual(ref.sweP[i] + 1e-4);
      sum += capped.swe[i] + capped.sweP[i];
      sumRef += ref.swe[i] + ref.sweP[i];
      if (capped.swe[i] < ref.swe[i] - 1 || capped.sweP[i] < ref.sweP[i] - 1) bound++;
      const { factor, addMm, newMm, stationMm } = correctionAt(c, g.elev[i]);
      if (addMm > 0) {
        const measured = Math.min(newMm, addMm);
        expect(capped.swe[i], `${i}`).toBeLessThanOrEqual(Math.max(start.swe[i] * factor + measured, stationMm) + 1e-3);
        if (g.piste[i] > 0) {
          const pisteScaled = Math.max(0, start.sweP[i] + start.swe[i] * (factor - 1));
          expect(capped.sweP[i], `${i}`).toBeLessThanOrEqual(
            Math.max(pisteScaled + measured, stationMm, capped.swe[i]) + 1e-3);
        }
      }
    }
    expect(sum).toBeLessThanOrEqual(sumRef + 1e-2);
  }
  expect(bound).toBeGreaterThan(0);
});

test('near-flat ground is treated alike', () => {
  // April at 719 m: flat, tilted 1° south, 1° north, and 30° south; each horizon its own plane rising uphill.
  const tilts = [[0, 0], [1, 180], [1, 0], [30, 180]];
  const g = row(tilts.map(() => 719));
  tilts.forEach(([deg, aspect], i) => {
    const sl = deg * DEG;
    const a = aspect * DEG;
    g.nx[i] = Math.sin(sl) * Math.sin(a);
    g.ny[i] = Math.cos(sl);
    g.nz[i] = -Math.sin(sl) * Math.cos(a);
    g.slope[i] = sl;
    for (let k = 0; k < SECTORS; k++) {
      g.horizon[i * SECTORS + k] = Math.max(0, Math.atan(-Math.tan(sl) * Math.cos((k * 2 * Math.PI) / SECTORS - a)));
    }
  });
  const c = correctionFor([garmisch(10, SPRING - DAY), garmisch(10)], bare, SPRING) as Correction;
  const s = newState(g, SPRING);
  applyCorrection(g, s, c);
  const [flat, south1, north1, south30] = s.swe;
  expect(flat).toBeCloseTo(c.points[0].addMm, 3);
  expect(north1).toBeCloseTo(flat, 3);
  expect(south1).toBeGreaterThan(0.85 * north1);
  expect(south1).toBeLessThanOrEqual(north1);
  expect(south30).toBe(0);
  // The share by exposure: all of it up to flat ground's light, none from P.correctSunnyLimit, never rising between.
  expect(exposureShare(0.3)).toBe(1);
  expect(exposureShare(1)).toBe(1);
  expect(exposureShare(P.correctSunnyLimit)).toBe(0);
  expect(exposureShare(2)).toBe(0);
  let last = 1;
  for (let r = 0.9; r <= P.correctSunnyLimit + 0.05; r += 0.001) {
    const x = exposureShare(r);
    expect(x).toBeLessThanOrEqual(last);
    expect(x).toBeGreaterThanOrEqual(0);
    last = x;
  }
});
