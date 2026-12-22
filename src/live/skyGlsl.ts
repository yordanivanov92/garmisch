/**
 * The live sky's shared shader code (src/live/skyLayer.ts draws the cloud shells and fills the uniforms): one include
 * that every opaque material of the map takes (terrain and its floor, trees and their cards, buildings, lifts and their
 * cables, figures), so cloud shadows and slab fog fall on all of them alike.
 *
 *   float cloudShadow(vec3 worldPos)   the share of the direct light left at a surface: the layers' noise field projected
 *                                      along the light, at most SKY_DRAW.shadowMax darker (1 with no layers).
 *   vec3 slabFog(vec3 colour, vec3 worldPos, vec3 eye)
 *                                      fog and low stratus (a sea of fog, the summit in cloud) as analytic slabs: the
 *                                      surface fades into the fog colour with the length of the view ray inside the
 *                                      slab, whose top is varied by the noise field (the colour unchanged with none).
 *
 * The layer table (SKY_LAYERS rows, filled by the sky layer each frame; uSkyCount 0 = no live sky, and every function
 * returns its input unchanged, so the picture is the one without the live sky):
 *   uSkyL0[i] = base (m), top (m), noise threshold for the cover, shell optical depth at full density
 *   uSkyL1[i] = shell weight, slab weight, slab density (1/m), shadow weight
 *   uSkyL2[i] = noise offsets (texture coordinates) of the two noise lookups, from the drift at the layer's height
 *   uSkyL3[i] = phases of the large waves, profile shift (puffs narrower towards the top), and unused
 *   uSkyL4[i] = where the line of sight to the target crosses the layer (x, z: the clear window's centre for its shells),
 *               its cover, and unused
 * Seen from above, a layer's opacity is capped (SKY_DRAW.aboveCap) and opens towards the point looked at (the clear
 * window, uSkyView.z): the map stays readable under an overcast (review focus 1).
 *
 * Rain and snow (src/live/precipLayer.ts fills their uniforms; uPrecipOn.x 0 = none, and the colour is unchanged):
 *   vec3 precipVeil(vec3 colour, vec3 worldPos, vec3 eye)
 *                                      the air between the eye and the surface, below the veil's top (the cloud base),
 *                                      veiled where the radar field has precipitation, by its strength and the ray's
 *                                      length through the wet air: grey shafts for rain, a white, nearly even veil for snow.
 * Its field (precipFieldGlsl, shared with the near particles) is the veil's strength at the radar's rates at the shown
 * time, smoothed between cell centres, even and drawn as shafts (precipLayer.ts); the snow share by height is a table of the
 * stations' wet-bulb split (precipCore.ts snowShareAt).
 */
import { DataTexture, RedFormat, UnsignedByteType, Vector3, Vector4, Color, type IUniform, type Material, type Texture } from 'three';
import { P, SUMMIT, VALLEY } from '../snow/params';

/** Every number of the sky's drawing. "Brief" marks a value the task brief gives. */
export const SKY_DRAW = Object.freeze({
  /** Rows of the layer table: the layers drawn or casting shadows, thickest covers first. */
  layers: 4,
  /** Cloud shadows darken the direct light by at most this share. Brief. */
  shadowMax: 0.6,
  /** Seen from above, a layer's total opacity is at most this. Brief. */
  aboveCap: 0.55,
  /**
   * With the eye inside a layer, its opacity rises from aboveCap (at the top) to at most this (at the base), and on to
   * none below the base over insideFadeM: the map never vanishes into white while the eye passes through a deck.
   */
  insideCap: 0.85, insideFadeM: 300,
  /** ... but while the point looked at lies below the layer (the view looks down out of it), the cap from above
   *  holds inside it too, reached as the target goes from targetBelowM under the base to farther below: a camera in
   *  the summit cloud still shows the map below it. */
  targetBelowM: 200,
  /** The clear window seen from above: this times the view's ground width at full zoom-out, none below windowFromM
   *  of camera distance (brief); clear within windowCore of its radius, the layer's whole opacity at its edge. In
   *  between, its radius grows with the square root of how far the view is zoomed out (a window a few hundred metres
   *  wide would be a dark hole in the cloud, not a view through it), and it opens fully once the view is windowOpenOut
   *  of the way out (at about 9 km), from not at all at windowFromM. Its edge is roughened by the clouds' own noise
   *  (the distance to its centre scaled by up to ± windowRough): a gap in the clouds, not a round hole. */
  windowScale: 1.5, windowFromM: 3000, windowCore: 0.3, windowOpenOut: 0.2, windowRough: 0.35,
  /** Where terrain rises through a shell, the shell fades over this much height (m; brief), and farther off over
   *  farSoft more per metre of distance from the eye: 60 m is a few pixels at 4 km but under one at 15 km, where a
   *  cloud would end in a line against the mountain behind it (the slab's soft top likewise). */
  terrainFadeM: 60, farSoft: 0.015,
  /** A slab's base widens faster with distance (m per m): seen from below, far off, a dense base meets the mountain
   *  faces nearly edge-on, and only a wide band keeps it from reading as a line. */
  farSoftBase: 0.05,
  /** The shells reach this far beyond the map (m; brief), fading out over the last edgeFadeM. */
  beyondM: 15_000, edgeFadeM: 5000,
  /** The slab's top is varied by ± this much (m) by the noise field. Brief. */
  slabTopNoiseM: 40,
  /** Density in a slab falls to none over this much height below its top and above its base (m): soft top and base
   *  (each widened farther off by farSoft, and at most half the slab). The base too is varied by ± slabTopNoiseM. */
  slabTopSoftM: 80,
  /** Fog base when the layer gives none (the valley station, m). Brief. */
  fogBaseM: 719,
  /** Direct sun under a closed deck, of the clear sky's. Brief. */
  sunUnderDeck: 0.35,
  /** The sky colour moves this far towards grey under a closed deck. */
  greyUnderDeck: 0.85,
  /** Visibility below this (m) raises the haze (brief), up to hazeMax times at hazeFullM. */
  hazeFromM: 5000, hazeFullM: 500, hazeMax: 1.8,
  /** The noise field: two lookups of one tiling texture (periods in m; the second turned by turnDeg) and two large
   *  waves (periods in m), weighted. Their periods share no small multiple, so the field shows no repeat. */
  periodA: 9700, periodB: 3130, turnDeg: 37, waveA: 23_000, waveB: 31_000,
  weightA: 0.55, weightB: 0.3, weightC: 0.15,
  /** Softness of a cloud's edge, in noise units: its edges soft (brief), its shadow's softer. */
  edgeSoft: 0.07, shadowSoft: 0.1,
  /** Optical depth of a layer at full density, by kind: thick low cloud, altostratus, thin cirrus; fog and stratus. */
  tauLow: 4, tauMid: 2.5, tauHigh: 0.9, tauSlab: 4,
  /** Puffs narrow towards a layer's top by this much threshold (noise units) at no cover; none for a closed deck. */
  profile: 0.16,
  /** A layer's pattern is shifted by its base height times these (m per m): two layers apart in height do not repeat
   *  each other's puffs, and a layer that rises moves its pattern on smoothly. */
  baseShiftX: 7.3, baseShiftZ: 3.1,
});

