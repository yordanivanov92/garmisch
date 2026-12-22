/**
 * The snow on the terrain (terrainMaterial.ts): how much of the ground here is white by the snow frames
 * (snow/snowGlsl.ts), and what the ground looks like without it. Its stage, terrainSnow, runs before the others and sets:
 *
 *   terrainSnowNow    the snow here (snowAt)
 *   terrainModelled   0 without frames (every stage then draws as without the snow model), 1 with them
 *   terrainGroundSnow the share of the ground drawn white off the pistes, terrainPisteSnow the same on them
 *   terrainSnowShare  the ground's share as an even value (no patches): for what lies on roads, ice and towns
 *
 * Thin snow is patchy, not see-through. Its water content is held against a threshold that noise moves from place to
 * place (cover.ts): close up the edge of a patch is crisp and ragged, by noise of about 300 m, 80 m, 19 m and 3 m; where a pixel
 * spans a noise's patches, that noise gives way to its mean and the edge widens by GROUND_SNOW.far of what it moved. (By all of
 * it, the ground would be exactly as white from afar as its patches close up; but thin snow in a far valley was then a
 * brown smudge, not patches.) Hollows (little open sky) hold the snow longer, bumps that face the sun and steep faces lose it
 * sooner. No noise is made where it cannot matter: on bare ground, and on snow from hi · 1.5 thresholds on.
 *
 * The frames' cells are 40 m wide. They are read a few metres down the slope as drawn (GROUND_SNOW.shiftM), so that the lines
 * between them follow the relief; with the noise no step of the grid shows.
 */
import { COVER } from '../snow/cover';
import { FRAME_MAX } from '../snow/frames';

export const GROUND_SNOW = Object.freeze({
  /**
   * The noises that move the threshold: the size of their patches (m), their part of it (its whole range is 1), the turn
   * of their lattice (cosine, sine: each its own, so no direction shows), and the share of a patch a pixel spans over which
   * the noise gives way to its mean. The 19 m one only tears the larger ones' edges, and holds on longer; the 80 m patches go
   * at 10 to 23 m a pixel, before they speckle a whole valley in the overview, and the smallest before they shimmer.
   */
  noises: [
    { m: 310, part: 0.35, turn: [0.8, 0.6], fade: [0.12, 0.28] }, { m: 83, part: 0.5, turn: [0.28, 0.96], fade: [0.12, 0.28] },
    { m: 19, part: 0.45, turn: [-0.6, 0.8], fade: [0.15, 0.38] }, { m: 3.4, part: 0.4, turn: [0.96, -0.28], fade: [0.12, 0.28] },
  ],
  /** Each noise is read this much of its size aside where the larger ones are high, so its patches are drawn out and torn. */
  warp: 1.6,
  /** The patchy band's width (of COVER's) close up; the noises given up widen it, by this share of what they moved. */
  crisp: 0.1, far: 0.3,
  /** How far the threshold falls from open ground to the deepest hollow, and rises on ground facing the sun and on
   *  steep faces. */
  hollow: 0.9, sunny: 0.3, steep: 0.2,
  shiftM: 12,
  /** Snow that is not new (none in 48 h) is this much of new snow's colour; from thin to thick over thinMm (at most
   *  COVER.deepMm: a fade starts from there, snowLayer.ts CHANNEL_FULL). */
  oldTone: [0.965, 0.957, 0.945], thinTone: [0.93, 0.925, 0.92], thinMm: [15, COVER.deepMm],
  /** New snow (mm) from which the ground shows its whole brightness. */
  newMm: [4, 20],
} as const);

/**
 * The ground's colours with the snow model. Meadow in the valley: dull winter green and ochre; higher up paler ochre
 * grass; from the tree line up scree of the limestone, as pale as the rock it lies under; and the forest's floor, needles
 * and moss. The crowns without new snow (canopy, the drawn trees' needles too: treeMaterials.ts) are a greyer green than
 * the one that carries snow, which alone reads as emerald.
 * Rock: the Wetterstein's limestone, a pale, slightly warm grey (rock), darker and cooler in its joints and on its steepest
 * faces (rockDark). Without the model the rock keeps the browner grey it always had (terrainMaterial.ts uRockA, uRockB).
 */
