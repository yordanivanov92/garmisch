import { readFileSync } from 'node:fs';
import { afterEach, beforeAll, expect, test, vi } from 'vitest';
import type { MapFeatures, MapMeta } from '../../src/data/formats';
import { loadFeatures } from '../../src/data/load';
import type { Busyness, WeatherState } from '../../src/overlays/hooks';
import { createOverlays } from '../../src/overlays/overlays';
import { FIXTURE_BASE, FIXTURE_DIR, readFileFetcher } from '../fixtures/serve';

const realMeta = JSON.parse(readFileSync(new URL('../../public/data/map.json', import.meta.url), 'utf8')) as MapMeta;
const fixtureMeta = JSON.parse(readFileSync(`${FIXTURE_DIR}/map.json`, 'utf8')) as MapMeta;
let features: MapFeatures;
beforeAll(async () => { features = await loadFeatures(FIXTURE_BASE, readFileFetcher); });
afterEach(() => { vi.restoreAllMocks(); });

const weather = (over: Partial<WeatherState> = {}): WeatherState => ({
  validAt: new Date('2026-12-05T10:00:00Z'),
  cells: [
    { eKm: 655, nKm: 5258, precipMmH: 1.5, snowFraction: 0.8, cloudCover: 0.6, cloudBaseM: 1800 },
    { eKm: 656, nKm: 5258, precipMmH: null, snowFraction: null, cloudCover: null, cloudBaseM: null },
    { eKm: 656, nKm: 5257, precipMmH: 0, snowFraction: null, cloudCover: 0, cloudBaseM: null },
  ],
  clouds: [{ x: 100, z: -200, baseY: 1800, topY: 2400, radiusM: 900, density: 0.5 }],
  haze: 0.25, sunScale: 0.7, approximate: true,
  ...over,
});

const busyness = (over: Partial<Busyness> = {}): Busyness => ({
  at: new Date('2026-12-05T10:00:00Z'), estimate: true,
  pistes: Object.fromEntries(features.pistes.map((p, i) => [p.id, i / 4])),
  lifts: Object.fromEntries(features.lifts.map((l, i) => [l.id, i / 4])),
  queues: Object.fromEntries(features.lifts.map((l, i) => [l.id, i * 10])),
  ...over,
});

test('weather cells cover the real map', () => {
  const cells = createOverlays(realMeta).weatherCells();
  expect(cells).toHaveLength(21 * 26);
  expect(cells[0]).toEqual({ eKm: 646, nKm: 5272 });
  expect(cells[1]).toEqual({ eKm: 647, nKm: 5272 });
  expect(cells[20]).toEqual({ eKm: 666, nKm: 5272 });
  expect(cells[21]).toEqual({ eKm: 646, nKm: 5271 });
  expect(cells.at(-1)).toEqual({ eKm: 666, nKm: 5247 });
  // Every square touches the map, and the squares just outside it do not.
  const halfE = (realMeta.W * realMeta.mPerPx) / 2;
  const halfN = (realMeta.H * realMeta.mPerPx) / 2;
  const [w, e, s, n] = [realMeta.originE - halfE, realMeta.originE + halfE, realMeta.originN - halfN, realMeta.originN + halfN];
  for (const c of cells) {
    expect(c.eKm * 1000 < e && (c.eKm + 1) * 1000 > w && c.nKm * 1000 < n && (c.nKm + 1) * 1000 > s).toBe(true);
  }
  expect(w).toBe(646_000);
  expect(s).toBe(5_247_000);
  // A copy each call: the caller cannot change the map's squares.
  cells[0].eKm = 0;
  expect(createOverlays(realMeta).weatherCells()[0]).toEqual({ eKm: 646, nKm: 5272 });
});