export const SKY_LAYERS = SKY_DRAW.layers;

/** Every number of the rain and snow's drawing. "Brief" marks a value the task brief gives. */
export const PRECIP_DRAW = Object.freeze({
  /** The encoding of a rate r (mm/h), 0..1, in which changes of the radar are told: ln(1 + r / encR0) /
   *  ln(1 + encRMax / encR0), so light rates keep their steps in a byte. */
  encR0: 0.02, encRMax: 100,
  /** The veil is just visible at visibleMmH and heavy at heavyMmH (brief); below noneMmH it fades to none. */
  visibleMmH: 0.1, heavyMmH: 5, noneMmH: 0.03,
  /** The veil's strength at visibleMmH, of its strength at heavyMmH (and above). */
  visibleStrength: 0.06,
  /** Extinction at full strength (1/m). */
  sigma: 1 / 5000,
  /** The most opacity a veil takes, softly reached with the ray's length: capLight for the faintest precipitation, rising
   *  with the strength's square towards veilCap, so that light, moderate and heavy stay apart however long the ray, and the
   *  map readable in heavy snow. It levels out into veilCap where the square is capAt (heavy rain's densest shafts), so no
   *  shaft is cut off at one grey. A shaft counts as at most shaftMost times the strength. */
  capLight: 0.05, veilCap: 0.5, capAt: 1.6, shaftMost: 1.4,
  /** The veil thins out over this much height towards topAboveM above its top (m): no flat upper edge. */
  topSoftM: 1000, topAboveM: 60,
  /** The veil is summed over upright slabs of the air, slabM thick and fixed in the world, across whichever of the x and
   *  z axes the ray runs along more; both are taken and blended where the two differ by less than turnBand (of the ray's
   *  length over ground), so nothing jumps as the view turns. At most slabs of them, and the rest of a longer ray in
   *  restSteps even steps. Usually 5 to 10 lookups of the field a fragment, 15 at most (twice that in the band). */
  slabM: 800, slabs: 12, restSteps: 3, turnBand: 0.1,
  /** The shafts (precipLayer.ts makes them): fallSlantMost limits their slant with the wind (m per m of height; the field
   *  is the radar's where the shaft is slantFromM high), rainShafts and snowShafts how deep they go (of the field's own);
   *  looking down along them they vanish, and within shaftNearM of the eye they fade (a smear across the picture). Behind
   *  shaftDeepM of the rain's air (from the first to the second) only shaftDeep of them is left: far rain is one behind the
   *  other, and shafts at full depth there stood as hard grey plates against the sky. */
  rainShafts: 1, snowShafts: 0.2, fallSlantMost: 0.35, slantFromM: 1500, shaftNearM: 2500, shaftDeepM: [2500, 8000], shaftDeep: 0.3,
  /** The shafts' share of the field's first channel: a shaft is at most this many times its surroundings' mean. */
  shaftPeak: 3,
  /** Fall speeds (m/s). */
  fallRain: 6, fallSnow: 1.2,
  /** Particles: the share of them shown at visibleMmH (all at heavyMmH), rising with the strength to this power. */
  particlesAtVisible: 0.1, particlesPower: 1.4,
  /** The snow share's table: this many heights evenly from the stations' lapse range's foot to its top (snow/weather.ts
   *  lapse: P.lapseExtendM beyond either station, held beyond). */
  shareRows: 8,
  shareFromM: VALLEY.elev - P.lapseExtendM, shareToM: SUMMIT.elev + P.lapseExtendM,
});