export const BARE_COLOURS = {
  meadowGreen: '#6e7159', meadowOchre: '#857f6d', highOchre: '#948b7a', highBrown: '#807768', screeA: '#9f9c95', screeB: '#b6b2ab',
  forest: '#757059', canopy: '#5b6753', rock: '#bbb9b4', rockDark: '#7b7f85',
} as const;

const f = (v: number): string => (Number.isInteger(v) ? v.toFixed(1) : String(+v.toFixed(5)));
const G = GROUND_SNOW;
const vec = (c: readonly number[]) => `vec3(${c.map(f).join(', ')})`;
/** Water content (mm) below which no ground is white, and from which all of it is, whatever the noise (coverDrawn). */
const BAND = [COVER.thresholdMm * 0.5 * COVER.lo, COVER.thresholdMm * 1.5 * COVER.hi] as const;
const PARTS = G.noises.reduce((a, n) => a + n.part, 0);
/** One noise's turn: how much of it is left at this pixel, its part of the threshold, and of the edge's width. */
const noiseStep = ({ m, part, turn, fade }: (typeof G.noises)[number]) => `
  keep = 1.0 - smoothstep(${f(fade[0] * m)}, ${f(fade[1] * m)}, pixel);
  if (keep > 0.0) noise += ${f(part)} * keep * snowNoise(mat2(${f(turn[0])}, ${f(turn[1])}, ${f(-turn[1])}, ${f(turn[0])}) * xz / ${f(m)} + ${f(m)} + ${f(G.warp)} * (noise - 0.5) * vec2(1.0, -0.6));
  soft += ${f((G.far * (1 - G.crisp) * part) / PARTS)} * (1.0 - keep) + ${f(part / m)} * keep * pixel;`;

