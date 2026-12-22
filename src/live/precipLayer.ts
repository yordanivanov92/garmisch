/**
 * Rain and snow drawn where the radar measures them (LiveClient.sampler().precipFrame and precipAt, read at the client's
 * time, as the sky is):
 *
 *   - The radar field: the 40 × 34 cells at the shown time as one small texture (uPrecipField), refreshed when the core's
 *     frame or cross-fade changes it. It is smoothed between cell centres (upsampleField: a quintic B-spline, which keeps an
 *     even field even, at points moved by a smooth few hundred metres), so no 1 km square or straight cell edge shows.
 *   - Veils (skyGlsl.ts precipVeil, in the shared include on every opaque material): the air below the veil's top (the
 *     cloud base) veiled by the rate and the ray's length through it; grey and streaked downwards for rain, white and
 *     softer for snow. Seen from far away this gives showers their shafts.
 *   - Near particles: one instanced draw of QualityPreset.precipParticles streaks (rain) or flakes (snow) in a box round
 *     the camera's target, shown by the rate where each one is, falling and drifting with the wind at the box's height.
 *     They sit on a world-anchored lattice that wraps inside the box, fading out before its sides, top and bottom, so
 *     none pops; their density changes smoothly with the rate (each shows above its own threshold of it). Each instance
 *     is two slots, a streak and a flake, each at its own place and shown by the snow share there (the streak by
 *     1 − share, the flake by share): in rain or snow alone one of them, in a mixed case flakes above the melting height
 *     and streaks below, each as strong as alone, fading smoothly as they fall through the melting heights. They are drawn in perspective, sized
 *     for the target's distance. They stand on the terrain as drawn (a lowered grid of it under the box); what falls
 *     below the ground or into a building is hidden by it. They cast no shadow.
 *   - Rain or snow by height: precipCore.ts snowShareAt from the two stations (lapse, wetBulbAt, precipKind), as a table
 *     of heights; with no station air the kind is not known, and only a neutral veil is drawn (no particles).
 *   - No radar for the shown time (beyond its nowcast, or gone): nothing is drawn, and note() gives the time chip's words.
 *     Precipitation without any cloud layer above it still draws (radar is the measurement, clouds the reconstruction).
 *
 * Frames: a frame is asked for when the field changes by a step (a new radar, the cross-fade, time moving on) or its
 * availability does; the particles move on the live motion's clock, so they ask for every frame only while they are in
 * view and the map is in use, and hold still while it is idle.
 *
 * The live core (precipCore.ts with the sampler, the radar and the snow model's weather) is imported only once there is
 * radar or a test rain to draw.
 */
import {
  BufferAttribute, ClampToEdgeWrapping, Color, DataTexture, DoubleSide, DataUtils, HalfFloatType, InstancedBufferAttribute,
  InstancedBufferGeometry, LinearFilter, Mesh, RedFormat, ShaderMaterial, UniformsLib, UniformsUtils, UnsignedByteType, Vector3,
} from 'three';
import type { Heightfield } from '../geo/heightfield';
import type { QualityPreset } from '../quality';
import type { LightingParams } from '../sky/sun';
import type { LiveClient } from './client';
import type { LiveSnapshot, XZ } from './engine';
import { LiveTime } from './liveTime';
import type { PrecipAir, PrecipKindName, RadarView, TestRain, TestRainData } from './precipCore';
import type { CloudsNow, LiveSampler } from './sampler';
import { PRECIP_DRAW, SHARE_HEIGHTS, SKY_UNIFORMS, encodeRate, precipFieldGlsl, shareFromTable, smoothstep, type SkyUniforms } from './skyGlsl';
import { random, skyNoiseTexture, type SkyFrame } from './skyLayer';

/** The time chip's words when there is no radar for the shown time. Brief. */
export const NO_RADAR_TEXT = 'no radar for this time';

/** The field's texels per radar cell, and the cells of no precipitation round the box (it fades out to them). */
export const FIELD_SCALE = 4, FIELD_MARGIN = 3;
/** The field's points are moved by up to about this much of a cell (smooth, a few km across), so no outline follows a
 *  cell line. Kept under 1 / (the waves' steepest slope): the move never folds the field over. */
const WARP_CELLS = 0.3;
/** A tick asks for a frame when the field changed by this many byte steps somewhere (about 10 % of a rate), or its
 *  availability changed; a frame drawn anyway takes any change. */
const TICK_STEP = 3;
/** Smaller changes are taken at most this often (ms): making the field takes a few milliseconds. */
const FIELD_EVERY_MS = 1000;
/** In a play the rain fades out over this long before the radar's last frame (ms). */
const END_FADE_MS = 3_600_000;
/** The rain's fade in a play goes no faster than all of it in this long (s): what the hour above takes at the play's pace
 *  (ui/timeBar.ts PLAY_HOURS_PER_S), so a play that starts before it follows it exactly. */
const PLAY_FADE_S = 1 / 6;
/** Without a cloud layer to fall from, the veil reaches this high (m); a cloud base sets it within VEIL_TOP_RANGE. */
const VEIL_TOP_M = 3000, VEIL_TOP_RANGE = [1500, 4500];
/** A layer the rain falls from: at least this cover, and mostly low or mid cloud. */
const RAIN_CLOUD_COVER = 0.25;
/** Particles: the box is this many times the camera's distance wide (so at a low tilt it reaches from the bottom of the
 *  picture well beyond the target), within BOX_RANGE m; its height this share of its width, within BOX_HEIGHT m. They
 *  fade out with the camera's distance between FADE_FROM and FADE_TO (m): from far off the veil alone shows the rain. */
const BOX_PER_DISTANCE = 1.2, BOX_RANGE = [300, 8000], BOX_HEIGHT_SHARE = 0.5, BOX_HEIGHT = [150, 1500];
const FADE_FROM = 9000, FADE_TO = 14_000;
/** The particles' ground grid: nodes per side, its spacing at least the box's width over GROUND_PER_BOX (a power of two
 *  metres, on world-anchored nodes, so it does not move under them as the box does), each node the lowest of the
 *  terrain round it (as drawn, and the map's own heights), lowered by GROUND_BELOW_M: the particles reach into the
 *  ground, which hides what is below it. */
