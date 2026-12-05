/**
 * Sunlight for the snow model: where the sun stands, clear-sky light, the cloud factor, the light that reaches a cell's
 * slope in the open (its horizon and sky view included; forest shading is the model's), and the all-sky share of
 * clear-sky light by height from the two stations. lightOnCell and skyFactor run for every cell every hour: they
 * allocate nothing.
 */
import { GARMISCH, direction, sunPosition } from '../sky/sun';
import { SECTORS, type SnowGrid } from './grid';
import { P, SUMMIT, VALLEY } from './params';

const HOUR = 3_600_000;
const SECTOR = (2 * Math.PI) / SECTORS;

/** Where the sun stands: azimuth clockwise from north and elevation (radians), and the unit vector towards it (world axes). */
export interface Sun { azimuth: number; elevation: number; x: number; y: number; z: number }

/** The sun at the middle of the hour starting at `hourStartMs`, seen from the map centre. */
export function sunAt(hourStartMs: number): Sun {
  const { azimuthRad, elevationRad } = sunPosition(new Date(hourStartMs + HOUR / 2), GARMISCH.lat, GARMISCH.lon);
  const d = direction(azimuthRad, elevationRad);
  return { azimuth: azimuthRad, elevation: elevationRad, x: d.x, y: d.y, z: d.z };
}

/** Clear-sky direct light on a horizontal surface (W/m²); 0 with the sun at or below the true horizon. */
function directHorizontal(elevationRad: number, heightM: number): number {
  if (!(elevationRad > 0)) return 0;
  const airMass = 1 / Math.sin(Math.max(elevationRad, P.airMassMinElevation));
  const a = P.clearSkyHeightGain * (heightM / 1000);
  const normal = P.solarConstant * ((1 - a) * P.clearSkyTransmittance ** (airMass ** P.clearSkyAirMassExp) + a);
  return normal * Math.sin(elevationRad);
}

/** Clear-sky light on a horizontal surface at `heightM` (W/m²): direct, and diffuse = 12% of it. Nothing with the sun down. */
export function clearSky(elevationRad: number, heightM: number): { direct: number; diffuse: number } {
  const direct = directHorizontal(elevationRad, heightM);
  return { direct, diffuse: P.clearSkyDiffuseShare * direct };
}

/** Kasten–Czeplak: the share of clear-sky light that comes through a cloud cover of `cloud` (0..1). */
export function cloudFactor(cloud: number): number {
  const c = cloud < 0 ? 0 : cloud > 1 ? 1 : cloud;
  return 1 - P.cloudFactorA * c ** P.cloudFactorB;
}

/**
 * Light (W/m²) reaching cell i in the open, k being the all-sky share of clear-sky light (0..1.1). Of the all-sky light,
 * the share d = clamp(1.4 − 1.6·k, 0.15, 1) is diffuse and reaches the cell × its sky view; the rest is direct and
 * reaches it only with the sun above the cell's horizon in its direction (linear between sectors) and in front of the
 * slope, gaining min(n·s / sin(elevation), 10): flat ground gets exactly the horizontal direct light. Exactly 0 with the
 * sun at or below the true horizon.
 */
export function lightOnCell(g: SnowGrid, i: number, sun: Sun, k: number): number {
  if (!(sun.elevation > 0)) return 0;
  const kk = k > 0 ? Math.min(k, P.skyFactorMax) : 0;
  const global = kk * directHorizontal(sun.elevation, g.elev[i]) * (1 + P.clearSkyDiffuseShare);
  const d = Math.min(1, Math.max(P.diffuseShareMin, P.diffuseShareA - P.diffuseShareB * kk));
  let light = d * global * g.skyView[i];

  const p = sun.azimuth / SECTOR;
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
}

/**
 * The all-sky share of clear-sky light for a cell at height `elev`. At the summit it is the measured `solarS` over clear
 * sky (held to 0..1.1) when the sun is at least 5° up and solarS is a number, else the summit's cloud factor; in the
 * valley it is the valley's cloud factor; between the stations linear in height, held beyond them.
 */
export function skyFactor(solarS: number, cloudS: number, cloudV: number, sun: Sun, elev: number): number {
  const kV = cloudFactor(cloudV);
  let kS: number;
  if (sun.elevation >= P.measuredLightMinElevation && Number.isFinite(solarS)) {
    const clear = directHorizontal(sun.elevation, SUMMIT.elev) * (1 + P.clearSkyDiffuseShare);
    kS = Math.min(P.skyFactorMax, Math.max(0, solarS / clear));
  } else {
    kS = cloudFactor(cloudS);
  }
  const t = Math.min(1, Math.max(0, (elev - VALLEY.elev) / (SUMMIT.elev - VALLEY.elev)));
  return kV + (kS - kV) * t;
}