const ENC_K = Math.log(1 + PRECIP_DRAW.encRMax / PRECIP_DRAW.encR0);
/** A rate (mm/h) encoded 0..1 (PRECIP_DRAW.encR0). */
export function encodeRate(r: number): number {
  return r > 0 ? Math.min(Math.log(1 + r / PRECIP_DRAW.encR0) / ENC_K, 1) : 0;
}
/** The rate (mm/h) of an encoded value. */
export function decodeRate(e: number): number {
  return PRECIP_DRAW.encR0 * (Math.exp(e * ENC_K) - 1);
}
/** The veil's strength for a rate (mm/h), 0..1: none below noneMmH, visibleStrength at visibleMmH, 1 from heavyMmH,
 *  logarithmic between. The field holds it, so the shader takes no logarithm. */
export function veilStrength(r: number): number {
  const D = PRECIP_DRAW;
  const t = Math.min(Math.max(Math.log(r / D.visibleMmH) / Math.log(D.heavyMmH / D.visibleMmH), 0), 1);
  return smoothstep(D.noneMmH, D.visibleMmH, r) * (D.visibleStrength + (1 - D.visibleStrength) * t);
}
/** The share of the particles shown for a veil's strength (veilStrength), 0..1 (as precipDensity). */
export function particleDensity(strength: number): number {
  const D = PRECIP_DRAW, v = D.visibleStrength;
  return D.particlesAtVisible * Math.min(strength / v, 1) + (1 - D.particlesAtVisible) * Math.max((strength - v) / (1 - v), 0) ** D.particlesPower;
}
/** The opacity of a veil of optical depth tau whose mean strength is st (as precipSeen). */
export function veilSeen(tau: number, st: number): number {
  const D = PRECIP_DRAW;
  const low = Math.max(1 - (st * st) / D.capAt, 0), cap = D.veilCap + (D.capLight - D.veilCap) * low * low;
  return cap * (1 - Math.exp(-tau / cap));
}
/** The heights (m) of the snow share's table. */
export const SHARE_HEIGHTS: readonly number[] = Array.from({ length: PRECIP_DRAW.shareRows },
  (_, k) => PRECIP_DRAW.shareFromM + ((PRECIP_DRAW.shareToM - PRECIP_DRAW.shareFromM) * k) / (PRECIP_DRAW.shareRows - 1));
/** The snow share at height y from the table (as precipSnow). The table holds the wet-bulb split unclamped
 *  (precipCore.ts snowShareRaw), which is close to straight between its heights; the share is clamped after it. */
export function shareFromTable(table: ArrayLike<number>, y: number): number {
  const D = PRECIP_DRAW;
  const f = Math.min(Math.max(((y - D.shareFromM) / (D.shareToM - D.shareFromM)) * (D.shareRows - 1), 0), D.shareRows - 1);
  const k = Math.min(Math.floor(f), D.shareRows - 2);
  return Math.min(Math.max(table[k] + (table[k + 1] - table[k]) * (f - k), 0), 1);
}

const f = (v: number): string => (Number.isInteger(v) ? v.toFixed(1) : String(v));
const TURN = (SKY_DRAW.turnDeg * Math.PI) / 180;

/** The uniforms the include reads: one object, shared by every material that takes the include. */
export interface SkyUniforms {
  uSkyNoise: IUniform<Texture>;
  uSkyCount: IUniform<number>;
  uSkyL0: IUniform<Vector4[]>; uSkyL1: IUniform<Vector4[]>; uSkyL2: IUniform<Vector4[]>; uSkyL3: IUniform<Vector4[]>;
  uSkyL4: IUniform<Vector4[]>;
  /** Towards the light (world). */
  uSkySun: IUniform<Vector3>;
  /** The target's x and z, the clear window's radius (m; 0: none), and a test mode (1: clouds and fog drawn magenta,
   *  2: surfaces show their cloud shadow alone; 0: off). */
  uSkyView: IUniform<Vector4>;
  /** How far the clear window is open, 0..1. */
  uSkyOpen: IUniform<number>;
  /** The height of the point looked at (m). */
  uSkyTargetY: IUniform<number>;
  /** The fog's colour (as the haze's: linear). */
  uSkyFogColour: IUniform<Color>;
  /** Rain and snow: the field, smoothed between cell centres (outside it none): the veil's strength drawn as shafts, over
   *  shaftPeak, and even. */
  uPrecipField: IUniform<Texture>;
  /** The field's texture coordinates from world (x, z): u = U.x x + U.y z + U.z, v likewise. */
  uPrecipU: IUniform<Vector3>; uPrecipV: IUniform<Vector3>;
  /** The snow share at SHARE_HEIGHTS, unclamped (shareFromTable). */
  uPrecipShare: IUniform<number[]>;
  /** On (1) or not (0), the veil's top (m), a test mode (1: the veil drawn magenta at its opacity; 2: no veil, the
   *  particles magenta), how far all of it is faded away (0: not at all). */
  uPrecipOn: IUniform<Vector4>;
  /** The veil's colours (as the fog's: linear), for rain and for snow; how far the shafts lean (m per m of height, x and
   *  z: the wind over the fall). */
  uPrecipRain: IUniform<Color>; uPrecipSnow: IUniform<Color>; uPrecipWind: IUniform<Vector3>;
}

function placeholderNoise(): DataTexture {
  const t = new DataTexture(new Uint8Array([128]), 1, 1, RedFormat, UnsignedByteType);
  t.needsUpdate = true;
  return t;
}

const rows = (): Vector4[] => Array.from({ length: SKY_LAYERS }, () => new Vector4());

function placeholderField(): DataTexture {
  const t = new DataTexture(new Uint8Array([0]), 1, 1, RedFormat, UnsignedByteType);
  t.needsUpdate = true;
  return t;
}