const GROUND_NODES = 48, GROUND_PER_BOX = 32, GROUND_BELOW_M = 15;
/** Fall speeds (m/s), as the veil's streaks. The particles move this many times faster per SPEED_PER_M m of the
 *  camera's distance (at least as fast as they fall, at most SPEED_MAX times): drawn enlarged as far off they are, they
 *  cross the screen at one speed from near and far (rain about 190 CSS px a second, snow about 40). The wind carries
 *  them at most RAIN_SLANT and SNOW_SLANT times their fall speed sideways. */
const FALL_RAIN = PRECIP_DRAW.fallRain, FALL_SNOW = PRECIP_DRAW.fallSnow;
const SPEED_PER_M = 50, SPEED_MAX = 200, RAIN_SLANT = 1, SNOW_SLANT = 2;
/** On screen at the target's distance (CSS px; nearer larger, farther smaller): a streak's length and width, a flake's
 *  size; their opacity. Nothing is drawn thinner than MIN_PX device px: it is drawn that wide and fainter. */
const STREAK_PX = 18, STREAK_WIDTH_PX = 1.5, FLAKE_PX = 4.5, RAIN_ALPHA = 0.55, SNOW_ALPHA = 0.9, MIN_PX = 1.3;
/** The most particles of any quality (the buffer's size). */
const MAX_PARTICLES = 8000;
/** A flake is at least as bright (luminance) as the sky's colours (horizon and top) times this. */
const FLAKE_OVER_SKY = 1.1;
/** The skyline's azimuth bins across the view. */
const SKYLINE_BINS = 48;

// ---------------------------------------------------------------------------------------------------- the field

/** Quintic B-spline weight at distance t (cells): sums to 1 over the cells, so an even field stays even, and is close
 *  to a Gaussian of 0.7 cells, so a lone cell is round and the steps of a staircase of cells are smoothed away (a cubic
 *  one leaves them at about a sixth). */
function bspline5(t: number): number {
  const a = Math.abs(t);
  if (a >= 3) return 0;
  const p = (x: number): number => (x > 0 ? x * x * x * x * x : 0);
  return (p(3 - a) - 6 * p(2 - a) + 15 * p(1 - a)) / 120;
}

/** The smooth move (cells) of the field's point at cell coordinates (c, r): sums of waves 2–4 cells long in directions
 *  that share no common period, so it shows no pattern. */
function warp(c: number, r: number, out: { c: number; r: number }): void {
  out.c = WARP_CELLS * (0.45 * Math.sin(1.9 * c + 0.7 * r + 1.3) + 0.3 * Math.sin(-0.8 * c + 2.3 * r + 4.1) + 0.25 * Math.sin(2.6 * c - 1.4 * r + 2.2));
  out.r = WARP_CELLS * (0.45 * Math.sin(-0.6 * c + 2.0 * r + 0.4) + 0.3 * Math.sin(2.4 * c + 0.9 * r + 5.3) + 0.25 * Math.sin(1.1 * c - 2.7 * r + 3.0));
}

/** Each fine texel's first cell (column, row) and its six weights across and down: fixed for a box's size. */
interface Taps { w: number; h: number; c0: Int16Array; r0: Int16Array; wc: Float32Array; wr: Float32Array }
let taps: Taps | null = null;

function tapsFor(rows: number, cols: number): Taps {
  const S = FIELD_SCALE, M = FIELD_MARGIN;
  const w = (cols + 2 * M) * S, h = (rows + 2 * M) * S;
  if (taps && taps.w === w && taps.h === h) return taps;
  const n = w * h;
  const t: Taps = { w, h, c0: new Int16Array(n), r0: new Int16Array(n), wc: new Float32Array(6 * n), wr: new Float32Array(6 * n) };
  const mv = { c: 0, r: 0 };
  for (let i = 0; i < h; i++) {
    const r0 = (i + 0.5) / S - 0.5 - M;
    for (let j = 0; j < w; j++) {
      const c0 = (j + 0.5) / S - 0.5 - M;
      warp(c0, r0, mv);
      const c = c0 + mv.c, r = r0 + mv.r, k = i * w + j;
      t.c0[k] = Math.floor(c) - 2; t.r0[k] = Math.floor(r) - 2;
      for (let q = 0; q < 6; q++) { t.wc[6 * k + q] = bspline5(c - (t.c0[k] + q)); t.wr[6 * k + q] = bspline5(r - (t.r0[k] + q)); }
    }
  }
  taps = t;
  return t;
}

/**
 * The fine field of a frame of rates (mm/h per cell, rows × cols, north row first) into `out` (encoded bytes,
 * ((cols + 2 FIELD_MARGIN) × FIELD_SCALE) per row, ((rows + 2 FIELD_MARGIN) × FIELD_SCALE) rows, north first): each texel
 * the quintic B-spline of the cells at its centre, moved by warp; cells beyond the box count as dry.
 */
export function upsampleField(rates: Float32Array, rows: number, cols: number, out: Uint8Array): void {
  const t = tapsFor(rows, cols);
  const n = t.w * t.h;
  for (let k = 0; k < n; k++) {
    const ci = t.c0[k], ri = t.r0[k];
    let v = 0;
    for (let a = 0; a < 6; a++) {
      const rr = ri + a;
      if (rr < 0 || rr >= rows) continue;
      const wa = t.wr[6 * k + a], row = rr * cols;
      let u = 0;
      for (let b = 0; b < 6; b++) {
        const cc = ci + b;
        if (cc >= 0 && cc < cols) u += t.wc[6 * k + b] * rates[row + cc];
      }
      v += wa * u;
    }
    out[k] = v > 0 ? Math.round(encodeRate(v) * 255) : 0;
  }
}

// ---------------------------------------------------------------------------------------------------- particles

const f = (v: number): string => (Number.isInteger(v) ? v.toFixed(1) : String(v));

