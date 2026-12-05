import { expect, test } from 'vitest';
import { GARMISCH, direction, sunPosition } from '../../../src/sky/sun';
import { SECTORS, buildSnowGrid, cellAt, flatPoint, type SnowGrid } from '../../../src/snow/grid';
import { P, SUMMIT, VALLEY } from '../../../src/snow/params';
import { clearSky, cloudFactor, lightOnCell, skyFactor, sunAt, type Sun } from '../../../src/snow/solar';
import { synthetic } from './synthetic';

const DEG = Math.PI / 180;
const HOUR = 3_600_000;

function sunAtAngles(azimuthDeg: number, elevationDeg: number): Sun {
  const azimuth = azimuthDeg * DEG;
  const elevation = elevationDeg * DEG;
  return { azimuth, elevation, ...direction(azimuth, elevation) };
}

/** A 1 × 1 grid at `elev` whose slope of `slopeDeg` faces `aspectDeg` (clockwise from north); open sky. */
function slopeCell(elev: number, slopeDeg: number, aspectDeg: number): SnowGrid {
  const g = flatPoint(elev);
  const s = slopeDeg * DEG;
  const a = aspectDeg * DEG;
  g.nx[0] = Math.sin(s) * Math.sin(a);
  g.ny[0] = Math.cos(s);
  g.nz[0] = -Math.sin(s) * Math.cos(a);
  g.slope[0] = s;
  g.skyView[0] = (1 + Math.cos(s)) / 2;
  return g;
}

/** Light on a cell when only diffuse light reaches it. */
function diffuseOnly(g: SnowGrid, sun: Sun, k: number): number {
  const { direct, diffuse } = clearSky(sun.elevation, g.elev[0]);
  const d = Math.min(1, Math.max(0.15, 1.4 - 1.6 * k));
  return d * k * (direct + diffuse) * g.skyView[0];
}

test('clear sky', () => {
  const low = clearSky(30 * DEG, 700);
  expect(low.direct).toBeGreaterThanOrEqual(380);
  expect(low.direct).toBeLessThanOrEqual(480);
  expect(low.diffuse).toBeCloseTo(0.12 * low.direct, 6);
  const high = clearSky(60 * DEG, 2900);
  expect(high.direct).toBeGreaterThanOrEqual(820);
  expect(high.direct).toBeLessThanOrEqual(980);
  expect(high.diffuse).toBeCloseTo(0.12 * high.direct, 6);
  // Higher up and with the sun higher, more light; none with the sun down; finite near the horizon.
  expect(clearSky(30 * DEG, 2900).direct).toBeGreaterThan(low.direct);
  expect(clearSky(0.2 * DEG, 700).direct).toBeGreaterThan(0);
  expect(clearSky(0.2 * DEG, 700).direct).toBeLessThan(clearSky(2 * DEG, 700).direct);
  expect(clearSky(0, 700)).toEqual({ direct: 0, diffuse: 0 });
  expect(clearSky(-10 * DEG, 700)).toEqual({ direct: 0, diffuse: 0 });

  expect(cloudFactor(0)).toBe(1);
  expect(cloudFactor(1)).toBeCloseTo(0.25, 10);
  expect(cloudFactor(0.5)).toBeCloseTo(1 - 0.75 * 0.5 ** 3.4, 10);
});

