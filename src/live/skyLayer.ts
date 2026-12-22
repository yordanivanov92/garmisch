/**
 * The live sky drawn: cloud shells, cloud shadows, slab fog and the overcast light, from the live core's sampler
 * (LiveClient.sampler().cloudsAt), read once a frame at the client's time.
 *
 *   - Layers: each low, mid or high layer is drawn as horizontal shells (QualityPreset.cloudShells each) between its base
 *     and top, over the map and SKY_DRAW.beyondM beyond. Only the thickest covers get shells (cloudLayers of them); the
 *     rest only cast shadows. A shell's opacity is a tiling noise field moved by the drift at its height
 *     (driftAtHeight), thresholded by the cover: cover 0.3 gives separate puffs, cover 1 a closed deck. Edges are soft,
 *     and where terrain rises through a shell it fades over SKY_DRAW.terrainFadeM of height (from a conservative ground
 *     grid), so no ridge cuts a line through a cloud. All shells are one draw call, ordered back to front.
 *   - From above: capped and opened round the target (skyGlsl.ts skySeen), so the map stays readable.
 *   - Shadows and fog: the shared include (skyGlsl.ts) on every opaque material, fed by the uniforms written here.
 *   - Light: the sun weakens and the sky greys by the cover over the target; low visibility raises the haze (SkyRig).
 *   - Where no sky is known for the time shown (no rows of the stations, or none for then): no clouds, and a light
 *     neither sunny nor gloomy (UNKNOWN_LIGHT); the time bar says so (skyUnknown).
 * Everything follows the sampler's blended numbers, and the rank of a layer (which layers get shells or a row of the
 * table) fades instead of switching, so nothing steps.
 *
 * Time: the covers, layers, fog and light are read at the client's time (they move on while the map is idle, drawn when
 * they have changed by a step); the drift alone is read at the app's live motion clock's time (MotionClock): it holds
 * still while the map is idle and goes on from there, so a held picture's clouds never jump.
 *
 * The live core (sampler.ts, for driftAtHeight) is imported only once there is a sky to draw: the main bundle does not
 * carry it (see late.ts).
 */
import {
  BufferAttribute, Color, DataTexture, DataUtils, DoubleSide, HalfFloatType, InstancedBufferAttribute, InstancedBufferGeometry,
  LinearFilter, LinearMipmapLinearFilter, Mesh, RedFormat, RepeatWrapping, ShaderMaterial, UniformsLib, UniformsUtils,
  UnsignedByteType, ClampToEdgeWrapping, type PerspectiveCamera,
} from 'three';
import type { Heightfield } from '../geo/heightfield';
import type { QualityPreset } from '../quality';
import type { LightingParams } from '../sky/sun';
import type { LiveClient } from './client';
import type { LiveSnapshot } from './engine';
import { LiveTime } from './liveTime';
import type { CloudSlot, CloudsNow, LiveSampler } from './sampler';
import { SKY_DRAW, SKY_LAYERS, SKY_UNIFORMS, skyGlsl, smoothstep, windowOpen, windowRadius, type SkyUniforms } from './skyGlsl';

/** The summit station's height (m; snow/params SUMMIT.elev): the layer it stands in is drawn as a slab when in cloud. */
const SUMMIT_M = 2956;
/** A layer with a base below this (m) is the valley deck when there is a sea of fog. */
const VALLEY_DECK_BELOW_M = 2000;
/** Extinction for a visibility: 3.912 / V (Koschmieder); slab visibilities are kept within these (m). */
const SLAB_VIS_MIN = 60, SLAB_VIS_MAX = 600, STRATUS_VIS = 250;
/** A layer's rank (a table row, shells) fades over this much difference in cover. */
const RANK_FADE = 0.08;
/** Below this much shell weight a layer gets no shells. */
const MIN_SHELL_WEIGHT = 0.02;
/** The ground grid for the shells' fade: one cell per this many logic cells, each the highest of its block and next. */
const GROUND_BLOCK = 8;
/** Within this far outside the map (m) the ground is taken from the map's edge, then falls to the table's height. */
const GROUND_EDGE_M = 600;
/** Seen nearly edge-on (the sine of the view's angle to the layer), a layer's pattern gives way to its mean cover
 *  between these, and it fades out between these. */
const GRAZING_PATTERN = [0.03, 0.15], GRAZING_FADE = [0.015, 0.08];
/** A visibility without haze (m), from which the haze fades out beyond the forecast. */
const CLEAR_M = SKY_DRAW.hazeFromM;
/** The light where the sky is not known: the sun's scale and the sky's grey; it comes and goes over UNKNOWN_FADE_S at least
 *  (a play passes the end of the forecast, where the clouds thin out, in as long). */
const UNKNOWN_LIGHT = { sunScale: 0.6, grey: 0.5 }, UNKNOWN_FADE_S = 0.5;
/** The clouds want every frame while they move at least this many pixels a frame; slower, a frame each SKY_STEP_PX. */
const SKY_FRAME_PX = 0.3, SKY_STEP_PX = 0.5;
/** The clouds' colours move this far towards a neutral grey of the same brightness. */
const CLOUD_NEUTRAL = 0.4;
/** The fog's colour moves this far from the clouds' towards a neutral grey of the same brightness. */
const FOG_NEUTRAL = 0.75;
/** Clouds' brightness: albedo (above 1: a cloud's many scatterings brighten its top beyond a flat surface's), and the
 *  share of the sun a cloud top takes whatever the sun's height (the rest by the sine of its height). */
const CLOUD_ALBEDO = 1.15, CLOUD_TOP_SUN = 0.55;

/** What the sky layer needs to know of one cloud sky (CloudsNow's fields it reads). */
export type SkyClouds = Pick<CloudsNow, 'count' | 'layers' | 'seaOfFog' | 'summitInCloud' | 'visibilityValleyM'
  | 'visibilitySummitM' | 'driftValley' | 'driftSummit'>;