const PARTICLE_VERTEX = /* glsl */ `
${precipFieldGlsl}
attribute vec4 aSeed;    // place in the box (x, z, height) and the rate's share it shows from, 0..1
uniform vec4 uBox;       // the box's west and north sides (m), its width, its height
uniform vec4 uDrift;     // how far the wind has carried the streaks (x, z) and the flakes, in box widths
uniform vec2 uFall;      // how far the streaks and the flakes have fallen, in box heights
uniform vec4 uCentre;    // the target's x and z, the particles' fade, unused
uniform vec2 uWobble;    // the flakes' wobble phases (rad)
uniform vec4 uSize;      // metres per device px at the target, a streak's length and width and a flake's size there (device px)
uniform vec2 uTop;       // the particles' top (m; none above it), the target's distance from the eye (m)
uniform vec2 uViewport;  // device px
uniform vec3 uRainDir;   // the streaks' fall (unit)
uniform sampler2D uGround;
uniform vec4 uGroundRect; // node 0's x and z, 1 / spacing, 1 / nodes
uniform float uSkyline[${SKYLINE_BINS}];   // the terrain's skyline seen from the eye: its elevation (rad) by azimuth
uniform vec2 uSkylineAz;  // the first bin's azimuth (rad, clockwise from north), bins per radian
varying float vSky;       // 1 where the sky is behind the particle, 0 where terrain is
varying vec2 vCorner;
varying float vAlpha;
varying float vFam;
#include <fog_pars_vertex>

float groundBase(vec2 xz) {
  return texture2D(uGround, ((xz - uGroundRect.xy) * uGroundRect.z + 0.5) * uGroundRect.w).r;
}

void main() {
  vCorner = position.xy;
  // each instance draws two slots (position.z): a streak (0) and a flake (1), each at its own place on a lattice
  // anchored in the world, one box wide, wrapped into the box (the flake's from the seed turned round, so the two
  // never go together), and each falling and drifting at its own kind's pace
  bool rain = position.z < 0.5;
  vFam = rain ? 0.0 : 1.0;
  vec3 sd = rain ? aSeed.xyz : fract(aSeed.yzx + 0.37);
  vec2 xz = uBox.xy + fract(sd.xy + (rain ? uDrift.xy : uDrift.zw) - uBox.xy / uBox.z) * uBox.z;
  float h = fract(sd.z - (rain ? uFall.x : uFall.y));
  vec3 c = vec3(xz.x, groundBase(xz) + h * uBox.w, xz.y);
  // rain or snow by the snow share at the slot's own place, and nowhere else: the streak by the rain's share there,
  // the flake by the snow's. In rain or snow alone one slot is all there is; in a mixed case flakes above the melting
  // height and streaks below, each as strong as in rain or snow alone, and through the melting heights each fades as
  // it falls, smoothly (the share is smooth in height).
  float s = precipSnow(c.y);
  float kind = rain ? 1.0 - s : s;
  // what is behind it: the sky where it stands above the terrain's skyline as seen from the eye (a flake there is
  // lit to the sky's brightness, else it would read as a dark speck), else terrain
  vec3 ray = c - cameraPosition;
  float da = mod(atan(ray.x, -ray.z) - uSkylineAz.x + 3.14159265, 6.28318531) - 3.14159265;
  float u = clamp(da * uSkylineAz.y, 0.0, ${f(SKYLINE_BINS - 1)});
  int bin = int(min(floor(u), ${f(SKYLINE_BINS - 2)}));
  float skyline = mix(uSkyline[bin], uSkyline[bin + 1], u - float(bin));
  vSky = smoothstep(skyline - 0.004, skyline + 0.004, atan(ray.y, length(ray.xz)));
  // faded out before the box's sides (round, so the box never shows), top and bottom: wrapping shows nothing
  float r = length(xz - uCentre.xy) / (0.5 * uBox.z);
  float a = (1.0 - smoothstep(0.55, 0.95, r)) * smoothstep(0.0, 0.06, h) * (1.0 - smoothstep(0.8, 1.0, h)) * uCentre.z * kind;
  // below the cloud they fall from
  a *= 1.0 - smoothstep(uTop.x - 150.0, uTop.x + 50.0, c.y);
  // shown by the rate where it is (above its own share of it: the density follows the rate smoothly)
  a *= smoothstep(aSeed.w, aSeed.w + 0.1, precipDensity(precipRateOf(precipE(xz))));
  // in perspective: sized for the target's distance, nearer larger and farther smaller; never thinner than the least
  // width, drawn fainter instead
  float k = uTop.y / max(distance(c, cameraPosition), 1.0);
  float wide = (rain ? uSize.z : uSize.w) * k;
  a *= min(wide / ${f(MIN_PX)}, 1.0);
  wide = max(wide, ${f(MIN_PX)});
  vAlpha = a;
  if (a < 0.004) {
    gl_Position = vec4(0.0, 0.0, 2.0, 1.0);   // beyond the far plane: clipped
    return;
  }
  float m = uSize.x * uTop.y;   // metres per device px at the target
  vec4 p;
  if (rain) {
    // a streak along the fall, uSize.y device px long at the target, widened across on screen
    vec3 hl = uRainDir * (0.5 * uSize.y * m);
    vec4 p0 = projectionMatrix * viewMatrix * vec4(c - hl, 1.0);
    vec4 p1 = projectionMatrix * viewMatrix * vec4(c + hl, 1.0);
    vec2 d = (p1.xy / p1.w - p0.xy / p0.w) * uViewport;
    float l = length(d);
    d = l > 1e-3 ? d / l : vec2(0.0, -1.0);
    p = mix(p0, p1, 0.5 + 0.5 * position.y);
    // seen end on, a streak is a dot at least as long as it is wide
    // (across × along keeps the quad's corners turning as the flakes' do: it faces the camera)
    vec2 off = vec2(d.y, -d.x) * (0.5 * wide * position.x) + d * (max(wide - l, 0.0) * 0.5 * position.y);
    p.xy += off / uViewport * 2.0 * p.w;
  } else {
    // a flake, wobbling as it falls
    c.xz += vec2(sin(uWobble.x + aSeed.x * 40.0 + aSeed.z * 17.0), cos(uWobble.y + aSeed.y * 31.0)) * (1.5 * uSize.w * m);
    p = projectionMatrix * viewMatrix * vec4(c, 1.0);
    p.xy += position.xy * (0.5 * wide) / uViewport * 2.0 * p.w;
  }
  gl_Position = p;
  vec4 mvPosition = viewMatrix * vec4(c, 1.0);
  #include <fog_vertex>
}`;

