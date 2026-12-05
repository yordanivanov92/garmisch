import { expect, test } from 'vitest';
import { P } from '../../../src/snow/params';
import {
  SWE_TRACE_MM, depthM, newSnowDensity, pressureHpa, settledDensity, snowShare, stepCell, wetBulbAt, type Cell, type HourAt, type Site,
} from '../../../src/snow/point';
import { wetBulb } from '../../../src/snow/weather';

const OPEN: Site = { forest: 0, slope: 0, groomed: false };
const EMPTY: Cell = { swe: 0, rho: P.rhoEmpty, albedo: P.albedoFresh };

/** The hour's weather at a cell at 1000 m. */
function hour(t: number, precip = 0, light = 0, rh = 0.9): HourAt {
  return { t, tw: wetBulbAt(t, rh, 1000), precip, light };
}

/** Runs `hours` steps from `start`; returns the end state and the summed snowfall and melt. */
function run(start: Cell, w: HourAt, hours: number, s: Site = OPEN): { cell: Cell; snowfall: number; melt: number } {
  let cell = { ...start };
  let snowfall = 0;
  let melt = 0;
  for (let k = 0; k < hours; k++) {
    const out: Cell = { swe: NaN, rho: NaN, albedo: NaN };
    const r = stepCell(cell, w, s, out);
    snowfall += r.snowfall;
    melt += r.melt;
    cell = out;
  }
  return { cell, snowfall, melt };
}

function expectSane(c: Cell): void {
  for (const v of [c.swe, c.rho, c.albedo]) expect(Number.isFinite(v)).toBe(true);
  expect(c.swe).toBeGreaterThanOrEqual(0);
  expect(c.rho).toBeGreaterThan(0);
  expect(c.albedo).toBeGreaterThanOrEqual(0);
  expect(c.albedo).toBeLessThanOrEqual(1);
}

test('snow share from the wet-bulb', () => {
  expect(snowShare(-3)).toBe(1);
  expect(snowShare(0)).toBe(1);
  expect(snowShare(0.75)).toBeCloseTo(0.5, 12);
  expect(snowShare(1.5)).toBe(0);
  expect(snowShare(8)).toBe(0);
});

test('wet-bulb at height', () => {
  // The psychrometric equation e_s(Tw) − e = γ·p·(T − Tw), solved by bisection (Magnus over water, γ = cp / (0.622 L)).
  const es = (t: number) => 6.112 * Math.exp((17.62 * t) / (243.12 + t));
  const bisect = (t: number, rh: number, pHpa: number): number => {
    let lo = -80;
    let hi = t;
    for (let k = 0; k < 80; k++) {
      const m = (lo + hi) / 2;
      if (es(m) - rh * es(t) - (1005 / (0.622 * 2.501e6)) * pHpa * (t - m) > 0) hi = m; else lo = m;
    }
    return (lo + hi) / 2;
  };
  for (const [t, rh] of [[-2, 0.5], [5, 0.2], [0, 0.6], [-6, 0.4], [10, 0.3], [2, 0.9], [-15, 0.05], [25, 0.5]]) {
    for (const z of [0, 719, 2000, 2956]) {
      const tw = wetBulbAt(t, rh, z);
      expect(Math.abs(tw - bisect(t, rh, pressureHpa(z))), `${t} °C, rh ${rh}, ${z} m`).toBeLessThan(1e-6);
      expect(tw).toBeLessThanOrEqual(t);
    }
    expect(wetBulbAt(t, rh, 2956)).toBeLessThan(wetBulbAt(t, rh, 0));
  }
  expect(pressureHpa(0)).toBe(1013.25);
  expect(Math.abs(pressureHpa(2956) - 705)).toBeLessThan(2);
  // Sea level: Stull's fit where it is good; psychrometric tables near 0 °C (0 °C, 60 %: −2.2 °C), where it is not.
  expect(Math.abs(wetBulbAt(20, 0.5, 0) - wetBulb(20, 0.5))).toBeLessThan(0.2);
  expect(Math.abs(wetBulbAt(0, 0.6, 0) - -2.2)).toBeLessThan(0.15);
  // Saturated air does not cool; the summit in dry air does, more than at sea level.
  expect(wetBulbAt(-1, 1, 2956)).toBeCloseTo(-1, 9);
  expect(wetBulbAt(5, 0.2, 2956)).toBeLessThan(wetBulbAt(5, 0.2, 0) - 1);
});