/** The one set of sky uniforms (the sky layer writes it; with no sky layer, or no layers, nothing changes). */
export const SKY_UNIFORMS: SkyUniforms = {
  uSkyNoise: { value: placeholderNoise() },
  uSkyCount: { value: 0 },
  uSkyL0: { value: rows() }, uSkyL1: { value: rows() }, uSkyL2: { value: rows() }, uSkyL3: { value: rows() },
  uSkyL4: { value: rows() },
  uSkySun: { value: new Vector3(0, 1, 0) },
  uSkyView: { value: new Vector4(0, 0, 0, 0) },
  uSkyOpen: { value: 0 },
  uSkyTargetY: { value: 0 },
  uSkyFogColour: { value: new Color(1, 1, 1) },
  uPrecipField: { value: placeholderField() },
  uPrecipU: { value: new Vector3() }, uPrecipV: { value: new Vector3() },
  uPrecipShare: { value: new Array<number>(PRECIP_DRAW.shareRows).fill(0) },
  uPrecipOn: { value: new Vector4(0, 0, 0, 0) },
  uPrecipRain: { value: new Color(0.5, 0.5, 0.5) }, uPrecipSnow: { value: new Color(1, 1, 1) }, uPrecipWind: { value: new Vector3() },
};

/**
 * The radar field and its snow share as GLSL, for the veil (in skyGlsl) and the near particles (precipLayer.ts):
 *   vec2 precipField(vec2 xz)     the veil's strength at world (x, z), as shafts and even (0 outside the radar's box)
 *   float precipDensity(float s)  the particles' share at an even strength s (particleDensity)
 *   float precipSnow(float y)     the snow share at height y (shareFromTable)
 */
export const precipFieldGlsl = /* glsl */ `
uniform sampler2D uPrecipField;
uniform vec3 uPrecipU;
uniform vec3 uPrecipV;
uniform float uPrecipShare[${PRECIP_DRAW.shareRows}];
uniform vec4 uPrecipOn;

vec2 precipField(vec2 xz) {
  return texture2D(uPrecipField, vec2(dot(uPrecipU.xy, xz) + uPrecipU.z, dot(uPrecipV.xy, xz) + uPrecipV.z)).rg * vec2(${f(PRECIP_DRAW.shaftPeak)}, 1.0);
}
float precipDensity(float s) {
  return ${f(PRECIP_DRAW.particlesAtVisible)} * min(s * ${f(1 / PRECIP_DRAW.visibleStrength)}, 1.0)
    + ${f(1 - PRECIP_DRAW.particlesAtVisible)} * pow(max((s - ${f(PRECIP_DRAW.visibleStrength)}) * ${f(1 / (1 - PRECIP_DRAW.visibleStrength))}, 0.0), ${f(PRECIP_DRAW.particlesPower)});
}
float precipSnow(float y) {
  float f = clamp((y - ${f(PRECIP_DRAW.shareFromM)}) * ${f((PRECIP_DRAW.shareRows - 1) / (PRECIP_DRAW.shareToM - PRECIP_DRAW.shareFromM))}, 0.0, ${f(PRECIP_DRAW.shareRows - 1)});
  int k = int(min(floor(f), ${f(PRECIP_DRAW.shareRows - 2)}));
  return clamp(mix(uPrecipShare[k], uPrecipShare[k + 1], f - float(k)), 0.0, 1.0);
}
`;