const PARTICLE_FRAGMENT = /* glsl */ `
uniform vec3 uRainColour;
uniform vec3 uSnowColour;
uniform vec3 uPrecipSnow;
varying float vSky;
uniform float uDebug;
varying vec2 vCorner;
varying float vAlpha;
varying float vFam;
#include <common>
#include <fog_pars_fragment>
void main() {
  float a;
  if (vFam < 0.5) {
    // soft across, brighter at the falling end
    a = (1.0 - smoothstep(0.3, 1.0, abs(vCorner.x))) * mix(0.35, 1.0, smoothstep(-1.0, 1.0, vCorner.y)) * ${f(RAIN_ALPHA)};
  } else {
    a = (1.0 - smoothstep(0.35, 1.0, length(vCorner))) * ${f(SNOW_ALPHA)};
  }
  a *= vAlpha;
  if (a < 0.003 || (uDebug > 1.5 && vFam > 0.5)) discard;
  // a flake against the terrain is the veil's snow (the falling snow round it, one flake of it); against the sky, lit
  // to at least the sky's brightness
  gl_FragColor = vec4(vFam < 0.5 ? uRainColour : mix(uPrecipSnow, uSnowColour, vSky), a);
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
  #include <fog_fragment>
  // (the test mode: magenta at the particle's own opacity, so the picture's change is its coverage)
  if (uDebug > 0.5) gl_FragColor = vec4(1.0, 0.0, 1.0, a);
}`;

// ---------------------------------------------------------------------------------------------------- the layer

/** The app as the rain and snow layer sees it. */
export interface PrecipHost {
  readonly hf: Heightfield;
  readonly skyFrame: SkyFrame | null;
  requestFrame(): void;
  /** The terrain's height as drawn at world (x, z). */
  groundAt(x: number, z: number): number;
  /** The light under the live sky this frame (the sun's scale). */
  readonly liveSky: { readonly light: { readonly sunScale: number } };
}

type Core = typeof import('./precipCore');

/** What a tap card says: rate, kind and whether it is the nowcast, at a world point and the shown time. */
export interface PrecipAt { available: boolean; rateMmH: number; kind: PrecipKindName; forecast: boolean }

/** Moves c by `share` towards a neutral grey of its own brightness. */
function neutral(c: Color, share: number): void {
  const m = (c.r + c.g + c.b) / 3;
  c.r += (m - c.r) * share; c.g += (m - c.g) * share; c.b += (m - c.b) * share;
}

const fract = (v: number): number => v - Math.floor(v);

/** The time of the radar's last frame, the newest or the one it replaced (-Infinity: none). */
function radarEnd(v: RadarView): number {
  let end = -Infinity;
  if (v.radar) end = v.radar.timesMs[v.radar.timesMs.length - 1];
  if (v.radarPrevious) end = Math.max(end, v.radarPrevious.timesMs[v.radarPrevious.timesMs.length - 1]);
  return end;
}

export class PrecipLayer {
  /** The near particles: one instanced draw call (hidden when none shows). */
  readonly object: Mesh<InstancedBufferGeometry, ShaderMaterial>;
  readonly uniforms: SkyUniforms = SKY_UNIFORMS;
  /** Whether the particles move this frame (they want the next frame). */
  animating = false;
  /** Triangles the particles add to this frame (0 when hidden): 4 an instance (its two slots). */
  triangles = 0;
  private core: Core | null = null;
  private loading: Promise<void> | null = null;
  private test: TestRain | null = null;
  private testData: TestRainData | null = null;
  /** The share of the rain a play's fade leaves (1: all, as at rest), and the last rates known in a play. */
  private playShare = 1;
  private lastRates: Float32Array | null = null;
  private testSampler: LiveSampler | null = null;
  private debug = 0;
  private readonly liveTime = new LiveTime();
  /** The frame of rates at the shown time, its encoding as drawn, and a spare for the ticks' look ahead. */
  private coarse: Float32Array | null = null;
  private drawnEnc: Uint8Array | null = null;
  private tickEnc: Uint8Array | null = null;
  private tickRates: Float32Array | null = null;
  private enc: Uint8Array | null = null;
  /** When the field was last made (performance.now, ms). */
  private fieldAt = -Infinity;
  private fieldData: Uint8Array | null = null;
  private field: DataTexture | null = null;
  private fieldW = 0;
  private fieldH = 0;
  /** Whether the field drawn was available (radar for the shown time). */
  private shown = false;
  private readonly unsubscribe: () => void;
  private readonly rainColour = new Color();
  private readonly snowColour = new Color();
  private readonly scratch = new Color();
  /** The particles' wind carriage (box widths: streaks x, z; flakes x, z), fall (box heights), and the motion time
   *  they were moved to. */
  private readonly drift = [0, 0, 0, 0];
  private readonly fall = [0, 0];
  private motionAt: number | null = null;
  private ground: DataTexture | null = null;
  private readonly groundData = new Uint16Array(GROUND_NODES * GROUND_NODES);
  private groundKey = '';
  private skylineKey = '';
  private groundRange: [number, number] = [NaN, NaN];
  /** What the last frame drew, for tests. */
  private last = { on: false, topM: 0, boxM: 0, wet: false, particles: 0, snowAtTarget: NaN, groundM: [NaN, NaN] };

  constructor(private readonly app: PrecipHost, private readonly client: LiveClient, private readonly quality: () => QualityPreset) {
    const g = new InstancedBufferGeometry();
    // two quads: the streak's slot (z 0) and the flake's (z 1)
    g.setAttribute('position', new BufferAttribute(new Float32Array([-1, -1, 0, 1, -1, 0, 1, 1, 0, -1, 1, 0,
      -1, -1, 1, 1, -1, 1, 1, 1, 1, -1, 1, 1]), 3));
    g.setIndex([0, 1, 2, 0, 2, 3, 4, 5, 6, 4, 6, 7]);
    const rnd = random(23);
    const seed = new Float32Array(MAX_PARTICLES * 4);
    for (let k = 0; k < MAX_PARTICLES; k++) seed.set([rnd(), rnd(), rnd(), 0.9 * rnd()], 4 * k);
    g.setAttribute('aSeed', new InstancedBufferAttribute(seed, 4));
    g.instanceCount = 0;
    const material = new ShaderMaterial({
      uniforms: UniformsUtils.merge([UniformsLib.fog, {
        uBox: { value: [0, 0, 1, 1] }, uDrift: { value: [0, 0, 0, 0] }, uFall: { value: [0, 0] }, uCentre: { value: [0, 0, 0, 0] }, uWobble: { value: [0, 0] },
        uSize: { value: [0, 0, 0, 0] }, uTop: { value: [0, 1] }, uViewport: { value: [1, 1] }, uRainDir: { value: [0, -1, 0] },
        uGround: { value: null }, uGroundRect: { value: [0, 0, 1, 1] },
        uSkyline: { value: new Array<number>(SKYLINE_BINS).fill(-1) }, uSkylineAz: { value: [0, 1] }, uRainColour: { value: this.rainColour },
        uSnowColour: { value: this.snowColour }, uDebug: { value: 0 },
      }]),
      vertexShader: PARTICLE_VERTEX, fragmentShader: PARTICLE_FRAGMENT,
      transparent: true, depthWrite: false, fog: true, side: DoubleSide,
    });
    // the shared uniforms (the field, its snow share) by reference (merge copies), and the colours
    Object.assign(material.uniforms, SKY_UNIFORMS);
    material.uniforms.uRainColour.value = this.rainColour;
    material.uniforms.uSnowColour.value = this.snowColour;
    this.object = new Mesh(g, material);
    this.object.name = 'precip-particles';
    this.object.frustumCulled = false;
    this.object.matrixAutoUpdate = false;
    this.object.castShadow = false;
    this.object.receiveShadow = false;
    this.object.visible = false;
    this.unsubscribe = client.onTick(() => this.ticked());
  }