export type TestSky = 'clear' | 'broken-low' | 'overcast-mid' | 'sea-of-fog' | 'summit-in-cloud';
export const TEST_SKIES: readonly TestSky[] = ['clear', 'broken-low', 'overcast-mid', 'sea-of-fog', 'summit-in-cloud'];

// ---------------------------------------------------------------------------------------------------- noise

/** A deterministic random generator (mulberry32). */
export function random(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * The tiling noise: size² texels of periodic gradient noise in five octaves, equalised so its values are spread evenly
 * over 0..255 (a threshold at v leaves a share 1 − v of the texels above it).
 */
export function makeNoise(size = 256, seed = 7): Uint8Array {
  const rnd = random(seed);
  const sum = new Float32Array(size * size);
  let amp = 1;
  for (let cells = 4; cells <= 64; cells *= 2, amp *= 0.5) {
    const gx = new Float32Array(cells * cells), gz = new Float32Array(cells * cells);
    for (let k = 0; k < cells * cells; k++) {
      const a = rnd() * 2 * Math.PI;
      gx[k] = Math.cos(a); gz[k] = Math.sin(a);
    }
    const dot = (i: number, j: number, dx: number, dz: number): number => {
      const k = (j % cells) * cells + (i % cells);
      return gx[k] * dx + gz[k] * dz;
    };
    for (let y = 0; y < size; y++) {
      const v = (y / size) * cells, j = Math.floor(v), fz = v - j, sz = fz * fz * fz * (fz * (fz * 6 - 15) + 10);
      for (let x = 0; x < size; x++) {
        const u = (x / size) * cells, i = Math.floor(u), fx = u - i, sx = fx * fx * fx * (fx * (fx * 6 - 15) + 10);
        const n0 = dot(i, j, fx, fz) + (dot(i + 1, j, fx - 1, fz) - dot(i, j, fx, fz)) * sx;
        const n1 = dot(i, j + 1, fx, fz - 1) + (dot(i + 1, j + 1, fx - 1, fz - 1) - dot(i, j + 1, fx, fz - 1)) * sx;
        sum[y * size + x] += amp * (n0 + (n1 - n0) * sz);
      }
    }
  }
  const order = Array.from({ length: sum.length }, (_, k) => k).sort((p, q) => sum[p] - sum[q]);
  const out = new Uint8Array(sum.length);
  order.forEach((k, r) => { out[k] = Math.round((r / (order.length - 1)) * 255); });
  return out;
}

let sharedNoise: DataTexture | null = null;
/** The tiling noise as a texture (one, shared by the clouds and the rain and snow), set as the include's uSkyNoise. */
export function skyNoiseTexture(): DataTexture {
  if (!sharedNoise) {
    const size = 256;
    const t = new DataTexture(makeNoise(size), size, size, RedFormat, UnsignedByteType);
    t.wrapS = t.wrapT = RepeatWrapping;
    t.magFilter = LinearFilter;
    t.minFilter = LinearMipmapLinearFilter;
    t.generateMipmaps = true;
    t.needsUpdate = true;
    sharedNoise = t;
    SKY_UNIFORMS.uSkyNoise.value = t;
  }
  return sharedNoise;
}

/**
 * Quantiles of the noise field skyNoise (skyGlsl.ts) at 0, 1/n, ..., 1: its two lookups taken as independent and evenly
 * spread (the texture is equalised), and its waves at random phases.
 */
export function noiseQuantiles(n = 128, samples = 60_000, seed = 11): Float64Array {
  const rnd = random(seed);
  const D = SKY_DRAW;
  const v = new Float64Array(samples);
  for (let k = 0; k < samples; k++) {
    const c = 0.5 + 0.5 * Math.sin(rnd() * 2 * Math.PI) * Math.sin(rnd() * 2 * Math.PI);
    v[k] = D.weightA * rnd() + D.weightB * rnd() + D.weightC * c;
  }
  v.sort();
  const q = new Float64Array(n + 1);
  for (let i = 0; i <= n; i++) q[i] = v[Math.min(samples - 1, Math.round((i / n) * (samples - 1)))];
  return q;
}

/**
 * The noise threshold for a cover: the field's quantile at 1 − cover; towards the ends (covers below 0.15 or above
 * 0.85) moved out by up to twice the edge's softness, so that a cover of 0 draws nothing and a cover of 1 a deck closed
 * everywhere, soft edges and the field's rare extremes included.
 */
export function thresholdFor(cover: number, q: Float64Array): number {
  const c = Math.min(Math.max(cover, 0), 1);
  const x = (1 - c) * (q.length - 1), i = Math.min(Math.floor(x), q.length - 2);
  const out = smoothstep(0, 0.15, 0.15 - c) - smoothstep(0, 0.15, c - 0.85);
  return q[i] + (q[i + 1] - q[i]) * (x - i) + 2 * SKY_DRAW.edgeSoft * out;
}

// ---------------------------------------------------------------------------------------------------- planning

/** One row of the layer table (skyGlsl.ts): a layer drawn as shells, as a slab, or casting shadows only. */
export interface PlannedLayer {
  /** Its index in the sampler's layers. */
  slot: number;
  baseM: number; topM: number; cover: number;
  /** Optical depth of its shells at full density. */
  tau: number;
  /** Its weights: shells (0 when it gets none), slab fog, shadow; each already faded by its rank. */
  shellW: number; slabW: number; shadeW: number;
  /** Slab fog's extinction (1/m). */
  slabDensity: number;
  /** Shells drawn for it. */
  shells: number;
}

export interface SkyPlan { layers: PlannedLayer[]; shells: { layer: number; f: number }[] }

const clamp01 = (v: number): number => (v > 1 ? 1 : v > 0 ? v : 0);

/** How a layer's kinds split into shells and slab fog (weights add up to the kinds' sum). */
function split(l: CloudSlot, c: Pick<SkyClouds, 'seaOfFog' | 'summitInCloud' | 'visibilityValleyM' | 'visibilitySummitM'>):
  { shellW: number; slabW: number; tau: number; slabDensity: number; shadeW: number } {
  const deck = l.baseM < VALLEY_DECK_BELOW_M ? clamp01(c.seaOfFog) : 0;
  const summit = l.baseM <= SUMMIT_M && l.topM >= SUMMIT_M ? clamp01(c.summitInCloud) : 0;
  const lowSlab = l.low * Math.max(deck, summit);
  const lowShell = l.low - lowSlab;
  const shellW = lowShell + l.mid + l.high;
  const slabW = l.fog + lowSlab;
  const D = SKY_DRAW;
  const tauShells = lowShell * D.tauLow + l.mid * D.tauMid + l.high * D.tauHigh;
  const ext = (vis: number): number => 3.912 / Math.min(Math.max(Number.isFinite(vis) ? vis : SLAB_VIS_MAX, SLAB_VIS_MIN), SLAB_VIS_MAX);
  const lowDensity = summit >= deck ? ext(c.visibilitySummitM) : 3.912 / STRATUS_VIS;
  const slabDensity = slabW > 0 ? (l.fog * ext(c.visibilityValleyM) + lowSlab * lowDensity) / slabW : 0;
  return {
    shellW, slabW, slabDensity, tau: shellW > 0 ? tauShells / shellW : 0,
    shadeW: 1 - Math.exp(-(tauShells + slabW * D.tauSlab)),
  };
}

/**
 * Which layers are drawn and how: the thickest covers first, at most SKY_LAYERS rows; of those with shells to draw, the
 * `cloudLayers` thickest get `cloudShells` shells each, the rest only cast shadows. A rank at the edge (the last row,
 * the last layer with shells) fades out as the next layer's cover comes within RANK_FADE of its own, so two layers
 * whose covers cross hand over without a step.
 */
export function planSky(c: SkyClouds, preset: Pick<QualityPreset, 'cloudShells' | 'cloudLayers'>): SkyPlan {
  const idx: number[] = [];
  for (let k = 0; k < c.count; k++) if (c.layers[k].cover > 0.005 && c.layers[k].topM > c.layers[k].baseM) idx.push(k);
  idx.sort((p, q) => c.layers[q].cover - c.layers[p].cover || p - q);
  const rows = idx.slice(0, SKY_LAYERS);
  const cov = (k: number): number => c.layers[k].cover;
  // the last row fades as the first layer left out comes near it
  const rowRank = rows.map((k, r) => (r === SKY_LAYERS - 1 && idx.length > SKY_LAYERS ? smoothstep(0, RANK_FADE, cov(k) - cov(idx[SKY_LAYERS])) : 1));
  const parts = rows.map((k) => split(c.layers[k], c));
  const withShells = rows.map((_, r) => r).filter((r) => parts[r].shellW > MIN_SHELL_WEIGHT);
  const shellRank = new Float64Array(rows.length);
  withShells.forEach((r, n) => {
    if (n >= preset.cloudLayers) return;
    const next = withShells[n + 1];
    shellRank[r] = n === preset.cloudLayers - 1 && next !== undefined ? smoothstep(0, RANK_FADE, cov(rows[r]) - cov(rows[next])) : 1;
  });
  const layers: PlannedLayer[] = rows.map((k, r) => {
    const l = c.layers[k], p = parts[r];
    const shells = shellRank[r] > 0 ? preset.cloudShells : 0;
    return {
      slot: k, baseM: Number.isFinite(l.baseM) ? l.baseM : SKY_DRAW.fogBaseM, topM: l.topM, cover: l.cover, tau: p.tau,
      shellW: p.shellW * shellRank[r] * rowRank[r], slabW: p.slabW * rowRank[r], shadeW: p.shadeW * rowRank[r],
      slabDensity: p.slabDensity, shells,
    };
  });
  const shells: { layer: number; f: number }[] = [];
  layers.forEach((l, i) => { for (let s = 0; s < l.shells; s++) shells.push({ layer: i, f: (s + 0.5) / l.shells }); });
  return { layers, shells };
}

/** The cover over a point at height y, 0..1: the layers above it (a layer it is inside in part), as they add in density;
 *  thin cirrus counts for less. */
function coverOver(c: SkyClouds, y: number): number {
  let clear = 1;
  for (let k = 0; k < c.count; k++) {
    const l = c.layers[k];
    if (!(l.cover > 0) || !(l.topM > l.baseM)) continue;
    const above = clamp01((l.topM - y) / (l.topM - l.baseM));
    clear *= 1 - clamp01(l.cover) * above * (1 - 0.7 * l.high);
  }
  return 1 - clear;
}

/**
 * The light under the sky: the cover over the target at height y (0..1), the sun's scale and the haze's scale there, and
 * the sky's grey by the cover over the eye too (at eyeY: a deck below the eye leaves its sky blue, as over a sea of fog).
 */
export function skyLight(c: SkyClouds, y: number, eyeY = y): { cover: number; sunScale: number; grey: number; haze: number } {
  const cover = coverOver(c, y);
  const D = SKY_DRAW;
  // with the shadows' own darkening (at most shadowMax) the direct light under a closed deck is sunUnderDeck
  const sunScale = 1 - (1 - D.sunUnderDeck / (1 - D.shadowMax)) * cover;
  const h = Math.min(Math.max((y - SKY_DRAW.fogBaseM) / (SUMMIT_M - SKY_DRAW.fogBaseM), 0), 1);
  const vis = c.visibilityValleyM + (c.visibilitySummitM - c.visibilityValleyM) * h;
  const haze = Number.isFinite(vis) ? 1 + (D.hazeMax - 1) * smoothstep(D.hazeFromM, D.hazeFullM, vis) : 1;
  return { cover, sunScale, grey: D.greyUnderDeck * Math.min(cover, coverOver(c, eyeY)), haze };
}

/** A fixed sky for tests and pictures at motion time tMs (drift = wind × time); heights fit the real map and the
 *  fixture map alike. */
export function testClouds(kind: TestSky, tMs: number): SkyClouds {
  const slot = (baseM: number, topM: number, cover: number, k: Partial<CloudSlot>): CloudSlot =>
    ({ baseM, topM, cover, fog: 0, low: 0, mid: 0, high: 0, ...k });
  const s = (tMs - Date.UTC(2026, 0, 1)) / 1000;
  const wv = { x: 2.5, z: -1 }, ws = { x: 8, z: 3 };
  const base = {
    seaOfFog: 0, summitInCloud: 0, visibilityValleyM: 40_000, visibilitySummitM: 60_000,
    driftValley: { x: wv.x * s, z: wv.z * s }, driftSummit: { x: ws.x * s, z: ws.z * s },
  };
  switch (kind) {
    case 'clear': return { ...base, count: 0, layers: [] };
    case 'broken-low': return { ...base, count: 1, layers: [slot(1250, 1650, 0.7, { low: 1 })], visibilityValleyM: 25_000 };
    case 'overcast-mid': return { ...base, count: 1, layers: [slot(3300, 3900, 1, { mid: 1 })], visibilityValleyM: 15_000 };
    case 'sea-of-fog': return { ...base, count: 1, layers: [slot(SKY_DRAW.fogBaseM, 1350, 1, { low: 1 })], seaOfFog: 1, visibilityValleyM: 8000 };
    case 'summit-in-cloud': return { ...base, count: 1, layers: [slot(2300, 3600, 1, { low: 1 })], summitInCloud: 1, visibilitySummitM: 80, visibilityValleyM: 12_000 };
  }
}

// ---------------------------------------------------------------------------------------------------- the shells

/** Moves c by `share` towards a neutral grey of its own brightness (scratch: a spare colour). */
function neutral(c: Color, share: number, scratch: Color): void {
  const mean = (c.r + c.g + c.b) / 3;
  c.lerp(scratch.setRGB(mean, mean, mean), share);
}

/** Copies a sky's drift (valley and summit) into out. */
function copyDrift(c: Pick<SkyClouds, 'driftValley' | 'driftSummit'>, out: { driftValley: { x: number; z: number }; driftSummit: { x: number; z: number } }): void {
  out.driftValley.x = c.driftValley.x; out.driftValley.z = c.driftValley.z;
  out.driftSummit.x = c.driftSummit.x; out.driftSummit.z = c.driftSummit.z;
}

/** What of a cloud sky shows (covers, heights, fog and summit cloud), coarsely: a change of it is worth a frame. */
function signature(c: SkyClouds | null): string {
  if (!c) return 'none';
  let sig = `${c.count}`;
  for (let k = 0; k < c.count; k++) sig += `|${Math.round(c.layers[k].cover * 50)},${Math.round(c.layers[k].baseM / 20)},${Math.round(c.layers[k].topM / 20)}`;
  return `${sig}|${Math.round(c.seaOfFog * 20)},${Math.round(c.summitInCloud * 20)}`;
}

const SHELL_VERTEX = /* glsl */ `
attribute vec4 aShell;   // row of the layer table, height fraction in the layer, shells in the layer, height (m)
varying vec3 vSkyW;
varying vec3 vShell;
#include <fog_pars_vertex>
void main() {
  vSkyW = vec3(position.x, aShell.w, position.z);
  vShell = aShell.xyz;
  vec4 mvPosition = viewMatrix * vec4(vSkyW, 1.0);
  gl_Position = projectionMatrix * mvPosition;
  #include <fog_vertex>
}`;

const f = (v: number): string => (Number.isInteger(v) ? v.toFixed(1) : String(v));

const SHELL_FRAGMENT = /* glsl */ `
uniform sampler2D uSkyGround;
uniform vec4 uSkyGroundRect;   // the map's west and north edges, 1 / its size in x and z
uniform vec4 uSkyPlane;        // the shells' half-size in x and z, their edge fade (m), the table's height
uniform vec3 uCloudLit;
uniform vec3 uCloudShade;
uniform float uSkyFar;         // the camera's far plane (m): shells fade out before it cuts them
varying vec3 vSkyW;
varying vec3 vShell;
#include <common>
#include <fog_pars_fragment>
${skyGlsl}

// The ground under (x, z), never below the terrain there (the grid holds each block's highest point and its next).
float skyGround(vec2 xz) {
  vec2 uv = (xz - uSkyGroundRect.xy) * uSkyGroundRect.zw;
  vec2 outside = max(max(-uv, uv - 1.0), 0.0) / uSkyGroundRect.zw;
  float edge = texture2D(uSkyGround, clamp(uv, 0.0, 1.0)).r;
  return mix(edge, uSkyPlane.w, smoothstep(0.0, ${f(GROUND_EDGE_M)}, max(outside.x, outside.y)));
}

void main() {
  int i = int(vShell.x + 0.5);
  float frac = vShell.y;
  vec3 eye = cameraPosition;
  float shift = uSkyL3[i].z * (frac - 0.4);
  vec3 ray = vSkyW - eye;
  float sinView = abs(ray.y) / max(length(ray), 1.0);
  // Seen at a slant from outside the layer, every shell looks the noise up where the line of sight crosses the layer's
  // middle: the shells then line up on screen instead of showing as offset copies of one another (streaks).
  float bot = uSkyL0[i].x, top = uSkyL0[i].y;
  float outside = max(eye.y - top, bot - eye.y);
  float along = (1.0 - smoothstep(0.25, 0.6, sinView)) * smoothstep(0.0, 200.0, outside);
  vec2 xz = vSkyW.xz + along * ray.xz * ((0.5 * (bot + top) - vSkyW.y) / (abs(ray.y) < 1e-3 ? 1e-3 : ray.y));
  float n = skyNoise(i, xz), t = uSkyL0[i].z + shift;
  float d = smoothstep(t - ${f(SKY_DRAW.edgeSoft)}, t + ${f(SKY_DRAW.edgeSoft)}, n);
  // Seen nearly edge-on, the pattern would be squeezed into streaks: the layer turns into its mean cover there.
  d = mix(uSkyL4[i].z, d, smoothstep(${f(GRAZING_PATTERN[0])}, ${f(GRAZING_PATTERN[1])}, sinView));
  if (d < 0.003) discard;
  float slant = min(1.0 / max(sinView, 1e-3), 4.0);
  // the layer's whole opacity here (its optical depth along the view), as seen from the eye, shared by its shells; a
  // thick layer's opacity would be full a little way into a cloud, so its edge is taken in proportion to the density:
  // soft over the edge's whole width
  float op = (1.0 - exp(-uSkyL0[i].w * uSkyL1[i].x * slant)) * d;
  float seen = skySeen(i, op, eye, xz, uSkyL4[i].xy, n);
  float a = 1.0 - pow(max(1.0 - seen, 0.0), 1.0 / vShell.z);
  // fading where the terrain rises through the shell, and at the shells' far edges
  a *= smoothstep(0.0, ${f(SKY_DRAW.terrainFadeM)} + ${f(SKY_DRAW.farSoft)} * length(ray), vSkyW.y - skyGround(vSkyW.xz));
  vec2 edge = uSkyPlane.xy - abs(vSkyW.xz);
  a *= smoothstep(0.0, uSkyPlane.z, min(edge.x, edge.y));
  a *= 1.0 - smoothstep(0.7 * uSkyFar, 0.95 * uSkyFar, length(ray));
  // a shell seen edge-on (near the eye's height) would be a line, and where terrain cuts it far off, the cut too: it
  // fades out
  a *= smoothstep(${f(GRAZING_FADE[0])}, ${f(GRAZING_FADE[1])}, sinView);
  if (a < 0.002) discard;
  // lit from the sun's side: cloud between here and the sun darkens, and so does depth in the layer
  vec2 toSun = normalize(uSkySun.xz + vec2(1e-4, 0.0)) * 0.8 * (uSkyL0[i].y - uSkyL0[i].x);
  float towards = skyDensity(i, xz + toSun, ${f(2 * SKY_DRAW.edgeSoft)}, shift);
  float lit = exp(-1.0 * towards * (1.0 - 0.7 * frac)) * mix(0.6, 1.0, frac);
  // seen from below, the underside
  lit *= mix(0.65, 1.0, smoothstep(uSkyL0[i].x - 200.0, uSkyL0[i].y, eye.y));
  gl_FragColor = vec4(mix(uCloudShade, uCloudLit, lit), a);
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
  #include <fog_fragment>
  if (uSkyView.w > 0.5) gl_FragColor.rgb = vec3(1.0, 0.0, 1.0);
}`;

/** The most shells drawn at once (the highest quality's). */
const MAX_SHELLS = SKY_LAYERS * 4;

/** What the app tells the sky layer each frame (App.skyFrame). */
export interface SkyFrame {
  camera: PerspectiveCamera;
  target: { x: number; y: number; z: number };
  distance: number;
  aspect: number;
  fovDeg: number;
  maxDistance: number;
  /** The picture's height and width in device pixels, and device pixels per CSS pixel. */
  heightPx: number; widthPx: number; pixelRatio: number;
  lighting: LightingParams;
  /** The live motion: wall time, motion time (ms), whether the clock runs and the motion moves; whether the time is fixed
   *  (picked, or still mode), and whether a play moves it on (App.playTo). */
  wallMs: number; motionMs: number; moving: boolean; fixedTime: boolean; playing: boolean;
  /** Seconds since the frame before (Infinity: whatever fades is at its end, still mode). */
  dt: number;
}

/** The app as the sky layer sees it. */
export interface SkyHost {
  readonly hf: Heightfield;
  readonly skyFrame: SkyFrame | null;
  requestFrame(): void;
  /** The height of the map block's floor (the table under it, m). */
  readonly floorY: number;
  /** Without any live data: the sky of a later time, whose snow is shown, is not known: 'none', or 'awaited' while the live
   *  data may still come. Null: there is live data, or nothing is claimed of a later time. */
  noSky(): 'awaited' | 'none' | null;
}

type Core = typeof import('./sampler');

export class SkyLayer {
  /** The shells: one draw call. */
  readonly object: Mesh<InstancedBufferGeometry, ShaderMaterial>;
  readonly uniforms: SkyUniforms = SKY_UNIFORMS;
  /** The light under the sky this frame, for the sky rig. */
  readonly light = { sunScale: 1, grey: 0, haze: 1 };
  /** The same while the clouds and the rain wait for their programs (App: skyHeld): the unknown sky's part alone. */
  readonly heldLight = { sunScale: 1, grey: 0, haze: 1 };
  /** How far the light is the unknown sky's, 0..1. */
  private unknown = 0;
  /** Whether the clouds move this frame (they want the next frame). */
  animating = false;
  private readonly shellData = new Float32Array(MAX_SHELLS * 4);
  private readonly shellAttr: InstancedBufferAttribute;
  private readonly quantiles = noiseQuantiles();
  private ground: DataTexture | null = null;
  private core: Core | null = null;
  /** For the drift during and after a play (a sampler keeps the plan of one hour, and a play passes many). */
  private driftSampler: LiveSampler | null = null;
  private loading: Promise<void> | null = null;
  private testSky: TestSky | null = null;
  private debug = 0;
  private readonly liveTime = new LiveTime();
  /** The client's time (engine's) and the clouds' signature the last frame was drawn with; the drift's time. */
  private drawnT: number | null = null;
  private driftT = 0;
  /** The drift (valley and summit, m) the layers move by, at the motion clock's time. */
  private readonly driftSrc = { driftValley: { x: 0, z: 0 }, driftSummit: { x: 0, z: 0 } };
  private drawnSig = 'none';
  private readonly drift = { x: 0, z: 0 };
  private readonly unsubscribe: () => void;
  private readonly sorted: { y: number; k: number }[] = [];
  private readonly scratch = new Color();
  /** The layers' drift (m) and the sky's time (ms) at the last frame, for how fast the clouds move on screen. */
  private readonly lastDrift = new Float64Array(SKY_LAYERS * 2);
  private lastDriftT: number | null = null;
  /** A frame asked for later, while the clouds move too slowly on screen to want every frame. */
  private timer: ReturnType<typeof setTimeout> | null = null;

  constructor(private readonly app: SkyHost, private readonly client: LiveClient, private readonly quality: () => QualityPreset) {
    const hf = app.hf;
    const halfX = hf.proj.sizeX / 2 + SKY_DRAW.beyondM, halfZ = hf.proj.sizeZ / 2 + SKY_DRAW.beyondM;
    const g = new InstancedBufferGeometry();
    g.setAttribute('position', new BufferAttribute(new Float32Array([-halfX, 0, -halfZ, halfX, 0, -halfZ, halfX, 0, halfZ, -halfX, 0, halfZ]), 3));
    g.setIndex([0, 2, 1, 0, 3, 2]);
    this.shellAttr = new InstancedBufferAttribute(this.shellData, 4);
    g.setAttribute('aShell', this.shellAttr);
    g.instanceCount = 0;
    const material = new ShaderMaterial({
      uniforms: UniformsUtils.merge([UniformsLib.fog, {
        uSkyGround: { value: null }, uSkyGroundRect: { value: [0, 0, 1, 1] }, uSkyPlane: { value: [halfX, halfZ, SKY_DRAW.edgeFadeM, app.floorY] },
        uCloudLit: { value: new Color(1, 1, 1) }, uCloudShade: { value: new Color(0.5, 0.5, 0.5) }, uSkyFar: { value: 1e6 },
      }]),
      vertexShader: SHELL_VERTEX, fragmentShader: SHELL_FRAGMENT,
      transparent: true, depthWrite: false, fog: true, side: DoubleSide,
    });
    // the shared uniforms by reference (merge copies)
    Object.assign(material.uniforms, SKY_UNIFORMS);
    const r = material.uniforms.uSkyGroundRect;
    r.value = [-hf.proj.sizeX / 2, -hf.proj.sizeZ / 2, 1 / hf.proj.sizeX, 1 / hf.proj.sizeZ];
    this.object = new Mesh(g, material);
    this.object.name = 'cloud-shells';
    this.object.frustumCulled = false;
    this.object.matrixAutoUpdate = false;
    this.object.castShadow = false;
    this.object.receiveShadow = false;
    // After the lifts' models (which write depth), before their cables and the pick ring (blended over the clouds, so a
    // lift stays readable through a cloud).
    this.object.renderOrder = 0.5;
    this.object.visible = false;
    // new weather asks for a frame (the sky's time only moves with the motion clock, whose frames run anyway)
    this.unsubscribe = client.onTick(() => this.ticked());
  }

  /** A fixed sky instead of the sampler's (null: the sampler's again); resolves once it can be drawn. */
  setTestSky(kind: TestSky | null): Promise<void> {
    this.testSky = kind;
    const done = kind ? this.load() : Promise.resolve();
    void done.then(() => this.app.requestFrame());
    return done;
  }

  /** For tests: 1 draws clouds and fog magenta (their opacity readable), 2 shows each surface's cloud shadow alone. */
  setDebug(mode: 0 | 1 | 2): void {
    this.debug = mode;
    this.app.requestFrame();
  }

  /** The live core's sampler module (driftAtHeight), loaded once there is a sky to draw. */
  private load(): Promise<void> {
    this.loading ??= import('./sampler').then((m) => { this.core = m; this.app.requestFrame(); });
    return this.loading;
  }

  /**
   * The clouds to draw now, or null: their covers, layers, fog and light at the client's time (clientTime); their drift
   * (this.driftSrc) at the motion clock's time (driftTime), which holds still while the map is idle. A test sky is all
   * at the motion clock's time.
   */
  private clouds(frame: SkyFrame): SkyClouds | null {
    if (this.testSky) {
      if (!this.core) return null;
      const c = testClouds(this.testSky, frame.motionMs);
      this.driftT = frame.motionMs;
      copyDrift(c, this.driftSrc);
      return c;
    }
    const snap = this.client.snapshot();
    if (!snap) return null;
    if (!this.core) { void this.load(); return null; }
    const sampler = this.client.sampler();
    const t = this.clientTime(snap, frame);
    this.drawnT = t;
    // (with a fixed time the motion's time is the time shown, but in and after a play: App.playTo)
    this.driftT = t - (frame.wallMs - frame.motionMs);
    if (this.driftT !== t) {
      const m = (frame.fixedTime ? (this.driftSampler ??= this.core.createSampler()) : sampler).cloudsAt(snap, this.driftT);
      if (m.available) copyDrift(m, this.driftSrc);
    }
    const c = this.read(sampler, snap, t);
    if (c && this.driftT === t) copyDrift(c, this.driftSrc);
    return c;
  }

  /**
   * The sampler's sky at t, thinned out past the last hour the stations' rows cover (sampler.ts skyKnown) and null beyond
   * that: a day no forecast reaches does not show the last known hour's clouds, but the light of an unknown sky.
   */
  private read(sampler: LiveSampler, snap: LiveSnapshot, t: number): SkyClouds | null {
    const c = sampler.cloudsAt(snap, t);
    const known = (this.core as Core).skyKnown(snap, t);
    if (!c.available || known === 0) return null;
    if (known < 1) {
      // (in place: the sampler writes the whole object again at its next call)
      for (let k = 0; k < c.count; k++) c.layers[k].cover *= known;
      c.seaOfFog *= known;
      c.summitInCloud *= known;
      c.visibilityValleyM += (Math.max(c.visibilityValleyM, CLEAR_M) - c.visibilityValleyM) * (1 - known);
      c.visibilitySummitM += (Math.max(c.visibilitySummitM, CLEAR_M) - c.visibilitySummitM) * (1 - known);
    }
    return c;
  }

  /** Whether no sky is known for the time shown: no rows of the stations, or none for then; without live data, at a later
   *  time whose snow is shown (SkyHost.noSky). */
  get skyUnknown(): boolean {
    if (this.testSky) return false;
    if (this.app.noSky() !== null) return true;
    const snap = this.client.snapshot();
    return this.core !== null && snap !== null && this.core.skyKnown(snap, this.client.time()) < 1;
  }

  /** The share of the unknown sky's light the time t wants; as it is while the first report is still on its way. */
  private unknownAt(t: number): number {
    if (this.testSky) return 0;
    const without = this.app.noSky();
    if (without !== null) return without === 'none' ? 1 : this.unknown;
    const snap = this.client.snapshot();
    if (!snap) return 0;
    return !this.core || this.core.skyAwaited(snap) ? this.unknown : 1 - this.core.skyKnown(snap, t);
  }

  /** Moves the light on towards the unknown sky's, or back; true while it is on its way. */
  private easeUnknown(frame: SkyFrame): boolean {
    const to = this.unknownAt(this.drawnT ?? this.client.time());
    const by = frame.dt / UNKNOWN_FADE_S;
    this.unknown = Math.min(Math.max(to, this.unknown - by), this.unknown + by);
    this.heldLight.sunScale = 1 - (1 - UNKNOWN_LIGHT.sunScale) * this.unknown;
    this.heldLight.grey = UNKNOWN_LIGHT.grey * this.unknown;
    return this.unknown !== to;
  }

  /** The light of this frame: the clouds' (known) and the unknown sky's together. */
  private setLight(sunScale: number, grey: number, haze: number): void {
    const l = this.light, u = this.heldLight;
    l.sunScale = sunScale * u.sunScale;
    l.grey = 1 - (1 - grey) * (1 - u.grey);
    l.haze = haze;
  }

  /**
   * The client's time: its own while it is fixed; while it follows the clock, the snapshot's time carried on by
   * performance.now() (smoothed, so a new snapshot does not step it; `learn` false leaves the smoothing as it is).
   */
  private clientTime(snap: { nowMs: number }, frame: SkyFrame, learn = true): number {
    return this.liveTime.at(snap, frame.fixedTime, () => this.client.time(), learn);
  }

  /**
   * Changed weather asks for a frame: the latest snapshot's clouds at the client's time now, if they differ (coarsely,
   * see signature) from those drawn. Nothing else does: the drift holds still while the map is idle, and a cover that
   * moves on is drawn when it has moved by a step of the signature (or with the next frame drawn for anything else).
   * The client makes a new snapshot every tick, mostly with the same weather.
   */
  private ticked(): void {
    const frame = this.app.skyFrame;
    if (!frame || this.testSky || !this.core || this.drawnT === null) return;
    const snap = this.client.snapshot();
    if (!snap) return;
    const c = this.read(this.client.sampler(), snap, this.clientTime(snap, frame, false));
    if (signature(c) !== this.drawnSig || Math.abs(this.unknownAt(this.drawnT) - this.unknown) > 0.02) this.app.requestFrame();
  }

  /** Reads the sky for this frame and writes the uniforms, the shells and the light. */
  update(): void {
    const frame = this.app.skyFrame;
    const c = frame ? this.clouds(frame) : null;
    this.drawnSig = signature(c);
    const easing = frame !== null && this.easeUnknown(frame);
    const u = this.uniforms;
    if (!frame || !c || c.count === 0) {
      u.uSkyCount.value = 0;
      this.object.visible = false;
      this.setLight(1, 0, 1);
      this.animating = easing;
      u.uSkyView.value.w = this.debug;
      return;
    }
    const core = this.core as Core;
    const plan = planSky(c, this.quality());
    const { target, camera, lighting } = frame;
    const eye = camera.position;
    const D = SKY_DRAW;
    const turn = (D.turnDeg * Math.PI) / 180, cos = Math.cos(turn), sin = Math.sin(turn);
    const fract = (v: number): number => v - Math.floor(v);
    const TWO_PI = 2 * Math.PI;
    const kA = TWO_PI / D.waveA, kB = TWO_PI / D.waveB;
    const t = this.driftT;
    let speed = this.lastDriftT !== null && t > this.lastDriftT ? 0 : NaN;
    plan.layers.forEach((l, i) => {
      const mid = 0.5 * (l.baseM + l.topM);
      const d = core.driftAtHeight(this.driftSrc as unknown as CloudsNow, mid, this.drift);
      if (!Number.isNaN(speed)) {
        const v = Math.hypot(d.x - this.lastDrift[2 * i], d.z - this.lastDrift[2 * i + 1]) / ((t - (this.lastDriftT as number)) / 1000);
        speed = Math.max(speed, v);
      }
      this.lastDrift[2 * i] = d.x; this.lastDrift[2 * i + 1] = d.z;
      // the pattern moves with the drift, and is shifted by the layer's base height
      const x = d.x + l.baseM * D.baseShiftX, z = d.z + l.baseM * D.baseShiftZ;
      u.uSkyL0.value[i].set(l.baseM, l.topM, thresholdFor(l.cover, this.quantiles), l.tau);
      u.uSkyL1.value[i].set(l.shellW, l.slabW, l.slabDensity, l.shadeW);
      u.uSkyL2.value[i].set(fract(-x / D.periodA), fract(-z / D.periodA),
        fract(-(cos * x - sin * z) / D.periodB), fract(-(sin * x + cos * z) / D.periodB));
      u.uSkyL3.value[i].set(-((kA * x + (kA / 3) * z) % TWO_PI), -((kB * z - (kB / 4) * x) % TWO_PI), D.profile * (1 - Math.min(l.cover, 1)), 0);
      // the clear window of its shells: where the line of sight to the target crosses the layer's middle
      const s = eye.y > mid && mid > target.y ? (eye.y - mid) / (eye.y - target.y) : 1;
      u.uSkyL4.value[i].set(eye.x + (target.x - eye.x) * s, eye.z + (target.z - eye.z) * s, Math.min(l.cover, 1), 0);
    });
    u.uSkyCount.value = plan.layers.length;
    this.object.material.uniforms.uSkyFar.value = camera.far;
    u.uSkySun.value.set(lighting.lightDir.x, lighting.lightDir.y, lighting.lightDir.z);
    u.uSkyView.value.set(target.x, target.z, windowRadius(frame.distance, frame.aspect, frame.fovDeg, frame.maxDistance), this.debug);
    u.uSkyOpen.value = windowOpen(frame.distance, frame.maxDistance);
    u.uSkyTargetY.value = target.y;

    // (the test mode that reads the clouds' opacity leaves the light as it is)
    const light = this.debug === 1 ? { sunScale: 1, grey: 0, haze: 1 } : skyLight(c, target.y, eye.y);
    this.setLight(light.sunScale, light.grey, light.haze);
    this.colours(lighting, this.light.sunScale, this.light.grey);
    this.noiseTexture();

    // the shells, back to front: farthest from the eye's height first (along any line of sight, the order it meets them)
    this.sorted.length = 0;
    for (let k = 0; k < plan.shells.length && k < MAX_SHELLS; k++) {
      const s = plan.shells[k], l = plan.layers[s.layer];
      this.sorted.push({ y: l.baseM + s.f * (l.topM - l.baseM), k });
    }
    this.sorted.sort((p, q) => Math.abs(q.y - eye.y) - Math.abs(p.y - eye.y));
    this.sorted.forEach(({ y, k }, n) => {
      const s = plan.shells[k];
      this.shellData.set([s.layer, s.f, plan.layers[s.layer].shells, y], n * 4);
    });
    const g = this.object.geometry;
    g.instanceCount = this.sorted.length;
    this.shellAttr.needsUpdate = true;
    // (the test mode that shows the shadows alone draws no clouds)
    this.object.visible = this.sorted.length > 0 && this.debug !== 2;
    if (this.object.visible) this.groundTexture();
    if (t !== this.lastDriftT) this.lastDriftT = t;
    this.pace(frame, speed);
    this.animating ||= easing;
  }

  /**
   * Whether the clouds want every frame: while the motion runs and they move at least SKY_FRAME_PX a frame on screen
   * (at the target's distance). Slower (a far view: well under a pixel a frame), one frame each time they have moved
   * SKY_STEP_PX, so a phone does not draw every frame for motion no one can see, and the clouds still never jump.
   */
  private pace(frame: SkyFrame, speed: number): void {
    const mPerPx = (2 * frame.distance * Math.tan((frame.fovDeg * Math.PI) / 360)) / Math.max(frame.heightPx, 1);
    const pxPerS = speed / mPerPx;
    if (!frame.moving) {
      this.animating = false;
    } else if (!Number.isFinite(pxPerS) || pxPerS / 60 >= SKY_FRAME_PX) {
      this.animating = true;
    } else {
      this.animating = false;
      if (this.timer === null && pxPerS > 0) {
        const ms = Math.min(Math.max((SKY_STEP_PX / pxPerS) * 1000, 100), 60_000);
        this.timer = setTimeout(() => { this.timer = null; this.app.requestFrame(); }, ms);
      }
    }
  }

  /** The clouds' and the fog's colours for the light (linear, as the haze's): lit tops, shaded undersides. */
  private colours(l: LightingParams, sunScale: number, grey: number): void {
    const m = this.object.material.uniforms;
    const lit = m.uCloudLit.value as Color, shade = m.uCloudShade.value as Color, ground = this.scratch;
    const k = CLOUD_ALBEDO / Math.PI;
    shade.setHex(l.hemiSky).multiplyScalar(l.hemiIntensity);
    ground.setHex(l.hemiGround).multiplyScalar(l.hemiIntensity);
    lit.setHex(l.sunColor).multiplyScalar(l.sunIntensity * sunScale * (CLOUD_TOP_SUN + (1 - CLOUD_TOP_SUN) * Math.max(l.lightDir.y, 0))).add(shade).multiplyScalar(k);
    shade.lerp(ground, 0.5).multiplyScalar(0.8 * k).lerp(lit, 0.15 * grey);
    // less tinted than the light and the sky they take it from (a warm low sun and a blue sky make them mauve)
    neutral(lit, CLOUD_NEUTRAL, ground);
    neutral(shade, CLOUD_NEUTRAL, ground);
    // fog seen from above is lit like a cloud top, a little greyer, and less tinted (lit through, not on its top)
    neutral(this.uniforms.uSkyFogColour.value.copy(lit).lerp(shade, 0.25), FOG_NEUTRAL, ground);
  }

  private noiseTexture(): void {
    skyNoiseTexture();
  }

  /** The ground grid: each cell the highest of its GROUND_BLOCK² logic cells and of the cells next to it. */
  private groundTexture(): void {
    if (this.ground) return;
    const hf = this.app.hf, { W, H } = hf.meta;
    const w = Math.ceil(W / GROUND_BLOCK), h = Math.ceil(H / GROUND_BLOCK);
    const block = new Float32Array(w * h).fill(-Infinity);
    for (let j = 0; j < H; j++) {
      const row = Math.floor(j / GROUND_BLOCK) * w;
      for (let i = 0; i < W; i++) {
        const k = row + Math.floor(i / GROUND_BLOCK), v = hf.cell(i, j);
        if (v > block[k]) block[k] = v;
      }
    }
    const data = new Uint16Array(w * h);
    for (let j = 0; j < h; j++) {
      for (let i = 0; i < w; i++) {
        let m = -Infinity;
        for (let dj = -1; dj <= 1; dj++) for (let di = -1; di <= 1; di++) {
          const ii = i + di, jj = j + dj;
          if (ii >= 0 && jj >= 0 && ii < w && jj < h) m = Math.max(m, block[jj * w + ii]);
        }
        // half floats round to 2 m up here: up, so the grid stays above the terrain
        data[j * w + i] = DataUtils.toHalfFloat(m + 2);
      }
    }
    const t = new DataTexture(data, w, h, RedFormat, HalfFloatType);
    t.wrapS = t.wrapT = ClampToEdgeWrapping;
    t.magFilter = t.minFilter = LinearFilter;
    t.needsUpdate = true;
    this.ground = t;
    this.object.material.uniforms.uSkyGround.value = t;
  }

  dispose(): void {
    this.unsubscribe();
    if (this.timer !== null) clearTimeout(this.timer);
    this.object.geometry.dispose();
    this.object.material.dispose();
    this.ground?.dispose();
    this.uniforms.uSkyCount.value = 0;
  }
}
