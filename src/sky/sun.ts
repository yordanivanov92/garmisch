/**
 * Sun position and the lighting parameters derived from it. Pure maths, no rendering imports:
 * the renderer turns LightingParams into lights, sky and fog.
 */

const DEG = Math.PI / 180;

export const GARMISCH = { lat: 47.49, lon: 11.09 };

/**
 * Solar azimuth (radians, clockwise from north, in [0, 2π)) and geometric elevation (radians,
 * no refraction) for a moment and place, using the NOAA low-accuracy formulas: declination and
 * equation of time from the fractional year.
 */
export function sunPosition(date: Date, latDeg: number, lonDeg: number): { azimuthRad: number; elevationRad: number } {
  const year = date.getUTCFullYear();
  const isLeap = (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
  const dayOfYear = Math.floor((date.getTime() - Date.UTC(year, 0, 1)) / 86_400_000) + 1;
  const utcMinutes = date.getUTCHours() * 60 + date.getUTCMinutes() + date.getUTCSeconds() / 60 + date.getUTCMilliseconds() / 60_000;
  const g = (2 * Math.PI / (isLeap ? 366 : 365)) * (dayOfYear - 1 + (utcMinutes / 60 - 12) / 24);

  const eqTimeMin = 229.18 * (0.000075 + 0.001868 * Math.cos(g) - 0.032077 * Math.sin(g)
    - 0.014615 * Math.cos(2 * g) - 0.040849 * Math.sin(2 * g));
  const decl = 0.006918 - 0.399912 * Math.cos(g) + 0.070257 * Math.sin(g) - 0.006758 * Math.cos(2 * g)
    + 0.000907 * Math.sin(2 * g) - 0.002697 * Math.cos(3 * g) + 0.00148 * Math.sin(3 * g);

  const trueSolarMin = utcMinutes + eqTimeMin + 4 * lonDeg;
  const hourAngle = (trueSolarMin / 4 - 180) * DEG;
  const lat = latDeg * DEG;

  const sinEl = Math.sin(lat) * Math.sin(decl) + Math.cos(lat) * Math.cos(decl) * Math.cos(hourAngle);
  const elevationRad = Math.asin(Math.max(-1, Math.min(1, sinEl)));
  // Azimuth measured from south towards west, then turned to clockwise-from-north.
  const fromSouth = Math.atan2(Math.sin(hourAngle),
    Math.cos(hourAngle) * Math.sin(lat) - Math.tan(decl) * Math.cos(lat));
  let azimuthRad = fromSouth + Math.PI;
  azimuthRad -= 2 * Math.PI * Math.floor(azimuthRad / (2 * Math.PI));
  return { azimuthRad, elevationRad };
}

/** Everything the renderer needs for one sun height. Colours are 0xRRGGBB. */
export interface LightingParams {
  lightDir: { x: number; y: number; z: number }; // unit vector towards the light, world axes (x east, y up, z south)
  sunColor: number; sunIntensity: number; hemiSky: number; hemiGround: number; hemiIntensity: number;
  skyTop: number; skyHorizon: number; fogColor: number; isNight: boolean;
}

type Look = Omit<LightingParams, 'lightDir' | 'isNight'>;

const DAY: Look = { sunColor: 0xffe0b8, sunIntensity: 3.1, hemiSky: 0xc6dcff, hemiGround: 0xa3add0, hemiIntensity: 1.9,
  skyTop: 0x3f86d8, skyHorizon: 0xcfe2f4, fogColor: 0xb9d3ee };
/**
 * The low winter afternoon sun a few degrees up: golden light, and less of the sky's light, so its long shadows read
 * blue against the warm lit snow instead of the noon fill washing both into one grey.
 */
const GOLDEN: Look = { sunColor: 0xffbc7c, sunIntensity: 2.7, hemiSky: 0xbcd2fa, hemiGround: 0x9a98b8, hemiIntensity: 1.55,
  skyTop: 0x4a7cc8, skyHorizon: 0xf4caa8, fogColor: 0xd8c8cc };
/** Sun on the horizon: warm orange light, pink-orange horizon. */
const LOW_SUN: Look = { sunColor: 0xff9a5c, sunIntensity: 1.7, hemiSky: 0xe0b8c8, hemiGround: 0x8a7f9a, hemiIntensity: 1.25,
  skyTop: 0x4a6fb0, skyHorizon: 0xffb48a, fogColor: 0xe8b8a8 };
/**
 * Sun-to-moon hand-over: the direct light is out here, already in the moon's cool colour,
 * so the switch to the moon's direction does not show. The sky light keeps the scene brighter
 * than the moonlit night that follows.
 */
const DUSK: Look = { sunColor: 0xa4b0ec, sunIntensity: 0, hemiSky: 0x8f8fbf, hemiGround: 0x5a5a7a, hemiIntensity: 1.6,
  skyTop: 0x2c3f78, skyHorizon: 0xc08a98, fogColor: 0x8c86a8 };
/** Moonlit night: cool blue light, deep-blue sky that is dark but not black. */
const NIGHT: Look = { sunColor: 0x9fb8ff, sunIntensity: 0.7, hemiSky: 0x6680c0, hemiGround: 0x46547e, hemiIntensity: 0.9,
  skyTop: 0x0d1a3f, skyHorizon: 0x2a3f72, fogColor: 0x24365f };

/** Looks by sun elevation (degrees), highest first; constant beyond either end, linear in between. */
const KEYS: ReadonlyArray<readonly [number, Look]> = [[10, DAY], [4, GOLDEN], [0, LOW_SUN], [-2, DUSK], [-6, NIGHT]];

/** Below this sun elevation (degrees) it is night and the moon provides the direct light. */
const NIGHT_BELOW_DEG = -2;
/** Lowest elevation the daytime light direction may take, so shadows stay finite. */
const MIN_DAY_LIGHT_EL_DEG = 8;
const MOON_AZIMUTH_DEG = 135; // south-east
const MOON_ELEVATION_DEG = 35;

function lerp(a: number, b: number, t: number): number {
  return a + (b - a) * t;
}

function lerpColor(a: number, b: number, t: number): number {
  let out = 0;
  for (const shift of [16, 8, 0]) out |= Math.round(lerp((a >> shift) & 0xff, (b >> shift) & 0xff, t)) << shift;
  return out;
}

function lookAt(elevDeg: number): Look {
  if (elevDeg >= KEYS[0][0]) return { ...KEYS[0][1] };
  for (let i = 1; i < KEYS.length; i++) {
    const [eHi, hi] = KEYS[i - 1];
    const [eLo, lo] = KEYS[i];
    if (elevDeg >= eLo) {
      const t = (eHi - elevDeg) / (eHi - eLo);
      return {
        sunColor: lerpColor(hi.sunColor, lo.sunColor, t), sunIntensity: lerp(hi.sunIntensity, lo.sunIntensity, t),
        hemiSky: lerpColor(hi.hemiSky, lo.hemiSky, t), hemiGround: lerpColor(hi.hemiGround, lo.hemiGround, t),
        hemiIntensity: lerp(hi.hemiIntensity, lo.hemiIntensity, t),
        skyTop: lerpColor(hi.skyTop, lo.skyTop, t), skyHorizon: lerpColor(hi.skyHorizon, lo.skyHorizon, t),
        fogColor: lerpColor(hi.fogColor, lo.fogColor, t),
      };
    }
  }
  return { ...KEYS[KEYS.length - 1][1] };
}

/** Unit vector towards a point at azimuth (clockwise from north) and elevation, world axes x east, y up, z south. */
export function direction(azimuthRad: number, elevationRad: number): { x: number; y: number; z: number } {
  const c = Math.cos(elevationRad);
  return { x: c * Math.sin(azimuthRad), y: Math.sin(elevationRad), z: -c * Math.cos(azimuthRad) };
}

/**
 * Lighting for a sun position. Full day at elevation >= 10°, golden light by 4°, warm low sun down to the horizon,
 * fading to its dimmest at -2°, where the direct light hands over to a fixed moon from the
 * south-east; the moon brightens to the moonlit night look, complete by -6°, while the sky light
 * fades so the scene as a whole only ever darkens. Every value except isNight and the light
 * direction changes continuously with elevation.
 */
export function lightingFor(azimuthRad: number, elevationRad: number): LightingParams {
  const elevDeg = elevationRad / DEG;
  const isNight = elevDeg < NIGHT_BELOW_DEG;
  const lightDir = isNight
    ? direction(MOON_AZIMUTH_DEG * DEG, MOON_ELEVATION_DEG * DEG)
    : direction(azimuthRad, Math.max(elevationRad, MIN_DAY_LIGHT_EL_DEG * DEG));
  return { lightDir, ...lookAt(elevDeg), isNight };
}

/** How much of the day's colour grade (post/pipeline.ts) a sun height has: all of it down to the horizon, half where the
 *  moon takes over, none 4 degrees below; moonlight gets none. */
export function dayGrade(elevationRad: number): number {
  const t = Math.min(Math.max(1 - elevationRad / (2 * NIGHT_BELOW_DEG * DEG), 0), 1);
  return t * t * (3 - 2 * t);
}