  /** A fixed test rain instead of the radar's ('none': measured dry everywhere; null: the radar's again). */
  setTestRain(kind: TestRain | null): void {
    this.test = kind;
    this.testData = null;
    if (kind) void this.load().then(() => this.app.requestFrame());
    this.app.requestFrame();
  }

  /** Resolves once the live core is loaded (after a test rain or a snapshot asked for it). */
  loaded(): Promise<void> {
    return this.loading ?? Promise.resolve();
  }

  /** For tests: 1 draws the veil magenta at its opacity (no particles), 2 the particles magenta at theirs (no veil),
   *  3 as 2 but not hidden by the terrain or anything else, 4 and 5 as 2 and 3 with the streaks alone; 0 off. */
  setDebug(mode: 0 | 1 | 2 | 3 | 4 | 5): void {
    this.debug = mode;
    this.app.requestFrame();
  }

  /** What the last frame drew: whether the veil is on, its top, the particles' box width, whether there is
   *  precipitation in it, particles drawn (instances), the snow share at the target, and the lowest and highest of
   *  the particles' ground grid (m). */
  stats(): { on: boolean; topM: number; boxM: number; wet: boolean; particles: number; snowAtTarget: number; groundM: number[];
    drift: number[]; fall: number[]; motionMs: number | null } {
    return { ...this.last, groundM: [...this.last.groundM], drift: [...this.drift], fall: [...this.fall], motionMs: this.motionAt };
  }

  private load(): Promise<void> {
    this.loading ??= import('./precipCore').then((m) => { this.core = m; this.app.requestFrame(); });
    return this.loading;
  }

  /** The radar to read now: the test rain's or the snapshot's, with its sampler and the shown time; null when none. */
  private source(frame: SkyFrame | null): { view: RadarView; sampler: LiveSampler; t: number; snap: LiveSnapshot | null } | null {
    const core = this.core;
    if (this.test) {
      if (!core) { void this.load(); return null; }
      this.testData ??= core.testRain(this.test);
      this.testSampler ??= core.createSampler();
      return { view: this.testData.view, sampler: this.testSampler, t: frame?.wallMs ?? 0, snap: null };
    }
    const snap = this.client.snapshot();
    if (!snap) return null;
    if (!core) { void this.load(); return null; }
    const t = frame ? this.liveTime.at(snap, frame.fixedTime, () => this.client.time()) : this.client.time();
    return { view: snap, sampler: this.client.sampler(), t, snap };
  }

  /** The time chip's words for the shown time: NO_RADAR_TEXT when there is no radar for it, else ''. */
  note(): string {
    const core = this.core, snap = this.client.snapshot();
    if (this.test || !core || !snap) return '';
    const p = this.client.sampler().precipAt(snap, 0, 0, this.client.time());
    return core.noRadarNote(snap, p.available) ? NO_RADAR_TEXT : '';
  }

  /** What a tap card says at world (x, z) and the shown time (not available: no radar then, or not loaded yet). */
  at(x: number, z: number): PrecipAt {
    const none: PrecipAt = { available: false, rateMmH: 0, kind: 'none', forecast: false };
    const src = this.source(null);
    const core = this.core;
    if (!src || !core) return none;
    const t = this.test ? 0 : src.t;
    const p = src.sampler.precipAt(src.view as LiveSnapshot, x, z, t);
    if (!p.available) return none;
    const rate = p.rateMmH, forecast = p.forecast;
    const air = this.air(src.snap, t);
    const share = air ? core.snowShareAt(air, this.app.hf.heightAt(x, z)) : NaN;
    return { available: true, rateMmH: rate, kind: core.kindOf(rate, share), forecast };
  }

  private air(snap: LiveSnapshot | null, t: number): PrecipAir | null {
    if (this.testData) return this.testData.air;
    return this.core && snap ? this.core.airAt(snap.skyInputs, t) : null;
  }

  /** The field's encoding of the frame of rates in `rates` into out; true when it differs from the drawn by `step`. */
  private encode(rates: Float32Array, out: Uint8Array, step: number): boolean {
    const drawn = this.drawnEnc;
    let changed = drawn === null;
    for (let k = 0; k < rates.length; k++) {
      out[k] = Math.round(encodeRate(rates[k]) * 255);
      if (drawn && Math.abs(out[k] - drawn[k]) >= step) changed = true;
    }
    return changed;
  }

  /**
   * Changed precipitation asks for a frame: the field at the client's time now, if it differs by TICK_STEP from the one
   * drawn, or its availability does. The particles' own motion asks for frames through `animating`.
   */
  private ticked(): void {
    const frame = this.app.skyFrame;
    const snap = this.client.snapshot();
    if (!frame || this.test || !snap) return;
    // the first snapshot loads the core (which asks for a frame once in)
    if (!this.core) { void this.load(); return; }
    // (a play's fade has its own frames, to its end)
    if (frame.playing || this.playShare < 1) return;
    const { rows, cols } = this.core.RADAR_BOX;
    const t = this.liveTime.at(snap, frame.fixedTime, () => this.client.time(), false);
    this.tickRates ??= new Float32Array(rows * cols);
    this.tickEnc ??= new Uint8Array(rows * cols);
    const available = this.client.sampler().precipFrame(snap, t, this.tickRates);
    if (available !== this.shown || (available && this.encode(this.tickRates, this.tickEnc, TICK_STEP))) this.app.requestFrame();
  }