/** The include: uniforms, the noise field, the cap and window, cloudShadow and slabFog. */
export const skyGlsl = /* glsl */ `
#define SKY_LAYERS ${SKY_LAYERS}
uniform sampler2D uSkyNoise;
uniform int uSkyCount;
uniform vec4 uSkyL0[SKY_LAYERS];
uniform vec4 uSkyL1[SKY_LAYERS];
uniform vec4 uSkyL2[SKY_LAYERS];
uniform vec4 uSkyL3[SKY_LAYERS];
uniform vec4 uSkyL4[SKY_LAYERS];
uniform vec3 uSkySun;
uniform vec4 uSkyView;
uniform float uSkyOpen;
uniform float uSkyTargetY;
uniform vec3 uSkyFogColour;
uniform vec3 uPrecipRain;
uniform vec3 uPrecipSnow;
uniform vec3 uPrecipWind;
${precipFieldGlsl}

// The noise field of layer i at world (x, z): two lookups of the tiling texture and two large waves, all moved by the
// layer's drift.
float skyNoise(int i, vec2 xz) {
  const mat2 turn = mat2(${f(Math.cos(TURN))}, ${f(Math.sin(TURN))}, ${f(-Math.sin(TURN))}, ${f(Math.cos(TURN))});
  vec2 a = xz * ${f(1 / SKY_DRAW.periodA)} + uSkyL2[i].xy;
  vec2 b = turn * xz * ${f(1 / SKY_DRAW.periodB)} + uSkyL2[i].zw;
  float c = 0.5 + 0.5 * sin(xz.x * ${f((2 * Math.PI) / SKY_DRAW.waveA)} + xz.y * ${f((2 * Math.PI) / SKY_DRAW.waveA / 3)} + uSkyL3[i].x)
    * sin(xz.y * ${f((2 * Math.PI) / SKY_DRAW.waveB)} - xz.x * ${f((2 * Math.PI) / SKY_DRAW.waveB / 4)} + uSkyL3[i].y);
  return ${f(SKY_DRAW.weightA)} * texture2D(uSkyNoise, a).r + ${f(SKY_DRAW.weightB)} * texture2D(uSkyNoise, b).r
    + ${f(SKY_DRAW.weightC)} * c;
}

// Cloud density 0..1 of layer i at (x, z): the noise thresholded by the cover (soft edges of half-width soft); shift
// raises the threshold (towards a puff's top).
float skyDensity(int i, vec2 xz, float soft, float shift) {
  float t = uSkyL0[i].z + shift;
  return smoothstep(t - soft, t + soft, skyNoise(i, xz));
}

// The most opacity layer i may have seen from eye height y: capped from above and while inside (as from above while
// the target lies below the layer), none below.
float skyCap(int i, float y) {
  float b = uSkyL0[i].x, t = uSkyL0[i].y;
  float inside = mix(${f(SKY_DRAW.insideCap)}, ${f(SKY_DRAW.aboveCap)}, 1.0 - smoothstep(b - ${f(2 * SKY_DRAW.targetBelowM)}, b - ${f(SKY_DRAW.targetBelowM)}, uSkyTargetY));
  if (y >= t) return ${f(SKY_DRAW.aboveCap)};
  if (y >= b) return mix(inside, ${f(SKY_DRAW.aboveCap)}, (y - b) / max(t - b, 1.0));
  return mix(1.0, inside, smoothstep(b - ${f(SKY_DRAW.insideFadeM)}, b, y));
}

// Opacity op of layer i as seen from eye: softly capped (skyCap), and opened towards centre within the clear window
// as far as the eye is above the layer and the window is open; n (0..1, the layer's noise there) roughens its edge.
float skySeen(int i, float op, vec3 eye, vec2 xz, vec2 centre, float n) {
  float cap = skyCap(i, eye.y);
  float seen = cap * (1.0 - pow(max(1.0 - op, 0.0), 1.0 / cap));
  float r = uSkyView.z;
  if (r > 0.0) {
    float above = smoothstep(uSkyL0[i].x, uSkyL0[i].y, eye.y) * uSkyOpen;
    float dist = distance(xz, centre) * (1.0 + ${f(2 * SKY_DRAW.windowRough)} * (n - 0.5));
    seen *= mix(1.0, smoothstep(${f(SKY_DRAW.windowCore)} * r, r, dist), above);
  }
  return seen;
}

// The share of the direct light left at p under the layers' shadows: at most ${SKY_DRAW.shadowMax * 100} % darker.
float cloudShadow(vec3 p) {
  // none in the test mode that reads the clouds' opacity
  if (uSkyCount == 0 || abs(uSkyView.w - 1.0) < 0.5) return 1.0;
  float left = 1.0;
  for (int i = 0; i < SKY_LAYERS; i++) {
    if (i >= uSkyCount) break;
    float w = uSkyL1[i].w;
    float b = uSkyL0[i].x, t = uSkyL0[i].y;
    float above = clamp((t - p.y) / max(t - b, 1.0), 0.0, 1.0);
    if (w <= 0.0 || above <= 0.0) continue;
    // the layer's middle (or p's height, inside it), reached along the light
    float h = max(0.5 * (b + t) - p.y, 0.0);
    vec2 q = p.xz + uSkySun.xz * (h / max(uSkySun.y, 0.1));
    left *= 1.0 - w * above * skyDensity(i, q, ${f(SKY_DRAW.shadowSoft)}, 0.0);
  }
  return 1.0 - ${f(SKY_DRAW.shadowMax)} * (1.0 - left);
}

// Integral of the slab's density profile (1 below top - s, falling smoothly to 0 at top) from -infinity to y,
// relative: F(y) = y below the soft band, then the integral of 1 - smoothstep.
float skySlabF(float y, float top, float s) {
  float u = clamp((y - (top - s)) / s, 0.0, 1.0);
  // integral over the band of (1 - (3u^2 - 2u^3)) du = u - u^3 + u^4 / 2
  return min(y, top - s) + s * (u - u * u * u + 0.5 * u * u * u * u);
}

// The same with a soft base too (0 at base, rising smoothly to 1 at base + sb; the bands apart): the integral from
// base to y of smoothstep(base, base + sb), plus skySlabF (top band st) less y.
float skySlabG(float y, float base, float top, float sb, float st) {
  float u = clamp((y - base) / sb, 0.0, 1.0);
  // integral over the band of (3u^2 - 2u^3) du = u^3 - u^4 / 2
  float rise = sb * (u * u * u - 0.5 * u * u * u * u) + max(y - (base + sb), 0.0);
  return rise + skySlabF(y, top, st) - y;
}

// Fog and low stratus: p fades into the fog colour with the length of the ray eye -> p inside each slab.
vec3 slabFog(vec3 colour, vec3 p, vec3 eye) {
  if (uSkyCount == 0) return colour;
  for (int i = 0; i < SKY_LAYERS; i++) {
    if (i >= uSkyCount) break;
    float w = uSkyL1[i].y;
    if (w <= 0.0) continue;
    float base = uSkyL0[i].x + ${f(SKY_DRAW.slabTopNoiseM)} * (2.0 * texture2D(uSkyNoise, p.xz * ${f(1 / 1900)} + uSkyL2[i].xy).r - 1.0);
    float top = uSkyL0[i].y + ${f(SKY_DRAW.slabTopNoiseM)} * (2.0 * texture2D(uSkyNoise, p.xz * ${f(1 / 1700)} + uSkyL2[i].zw).r - 1.0);
    float y0 = eye.y, y1 = p.y;
    float lo = max(min(y0, y1), base), hi = min(max(y0, y1), top);
    if (hi <= lo) continue;
    float len = length(p - eye);
    float dy = abs(y1 - y0);
    // the soft top and base, softer far off (the base more), the bands apart
    float soft = min(${f(SKY_DRAW.slabTopSoftM)} + ${f(SKY_DRAW.farSoft)} * len, 0.5 * (top - base));
    float softB = min(${f(SKY_DRAW.slabTopSoftM)} + ${f(SKY_DRAW.farSoftBase)} * len, top - base - soft);
    // the ray's length inside [base, top], times the mean of the density profile over it
    float inside = dy > 0.5 ? len * (skySlabG(hi, base, top, softB, soft) - skySlabG(lo, base, top, softB, soft)) / dy
      : len * (1.0 - smoothstep(top - soft, top, 0.5 * (lo + hi))) * smoothstep(base, base + softB, 0.5 * (lo + hi));
    float n = skyNoise(i, p.xz);
    float t = uSkyL0[i].z;
    float cover = smoothstep(t - ${f(SKY_DRAW.shadowSoft)}, t + ${f(SKY_DRAW.shadowSoft)}, n);
    float op = 1.0 - exp(-uSkyL1[i].z * w * cover * inside);
    // A dense slab is full a few metres into it, so its edges would be lines where they cross the terrain: the opacity
    // rises with how far the ray reaches into the slab past its base and top, over the soft band (as the profile).
    op *= smoothstep(0.0, softB, hi - base) * smoothstep(0.0, soft, top - lo);
    float seen = skySeen(i, op, eye, p.xz, uSkyView.xy, n);
    colour = mix(colour, uSkyView.w > 0.5 ? vec3(1.0, 0.0, 1.0) : uSkyFogColour, seen);
  }
  return colour;
}

// The opacity of a veil of optical depth tau whose mean strength is st: capped by the strength, softly.
float precipSeen(float tau, float st) {
  float low = max(1.0 - st * st * ${f(1 / PRECIP_DRAW.capAt)}, 0.0);
  float cap = mix(${f(PRECIP_DRAW.veilCap)}, ${f(PRECIP_DRAW.capLight)}, low * low);
  return cap * (1.0 - exp(-tau / cap));
}

// One stretch of a ray through the rain's air: l metres of it, read at q (shaft: how
// far the shafts show). Adds to sum its optical depth, and that times its strength and its snow share.
void precipAdd(inout vec3 sum, vec3 q, float l, float shaft, float hi) {
  // the field, leaning with the wind over the height fallen
  vec2 e = precipField(q.xz + uPrecipWind.xy * (q.y - ${f(PRECIP_DRAW.slantFromM)}));
  if (e.y <= 0.0) return;
  float s = precipSnow(q.y);
  float st = mix(e.y, e.x, shaft * mix(${f(PRECIP_DRAW.rainShafts)}, ${f(PRECIP_DRAW.snowShafts)}, s));
  sum += st * (1.0 - smoothstep(hi - ${f(PRECIP_DRAW.topSoftM)}, hi, q.y)) * l * ${f(PRECIP_DRAW.sigma)} * vec3(1.0, min(st, ${f(PRECIP_DRAW.shaftMost)}), s);
}

// The sums of precipAdd along the ray eye + t dir from t0 to t1, over the world's slabs across the axis n (x or z). In each
// slab the ray's stretch is read on the slab's middle plane as far as the ray is seen from the side: every ray through
// the slab then crosses a shaft at the same place across, so it runs straight down however the relief behind it goes,
// and it stays where it is as the eye moves. Looking down, it is read where it is.
vec3 precipSlabs(vec3 eye, vec3 dir, float t0, float t1, vec2 n, float side, float hi) {
  vec3 sum = vec3(0.0);
  float from = t0;
  float at = dot(eye.xz, n), along = dot(dir.xz, n);
  float way = along < 0.0 ? -1.0 : 1.0;
  along = way * max(abs(along), 1e-4);
  float slab = floor((at + along * t0) * ${f(1 / PRECIP_DRAW.slabM)});
  // the ray leaves the slab at end
  float end = ((slab + 0.5 + 0.5 * way) * ${f(PRECIP_DRAW.slabM)} - at) / along;
  // a fixed length of the ray, not a number of slabs: what is left for the rest steps then changes evenly from ray to ray
  float far = min(t1, t0 + ${f((PRECIP_DRAW.slabs - 1) * PRECIP_DRAW.slabM)} / abs(along));
  for (int k = 0; k < ${PRECIP_DRAW.slabs}; k++) {
    float b = min(end, far), t = 0.5 * (t0 + b);
    vec3 q = eye + dir * t;
    q.xz += n * (((slab + 0.5) * ${f(PRECIP_DRAW.slabM)} - dot(q.xz, n)) * side);
    precipAdd(sum, q, max(b - t0, 0.0), side * smoothstep(0.0, ${f(PRECIP_DRAW.shaftNearM)}, t)
      * (1.0 - ${f(1 - PRECIP_DRAW.shaftDeep)} * smoothstep(${f(PRECIP_DRAW.shaftDeepM[0])}, ${f(PRECIP_DRAW.shaftDeepM[1])}, t - from)), hi);
    t0 = b;
    if (end >= far) break;
    end += ${f(PRECIP_DRAW.slabM)} / abs(along);
    slab += way;
  }
  if (t0 >= t1) return sum;
  float l = (t1 - t0) * ${f(1 / PRECIP_DRAW.restSteps)};
  for (int k = 0; k < ${PRECIP_DRAW.restSteps}; k++) precipAdd(sum, eye + dir * (t0 + (float(k) + 0.5) * l), l, 0.0, hi);
  return sum;
}

// Rain and snow: p fades into the veil's colour by the precipitation the ray eye -> p passes through below the veil's
// top: grey shafts for rain, a white veil for snow, by the strength and the length through the wet air. Each slab counts
// by the ray's length in it, so nothing bands where the ray enters the rain's air or ends.
vec3 precipVeil(vec3 colour, vec3 p, vec3 eye) {
  if (uPrecipOn.x < 0.5 || uPrecipOn.z > 1.5) return colour;
  float hi = uPrecipOn.y + ${f(PRECIP_DRAW.topAboveM)};
  vec3 dir = p - eye;
  float t1 = length(dir), t0 = 0.0;
  if (t1 < 1.0) return colour;
  dir /= t1;
  // the ray's part below hi
  if (eye.y > hi) {
    if (p.y >= hi) return colour;
    t0 = (hi - eye.y) / dir.y;
  } else if (p.y > hi) t1 = (hi - eye.y) / dir.y;
  // and inside the radar's box: the far steps then share the rain that is there, and none falls off its edge
  vec2 at = vec2(dot(uPrecipU.xy, eye.xz) + uPrecipU.z, dot(uPrecipV.xy, eye.xz) + uPrecipV.z);
  vec2 go = vec2(dot(uPrecipU.xy, dir.xz), dot(uPrecipV.xy, dir.xz));
  vec2 leave = mix(at, 1.0 - at, step(0.0, go)) / max(abs(go), 1e-9);
  t1 = min(t1, min(leave.x, leave.y));
  if (t1 <= t0) return colour;
  // shafts show from the side only
  float side = smoothstep(0.05, 0.3, 1.0 - abs(dir.y));
  float turn = smoothstep(${f(-PRECIP_DRAW.turnBand)}, ${f(PRECIP_DRAW.turnBand)}, (abs(dir.x) - abs(dir.z)) / max(length(dir.xz), 1e-4));
  vec3 sum = vec3(0.0);
  // (a loop, not two calls: the drivers copy each call's code into every program)
  for (int k = 0; k < 2; k++) {
    float x = float(1 - k), share = mix(1.0 - turn, turn, x);
    if (share > 0.0) sum += share * precipSlabs(eye, dir, t0, t1, vec2(x, 1.0 - x), side, hi);
  }
  if (sum.x <= 0.0) return colour;
  return mix(colour, uPrecipOn.z > 0.5 ? vec3(1.0, 0.0, 1.0) : mix(uPrecipRain, uPrecipSnow, sum.z / sum.x), precipSeen(sum.x, sum.y / sum.x) * (1.0 - uPrecipOn.w));
}
`;