test('cold snowfall builds up', () => {
  const { cell, snowfall } = run(EMPTY, hour(-5, 2), 10);
  expect(cell.swe).toBeCloseTo(20, 2);
  expect(snowfall).toBeCloseTo(20, 9);
  expect(depthM(cell)).toBeGreaterThanOrEqual(0.15);
  expect(depthM(cell)).toBeLessThanOrEqual(0.30);
  expect(Math.abs(cell.albedo - 0.85)).toBeLessThanOrEqual(0.01);
});

test('rain does not build up', () => {
  const start: Cell = { swe: 50, rho: 250, albedo: 0.7 };
  const out: Cell = { ...EMPTY };
  const r = stepCell(start, hour(5, 2), OPEN, out);
  expect(r.snowfall).toBe(0);
  expect(out.swe).toBe(50 - r.melt);                              // the rain adds nothing; only melt
  const bare = run(EMPTY, hour(5, 2), 5);
  expect(bare.cell.swe).toBe(0);
  expect(bare.cell).toEqual(EMPTY);
});

test('warm sun melts faster than warm shade', () => {
  const snow: Cell = { swe: 100, rho: 300, albedo: 0.8 };
  const shade = run(snow, hour(4, 0, 0), 1).melt;
  const sun = run(snow, hour(4, 0, 500), 1).melt;
  expect(shade).toBeGreaterThan(0);
  expect(sun).toBeGreaterThanOrEqual(2 * shade);
});

test('no melt in frost, however bright', () => {
  const snow: Cell = { swe: 100, rho: 300, albedo: 0.6 };
  const r = run(snow, hour(-0.1, 0, 900), 24);
  expect(r.melt).toBe(0);
  expect(r.cell.swe).toBe(100);
});

test('old snow is darker and melts faster', () => {
  const fresh: Cell = { swe: 100, rho: 200, albedo: 0.85 };
  const old = run(fresh, hour(1, 0, 0), 240).cell;
  expect(old.albedo).toBeLessThanOrEqual(0.60);
  expect(old.albedo).toBeGreaterThanOrEqual(P.albedoMin);
  const bright = { ...old, albedo: 0.85 };
  expect(run(old, hour(2, 0, 400), 1).melt).toBeGreaterThan(run(bright, hour(2, 0, 400), 1).melt);
  const renewed = run(old, hour(-1, 10), 1).cell;
  expect(renewed.albedo).toBeGreaterThanOrEqual(0.84);
  // Cold old snow darkens only slowly, and never below the floor.
  const cold = run(fresh, hour(-5, 0, 0), 24 * 30).cell;
  expect(cold.albedo).toBeCloseTo(0.85 - 0.008 * 30, 6);
  expect(run(fresh, hour(-5, 0, 0), 24 * 100).cell.albedo).toBe(P.albedoMin);
});

test('melts to exactly zero', () => {
  const thin: Cell = { swe: 3, rho: 300, albedo: 0.7 };
  const w = hour(10, 0, 600);
  const out: Cell = { swe: NaN, rho: NaN, albedo: NaN };
  const r = stepCell(thin, w, OPEN, out);
  expect(r.melt).toBe(3);
  expect(out.swe).toBe(0);
  expect(out.rho).toBe(P.rhoEmpty);
  expect(out.albedo).toBe(P.albedoFresh);
  expect(depthM(out)).toBe(0);
  const next: Cell = { swe: NaN, rho: NaN, albedo: NaN };
  expect(stepCell(out, w, OPEN, next).melt).toBe(0);
  expect(next).toEqual(out);
  expectSane(next);
  // An awkward float that is not representable exactly.
  const odd = run({ swe: 0.1 + 0.2, rho: 123.4, albedo: 0.31 }, w, 3).cell;
  expect(odd.swe).toBe(0);
  expectSane(odd);
});