  /** Draws nothing (the veil off, the particles hidden). */
  private off(): void {
    this.uniforms.uPrecipOn.value.set(0, 0, this.debug, 0);
    this.object.visible = false;
    this.animating = false;
    this.triangles = 0;
    this.shown = false;
    this.playShare = 1;
    this.last = { on: false, topM: 0, boxM: 0, wet: false, particles: 0, snowAtTarget: NaN, groundM: [NaN, NaN] };
  }

  /** Reads the precipitation for this frame and writes the field, the veil's uniforms and the particles. */
  update(): void {
    const frame = this.app.skyFrame;
    const src = this.source(frame);
    const core = this.core;
    if (!frame || !src || !core) { this.off(); return; }
    const { rows, cols } = core.RADAR_BOX;
    this.coarse ??= new Float32Array(rows * cols);
    const easing = this.readRates(src, frame, this.coarse);
    if (easing === null) { this.off(); return; }
    const wasShown = this.shown;
    this.shown = true;
    this.fieldTexture(core);
    // the field, when it changed by a byte step anywhere: at once by a tick's step (or newly shown), else at most once
    // a second (small steps of a moving shower, while the particles want every frame)
    this.enc ??= new Uint8Array(rows * cols);
    const now = performance.now();
    if (this.encode(this.coarse, this.enc, 1)
      && (!wasShown || now - this.fieldAt >= FIELD_EVERY_MS || this.encode(this.coarse, this.enc, TICK_STEP))) {
      this.drawnEnc = this.enc.slice();
      this.fieldAt = now;
      upsampleField(this.coarse, rows, cols, this.fieldData as Uint8Array);
      (this.field as DataTexture).needsUpdate = true;
    }
    skyNoiseTexture();

    // rain or snow by height (unknown without the stations' air), the veil's top and the winds
    const air = this.air(src.snap, src.t);
    const share = this.uniforms.uPrecipShare.value;
    for (let k = 0; k < share.length; k++) share[k] = air ? core.snowShareAt(air, SHARE_HEIGHTS[k]) : 0.5;
    let topM = VEIL_TOP_M;
    const windV: XZ = { x: 0, z: 0 }, windS: XZ = { x: 0, z: 0 };
    if (this.testData) {
      topM = this.testData.topM;
      Object.assign(windV, this.testData.windValley); Object.assign(windS, this.testData.windSummit);
    } else if (src.snap) {
      const c = src.sampler.cloudsAt(src.snap, src.t);
      if (c.available) {
        topM = veilTop(c);
        Object.assign(windV, c.windValley); Object.assign(windS, c.windSummit);
      }
    }
    const u = this.uniforms;
    u.uPrecipOn.value.set(1, topM, this.debug, 0);
    u.uPrecipWind.value.set(0.5 * (windV.x + windS.x), 0.5 * (windV.z + windS.z), 0);
    this.colours(frame.lighting);
    this.last = { on: true, topM, boxM: 0, wet: false, particles: 0, snowAtTarget: NaN, groundM: [NaN, NaN] };
    this.particles(frame, core, air !== null, windV, windS, topM);
    this.animating ||= easing;
  }

  /**
   * The rates to draw this frame into `out`; null: none. A play passes the nowcast's two hours in a blink, and its rain is
   * not to vanish in one frame: it fades out over the last of them. Started within that hour, or stopped there, the play
   * does not step the rain either: the fade comes and goes over some frames (the last rates known going on for those
   * that run past the radar's last frame). At rest the rain is the forecast's own. True while such a fade is on its way.
   */
  private readRates(src: { view: RadarView; sampler: LiveSampler; t: number }, frame: SkyFrame, out: Float32Array): boolean | null {
    const known = src.sampler.precipFrame(src.view as LiveSnapshot, src.t, out);
    if (this.test) return known ? false : null;
    const fading = frame.playing || this.playShare < 1;
    if (!known && !(fading && this.shown && this.lastRates)) return null;
    if (!fading) return false;
    const to = !known ? 0 : frame.playing ? Math.min(1, Math.max(0, (radarEnd(src.view) - src.t) / END_FADE_MS)) : 1;
    const by = frame.dt / PLAY_FADE_S;
    this.playShare = Math.min(Math.max(to, this.playShare - by), this.playShare + by);
    if (!known && this.playShare === 0) return null;
    this.lastRates ??= new Float32Array(out.length);
    if (known) this.lastRates.set(out); else out.set(this.lastRates);
    // (squared: what is drawn goes by the rate's logarithm, near enough)
    for (let k = 0; k < out.length; k++) out[k] *= this.playShare * this.playShare;
    return this.playShare !== to;
  }

  /** The field's texture and its coordinates, made once the core is in (the box's size is the core's). */
  private fieldTexture(core: Core): void {
    if (this.field) return;
    const { rows, cols } = core.RADAR_BOX;
    const S = FIELD_SCALE, M = FIELD_MARGIN;
    this.fieldW = (cols + 2 * M) * S;
    this.fieldH = (rows + 2 * M) * S;
    this.fieldData = new Uint8Array(this.fieldW * this.fieldH);
    const t = new DataTexture(this.fieldData, this.fieldW, this.fieldH, RedFormat, UnsignedByteType);
    t.wrapS = t.wrapT = ClampToEdgeWrapping;
    t.magFilter = t.minFilter = LinearFilter;
    t.generateMipmaps = false;
    this.field = t;
    this.uniforms.uPrecipField.value = t;
    // texel j's centre is cell column (j + 0.5) / S − 0.5 − M: u = (col + 0.5 + M) S / width, col from worldToCell
    const o = core.worldToCell(0, 0), ex = core.worldToCell(1, 0), ez = core.worldToCell(0, 1);
    const ku = S / this.fieldW, kv = S / this.fieldH;
    this.uniforms.uPrecipU.value.set((ex.col - o.col) * ku, (ez.col - o.col) * ku, (o.col + 0.5 + M) * ku);
    this.uniforms.uPrecipV.value.set((ex.row - o.row) * kv, (ez.row - o.row) * kv, (o.row + 0.5 + M) * kv);
  }