test('no sun below the horizon', () => {
  const open = flatPoint(1500);
  for (const k of [0, 0.5, 1, 1.1]) {
    expect(lightOnCell(open, 0, sunAtAngles(180, -5), k)).toBe(0);
    const atZero = lightOnCell(open, 0, sunAtAngles(180, 0), k);
    expect(Number.isFinite(atZero)).toBe(true);
    expect(atZero).toBeGreaterThanOrEqual(0);
  }
  // At night (21 December, 00:00 UTC) exactly nothing.
  const night = sunAt(Date.UTC(2026, 11, 21, 0));
  expect(night.elevation).toBeLessThan(0);
  expect(lightOnCell(open, 0, night, 1)).toBe(0);

  // Behind a 20° horizon all round, a sun at 10° gives diffuse light only.
  const walled = flatPoint(1500);
  walled.horizon.fill(20 * DEG);
  walled.skyView[0] = Math.cos(20 * DEG) ** 2;
  for (const az of [0, 100, 180, 359]) {
    const sun = sunAtAngles(az, 10);
    const light = lightOnCell(walled, 0, sun, 1);
    expect(light).toBeCloseTo(diffuseOnly(walled, sun, 1), 6);
    expect(light).toBeGreaterThan(0);
  }

  // Between sectors the horizon is linear in azimuth: 20° due south (sector 8), 0 at sector 9 (202.5°).
  const notch = flatPoint(1500);
  notch.horizon[8] = 20 * DEG;
  const mid = 191.25;                                          // halfway: the horizon stands at 10°
  expect(lightOnCell(notch, 0, sunAtAngles(mid, 9), 1)).toBeCloseTo(diffuseOnly(notch, sunAtAngles(mid, 9), 1), 6);
  expect(lightOnCell(notch, 0, sunAtAngles(mid, 11), 1)).toBeGreaterThan(diffuseOnly(notch, sunAtAngles(mid, 11), 1) + 1);
  // ... and wraps at north: 20° at sector 15 (337.5°), 0 at sector 0.
  const north = flatPoint(1500);
  north.horizon[SECTORS - 1] = 20 * DEG;
  const nnw = 348.75;
  expect(lightOnCell(north, 0, sunAtAngles(nnw, 9), 1)).toBeCloseTo(diffuseOnly(north, sunAtAngles(nnw, 9), 1), 6);
  expect(lightOnCell(north, 0, sunAtAngles(nnw, 11), 1)).toBeGreaterThan(diffuseOnly(north, sunAtAngles(nnw, 11), 1) + 1);
  expect(lightOnCell(north, 0, sunAtAngles(3, 2), 1)).toBeGreaterThan(diffuseOnly(north, sunAtAngles(3, 2), 1));
});

test('slopes facing the sun get more', () => {
  // Noon (CET) on 21 December 2026: the hour from 11:00 UTC, sun near due south at about 19°.
  const hour = Date.UTC(2026, 11, 21, 11);
  const sun = sunAt(hour);
  const ref = sunPosition(new Date(hour + HOUR / 2), GARMISCH.lat, GARMISCH.lon);
  expect(sun.azimuth).toBe(ref.azimuthRad);
  expect(sun.elevation).toBe(ref.elevationRad);
  expect(Math.hypot(sun.x, sun.y, sun.z)).toBeCloseTo(1, 10);
  expect(Math.abs(sun.elevation / DEG - 19)).toBeLessThan(0.7);
  expect(Math.abs(sun.azimuth / DEG - 180)).toBeLessThan(10);

  const south = slopeCell(1200, 30, 180);
  const flat = flatPoint(1200);
  const northSlope = slopeCell(1200, 30, 0);
  for (const k of [1, 0.6]) {
    const [ls, lf, ln] = [lightOnCell(south, 0, sun, k), lightOnCell(flat, 0, sun, k), lightOnCell(northSlope, 0, sun, k)];
    expect(ls).toBeGreaterThan(lf);
    expect(lf).toBeGreaterThan(ln);
    expect(ln).toBeCloseTo(diffuseOnly(northSlope, sun, k), 6);    // the sun at 19° is behind a 30° north slope
    expect(ln).toBeGreaterThan(0);
  }
  // Overcast (k small): almost all of it is diffuse, so the slopes differ little.
  const overcast = 0.2;
  const ratio = lightOnCell(south, 0, sun, overcast) / lightOnCell(flat, 0, sun, overcast);
  expect(ratio).toBeLessThan(1.05);
  // Flat open ground gets exactly the horizontal clear-sky light × k, however low the sun.
  for (const el of [2, 5, 30]) {
    const low = sunAtAngles(150, el);
    const { direct, diffuse } = clearSky(low.elevation, 1200);
    expect(lightOnCell(flat, 0, low, 1)).toBeCloseTo(direct + diffuse, 9);
    expect(lightOnCell(flat, 0, low, 0.7)).toBeCloseTo(0.7 * (direct + diffuse), 9);
  }
  // A slope facing a very low sun gains at most 10 × the horizontal direct light.
  const facingLow = slopeCell(1200, 60, 150);
  const grazing = sunAtAngles(150, 0.5);
  const clearLow = clearSky(grazing.elevation, 1200);
  expect(lightOnCell(facingLow, 0, grazing, 1)).toBeLessThanOrEqual(0.85 * 1.12 * clearLow.direct * 10 + clearLow.direct);
  // More light with a clearer sky.
  expect(lightOnCell(flat, 0, sun, 1)).toBeGreaterThan(lightOnCell(flat, 0, sun, 0.5));
});