/**
 * The world position of a fragment, from its view-space position: passed on by the include itself (vSkyView) where the
 * material's vertex shader is three's (project_vertex), else from the material's own vViewPosition (the cables'). Not
 * every three material passes vViewPosition to its fragment shader (MeshLambertMaterial does not).
 */
const VIEW_VARYING = 'varying vec3 vSkyView;';
const worldPos = (own: boolean): string => /* glsl */ `
vec3 skyWorldPos() {
  return (${own ? 'vSkyView' : '-vViewPosition'} - viewMatrix[3].xyz) * mat3(viewMatrix);
}`;

// ---------------------------------------------------------------------------------------------------- on and off

/**
 * The include is compiled into the materials only where a live sky or rain is likely or has come: its code is behind
 * `#if LIVE_SKY`, a define each material that takes it carries (skyMaterial), 1 or 0. Without it the materials' programs
 * are those of the map without the live layers (with it and no sky or rain, the picture is the same: every function
 * returns its input). A page without live data saves its compile (a third of the shader compile in software). The app
 * starts with it where a sky is likely (AppOptions.skyAtStart); otherwise it turns it on (setSkyCompiled), for good, only
 * once the programs with it are compiled (live/skySwitch.ts), so no frame is drawn half switched and none compiles one.
 */