  /** The encoded field's largest value over the square of half-width `half` round (x, z) (the CPU copy). */
  private fieldMax(x: number, z: number, half: number): number {
    const U = this.uniforms.uPrecipU.value, V = this.uniforms.uPrecipV.value, data = this.fieldData as Uint8Array;
    let j0 = Infinity, j1 = -Infinity, i0 = Infinity, i1 = -Infinity;
    for (const [px, pz] of [[x - half, z - half], [x + half, z - half], [x - half, z + half], [x + half, z + half]]) {
      const j = (U.x * px + U.y * pz + U.z) * this.fieldW, i = (V.x * px + V.y * pz + V.z) * this.fieldH;
      j0 = Math.min(j0, j); j1 = Math.max(j1, j); i0 = Math.min(i0, i); i1 = Math.max(i1, i);
    }
    let m = 0;
    for (let i = Math.max(0, Math.floor(i0)); i <= Math.min(this.fieldH - 1, Math.ceil(i1)); i++) {
      for (let j = Math.max(0, Math.floor(j0)); j <= Math.min(this.fieldW - 1, Math.ceil(j1)); j++) m = Math.max(m, data[i * this.fieldW + j]);
    }
    return m / 255;
  }

  /** The particles for this frame: box, motion, ground, size, visibility. */
  private particles(frame: SkyFrame, core: Core, kindKnown: boolean, windV: XZ, windS: XZ, topM: number): void {
    const { target, distance } = frame;
    const fovK = 2 * Math.tan((frame.fovDeg * Math.PI) / 360);
    const W = Math.min(Math.max(BOX_PER_DISTANCE * distance, BOX_RANGE[0]), BOX_RANGE[1]);
    const H = Math.min(Math.max(BOX_HEIGHT_SHARE * W, BOX_HEIGHT[0]), BOX_HEIGHT[1]);
    const fade = kindKnown ? 1 - smoothstep(FADE_FROM, FADE_TO, distance) : 0;
    const wet = this.fieldMax(target.x, target.z, 0.5 * W) >= encodeRate(PRECIP_DRAW.noneMmH);
    const count = Math.min(this.quality().precipParticles, MAX_PARTICLES);
    const snowAtTarget = kindKnown ? shareFromTable(this.uniforms.uPrecipShare.value, target.y) : NaN;
    Object.assign(this.last, { boxM: W, wet, snowAtTarget });
    const show = fade > 0.004 && wet && this.debug !== 1 && count > 0;
    // the motion, on the live motion's clock (still when the map is idle or the time fixed), sped up as the particles
    // are enlarged (by the camera's distance): they cross the screen as fast from near and far. The wind slants them
    // as it would (the streaks along the slant), flakes at most so far that they still fall.
    const dt = this.motionAt === null ? 0 : (frame.motionMs - this.motionAt) / 1000;
    this.motionAt = frame.motionMs;
    const wind = core.windAt(windV, windS, target.y + 0.5 * H);
    const speedUp = Math.min(Math.max(distance / SPEED_PER_M, 1), SPEED_MAX);
    const along = Math.hypot(wind.x, wind.z);
    const rainK = Math.min(1, (RAIN_SLANT * FALL_RAIN) / Math.max(along, 1e-6));
    const snowK = Math.min(1, (SNOW_SLANT * FALL_SNOW) / Math.max(along, 1e-6));
    if (dt !== 0 && Number.isFinite(dt)) {
      const t = dt * speedUp;
      this.drift[0] = fract(this.drift[0] + (rainK * wind.x * t) / W);
      this.drift[1] = fract(this.drift[1] + (rainK * wind.z * t) / W);
      this.drift[2] = fract(this.drift[2] + (snowK * wind.x * t) / W);
      this.drift[3] = fract(this.drift[3] + (snowK * wind.z * t) / W);
      this.fall[0] = fract(this.fall[0] + (FALL_RAIN * t) / H);
      this.fall[1] = fract(this.fall[1] + (FALL_SNOW * t) / H);
    }
    if (!show) {
      this.object.visible = false;
      this.animating = false;
      this.triangles = 0;
      return;
    }
    const m = this.object.material.uniforms;
    m.uBox.value = [target.x - 0.5 * W, target.z - 0.5 * W, W, H];
    m.uDrift.value = [...this.drift];
    m.uFall.value = [...this.fall];
    m.uCentre.value = [target.x, target.z, fade, 0];
    // (each phase taken round a whole turn here, so it never jumps: a sine of it is continuous)
    const sec = frame.motionMs / 1000;
    m.uWobble.value = [(sec * 1.7) % (2 * Math.PI), (sec * 2.2) % (2 * Math.PI)];
    const pr = frame.pixelRatio;
    m.uSize.value = [fovK / Math.max(frame.heightPx, 1), STREAK_PX * pr, STREAK_WIDTH_PX * pr, FLAKE_PX * pr];
    // below the rain's cloud, unless the target stands above its base (in the cloud the rain or snow falls from)
    m.uTop.value = [target.y < topM ? topM : 1e6, frame.camera.position.distanceTo(new Vector3(target.x, target.y, target.z))];
    m.uViewport.value = [frame.widthPx, frame.heightPx];
    const len = Math.hypot(rainK * wind.x, FALL_RAIN, rainK * wind.z);
    m.uRainDir.value = [(rainK * wind.x) / len, -FALL_RAIN / len, (rainK * wind.z) / len];
    m.uDebug.value = this.debug >= 4 ? 2 : this.debug >= 2 ? 1 : 0;
    // (3, 5: through the terrain too, so a particle passing behind a ridge does not read as one gone)
    this.object.material.depthTest = this.debug !== 3 && this.debug !== 5;
    this.groundGrid(target.x, target.z, W);
    this.skyline(frame);
    // seen from above the rain's cloud the clouds are drawn over the particles; from below, the particles over them
    this.object.renderOrder = frame.camera.position.y > topM ? 0.4 : 0.6;
    this.object.geometry.instanceCount = count;
    this.object.visible = true;
    this.triangles = 4 * count;
    this.last.particles = count;
    this.last.groundM = [...this.groundRange];
    this.animating = frame.moving;
  }