test('set and get round trip; null clears', () => {
  const o = createOverlays(fixtureMeta, features);
  expect(o.weather.get()).toBeNull();
  expect(o.busyness.get()).toBeNull();
  expect(o.carParks.get()).toBeNull();

  const w = weather();
  o.weather.set(w);
  expect(o.weather.get()).toEqual(w);
  // Unknown parts stay unknown: null is kept, never read as 0.
  expect(o.weather.get()!.cells[1]).toEqual({ eKm: 656, nKm: 5258, precipMmH: null, snowFraction: null, cloudCover: null, cloudBaseM: null });
  // set copies: the caller reuses its objects every second.
  w.cells[0].precipMmH = 99;
  w.cells.push({ eKm: 655, nKm: 5257, precipMmH: 1, snowFraction: 1, cloudCover: 1, cloudBaseM: 1000 });
  w.clouds[0].density = 1;
  w.validAt.setTime(0);
  w.haze = 1;
  const got = o.weather.get()!;
  expect(got.cells).toHaveLength(3);
  expect(got.cells[0].precipMmH).toBe(1.5);
  expect(got.clouds[0].density).toBe(0.5);
  expect(got.validAt.toISOString()).toBe('2026-12-05T10:00:00.000Z');
  expect(got.haze).toBe(0.25);
  // What get hands out cannot change what is stored.
  got.validAt.setTime(0);
  expect(() => { got.cells[0].precipMmH = 7; }).toThrow(TypeError);
  expect(() => { got.cells.length = 0; }).toThrow(TypeError);
  expect(() => { got.clouds[0].x = 7; }).toThrow(TypeError);
  expect(() => { got.haze = 1; }).toThrow(TypeError);
  expect(o.weather.get()).toEqual(weather());

  const b = busyness();
  o.busyness.set(b);
  expect(o.busyness.get()).toEqual(b);
  b.pistes[features.pistes[0].id] = 1;
  b.at.setTime(0);
  const gb = o.busyness.get()!;
  expect(gb).toEqual(busyness());
  gb.at.setTime(0);
  expect(() => { gb.lifts[features.lifts[0].id] = 1; }).toThrow(TypeError);
  expect(o.busyness.get()).toEqual(busyness());

  const parkId = features.carParks[0].id;
  const s = { [parkId]: 'occupied' as const };
  o.carParks.set(s);
  expect(o.carParks.get()).toEqual({ [parkId]: 'occupied' });
  (s as Record<string, string>)[parkId] = 'free';
  expect(o.carParks.get()).toEqual({ [parkId]: 'occupied' });
  expect(() => { o.carParks.get()![parkId] = 'free'; }).toThrow(TypeError);

  o.weather.set(null);
  o.busyness.set(null);
  o.carParks.set(null);
  expect(o.weather.get()).toBeNull();
  expect(o.busyness.get()).toBeNull();
  expect(o.carParks.get()).toBeNull();
});