export const SKY_DEFINE = 'LIVE_SKY';
const skyMaterials = new Set<Material>();
let skyCompiled = false;

/** Registers a material that takes the include (addSky in its onBeforeCompile, or skyGlsl in its source behind
 *  `#if LIVE_SKY`): its define follows setSkyCompiled. Returns the material. */
export function skyMaterial<M extends Material>(material: M): M {
  material.defines = { ...material.defines, [SKY_DEFINE]: skyCompiled ? 1 : 0 };
  skyMaterials.add(material);
  const forget = (): void => {
    skyMaterials.delete(material);
    material.removeEventListener('dispose', forget);
  };
  material.addEventListener('dispose', forget);
  return material;
}

/** Whether the materials carry the include's code. */
export function isSkyCompiled(): boolean {
  return skyCompiled;
}

/** Puts the include's code into every registered material, or takes it out (their programs change at their next use). */
export function setSkyCompiled(on: boolean): void {
  if (on === skyCompiled) return;
  skyCompiled = on;
  for (const m of skyMaterials) {
    m.defines![SKY_DEFINE] = on ? 1 : 0;
    m.needsUpdate = true;
  }
}

/** The registered materials (for the app's compile of the other state). */
export function skyMaterialsNow(): readonly Material[] {
  return [...skyMaterials];
}