test('measured light wins at the summit', () => {
  const sun = sunAt(Date.UTC(2026, 11, 21, 11));
  const clear = clearSky(sun.elevation, SUMMIT.elev);
  const half = 0.5 * (clear.direct + clear.diffuse);
  for (const cloudS of [0, 0.5, 1]) {
    expect(Math.abs(skyFactor(half, cloudS, 0.3, sun, SUMMIT.elev) - 0.5)).toBeLessThanOrEqual(0.03);
  }
  for (const cloudV of [0, 0.4, 1]) {
    expect(skyFactor(half, 0.2, cloudV, sun, VALLEY.elev)).toBeCloseTo(cloudFactor(cloudV), 10);
    expect(skyFactor(half, 0.2, cloudV, sun, 500)).toBeCloseTo(cloudFactor(cloudV), 10);     // below the valley: held
  }
  // Halfway up: halfway between.
  const midElev = (VALLEY.elev + SUMMIT.elev) / 2;
  expect(skyFactor(half, 1, 0, sun, midElev)).toBeCloseTo((0.5 + 1) / 2, 2);
  // Above the summit: held.
  expect(skyFactor(half, 1, 0, sun, 3500)).toBeCloseTo(skyFactor(half, 1, 0, sun, SUMMIT.elev), 10);

  // No measurement, or the sun below 5°: the summit's cloud decides.
  expect(skyFactor(Number.NaN, 0.8, 0, sun, SUMMIT.elev)).toBeCloseTo(cloudFactor(0.8), 10);
  const low = sunAtAngles(120, 4);
  expect(skyFactor(half, 0.8, 0, low, SUMMIT.elev)).toBeCloseTo(cloudFactor(0.8), 10);
  // A measurement above clear sky is held at 1.1; zero gives zero.
  expect(skyFactor(10 * half, 0, 0, sun, SUMMIT.elev)).toBeCloseTo(1.1, 10);
  expect(skyFactor(0, 0, 0, sun, SUMMIT.elev)).toBe(0);
});

test('built horizons shade the right cells at the right time', () => {
  // A 500 m high east–west ridge 1000–1400 m south of a valley cell: it hides the low winter sun at noon, not the June sun.
  const ridge = buildSnowGrid(synthetic(400, 400, (_x, z) => (z >= -200 && z < 200 ? 1500 : 1000)));
  const valley = cellAt(ridge, 0, -1180);
  expect(ridge.elev[valley]).toBe(1000);
  const winterNoon = sunAt(Date.UTC(2026, 11, 21, 11));
  const summerNoon = sunAt(Date.UTC(2026, 5, 21, 11));
  const valleyCell = flatPoint(1000);
  const atValley = (sun: Sun) => {
    const { direct, diffuse } = clearSky(sun.elevation, 1000);
    return { open: lightOnCell(valleyCell, 0, sun, 1), diffuse: 0.15 * (direct + diffuse) * ridge.skyView[valley] };
  };
  expect(lightOnCell(ridge, valley, winterNoon, 1)).toBeCloseTo(atValley(winterNoon).diffuse, 6);
  expect(lightOnCell(ridge, valley, summerNoon, 1)).toBeGreaterThan(atValley(summerNoon).diffuse + 500);
  // North of the ridge's top nothing is hidden: the same winter sun reaches a cell on the far (south) side of the map.
  const south = cellAt(ridge, 0, 1500);
  expect(lightOnCell(ridge, south, winterNoon, 1)).toBeGreaterThan(atValley(winterNoon).open * 0.9);

  // Built 30° slopes facing east and west: on 21 March the east slope is lit at 08:30 UTC and shaded by its own hill at
  // 14:30 UTC, the west slope the other way round; flat ground gets about the same at both times.
  const tan30 = Math.tan(30 * DEG);
  const east = buildSnowGrid(synthetic(128, 128, (x) => 1500 - tan30 * x));
  const west = buildSnowGrid(synthetic(128, 128, (x) => 1500 + tan30 * x));
  const mid = cellAt(east, 0, 0);
  expect(east.nx[mid]).toBeCloseTo(Math.sin(30 * DEG), 3);
  const morning = sunAt(Date.UTC(2026, 2, 21, 8));
  const afternoon = sunAt(Date.UTC(2026, 2, 21, 14));
  expect(morning.azimuth).toBeLessThan(Math.PI);
  expect(afternoon.azimuth).toBeGreaterThan(Math.PI);
  expect(lightOnCell(east, mid, morning, 1)).toBeGreaterThan(1.5 * lightOnCell(east, mid, afternoon, 1));
  expect(lightOnCell(west, mid, afternoon, 1)).toBeGreaterThan(1.5 * lightOnCell(west, mid, morning, 1));
  const flatRatio = lightOnCell(flatPoint(1500), 0, morning, 1) / lightOnCell(flatPoint(1500), 0, afternoon, 1);
  expect(Math.abs(flatRatio - 1)).toBeLessThan(0.15);
});