/** After snowGlsl and the terrain's noise (terrainNoise, terrainFbm). */
export const GROUND_SNOW_GLSL = /* glsl */ `
uniform vec3 uBareMeadowGreen;
uniform vec3 uBareMeadowOchre;
uniform vec3 uBareHighOchre;
uniform vec3 uBareHighBrown;
uniform vec3 uBareScreeA;
uniform vec3 uBareScreeB;
uniform vec3 uBareForest;
uniform vec3 uBareCanopy;
uniform vec3 uBareRock;
uniform vec3 uBareRockDark;

vec4 terrainSnowNow = vec4(${f(FRAME_MAX.sweMm)}, ${f(FRAME_MAX.sweMm)}, ${f(FRAME_MAX.freshMm)}, ${f(FRAME_MAX.depthMm)});
float terrainModelled = 0.0;
float terrainGroundSnow = 1.0;
float terrainPisteSnow = 1.0;
float terrainSnowShare = 1.0;
// The metres a pixel spans on the map.
float terrainPixel = 1.0;

// Gradient noise, about -1 to 1 with a mean of 0 (patches of no preferred direction, where value noise shows its lattice).
vec2 snowGradient(vec2 p) {
  vec3 p3 = fract(vec3(p.xyx) * vec3(0.1031, 0.1030, 0.0973));
  p3 += dot(p3, p3.yzx + 33.33);
  return fract((p3.xx + p3.yz) * p3.zy) * 2.0 - 1.0;
}
float snowNoise(vec2 p) {
  vec2 i = floor(p);
  vec2 t = p - i;
  vec2 u = t * t * t * (t * (t * 6.0 - 15.0) + 10.0);
  return 1.6 * mix(mix(dot(snowGradient(i), t), dot(snowGradient(i + vec2(1.0, 0.0)), t - vec2(1.0, 0.0)), u.x),
    mix(dot(snowGradient(i + vec2(0.0, 1.0)), t - vec2(0.0, 1.0)), dot(snowGradient(i + vec2(1.0, 1.0)), t - vec2(1.0, 1.0)), u.x), u.y);
}

// The snow stage (see groundSnow.ts). n: the drawn normal; open: how open the ground is to the sky.
void terrainSnow(vec3 n, float open) {
  vec2 xz = vTerrainPos.xz;
  // (Seen low over the ground a pixel is long and thin: by half its length, or its width, so patches keep their edges.)
  vec2 px = dFdx(xz), pz = dFdy(xz);
  float len = max(length(abs(px) + abs(pz)), 1e-6);
  float pixel = max(0.5 * len, abs(px.x * pz.y - px.y * pz.x) / len);
  terrainPixel = pixel;
  terrainSnowNow = snowAt(xz + ${f(G.shiftM)} * n.xz);
  terrainModelled = uSnowModel;
  // Bare, or white, on and off the pistes, whatever the noise: no noise.
  vec2 swe = terrainSnowNow.xy;
  if (all(greaterThanEqual(abs(swe - ${f((BAND[0] + BAND[1]) / 2)}), vec2(${f((BAND[1] - BAND[0]) / 2)})))) {
    vec2 white = step(${f((BAND[0] + BAND[1]) / 2)}, swe);
    terrainGroundSnow = white.x;
    terrainPisteSnow = white.y;
    terrainSnowShare = white.x;
    return;
  }
  // Each noise as far as a pixel is small against its patches; the edge no thinner than a pixel, and wider by what the
  // noises given up would have spread it.
  float noise = 0.5 + ${f(G.hollow)} * (open - 1.0) + ${f(G.sunny)} * max(n.z, 0.0) + ${f(G.steep)} * smoothstep(0.88, 0.65, n.y);
  float soft = ${f(G.crisp)};
  float keep;${G.noises.map(noiseStep).join('')}
  soft = min(soft, 1.0);
  terrainGroundSnow = coverDrawn(swe.x, noise, soft);
  terrainPisteSnow = coverDrawn(swe.y, noise, soft);
  terrainSnowShare = coverShare(swe.x, 0.5);
}

// The snow's colour: tone (the map's new snow) as it is with new snow on top; without, a touch greyer, thin old snow most.
vec3 terrainSnowTone(vec3 tone, float sweMm) {
  float old = 1.0 - smoothstep(${f(G.newMm[0])}, ${f(G.newMm[1])}, terrainSnowNow.z);
  if (old <= 0.0) return tone;
  return tone * mix(vec3(1.0), mix(${vec(G.thinTone)}, ${vec(G.oldTone)}, smoothstep(${f(G.thinMm[0])}, ${f(G.thinMm[1])}, sweMm)), old);
}

// The rock with the snow model: shade, its dapple and beds (terrainColour), joint: how far a bed here is a joint.
vec3 terrainBareRock(float shade, float joint, float up) {
  float dark = 1.0 - (1.0 - 0.65 * smoothstep(0.55, 0.2, shade)) * (1.0 - 0.6 * joint) * (1.0 - 0.5 * smoothstep(0.65, 0.3, up));
  return mix(uBareRock, uBareRockDark, dark);
}

// The ground without snow, off the rock: meadow, higher up pale grass, scree from the tree line up and on steep ground.
vec3 terrainBare(float slopeDeg) {
  vec2 xz = vTerrainPos.xz;
  float h = vTerrainPos.y;
  // Large fields of tone, and a finer mottle close up (one that a pixel spans is its mean).
  float large = smoothstep(-0.6, 0.6, snowNoise(xz / 620.0 + 11.0));
  float mottle = terrainPixel < 20.0 ? mix(terrainFbm(xz / 26.0 + 5.0), 0.5, smoothstep(6.0, 20.0, terrainPixel)) : 0.5;
  float wobble = terrainFbm(xz / 330.0 + 23.0) - 0.5;
  float high = smoothstep(850.0, 1450.0, h + 500.0 * wobble);
  vec3 grass = mix(mix(uBareMeadowGreen, uBareMeadowOchre, large), mix(uBareHighBrown, uBareHighOchre, large), high);
  vec3 scree = mix(uBareScreeA, uBareScreeB, smoothstep(0.25, 0.75, 0.5 * large + 0.5 * mottle));
  float stony = max(smoothstep(1800.0, 2250.0, h + 700.0 * wobble), smoothstep(30.0, 38.0, slopeDeg + 12.0 * wobble) * smoothstep(1000.0, 1600.0, h));
  return mix(grass, scree, stony) * (0.82 + 0.36 * mottle);
}
`;