/**
 * Whether the include changes anything with the uniforms as they are: a cloud layer (or the test mode that shows the
 * cloud shadow alone, which paints a surface white with none), or rain or snow. Otherwise it returns its inputs.
 */
export function skyUniformsDraw(u: SkyUniforms = SKY_UNIFORMS): boolean {
  return u.uSkyCount.value > 0 || u.uSkyView.value.w > 1.5 || u.uPrecipOn.value.x >= 0.5;
}

/**
 * Adds the include to a lit material's shaders (in its onBeforeCompile, after its own replacements): the uniforms, the
 * code, the cloud shadow on the direct light, and the slab fog and the rain and snow's veil after the haze. A test mode
 * shows the cloud shadow alone. All of it behind `#if LIVE_SKY`: the material must be registered (skyMaterial).
 */
export function addSky(shader: { uniforms: Record<string, IUniform>; vertexShader: string; fragmentShader: string;
  defines?: Record<string, unknown> }): void {
  if (shader.defines?.[SKY_DEFINE] === undefined) throw new Error('addSky: the material does not carry LIVE_SKY (skyMaterial)');
  Object.assign(shader.uniforms, SKY_UNIFORMS);
  const own = shader.vertexShader.includes('#include <project_vertex>');
  if (own) {
    shader.vertexShader = `#if ${SKY_DEFINE}\n${VIEW_VARYING}\n#endif\n${shader.vertexShader}`
      .replace('#include <project_vertex>', `#include <project_vertex>\n#if ${SKY_DEFINE}\nvSkyView = mvPosition.xyz;\n#endif`);
  }
  shader.fragmentShader = shader.fragmentShader
    .replace('#include <common>', `#include <common>\n#if ${SKY_DEFINE}\n${skyGlsl}\n${own ? VIEW_VARYING : ''}\n${worldPos(own)}\n#endif`)
    .replace('#include <lights_fragment_end>', `#include <lights_fragment_end>
#if ${SKY_DEFINE}
float skyShade = cloudShadow(skyWorldPos());
reflectedLight.directDiffuse *= skyShade;
reflectedLight.directSpecular *= skyShade;
#endif`)
    .replace('#include <fog_fragment>', `#include <fog_fragment>
#if ${SKY_DEFINE}
gl_FragColor.rgb = slabFog(gl_FragColor.rgb, skyWorldPos(), cameraPosition);
gl_FragColor.rgb = precipVeil(gl_FragColor.rgb, skyWorldPos(), cameraPosition);
if (uSkyView.w > 1.5) gl_FragColor.rgb = vec3(cloudShadow(skyWorldPos()));
#endif`);
}

// ---------------------------------------------------------------------------------------------------- the same in JS

/** The most opacity a layer from base to top may have, seen from eye height y, looking at a target at targetY (as
 *  skyCap). */
export function aboveCap(y: number, base: number, top: number, targetY = Infinity): number {
  const D = SKY_DRAW;
  const below = 1 - smoothstep(base - 2 * D.targetBelowM, base - D.targetBelowM, targetY);
  const inside = D.insideCap + (D.aboveCap - D.insideCap) * below;
  if (y >= top) return D.aboveCap;
  if (y >= base) return inside + (D.aboveCap - inside) * ((y - base) / Math.max(top - base, 1));
  return 1 + (inside - 1) * smoothstep(base - D.insideFadeM, base, y);
}

/** Opacity op softly capped at cap (as skySeen): unchanged for small op, cap for op 1. */
export function capped(op: number, cap: number): number {
  return cap * (1 - Math.max(1 - op, 0) ** (1 / cap));
}

/** How far the camera is zoomed out, 0 at windowFromM (and nearer) to 1 at maxDistance. */
function zoomedOut(distance: number, maxDistance: number): number {
  return Math.min(Math.max((distance - SKY_DRAW.windowFromM) / (maxDistance - SKY_DRAW.windowFromM), 0), 1);
}

/**
 * Radius (m) of the clear window seen from above, for a camera `distance` from its target and a view of aspect (width
 * over height): half of windowScale times the view's ground width (its longer side across the line of sight) at full
 * zoom-out, less by the square root of how far the camera is zoomed out between windowFromM and maxDistance; none
 * below windowFromM.
 */
export function windowRadius(distance: number, aspect: number, fovDeg: number, maxDistance: number): number {
  const D = SKY_DRAW;
  const width = 2 * distance * Math.tan((fovDeg * Math.PI) / 360) * Math.max(aspect, 1);
  return 0.5 * D.windowScale * width * Math.sqrt(zoomedOut(distance, maxDistance));
}

/** How far the clear window is open (0..1): from none at windowFromM to all once windowOpenOut of the way out. */
export function windowOpen(distance: number, maxDistance: number): number {
  return smoothstep(0, SKY_DRAW.windowOpenOut, zoomedOut(distance, maxDistance));
}

/** How much of a layer's opacity is left at `dist` (m) from the window's centre, radius r, eye `above` 0..1 over the
 *  layer, the window open 0..1, and the layer's noise n there (as skySeen). */
export function windowFade(dist: number, r: number, above: number, open = 1, n = 0.5): number {
  if (!(r > 0)) return 1;
  const d = dist * (1 + 2 * SKY_DRAW.windowRough * (n - 0.5));
  return 1 + (smoothstep(SKY_DRAW.windowCore * r, r, d) - 1) * above * open;
}

export function smoothstep(e0: number, e1: number, x: number): number {
  const t = Math.min(Math.max((x - e0) / (e1 - e0), 0), 1);
  return t * t * (3 - 2 * t);
}