test('the per-hour clear-sky cache gives the light of the direct formula', () => {
  // The formulas as they were before the cache: pow and sin on every call.
  const oldDirect = (el: number, h: number): number => {
    if (!(el > 0)) return 0;
    const airMass = 1 / Math.sin(Math.max(el, P.airMassMinElevation));
    const a = P.clearSkyHeightGain * (h / 1000);
    return P.solarConstant * ((1 - a) * P.clearSkyTransmittance ** (airMass ** P.clearSkyAirMassExp) + a) * Math.sin(el);
  };
  const oldLight = (g: SnowGrid, i: number, sun: Sun, k: number): number => {
    if (!(sun.elevation > 0)) return 0;
    const kk = k > 0 ? Math.min(k, P.skyFactorMax) : 0;
    const global = kk * oldDirect(sun.elevation, g.elev[i]) * (1 + P.clearSkyDiffuseShare);
    const d = Math.min(1, Math.max(P.diffuseShareMin, P.diffuseShareA - P.diffuseShareB * kk));
    let light = d * global * g.skyView[i];
    const p = sun.azimuth / ((2 * Math.PI) / SECTORS);
    const lo = Math.floor(p);
    const f = p - lo;
    const k0 = ((lo % SECTORS) + SECTORS) % SECTORS;
    const k1 = k0 === SECTORS - 1 ? 0 : k0 + 1;
    const horizon = g.horizon[i * SECTORS + k0] * (1 - f) + g.horizon[i * SECTORS + k1] * f;
    if (sun.elevation > horizon) {
      const facing = g.nx[i] * sun.x + g.ny[i] * sun.y + g.nz[i] * sun.z;
      if (facing > 0) light += (1 - d) * global * Math.min(facing / Math.sin(sun.elevation), P.slopeGainMax);
    }
    return light;
  };
  const close = (a: number, b: number) => Math.abs(a - b) <= 1e-9 * Math.max(Math.abs(b), 1e-300);
  // Cells: open flat, slopes in four directions, one with a horizon.
  const cells: SnowGrid[] = [];
  for (const [slope, aspect] of [[0, 0], [30, 180], [30, 0], [45, 90], [20, 270]]) {
    const g = flatPoint(0);
    g.nx[0] = Math.sin(slope * DEG) * Math.sin(aspect * DEG);
    g.ny[0] = Math.cos(slope * DEG);
    g.nz[0] = -Math.sin(slope * DEG) * Math.cos(aspect * DEG);
    g.horizon.fill(aspect === 90 ? 15 * DEG : 0);
    cells.push(g);
  }
  let bad = 0;
  let lit = 0;
  // Every 7th hour of a year (all elevations and azimuths), heights 0–4000 m, the calls interleaved across hours.
  for (let hour = 0; hour < 8760; hour += 7) {
    const sun = sunAt(Date.UTC(2026, 0, 1) + hour * HOUR);
    const other = sunAt(Date.UTC(2026, 6, 1) + hour * HOUR);
    for (let h = 0; h <= 4000; h += 250) {
      if (!close(clearSky(sun.elevation, h).direct, oldDirect(sun.elevation, h))) bad++;
      if (!close(clearSky(other.elevation, h).direct, oldDirect(other.elevation, h))) bad++;
      for (const g of cells) {
        g.elev[0] = h;
        for (const k of [0.3, 1]) {
          const v = lightOnCell(g, 0, sun, k);
          if (v > 0) lit++;
          if (!close(v, oldLight(g, 0, sun, k))) bad++;
        }
      }
    }
  }
  expect(lit).toBeGreaterThan(10_000);
  expect(bad).toBe(0);
});