test('unknown ids dropped, fractions clamped, NaN throws', () => {
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  const o = createOverlays(fixtureMeta, features);
  // The fixture map spans E 653040..658160, N 5255440..5260560: squares 653..658 by 5255..5260.
  expect(o.weatherCells()).toHaveLength(36);
  const w = weather({
    cells: [
      { eKm: 653, nKm: 5260, precipMmH: -0.05, snowFraction: 1.02, cloudCover: -0.02, cloudBaseM: 2000 },
      { eKm: 652, nKm: 5260, precipMmH: 1, snowFraction: 0, cloudCover: 1, cloudBaseM: 900 },   // west of the map
      { eKm: 658, nKm: 5255, precipMmH: 3, snowFraction: 0.5, cloudCover: 1.01, cloudBaseM: 1200 },
      { eKm: 658, nKm: 5261, precipMmH: 1, snowFraction: 0, cloudCover: 1, cloudBaseM: 900 },   // north of the map
      { eKm: 655.5, nKm: 5258, precipMmH: 1, snowFraction: 0, cloudCover: 1, cloudBaseM: 900 }, // not a square
    ],
    clouds: [{ x: 0, z: 0, baseY: 1500, topY: 2000, radiusM: 500, density: 1.02 }],
    haze: -0.01, sunScale: 1.02,
  });
  o.weather.set(w);
  const got = o.weather.get()!;
  expect(got.cells).toEqual([
    // cloudBaseM is null where the cover is 0: no cloud, no base.
    { eKm: 653, nKm: 5260, precipMmH: 0, snowFraction: 1, cloudCover: 0, cloudBaseM: null },
    { eKm: 658, nKm: 5255, precipMmH: 3, snowFraction: 0.5, cloudCover: 1, cloudBaseM: 1200 },
  ]);
  expect(got.clouds[0].density).toBe(1);
  expect(got.haze).toBe(0);
  expect(got.sunScale).toBe(1);
  expect(warn).toHaveBeenCalledTimes(1);
  const message = String(warn.mock.calls[0][0]);
  for (const cell of ['652/5260', '658/5261', '655.5/5258']) expect(message).toContain(cell);
  // The live client sets once a second: the same drop is reported once.
  o.weather.set(w);
  expect(warn).toHaveBeenCalledTimes(1);

  const pisteId = features.pistes[0].id;
  const liftId = features.lifts[0].id;
  o.busyness.set(busyness({
    pistes: { [pisteId]: 1.02, 'piste:nowhere': 0.5 },
    lifts: { [liftId]: -0.02, 'lift:nowhere': 0.5 },
    queues: { [liftId]: -0.05, 'lift:gone': 3 },
  }));
  expect(o.busyness.get()).toMatchObject({ pistes: { [pisteId]: 1 }, lifts: { [liftId]: 0 }, queues: { [liftId]: 0 } });
  expect(Object.keys(o.busyness.get()!.pistes)).toEqual([pisteId]);
  expect(warn).toHaveBeenCalledTimes(2);
  for (const id of ['piste:nowhere', 'lift:nowhere', 'lift:gone']) expect(String(warn.mock.calls[1][0])).toContain(id);

  const parkId = features.carParks[0].id;
  o.carParks.set({ [parkId]: 'free', 'parking:nowhere': 'occupied' });
  expect(o.carParks.get()).toEqual({ [parkId]: 'free' });
  expect(warn).toHaveBeenCalledTimes(3);
  expect(String(warn.mock.calls[2][0])).toContain('parking:nowhere');

  // A non-finite number or an invalid date throws TypeError, and the stored state stays as it was.
  const cell = { eKm: 655, nKm: 5258, precipMmH: 1, snowFraction: 0, cloudCover: 0.5, cloudBaseM: 1000 };
  const before = o.weather.get();
  for (const bad of [
    weather({ validAt: new Date('not a date') }),
    weather({ haze: Number.NaN }),
    weather({ sunScale: Number.POSITIVE_INFINITY }),
    weather({ cells: [{ ...cell, precipMmH: Number.NaN }] }),
    weather({ cells: [{ ...cell, snowFraction: Number.NaN }] }),
    weather({ cells: [{ ...cell, cloudCover: Number.NEGATIVE_INFINITY }] }),
    weather({ cells: [{ ...cell, cloudBaseM: Number.NaN }] }),
    weather({ cells: [{ ...cell, eKm: Number.NaN }] }),
    weather({ clouds: [{ x: Number.NaN, z: 0, baseY: 0, topY: 1, radiusM: 1, density: 0.5 }] }),
  ]) {
    expect(() => o.weather.set(bad)).toThrow(TypeError);
  }
  expect(o.weather.get()).toEqual(before);
  expect(() => o.busyness.set(busyness({ at: new Date(Number.NaN) }))).toThrow(TypeError);
  expect(() => o.busyness.set(busyness({ pistes: { [pisteId]: Number.NaN } }))).toThrow(TypeError);
  expect(() => o.busyness.set(busyness({ queues: { [liftId]: Number.POSITIVE_INFINITY } }))).toThrow(TypeError);
  // null is unknown, not an error.
  expect(() => o.weather.set(weather({ cells: [{ ...cell, precipMmH: null, snowFraction: null, cloudCover: null, cloudBaseM: null }] })))
    .not.toThrow();
  expect(warn).toHaveBeenCalledTimes(3);
});

