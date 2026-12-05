import { expect, test } from 'vitest';
import { DataError } from '../../../src/data/load';
import { applyCorrection, correctionAt, correctionFor, replayHorizonH, type Correction } from '../../../src/snow/calibrate';
import { SECTORS, buildSnowGrid, flatPoint, type SnowGrid } from '../../../src/snow/grid';
import { advance, newState, type SnowState } from '../../../src/snow/model';
import { STATIONS, type Reading } from '../../../src/snow/observations';
import { P } from '../../../src/snow/params';
import { steepCapM, type Cell } from '../../../src/snow/point';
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
  expect(correctionAt(both, 719)).toEqual({ factor: 1, addMm: 0 });
  expect(correctionAt(both, 600)).toEqual({ factor: 1, addMm: 0 });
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
  expect(correctionAt(c as Correction, 719)).toEqual({ factor: 1, addMm: 0 });
  expect(correctionFor(readings, (id) => cells[id] ?? null, at + HOUR)).toBeNull();

  // One station alone: its change fades to none 500 m below and above it, continuously.
  const one = correctionFor([reading('Z917_', 60)], model({ Z917_: [100, 0.4] }), T) as Correction;
  expect(one.points).toHaveLength(1);
  expect(correctionAt(one, 1800).factor).toBeCloseTo(1.5, 12);
  expect(correctionAt(one, 1550).factor).toBeCloseTo(1.25, 12);
  expect(correctionAt(one, 2050).factor).toBeCloseTo(1.25, 12);
  expect(correctionAt(one, 1300)).toEqual({ factor: 1, addMm: 0 });
  expect(correctionAt(one, 2300)).toEqual({ factor: 1, addMm: 0 });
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
  expect(c.points[0]).toEqual({ elev: 719, factor: 1, addMm: -3, station: '01550' });
  expect(correctionAt(c, 1259.5)).toEqual({ factor: 1, addMm: 0 });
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
  const close: Correction = { at: T, points: [{ elev: 719, factor: 1, addMm: -10, station: 'a' }, { elev: 1008, factor: 1, addMm: 0, station: 'b' }] };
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
      // The forest gets the forest's share of the change, steep ground keeps its cap, the piste keeps its lead.
      const { factor, addMm } = correctionAt(c, elevs[i]);
      const scaled = 60 * factor;
      const open = Math.max(0, scaled + addMm);
      const forest = Math.max(0, scaled + addMm * (1 - P.forestSnowHeld));
      expect(s.swe[i]).toBeCloseTo(open, 3);
      expect(s.swe[i + 1]).toBeCloseTo(forest, 3);
      if (addMm > 0) expect(s.swe[i] - s.swe[i + 1]).toBeCloseTo(P.forestSnowHeld * addMm, 3);
      expect(s.sweP[i + 3]).toBeCloseTo(Math.max(0, 120 + scaled - 60 + addMm), 3);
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
  const pt = (elev: number, factor = 0.5, addMm = 0) => ({ elev, factor, addMm, station: `${elev}` });
  const bad: Correction[] = [
    { at: T, points: [pt(1800), pt(719)] },                              // not sorted by height
    { at: T, points: [pt(719), pt(719)] },                               // two at one height
    { at: T, points: [pt(719), pt(719.5)] },                             // within a metre
    { at: T, points: [pt(719, -0.1)] },                                  // a negative factor
    { at: T, points: [pt(719, NaN)] },
    { at: T, points: [pt(NaN)] },
    { at: T, points: [pt(719, 1, Infinity)] },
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
  expect(correctionAt({ at: T, points: [pt(719, 0.5)] }, NaN)).toEqual({ factor: 1, addMm: 0 });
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
  // Natural snow added: the piste gets the same water, as snow of the addition's density.
  const add = correctionFor([reading('Z917_', 30)], model({ Z917_: [0, 0] }), T) as Correction;
  const g = row([1800]);
  g.piste[0] = 1;
  const s = stateWith(g, 0, P.rhoEmpty, 200, 500);
  applyCorrection(g, s, add);
  expect(s.swe[0]).toBeCloseTo(75, 6);
  expect(s.sweP[0]).toBeCloseTo(275, 6);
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
  const mixed: Correction = { at: T, points: [{ elev: 719, factor: 1.1, addMm: -12, station: '01550' }] };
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

/**
 * A ridge running east–west, 30° on both sides, its foot at 719 m (the height of Garmisch's station), on a plain at
 * 719 m: 40 × 40 snow cells. Three cells as buildSnowGrid makes them: open flat ground south of the ridge, and one cell
 * on each flank two cells above its foot (777 m), whose 3 × 3 plane fit lies wholly on the flank.
 */
const TAN30 = Math.tan(30 * DEG);
const ridge = buildSnowGrid(synthetic(160, 160, (_x, z) => 719 + TAN30 * Math.max(0, 400 - Math.abs(z))));
const cellOf = (z: number) => ((z + 780) / 40) * ridge.w + 20;
const [FLAT, SOUTH, NORTH] = [cellOf(740), cellOf(300), cellOf(-300)];
const SPRING = Date.parse('2027-04-12T06:00:00Z');
/** The station point at 06 UTC: bare, whatever the reading. */
const bare = model({ '01550': [0, 0] });
/** Garmisch's daily reading at `at`. */
const garmisch = (depthCm: number, at = SPRING): Reading => ({ ...reading('01550', depthCm), at });

test('the ridge has the cells the exposure tests need', () => {
  expect(ridge.elev[FLAT]).toBeCloseTo(719, 0);
  for (const i of [SOUTH, NORTH]) {
    expect(ridge.elev[i]).toBeCloseTo(719 + 100 * TAN30, 0);
    expect(ridge.slope[i] / DEG).toBeCloseTo(30, 0);
  }
  expect(ridge.slope[FLAT]).toBe(0);
  expect(ridge.nz[SOUTH]).toBeGreaterThan(0.45);                                     // facing south (+z)
  expect(ridge.nz[NORTH]).toBeLessThan(-0.45);
});

test('a positive correction leaves a bare sunny slope bare', () => {
  // All three bare, no snowfall in the last 48 h; Garmisch reads 10 cm against a bare model point.
  const c = correctionFor([garmisch(10)], bare, SPRING) as Correction;
  expect(c.points[0].addMm).toBeCloseTo(0.1 * P.correctAddRho, 9);
  const s = newState(ridge, SPRING);
  applyCorrection(ridge, s, c);
  expect(s.swe[FLAT]).toBeCloseTo(c.points[0].addMm, 3);
  expect(s.swe[NORTH]).toBeGreaterThan(0);
  expect(s.swe[SOUTH]).toBe(0);
  expectSane(s);
  // A piste on the sunny slope: bare, it stays bare; with groomed snow on bare natural ground, only the piste gains.
  const withPiste: SnowGrid = { ...ridge, piste: ridge.piste.slice() };
  withPiste.piste[SOUTH] = 1;
  const p = newState(withPiste, SPRING);
  applyCorrection(withPiste, p, c);
  expect([p.swe[SOUTH], p.sweP[SOUTH]]).toEqual([0, 0]);
  p.sweP[SOUTH] = 100;
  p.rhoP[SOUTH] = 500;
  applyCorrection(withPiste, p, c);
  expect(p.swe[SOUTH]).toBe(0);
  expect(p.sweP[SOUTH]).toBeGreaterThan(115);
});

test('a positive correction reaches a bare sunny slope after fresh snowfall', () => {
  const c = correctionFor([garmisch(10)], bare, SPRING) as Correction;
  const s = newState(ridge, SPRING);
  s.fresh[SOUTH] = 5;                                                                 // 5 cm of new snow, at 100 kg/m³
  applyCorrection(ridge, s, c);
  expect(s.swe[SOUTH]).toBeGreaterThan(0);
  expect(s.swe[SOUTH]).toBeCloseTo(s.swe[NORTH], 3);                                  // the same height: the same snow
  // A trace of new snow, too little to show, is not new snow.
  const t = newState(ridge, SPRING);
  t.fresh[SOUTH] = 0.5 * (P.freshTraceFromMm * P.freshShowRho) / 1000;
  applyCorrection(ridge, t, c);
  expect(t.swe[SOUTH]).toBe(0);
  // A sunny slope that still has snow gets the addition; a removal takes from it as from any other.
  const u = newState(ridge, SPRING);
  u.swe[SOUTH] = 10;
  u.rho[SOUTH] = 300;
  applyCorrection(ridge, u, c);
  expect(u.swe[SOUTH]).toBeCloseTo(10 + (1 - 58 / P.correctFadeM) * c.points[0].addMm, 0);
  const off = correctionFor([garmisch(0)], model({ '01550': [10, 0.04] }), SPRING) as Correction;
  const v = newState(ridge, SPRING);
  v.swe.fill(10);
  v.rho.fill(250);
  applyCorrection(ridge, v, off);
  expect(v.swe[SOUTH]).toBeLessThan(10);
  expect(v.swe[SOUTH]).toBeCloseTo(v.swe[NORTH], 3);
});

test('no daily white flash in a melt-out', () => {
  // Five clear spring days, +8 °C by day and a light frost at night; each morning at 06 UTC Garmisch reads 8 cm while
  // the model point is bare. The last thin snow melts on the morning of the first day, before the next reading.
  const t0 = Date.parse('2027-04-11T07:00:00Z');
  const day2 = Date.parse('2027-04-12T00:00:00Z');
  const n = (day2 - t0) / HOUR + 4 * 24;
  const f = (): Float32Array => new Float32Array(n);
  const forcing: Forcing = { t0, n, tV: f(), tS: f(), rhV: f().fill(0.6), rhS: f().fill(0.6), precipV: f(), cloudV: f(),
    cloudS: f(), solarS: f().fill(NaN), windS: f().fill(3), filled: new Uint8Array(n), observedUntil: t0 + n * HOUR };
  for (let k = 0; k < n; k++) {
    const h = new Date(t0 + k * HOUR).getUTCHours();
    forcing.tV[k] = forcing.tS[k] = h >= 7 && h < 17 ? 8 : -1;
  }
  const s = newState(ridge, t0);
  s.swe.fill(3);
  s.rho.fill(350);
  s.albedo.fill(0.6);
  const south: { at: number; swe: number }[] = [];
  let corrections = 0;
  let flatMost = 0;
  for (let k = 0; k < n; k++) {
    advance(ridge, forcing, s, t0 + (k + 1) * HOUR);
    if (new Date(s.hour).getUTCHours() === 6) {
      applyCorrection(ridge, s, correctionFor([garmisch(8, s.hour)], bare, s.hour) as Correction);
      corrections++;
    }
    south.push({ at: s.hour, swe: s.swe[SOUTH] });
    flatMost = Math.max(flatMost, s.swe[FLAT]);
  }
  expectSane(s);
  expect(corrections).toBe(4);
  expect(south.find((x) => x.swe === 0)?.at).toBeLessThan(day2);                     // melted out on the first day
  expect(flatMost).toBeGreaterThan(10);                                               // the corrections were applied
  const days2to5 = south.filter((x) => x.at >= day2 && x.at < day2 + 4 * 24 * HOUR);
  expect(days2to5.length).toBe(4 * 24);
  for (const x of days2to5) expect(x.swe, new Date(x.at).toISOString()).toBe(0);
});