  /**
   * The terrain's skyline as the eye sees it, by azimuth across the view (and a margin): for each, the highest
   * elevation of the map's heights out to its edge. Made again when the camera moves.
   */
  private skyline(frame: SkyFrame): void {
    const cam = frame.camera, eye = cam.position;
    const key = `${eye.x.toFixed(0)},${eye.y.toFixed(0)},${eye.z.toFixed(0)},${frame.target.x.toFixed(0)},${frame.target.z.toFixed(0)},${frame.aspect.toFixed(3)}`;
    if (key === this.skylineKey) return;
    this.skylineKey = key;
    const hf = this.app.hf, halfX = hf.proj.sizeX / 2, halfZ = hf.proj.sizeZ / 2;
    const look = Math.atan2(frame.target.x - eye.x, -(frame.target.z - eye.z));
    const half = Math.atan(Math.tan((frame.fovDeg * Math.PI) / 360) * Math.max(frame.aspect, 1)) * 1.4 + 0.05;
    const step = (2 * half) / (SKYLINE_BINS - 1);
    const m = this.object.material.uniforms;
    const out = m.uSkyline.value as number[];
    for (let i = 0; i < SKYLINE_BINS; i++) {
      const az = look - half + i * step, dx = Math.sin(az), dz = -Math.cos(az);
      let best = -Math.PI / 2;
      for (let d = 20; d < 60_000; d *= 1.06) {
        const x = eye.x + dx * d, z = eye.z + dz * d;
        if (Math.abs(x) > halfX || Math.abs(z) > halfZ) {
          if (d > Math.hypot(halfX, halfZ) * 2) break;
          continue;
        }
        best = Math.max(best, Math.atan2(hf.heightAt(x, z) - eye.y, d));
      }
      out[i] = best;
    }
    m.uSkylineAz.value = [look - half, 1 / step];
  }

  /** The particles' ground under the box: world-anchored nodes, each the lowest drawn terrain round it, lowered. */
  private groundGrid(x: number, z: number, W: number): void {
    const s = 2 ** Math.ceil(Math.log2(W / GROUND_PER_BOX));
    const n = GROUND_NODES;
    const i0 = Math.floor((x - 0.75 * W) / s), j0 = Math.floor((z - 0.75 * W) / s);
    const key = `${s},${i0},${j0}`;
    // made only when the box moves onto other nodes: a node's value does not change under particles standing still
    if (key === this.groundKey) return;
    this.groundKey = key;
    const raw = new Float64Array((n + 2) * (n + 2));
    for (let j = 0; j < n + 2; j++) {
      for (let i = 0; i < n + 2; i++) {
        const x = (i0 + i - 1) * s, z = (j0 + j - 1) * s;
        // the lower of the terrain as drawn (not drawn: NaN, out of view) and the map's own heights: the particles reach
        // below both, whichever level of the terrain is drawn there later
        const drawn = this.app.groundAt(x, z), own = this.app.hf.heightAt(x, z);
        raw[j * (n + 2) + i] = Number.isFinite(drawn) ? Math.min(drawn, own) : own;
      }
    }
    let lowest = Infinity, highest = -Infinity;
    for (let j = 0; j < n; j++) {
      for (let i = 0; i < n; i++) {
        let lo = Infinity;
        for (let dj = 0; dj < 3; dj++) {
          for (let di = 0; di < 3; di++) {
            const v = raw[(j + dj) * (n + 2) + i + di];
            if (v < lo) lo = v;
          }
        }
        const base = Number.isFinite(lo) ? lo - GROUND_BELOW_M : 0;
        lowest = Math.min(lowest, base); highest = Math.max(highest, base);
        this.groundData[j * n + i] = DataUtils.toHalfFloat(base);
      }
    }
    this.groundRange = [lowest, highest];
    if (!this.ground) {
      const t = new DataTexture(this.groundData, n, n, RedFormat, HalfFloatType);
      t.wrapS = t.wrapT = ClampToEdgeWrapping;
      t.magFilter = t.minFilter = LinearFilter;
      t.generateMipmaps = false;
      this.ground = t;
      this.object.material.uniforms.uGround.value = t;
    }
    this.ground.needsUpdate = true;
    this.object.material.uniforms.uGroundRect.value = [i0 * s, j0 * s, 1 / s, 1 / n];
  }

  /** The veil's and the particles' colours for the light (linear, as the fog's): grey rain, white snow. */
  private colours(l: LightingParams): void {
    const sunScale = this.app.liveSky.light.sunScale;
    const lit = new Color(l.sunColor).multiplyScalar(l.sunIntensity * sunScale * (0.35 + 0.65 * Math.max(l.lightDir.y, 0)))
      .add(new Color(l.hemiSky).multiplyScalar(l.hemiIntensity)).multiplyScalar(1 / Math.PI);
    const u = this.uniforms;
    u.uPrecipSnow.value.copy(lit).multiplyScalar(0.85);
    neutral(u.uPrecipSnow.value, 0.5);
    u.uPrecipRain.value.copy(lit).multiplyScalar(0.45);
    neutral(u.uPrecipRain.value, 0.7);
    this.rainColour.copy(lit).multiplyScalar(0.5);
    neutral(this.rainColour, 0.6);
    this.snowColour.copy(lit);
    neutral(this.snowColour, 0.3);
    // a flake is never darker than the sky it hangs against (at dusk the sky outshines the light on a flake, and a
    // darker flake reads as a speck of dirt): as bright as the sky a little lightened, but in the snow's own colour (the
    // light on it, as on the snowfields it falls on), not the sky's: a pink flake over the snow would read as an ember
    const lum = (c: Color): number => 0.2126 * c.r + 0.7152 * c.g + 0.0722 * c.b;
    const sky = FLAKE_OVER_SKY * Math.max(lum(this.scratch.setHex(l.skyHorizon)), lum(this.scratch.setHex(l.skyTop)));
    const own = lum(this.snowColour);
    if (own > 0 && own < sky) this.snowColour.multiplyScalar(sky / own);
  }

  dispose(): void {
    this.unsubscribe();
    this.object.geometry.dispose();
    this.object.material.dispose();
    this.field?.dispose();
    this.ground?.dispose();
    this.uniforms.uPrecipOn.value.x = 0;
  }
}

/** The veil's top: the highest base of a layer the rain falls from (low or mid cloud of some cover), within
 *  VEIL_TOP_RANGE; VEIL_TOP_M without one (the rain is drawn without a cloud above it all the same). */
export function veilTop(c: Pick<CloudsNow, 'count' | 'layers'>): number {
  let top = -Infinity;
  for (let k = 0; k < c.count; k++) {
    const l = c.layers[k];
    if (l.cover >= RAIN_CLOUD_COVER && l.low + l.mid >= 0.5 && Number.isFinite(l.baseM)) top = Math.max(top, l.baseM);
  }
  return Number.isFinite(top) ? Math.min(Math.max(top, VEIL_TOP_RANGE[0]), VEIL_TOP_RANGE[1]) : VEIL_TOP_M;
}