test('a marker value never becomes dry or clear: small deviations clamp, larger ones throw RangeError and reject the update', () => {
  const o = createOverlays(fixtureMeta, features);
  const cell = { eKm: 655, nKm: 5258, precipMmH: 1, snowFraction: 0.5, cloudCover: 0.5, cloudBaseM: 1000 };
  const liftId = features.lifts[0].id;
  o.weather.set(weather());
  o.busyness.set(busyness());
  const weatherBefore = o.weather.get();
  const busynessBefore = o.busyness.get();
  for (const bad of [
    weather({ cells: [cell, { ...cell, eKm: 656, precipMmH: -1 }] }),     // a "missing" marker
    weather({ cells: [{ ...cell, precipMmH: -0.051 }] }),
    weather({ cells: [{ ...cell, precipMmH: -999 }] }),
    weather({ cells: [{ ...cell, snowFraction: 1.021 }] }),
    weather({ cells: [{ ...cell, snowFraction: -0.021 }] }),
    weather({ cells: [{ ...cell, cloudCover: -1 }] }),
    weather({ cells: [{ ...cell, cloudCover: 100 }] }),                   // a percentage, not a fraction
    weather({ haze: -0.5 }),
    weather({ sunScale: 1.5 }),
    weather({ clouds: [{ x: 0, z: 0, baseY: 1000, topY: 2000, radiusM: 100, density: -1 }] }),
  ]) {
    expect(() => o.weather.set(bad)).toThrow(RangeError);
  }
  for (const bad of [
    busyness({ pistes: { [features.pistes[0].id]: -1 } }),
    busyness({ lifts: { [liftId]: 1.5 } }),
    busyness({ queues: { [liftId]: -1 } }),
  ]) {
    expect(() => o.busyness.set(bad)).toThrow(RangeError);
  }
  // Rejected as a whole: what was there before stays.
  expect(o.weather.get()).toEqual(weatherBefore);
  expect(o.busyness.get()).toEqual(busynessBefore);
});

test('duplicate squares: the last entry wins', () => {
  const o = createOverlays(fixtureMeta, features);
  const a = { eKm: 655, nKm: 5258, precipMmH: 1, snowFraction: 0.5, cloudCover: 0.5, cloudBaseM: 1000 };
  const b = { eKm: 656, nKm: 5258, precipMmH: 2, snowFraction: 0.5, cloudCover: 0.5, cloudBaseM: 1000 };
  o.weather.set(weather({ cells: [a, b, { ...a, precipMmH: 4 }, { ...a, precipMmH: null }] }));
  expect(o.weather.get()!.cells).toEqual([{ ...a, precipMmH: null }, b]);
});

test('a replace with fewer squares leaves no old square behind', () => {
  const o = createOverlays(fixtureMeta, features);
  o.weather.set(weather());
  expect(o.weather.get()!.cells).toHaveLength(3);
  const only = { eKm: 654, nKm: 5256, precipMmH: 0.2, snowFraction: 1, cloudCover: 0.9, cloudBaseM: 1400 };
  o.weather.set(weather({ cells: [only] }));
  expect(o.weather.get()!.cells).toEqual([only]);
  o.weather.set(weather({ cells: [] }));
  expect(o.weather.get()!.cells).toEqual([]);
});

test('an unknown cover keeps its cloud base', () => {
  const o = createOverlays(fixtureMeta, features);
  const c = { eKm: 655, nKm: 5258, precipMmH: 0, snowFraction: null, cloudCover: null, cloudBaseM: 1500 };
  o.weather.set(weather({ cells: [c] }));
  expect(o.weather.get()!.cells).toEqual([c]);
});