test('settling', () => {
  const out: Cell = { ...EMPTY };
  stepCell(EMPTY, hour(-10, 34.5), OPEN, out);                    // about 0.5 m of new snow at −10 °C
  expect(depthM(out)).toBeGreaterThan(0.45);
  expect(depthM(out)).toBeLessThan(0.55);
  // A week of cold, dry weather: the fresh snow settles, but stays light (the stations' dry days, 27–30 Nov 2026).
  const settled = run(out, hour(-10, 0), 168).cell;
  expect(settled.rho).toBeGreaterThanOrEqual(130);
  expect(settled.rho).toBeLessThanOrEqual(220);
  expect(settled.swe).toBe(out.swe);
  // Settling never loosens snow: dense snow stays dense in the cold.
  const dense = run({ swe: 200, rho: 460, albedo: 0.7 }, hour(-10, 0), 100).cell;
  expect(dense.rho).toBe(460);
  // A melting hour packs towards 450.
  const wet = run({ swe: 200, rho: 360, albedo: 0.7 }, hour(1, 0), 100).cell;
  expect(wet.rho).toBeGreaterThan(400);
  expect(wet.rho).toBeLessThanOrEqual(450);
});

test('settling rule: fresh, warm, wet and loaded snow settle fast; old, dense, cold snow slowly', () => {
  const hours = (rho: number, swe: number, t: number, h: number) => {
    for (let k = 0; k < h; k++) {
      const next = settledDensity(rho, swe, t);
      expect(next).toBeGreaterThanOrEqual(rho);                    // never loosens
      expect(next).toBeLessThanOrEqual(Math.max(rho, P.settleRhoMax));
      rho = next;
    }
    return rho;
  };
  // Fresh snow of a 25 mm snowfall at −3 °C (≈ 84 kg/m³): about 100 kg/m³ a day later, as the stations' new-snow
  // depths gave after the snowfall of 26 November 2026 (71–122 kg/m³); a third denser after three dry days, not doubled.
  const fresh = newSnowDensity(-3);
  expect(hours(fresh, 25, -3, 24)).toBeGreaterThan(90);
  expect(hours(fresh, 25, -3, 24)).toBeLessThan(115);
  const threeDays = hours(fresh, 25, -3, 72);
  expect(fresh / threeDays).toBeGreaterThan(0.55);                  // depth kept: stations 0.55–1.0, mean ≈ 0.7
  expect(fresh / threeDays).toBeLessThan(0.8);
  // Colder settles slower; denser settles slower; a deeper pack (more weight) settles faster.
  expect(hours(fresh, 25, -10, 72)).toBeLessThan(hours(fresh, 25, -1, 72));
  expect(hours(250, 25, -3, 72) - 250).toBeLessThan(hours(fresh, 25, -3, 72) - fresh);
  expect(hours(150, 300, -5, 168)).toBeGreaterThan(hours(150, 25, -5, 168) + 40);
  // Wet snow (air above 0 °C) packs at least as fast as towards 450 kg/m³ with P.settleWetTauH, faster than dry at 0 °C.
  const wet = hours(fresh, 25, 1, 72);
  expect(wet).toBeGreaterThanOrEqual(fresh + (P.settleRhoMelt - fresh) * (1 - Math.exp(-72 / P.settleWetTauH)) - 1e-9);
  expect(wet).toBeGreaterThan(hours(fresh, 25, 0, 72) + 50);
  // Bounded: a heavy pack for a year never passes the largest density; at or above it nothing changes.
  expect(hours(100, 2000, 0, 24 * 365)).toBeLessThanOrEqual(P.settleRhoMax);
  expect(settledDensity(P.settleRhoMax, 2000, -1)).toBe(P.settleRhoMax);
  expect(settledDensity(480, 100, -5)).toBe(480);
  expect(Number.isFinite(settledDensity(P.newSnowRhoMin, 0, -40))).toBe(true);
});

test('new snow mixes by mass: depths add', () => {
  const old: Cell = { swe: 100, rho: 400, albedo: 0.6 };      // 0.25 m
  const out: Cell = { ...EMPTY };
  stepCell(old, hour(-20, 10), OPEN, out);                       // 10 mm at ≈ 68 kg/m³: ≈ 0.147 m
  const rhoNew = 67.9 + 51.3 * Math.exp(-20 / 2.6);
  expect(out.swe).toBeCloseTo(110, 4);
  // One hour of settling on top of the mix.
  const mixed = 110 / (100 / 400 + 10 / rhoNew);
  expect(out.rho).toBeGreaterThan(mixed);
  expect(out.rho).toBeCloseTo(settledDensity(mixed, 110, -20), 9);
  expect(out.rho).toBeLessThan(mixed * 1.01);
});