test('values of the wrong kind throw TypeError', () => {
  const o = createOverlays(fixtureMeta, features);
  const cell = { eKm: 655, nKm: 5258, precipMmH: 1, snowFraction: 0.5, cloudCover: 0.5, cloudBaseM: 1000 };
  const loose = (v: unknown) => v as never;
  for (const bad of [
    weather({ cells: [{ ...cell, precipMmH: loose('1') }] }),
    weather({ cells: [{ ...cell, cloudBaseM: loose(undefined) }] }),
    weather({ haze: loose('0.5') }),
    weather({ approximate: loose('yes') }),
    weather({ cells: loose({ 0: cell }) }),
    weather({ clouds: loose(null) }),
    weather({ validAt: loose('2026-12-05T10:00:00Z') }),
  ]) {
    expect(() => o.weather.set(bad)).toThrow(TypeError);
  }
  expect(() => o.busyness.set(busyness({ estimate: loose(1) }))).toThrow(TypeError);
  expect(() => o.busyness.set(busyness({ lifts: loose(null) }))).toThrow(TypeError);
  expect(() => o.carParks.set({ [features.carParks[0].id]: loose('full') })).toThrow(TypeError);
  expect(o.weather.get()).toBeNull();
  expect(o.busyness.get()).toBeNull();
  expect(o.carParks.get()).toBeNull();
});

test('degenerate clouds throw: top below base, radius not above zero', () => {
  const o = createOverlays(fixtureMeta, features);
  const cloud = { x: 0, z: 0, baseY: 1500, topY: 2000, radiusM: 500, density: 0.5 };
  for (const bad of [{ ...cloud, topY: 1400 }, { ...cloud, radiusM: 0 }, { ...cloud, radiusM: -10 }]) {
    expect(() => o.weather.set(weather({ clouds: [bad] }))).toThrow(RangeError);
  }
  expect(o.weather.get()).toBeNull();
  o.weather.set(weather({ clouds: [{ ...cloud, topY: 1500 }] }));
  expect(o.weather.get()!.clouds).toHaveLength(1);
});

test('a new list of drops warns again, and the warn-once memory does not grow without limit', () => {
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  const o = createOverlays(fixtureMeta, features);
  const outside = (eKm: number) => weather({ cells: [{ eKm, nKm: 5000, precipMmH: 0, snowFraction: 0, cloudCover: 0, cloudBaseM: null }] });
  o.weather.set(outside(1));
  o.weather.set(outside(1));
  expect(warn).toHaveBeenCalledTimes(1);
  o.weather.set(outside(2));
  expect(warn).toHaveBeenCalledTimes(2);
  expect(String(warn.mock.calls[1][0])).toContain('2/5000');
  // Many distinct lists: the memory is cleared rather than kept growing, so the first list is reported again.
  for (let e = 3; e <= 300; e++) o.weather.set(outside(e));
  expect(warn).toHaveBeenCalledTimes(300);
  o.weather.set(outside(1));
  expect(warn).toHaveBeenCalledTimes(301);
});

test('without features the ids cannot be checked: everything given is stored, clamped, nothing dropped', () => {
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  const o = createOverlays(fixtureMeta);
  o.busyness.set(busyness({ pistes: { 'piste:any': 1.01 }, lifts: { 'lift:any': 0.5 }, queues: { 'lift:any': -0.01 } }));
  expect(o.busyness.get()).toMatchObject({ pistes: { 'piste:any': 1 }, lifts: { 'lift:any': 0.5 }, queues: { 'lift:any': 0 } });
  o.carParks.set({ 'parking:any': 'unknown' });
  expect(o.carParks.get()).toEqual({ 'parking:any': 'unknown' });
  // Cells are checked against the map itself, which is always there.
  o.weather.set(weather({ cells: [{ eKm: 1, nKm: 1, precipMmH: 0, snowFraction: 0, cloudCover: 0, cloudBaseM: null }] }));
  expect(o.weather.get()!.cells).toEqual([]);
  expect(warn).toHaveBeenCalledTimes(1);
});