test('forest keeps the sun off and some snow up', () => {
  const snow: Cell = { swe: 100, rho: 300, albedo: 0.85 };
  const w = hour(2, 0, 600);
  const open = run(snow, w, 1).melt;
  const forest = run(snow, w, 1, { forest: 1, slope: 0, groomed: false }).melt;
  expect(forest).toBeLessThan(0.5 * open);
  const fall = run(EMPTY, hour(-5, 10), 1, { forest: 1, slope: 0, groomed: false });
  expect(fall.snowfall).toBeCloseTo(7, 9);
  expect(fall.cell.swe).toBeCloseTo(7, 9);
});

test('steep ground sheds off piste only', () => {
  const DEG = Math.PI / 180;
  const deep: Cell = { swe: 900, rho: P.settleRhoMax, albedo: 0.85 };   // 2 m, fully settled: no compaction in the hour
  const cases: [number, number][] = [[30, 2], [40, 2], [50, 1.575], [60, 0.15], [65, 0.1], [89, 0.1]];
  for (const [slopeDeg, cap] of cases) {
    const out: Cell = { ...EMPTY };
    const r = stepCell(deep, hour(-10, 0), { forest: 0, slope: slopeDeg * DEG, groomed: false }, out);
    expect(depthM(out), `${slopeDeg}°`).toBeCloseTo(Math.min(2, cap), 4);
    expect(out.swe + r.shed, `${slopeDeg}°`).toBeCloseTo(900, 9);
  }
  const groomed = run(deep, hour(-10, 0), 1, { forest: 0, slope: 65 * DEG, groomed: true }).cell;
  expect(groomed.swe).toBe(900);
});

test('groomed snow: denser, no forest, a little less melt', () => {
  const snow: Cell = { swe: 100, rho: 300, albedo: 0.8 };
  const piste: Site = { forest: 1, slope: 0, groomed: true };
  const packed = run(snow, hour(-10, 0), 72, piste).cell;
  expect(packed.rho).toBeGreaterThan(470);
  expect(packed.rho).toBeLessThanOrEqual(500);
  const w = hour(3, 0, 500);
  const open = run(snow, w, 1).melt;
  expect(run(snow, w, 1, piste).melt).toBeCloseTo(P.pisteMeltFactor * open, 9);
  expect(run(EMPTY, hour(-5, 10), 1, piste).snowfall).toBeCloseTo(10, 9);
});

test('the step writes only `out` and keeps the ledger', () => {
  const c: Cell = { swe: 40, rho: 250, albedo: 0.7 };
  const copy = { ...c };
  const out: Cell = { ...EMPTY };
  const r = stepCell(c, hour(0.8, 3, 300), OPEN, out);
  expect(c).toEqual(copy);
  expect(r.snowfall).toBeGreaterThan(0);
  expect(r.melt).toBeGreaterThan(0);
  expect(out.swe).toBeCloseTo(40 + r.snowfall - r.melt - r.shed, 9);
  // In place is allowed too.
  const same = { ...c };
  stepCell(same, hour(0.8, 3, 300), OPEN, same);
  expect(same).toEqual(out);
});

test('a trace left over is not snow', () => {
  // 0.045 mm melting 0.04 mm in the hour (+1 °C, dark) would leave 0.005 mm: the cell is bare instead.
  // On a piste 0.04 mm melts 0.036 mm and would leave 0.004 mm.
  for (const [swe, s] of [[0.045, OPEN], [0.04, { forest: 0, slope: 0, groomed: true }]] as const) {
    const out: Cell = { swe: NaN, rho: NaN, albedo: NaN };
    const r = stepCell({ swe, rho: 300, albedo: 0.7 }, hour(1), s, out);
    expect(out).toEqual(EMPTY);
    expect(Math.abs(r.melt - swe)).toBeLessThan(1e-15);
  }
  // A trace of snowfall on bare ground in frost: gone the same way.
  const dust = run(EMPTY, hour(-5, 0.005), 1);
  expect(dust.cell).toEqual(EMPTY);
  expect(dust.melt).toBeCloseTo(dust.snowfall, 15);
  // SWE_TRACE_MM itself stays.
  const kept = run({ swe: SWE_TRACE_MM, rho: 300, albedo: 0.7 }, hour(-5), 1).cell;
  expect(kept.swe).toBe(SWE_TRACE_MM);
});
