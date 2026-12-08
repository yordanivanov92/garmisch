/**
 * The terrain surface: a MeshStandardMaterial on the quadtree terrain's instanced node grids (cdlodShader.ts places the
 * vertices). Lighting uses the normals of the terrain tiles drawn, blended across a node's morph exactly as its heights
 * are, and mipmapped so that distant slopes read their coarser normals instead of shimmering. Snow and rock are told
 * apart by the slope of the logic grid's normal (10 m), which does not depend on the level of detail, so the split never
 * moves as nodes morph: snow covers everything below the rock onset; steep faces show rock with soft, irregular strata,
 * the edge between them thresholded on noise, crisp close up. Sky openness comes from a whole-map texture on the logic
 * grid. Forest ground is tinted from the forest density map: lightly where trees are drawn (the shaded floor between
 * them), strongly further out where the tint stands in for the trees themselves. On the map's edge the node skirts are
 * the block's walls: a cut through earth and rock, darker towards the floor.
 *
 * The fragment program runs in stages: the terrain's albedo (snow, rock, forest), then the paint (paint.ts: snow paint
 * over infrastructure, each with its own coverage), then three's lighting. Paint is cleared ground: the forest neither
 * shades it nor takes its sheen.
 */
import {
  Color, DataTexture, LinearFilter, LinearMipmapLinearFilter, MeshDepthMaterial, MeshStandardMaterial, RedFormat, RGBAFormat,
  RGFormat, UnsignedByteType, Vector4, type DataArrayTexture, type Vector2, type Vector3, type Texture,
} from 'three';
import type { DensityMap } from '../forest/placement';
import type { Heightfield } from '../geo/heightfield';
import {
  CDLOD_BEGIN_NORMAL_LIT, CDLOD_BEGIN_VERTEX, CDLOD_BEGIN_VERTEX_LIT, CDLOD_FRAGMENT_PARS, CDLOD_NORMAL_PARS, CDLOD_VERTEX_PARS,
} from './cdlodShader';
import { PAINT_FRAGMENT, PAINT_VERTEX, PAINT_VERTEX_PARS } from './paint';

/** What the terrain needs to tint forest ground; the fade and share are driven by the forest view each frame. */
export interface ForestTint {
  density: DensityMap;
  /** Centre x and z of the trees drawn, and the inner and outer radius in metres over which they fade out. */
  fade: { value: Vector4 };
  /** Share of the forest drawn as trees inside the fade: 1 all of it, 0 none. */
  share: { value: number };
}

/**
 * How much of the ground colour the forest floor replaces where trees stand in front of it. Where
 * trees are not drawn, the canopy tint replaces all of it: snow showing through a dark canopy
 * would read teal.
 */
const FOREST_FLOOR_STRENGTH = 0.5;
/** The floor between drawn trees shows as such out to the near distance and as canopy beyond the far one, in metres from the eye. */
const FOREST_FLOOR_NEAR_M = 700;
const FOREST_FLOOR_FAR_M = 3000;
/** How far a half-and-half mix of snow and canopy is turned to grey (see forestMix). */
const FOREST_GREY = 0.85;
/** How much less grey that mix gets among drawn trees. */
const FOREST_GREY_IN_TREES = 0.6;
/** Share of the sunlight full forest cover keeps off the floor between drawn trees, and off the canopy tint seen from afar. */
const FOREST_SHADE = 0.3;
const FOREST_CANOPY_SHADE = 0.15;

/** Least share of the sky light that reaches the deepest gullies. */
const MIN_OPENNESS = 0.55;
/**
 * How far a logic cell must stand above its two neighbours on a line, together, to count as a crest for snow and rock
 * (see classificationSteepness): a knife ridge with 45° flanks stands 20 m above them, the bumps of rough ground a few
 * metres. Lower values catch gentler ribs but spread rock over rough slopes: share of the map over the rock onset,
 * against 19.2 % for the 10 m central difference: 6 m 20.8 %, 10 m 19.6 %, 15 m 18.9 %.
 */
const CREST_RISE_M = 10;
/**
 * The central difference spans this many logic cells each way (20 m): the slope of the ground over 40 m, as the
 * earlier terrain read it from its 20 m grid. Over 20 m, the bumps of rough forested slopes cross the rock onset in
 * patches and show as flat brown puddles among the trees.
 */
const SLOPE_SPAN = 2;
/** The snow paint's slope (snowPaintSlope) is stored as degrees over this, from 0 to 255: about 0.35° a step. */
export const SNOW_SLOPE_FULL_DEG = 90;
/** Share of the openness darkening kept on steep faces (see the material's colour step). */
const STEEP_OPENNESS = 0.35;

/** The block's wall colour at the top and at the floor (linear), shaded by the square root of the height above the floor. */
const WALL_TOP = [0.3, 0.255, 0.22];
const WALL_LOW = [0.09, 0.075, 0.07];

const vec3 = (c: number[]) => `vec3(${c.map((v) => v.toFixed(4)).join(', ')})`;

const PARS = /* glsl */ `
uniform sampler2D uMapNormal;
uniform sampler2D uMapCover;
uniform vec4 uMapRect; // west x, north z, 1 / size x, 1 / size z
uniform vec2 uWallRange; // floor y, top y of the wall shading
uniform vec3 uSnowA;
uniform vec3 uSnowB;
uniform vec3 uRockA;
uniform vec3 uRockB;
uniform sampler2D uForestDensity;
uniform vec4 uForestFade; // centre x, centre z, inner radius, outer radius
uniform float uForestShare;
uniform vec3 uForestFloor;
uniform vec3 uForestCanopy;
// Share of the sunlight kept off the ground here by the forest, set by forestTint.
float terrainForestShade = 0.0;

float terrainHash(vec2 p) {
  vec3 p3 = fract(vec3(p.xyx) * 0.1031);
  p3 += dot(p3, p3.yzx + 33.33);
  return fract((p3.x + p3.y) * p3.z);
}

// Value noise in [0, 1].
float terrainNoise(vec2 p) {
  vec2 i = floor(p);
  vec2 f = fract(p);
  vec2 u = f * f * (3.0 - 2.0 * f);
  return mix(mix(terrainHash(i), terrainHash(i + vec2(1.0, 0.0)), u.x),
             mix(terrainHash(i + vec2(0.0, 1.0)), terrainHash(i + vec2(1.0, 1.0)), u.x), u.y);
}

// Three octaves of value noise in [0, 1].
float terrainFbm(vec2 p) {
  return 0.5 * terrainNoise(p) + 0.3 * terrainNoise(p * 2.03 + 17.1) + 0.2 * terrainNoise(p * 4.01 + 31.7);
}

vec2 terrainMapUv() { return (vTerrainPos.xz - uMapRect.xy) * uMapRect.zw; }

// The logic grid's slope here (mapSlope: uMapNormal at this point), as a unit normal with a non-negative east and a
// zero south component (only its steepness is read): snow and rock are told apart by it, the same at every level of
// detail. The south component is decoded from 128 as it was stored before the green channel held the snow paint's slope.
vec3 terrainSlopeNormal(vec2 mapSlope) {
  return cdlodDecodeNormal(vec2(mapSlope.r, 128.0 / 255.0));
}

// The slope snow paint ends by (snowPaintSlope), in degrees, from the same fetch (mapSlope).
float terrainSnowSlopeDeg(vec2 mapSlope) { return mapSlope.g * ${SNOW_SLOPE_FULL_DEG.toFixed(1)}; }

// The normal the terrain is lit with: the drawn tiles' normals, blended across the morph as the heights are.
vec3 terrainLitNormal() {
  if (vWall > 0.5) return vWallNormal;
  vec3 nd = cdlodDecodeNormal(texture(uNormals, vec3(cdlodNormalUv(vDataSample), vLayers.x)).rg);
  vec3 np = cdlodDecodeNormal(texture(uNormals, vec3(cdlodNormalUv(vParentSample), vLayers.y)).rg);
  return normalize(mix(nd, np, clamp(vMorph, 0.0, 1.0)));
}

// The wall's colour: earth and rock, darker towards the floor.
vec3 terrainWallColour() {
  float t = sqrt(clamp((vTerrainPos.y - uWallRange.x) / (uWallRange.y - uWallRange.x), 0.0, 1.0));
  return mix(${vec3(WALL_LOW)}, ${vec3(WALL_TOP)}, t);
}

// Rock detail noise at this scale (metres per noise cell). On gentle ground it is addressed by map position; on steep
// faces by position in the face's own planes (triplanar, weighted by the drawn normal), so that a wall does not show the
// map's noise stretched down its fall line as streaks.
float terrainRockDetail(vec3 litN, float scale) {
  vec3 w = pow(abs(litN), vec3(4.0));
  w /= w.x + w.y + w.z;
  float d = w.y * terrainFbm(vTerrainPos.xz / scale);
  if (w.x > 0.02) d += w.x * terrainFbm(vTerrainPos.zy / scale + 13.7);
  else d += w.x * 0.5;
  if (w.z > 0.02) d += w.z * terrainFbm(vTerrainPos.xy / scale + 29.1);
  else d += w.z * 0.5;
  return d;
}

vec3 terrainColour(vec3 n, vec3 litN) {
  float slopeDeg = degrees(acos(clamp(n.y, 0.0, 1.0)));
  vec2 xz = vTerrainPos.xz;
  float h = vTerrainPos.y;

  // Rock takes over around 39.5 degrees, up to 6 degrees earlier between 1700 m and 2600 m, +-5
  // degrees of noise. The noise mixes broad patches with a fine part that frays the edges of rock
  // outcrops.
  float wobble = 0.65 * terrainFbm(xz / 450.0) + 0.35 * terrainFbm(xz / 55.0);
  float edge = 39.5 - 6.0 * smoothstep(1700.0, 2600.0, h) + 5.0 * (2.0 * wobble - 1.0);
  // Close up the edge is crisp and ragged: metre-scale noise moves it, and it turns from snow to
  // rock over about a degree of slope. Further out, where a pixel spans metres, the ragged part
  // fades and the edge widens to 7 degrees, so it never flickers.
  float footprint = length(fwidth(xz));
  float ragged = (1.0 - smoothstep(2.0, 10.0, footprint))
    * (9.0 * (terrainFbm(xz / 16.0) - 0.5) + 3.0 * (terrainNoise(xz / 4.5) - 0.5));
  float toRock = slopeDeg + ragged - edge;
  float halfWidth = mix(0.6, 3.5, smoothstep(2.0, 25.0, footprint)) + fwidth(toRock);
  float rock = smoothstep(-halfWidth, halfWidth, toRock);

  vec3 snow = mix(uSnowA, uSnowB, smoothstep(0.3, 0.7, terrainFbm(xz / 2600.0)));

  // Strata: beds that dip gently in a slowly turning direction and wander with noise; each bed
  // has its own shade, thickness varies, and the banding fades in and out across the face.
  vec2 dip = 0.12 * vec2(terrainNoise(xz / 5000.0) - 0.5, terrainNoise(xz / 5000.0 + 7.3) - 0.5);
  float bed = h + dot(xz, dip) + 90.0 * (terrainFbm(xz / 1100.0) - 0.5) + 14.0 * (terrainNoise(xz / 90.0) - 0.5);
  float beds = 0.7 * terrainNoise(vec2(bed / 60.0, 3.1)) + 0.3 * terrainNoise(vec2(bed / 23.0, 8.7));
  float banding = smoothstep(0.3, 0.8, terrainFbm(xz / 700.0 + 41.0));
  float shade = mix(terrainRockDetail(litN, 160.0), beds, 0.2 + 0.6 * banding);
  vec3 rockColour = mix(uRockA, uRockB, smoothstep(0.15, 0.85, shade));

  return mix(snow, rockColour, rock);
}

// Forest cover of the ground here, in [0, 1]: the density map, kept off cliffs (its 52 m cells
// would otherwise spill onto steep pixels), firmed up so forest edges read as edges, and frayed
// a little so they do not run as smooth curves.
float forestCover(vec3 n) {
  float slopeDeg = degrees(acos(clamp(n.y, 0.0, 1.0)));
  float density = texture2D(uForestDensity, terrainMapUv()).r;
  density += 0.12 * (terrainNoise(vTerrainPos.xz / 35.0) - 0.5);
  // A crisp edge: over a narrow band of density, or a pixel where the density map is minified.
  float edge = max(0.06, fwidth(density));
  return smoothstep(0.26 - edge, 0.26 + edge, density) * (1.0 - smoothstep(36.0, 40.0, slopeDeg));
}

// The forest canopy seen from afar: dark green crowns, mottled lighter and darker so large woods
// are not flat paint. The mottling evens out where a pixel spans tens of metres.
vec3 forestCanopy() {
  float mottle = terrainFbm(vTerrainPos.xz / 60.0);
  mottle = mix(mottle, 0.5, smoothstep(10.0, 30.0, length(fwidth(vTerrainPos.xz))));
  return uForestCanopy * (0.75 + 0.5 * mottle);
}

// Mixes snow towards the dark canopy through grey: a straight mix of cool snow and dark green
// reads teal (tone mapping crushes the mix's red), and a green-tinted snow reads as a sage wash.
vec3 forestMix(vec3 snowy, vec3 canopy, float t, float grey) {
  vec3 c = mix(snowy, canopy, t);
  float luma = dot(c, vec3(0.2126, 0.7152, 0.0722));
  return mix(c, vec3(luma), grey * 4.0 * t * (1.0 - t));
}

// Ground colour with forest cover on it. Inside the fade the trees are drawn and the ground shows
// their floor: shaded snow close up, turning to canopy further out where the trees shrink on
// screen and stop covering it. Outside the fade, the canopy alone. The two blend over the same
// ring the trees shrink away in.
vec3 forestTint(vec3 ground, float cover) {
  float far = smoothstep(uForestFade.z, uForestFade.w, distance(vTerrainPos.xz, uForestFade.xy));
  float trees = (1.0 - far) * uForestShare;
  float close = 1.0 - smoothstep(${FOREST_FLOOR_NEAR_M.toFixed(1)}, ${FOREST_FLOOR_FAR_M.toFixed(1)}, distance(vTerrainPos, cameraPosition));
  // Shares of the ground colour: the floor between drawn trees close up, the canopy elsewhere.
  float floorShare = cover * trees * close * ${FOREST_FLOOR_STRENGTH.toFixed(3)};
  float canopyShare = cover * (1.0 - trees * close);
  // The floor: shaded snow, a little uneven (needles, hollows, tree shadows) so it is not flat paint.
  float floorMottle = terrainFbm(vTerrainPos.xz / 23.0);
  floorMottle = mix(floorMottle, 0.5, smoothstep(4.0, 12.0, length(fwidth(vTerrainPos.xz))));
  vec3 floorColour = uForestFloor * (0.86 + 0.28 * floorMottle);
  vec3 floorGround = mix(ground, floorColour, floorShare / max(1.0 - canopyShare, 1e-3));
  // The floor between drawn trees lies in their shade; the canopy seen from afar takes the sun,
  // so the hills under the forest keep their relief.
  terrainForestShade = cover * mix(${FOREST_CANOPY_SHADE.toFixed(3)}, ${FOREST_SHADE.toFixed(3)}, trees);
  // Through grey, fully where the tint stands in for the trees. Between drawn trees the canopy
  // share still grows with distance, and a straight mix of snow and canopy there reads slate-teal
  // at 1.5 to 3 km, so some grey stays; not all, or the floor close up turns grey too.
  return forestMix(floorGround, forestCanopy(), canopyShare, ${FOREST_GREY.toFixed(3)} * (1.0 - ${FOREST_GREY_IN_TREES.toFixed(3)} * trees));
}
`;

/** Mean height over the (2r+1) x (2r+1) samples around each sample, edges clamped, from a summed-area table. */
function localMean(hf: Heightfield, r: number): Float32Array {
  const { W, H } = hf.meta;
  const sat = new Float64Array((W + 1) * (H + 1));
  for (let j = 0; j < H; j++) {
    let row = 0;
    for (let i = 0; i < W; i++) {
      row += hf.cell(i, j);
      sat[(j + 1) * (W + 1) + i + 1] = sat[j * (W + 1) + i + 1] + row;
    }
  }
  const out = new Float32Array(W * H);
  for (let j = 0; j < H; j++) {
    const j0 = Math.max(j - r, 0);
    const j1 = Math.min(j + r + 1, H);
    for (let i = 0; i < W; i++) {
      const i0 = Math.max(i - r, 0);
      const i1 = Math.min(i + r + 1, W);
      const sum = sat[j1 * (W + 1) + i1] - sat[j0 * (W + 1) + i1] - sat[j1 * (W + 1) + i0] + sat[j0 * (W + 1) + i0];
      out[j * W + i] = sum / ((i1 - i0) * (j1 - j0));
    }
  }
  return out;
}

/**
 * The steepness snow and rock are told apart by, per logic cell, as the tangent of the slope: the central difference
 * over SLOPE_SPAN cells each way, except at a crest. A crest is a cell higher than both its neighbours along x, z or
 * either diagonal, by more than CREST_RISE_M together (not a bump on rough ground). Across a crest the central
 * difference reads the ground as flat, or only as steep as the crest falls along its length, and a knife ridge or a
 * rib down a face would show a line of snow along its top. So the crest, and the cells whose differences reach across
 * it, take the steepest slope within SLOPE_SPAN cells: their own flanks. Gully floors keep the central difference
 * (snow lies in gullies), and elsewhere the value is the central difference, unbiased.
 */
export function classificationSteepness(hf: Heightfield): Float32Array {
  const { W, H, mPerPx } = hf.meta;
  const central = new Float32Array(W * H);
  for (let j = 0; j < H; j++) {
    const jn = Math.max(j - SLOPE_SPAN, 0);
    const js = Math.min(j + SLOPE_SPAN, H - 1);
    for (let i = 0; i < W; i++) {
      const iw = Math.max(i - SLOPE_SPAN, 0);
      const ie = Math.min(i + SLOPE_SPAN, W - 1);
      const dx = (hf.cell(ie, j) - hf.cell(iw, j)) / ((ie - iw) * mPerPx);
      const dz = (hf.cell(i, js) - hf.cell(i, jn)) / ((js - jn) * mPerPx);
      central[j * W + i] = Math.hypot(dx, dz);
    }
  }
  const crest = new Uint8Array(W * H);
  for (let j = 1; j < H - 1; j++) {
    for (let i = 1; i < W - 1; i++) {
      const h = hf.cell(i, j);
      const over = (p: number, q: number) => h > p && h > q && 2 * h - p - q > CREST_RISE_M;
      if (over(hf.cell(i - 1, j), hf.cell(i + 1, j)) || over(hf.cell(i, j - 1), hf.cell(i, j + 1))
        || over(hf.cell(i - 1, j - 1), hf.cell(i + 1, j + 1)) || over(hf.cell(i + 1, j - 1), hf.cell(i - 1, j + 1))) {
        // The crest and the cells whose differences reach across it.
        for (let jj = Math.max(j - SLOPE_SPAN + 1, 0); jj <= Math.min(j + SLOPE_SPAN - 1, H - 1); jj++) {
          for (let ii = Math.max(i - SLOPE_SPAN + 1, 0); ii <= Math.min(i + SLOPE_SPAN - 1, W - 1); ii++) crest[jj * W + ii] = 1;
        }
      }
    }
  }
  const out = new Float32Array(central);
  for (let j = 0; j < H; j++) {
    for (let i = 0; i < W; i++) {
      if (!crest[j * W + i]) continue;
      let m = central[j * W + i];
      for (let jj = Math.max(j - SLOPE_SPAN, 0); jj <= Math.min(j + SLOPE_SPAN, H - 1); jj++) {
        for (let ii = Math.max(i - SLOPE_SPAN, 0); ii <= Math.min(i + SLOPE_SPAN, W - 1); ii++) m = Math.max(m, central[jj * W + ii]);
      }
      out[j * W + i] = m;
    }
  }
  return out;
}

/**
 * The slope snow paint ends by (paint.ts), per logic cell, in degrees: the steepest classificationSteepness within one
 * cell (the 3 x 3 cells round it, 10 m to each side), then smoothed with a 3 x 3 binomial blur. The grid's cells blur
 * a cliff's lip, so a piste mapped over the lip must end by the steepest slope near it, not the slope here; taken as
 * the least of a few shifted samples, the line it ends on met at the grid's corners and showed a stair. Smoothed, the
 * line runs as the lip does. The blur reaches no further than the steepest was taken from, so the value is never less
 * than the slope here, nor more than the steepest within two cells.
 */
export function snowPaintSlope(steep: Float32Array, W: number, H: number): Float32Array {
  const deg = (k: number) => (Math.atan(steep[k]) * 180) / Math.PI;
  // Separable: the steepest along x, then along z; then the blur [1 2 1] / 4 along x, then along z. Edges clamped.
  const pass = (src: Float32Array, dx: number, dz: number, f: (a: number, b: number, c: number) => number) => {
    const out = new Float32Array(W * H);
    for (let j = 0; j < H; j++) {
      for (let i = 0; i < W; i++) {
        const at = (o: number) => src[Math.min(Math.max(j + o * dz, 0), H - 1) * W + Math.min(Math.max(i + o * dx, 0), W - 1)];
        out[j * W + i] = f(at(-1), at(0), at(1));
      }
    }
    return out;
  };
  const here = new Float32Array(W * H);
  for (let k = 0; k < W * H; k++) here[k] = deg(k);
  const most = (a: number, b: number, c: number) => Math.max(a, b, c);
  const blur = (a: number, b: number, c: number) => 0.25 * a + 0.5 * b + 0.25 * c;
  return pass(pass(pass(pass(here, 1, 0, most), 0, 1, most), 1, 0, blur), 0, 1, blur);
}

/**
 * Whole-map textures on the logic grid, one texel per cell. normal: red is the steepness of the ground as the east
 * component of a unit normal, mapped from [-1, 1] to [0, 255] (classificationSteepness; unsigned, so filtering never
 * cancels it); the shader rebuilds the up component with the south one 0. Green is the slope snow paint ends by
 * (snowPaintSlope), as degrees over SNOW_SLOPE_FULL_DEG: the paint reads it with the same fetch.
 * cover: red is how
 * open the ground is to the sky, 255 for ridges and plains, darker in gullies and narrow valleys (how far the cell lies
 * below the mean of its surroundings ~100 m and ~400 m out; it darkens only the sky light); green and blue are left for
 * land cover.
 */
export function buildMapTextures(hf: Heightfield): { normal: DataTexture; cover: DataTexture } {
  const { W, H } = hf.meta;
  const near = localMean(hf, 8);
  const wide = localMean(hf, 32);
  const steep = classificationSteepness(hf);
  const snowSlope = snowPaintSlope(steep, W, H);
  const normal = new Uint8Array(W * H * 2);
  const cover = new Uint8Array(W * H * 4);
  for (let j = 0; j < H; j++) {
    for (let i = 0; i < W; i++) {
      const h = hf.cell(i, j);
      const k = j * W + i;
      const len = Math.hypot(steep[k], 1);
      const open = 1 - 0.008 * Math.max(near[k] - h, 0) - 0.0015 * Math.max(wide[k] - h, 0);
      normal[k * 2] = Math.round((-steep[k] / len * 0.5 + 0.5) * 255);
      normal[k * 2 + 1] = Math.round((Math.min(snowSlope[k], SNOW_SLOPE_FULL_DEG) / SNOW_SLOPE_FULL_DEG) * 255);
      cover[k * 4] = Math.round(Math.min(Math.max(open, MIN_OPENNESS), 1) * 255);
      cover[k * 4 + 3] = 255;
    }
  }
  const make = (data: Uint8Array, format: typeof RGFormat | typeof RGBAFormat) => {
    const tex = new DataTexture(data, W, H, format, UnsignedByteType);
    tex.unpackAlignment = 1;
    tex.magFilter = LinearFilter;
    tex.minFilter = LinearMipmapLinearFilter;
    tex.generateMipmaps = true;
    tex.anisotropy = 4;
    tex.needsUpdate = true;
    return tex;
  };
  return { normal: make(normal, RGFormat), cover: make(cover, RGBAFormat) };
}

/**
 * Forest density as a texture over the map, one texel per density cell, sampled with the same
 * map rectangle as the surface texture. Without a forest, a single empty texel.
 */
function buildDensityTexture(density: DensityMap | null): DataTexture {
  const tex = density
    ? new DataTexture(density.data, density.width, density.height, RedFormat, UnsignedByteType)
    : new DataTexture(new Uint8Array(1), 1, 1, RedFormat, UnsignedByteType);
  tex.unpackAlignment = 1;
  tex.magFilter = LinearFilter;
  tex.minFilter = LinearMipmapLinearFilter;
  tex.generateMipmaps = true;
  tex.anisotropy = 4;
  tex.needsUpdate = true;
  return tex;
}

/** The uniforms the terrain's vertex program reads (see cdlodShader.ts), owned and updated by the terrain renderer. */
export interface CdlodUniforms {
  uHeights: { value: DataArrayTexture };
  uNormals: { value: DataArrayTexture };
  uEye: { value: { x: number; y: number; z: number } };
  uEyeLift: { value: number };
  uNow: { value: number };
  uGrid: { value: number };
  uFloorY: { value: number };
}

/** The paint stage's uniforms (paint.ts), owned and updated by the terrain renderer. */
export interface PaintUniforms {
  /** The mask tiles' texture array. */
  uMasks: { value: DataArrayTexture };
  /** The paint-info table (paint.ts paintInfo). */
  uPaintInfo: { value: Texture };
  /** 1: fine detail drawn; 0 (quality low): not. */
  uPaintDetail: { value: number };
  /** How far the paint has gone over to its night tones (paint.ts paintNightShare). */
  uPaintNight: { value: number };
  /** The eye distances (m) over which streets fade out, ending before the buildings do (paint.ts streetReach). */
  uStreetReach: { value: Vector2 };
  /** The freeride centrelines the dashes are measured along (paint.ts freerideDashLines), and how many segments. */
  uFreeride: { value: Texture };
  uFreerideCount: { value: number };
  /**
   * The ring round a picked hut or station: its centre on the ground x, y, z and radius, m; half its width and its rim's
   * width, device pixels (half width 0: none), and the metres a device pixel spans per metre from the eye.
   */
  uPickRing: { value: Vector4 };
  uPickRingPx: { value: Vector3 };
}

/**
 * Creates the terrain material for this heightfield, with forest ground tinted when a forest is given. cdlod: the vertex
 * program's uniforms; map: the whole-map textures (buildMapTextures), released with the material; paint: the paint
 * stage's uniforms (a node without masks draws no paint).
 */
export function createTerrainMaterial(hf: Heightfield, cdlod: CdlodUniforms, map: { normal: Texture; cover: Texture },
  forest: ForestTint | null, paint: PaintUniforms): MeshStandardMaterial {
  const material = new MeshStandardMaterial({ color: 0xffffff, roughness: 0.92, metalness: 0, dithering: true });
  const density = buildDensityTexture(forest?.density ?? null);
  const { sizeX, sizeZ } = hf.proj;
  const uniforms = {
    ...cdlod,
    ...paint,
    uMapNormal: { value: map.normal },
    uMapCover: { value: map.cover },
    uMapRect: { value: new Vector4(-sizeX / 2, -sizeZ / 2, 1 / sizeX, 1 / sizeZ) },
    uWallRange: { value: [cdlod.uFloorY.value, hf.meta.maxElev] },
    uSnowA: { value: new Color('#f6faff') },
    uSnowB: { value: new Color('#e2eefc') },
    uRockA: { value: new Color('#767074') },
    uRockB: { value: new Color('#968a80') },
    uForestDensity: { value: density },
    uForestFade: forest?.fade ?? { value: new Vector4(0, 0, 0, 0) },
    uForestShare: forest?.share ?? { value: 0 },
    uForestFloor: { value: new Color('#dce6f2') },
    uForestCanopy: { value: new Color('#1c4d26') },
  };
  material.defines = { CDLOD_NORMALS: '' };
  material.onBeforeCompile = (shader) => {
    Object.assign(shader.uniforms, uniforms);
    shader.vertexShader = shader.vertexShader
      .replace('#include <common>', `#include <common>\n${CDLOD_NORMAL_PARS}\n${CDLOD_VERTEX_PARS}\n${PAINT_VERTEX_PARS}`)
      .replace('#include <beginnormal_vertex>', CDLOD_BEGIN_NORMAL_LIT)
      .replace('#include <begin_vertex>', `${CDLOD_BEGIN_VERTEX_LIT}\n${PAINT_VERTEX}`);
    shader.fragmentShader = shader.fragmentShader
      .replace('#include <common>', `#include <common>\n${CDLOD_NORMAL_PARS}\n${CDLOD_FRAGMENT_PARS}\n${PARS}\n${PAINT_FRAGMENT}`)
      .replace('#include <color_fragment>', `#include <color_fragment>
vec3 terrainN = terrainLitNormal();
float terrainCover = 0.0;
float terrainOpen = 1.0;
if (vWall > 0.5) {
  diffuseColor.rgb *= terrainWallColour();
} else {
  vec2 mapSlope = texture2D(uMapNormal, terrainMapUv()).rg;
  vec3 slopeN = terrainSlopeNormal(mapSlope);
  terrainCover = forestCover(slopeN);
  // Openness comes from the 10 m logic grid; on a steep face one of its cells spans tens of metres of height, and its
  // gully darkening would run down the face as smears. There the drawn normals carry the relief: keep a third of it.
  float steep = smoothstep(35.0, 60.0, degrees(acos(clamp(terrainN.y, 0.0, 1.0))));
  terrainOpen = mix(1.0, texture2D(uMapCover, terrainMapUv()).r, 1.0 - ${(1 - STEEP_OPENNESS).toFixed(3)} * steep);
  // Stages: the terrain's albedo, then the paint on it; the lighting follows.
  vec3 terrainAlbedo = forestTint(terrainColour(slopeN, terrainN), terrainCover);
  terrainAlbedo = terrainPaint(terrainAlbedo, slopeN, terrainSnowSlopeDeg(mapSlope));
  float paintCover = max(paintSnowCover, paintInfraCover);
  terrainForestShade *= 1.0 - paintCover;
  terrainCover *= 1.0 - paintCover;
  diffuseColor.rgb *= terrainAlbedo;
}`)
      // What was tapped, over the finished picture and under the haze (paint.ts paintPickOverlay).
      .replace('#include <colorspace_fragment>', '#include <colorspace_fragment>\ngl_FragColor.rgb = paintPickOverlay(gl_FragColor.rgb, terrainN);')
      .replace('#include <normal_fragment_maps>', '#include <normal_fragment_maps>\nnormal = normalize((viewMatrix * vec4(terrainN, 0.0)).xyz);')
      // Forest shades its floor from the sun (see forestTint). A canopy has no sheen: the sun's glancing reflection would turn its dark green khaki.
      .replace('#include <aomap_fragment>', `#include <aomap_fragment>\nreflectedLight.indirectDiffuse *= terrainOpen;\nreflectedLight.directDiffuse *= 1.0 - terrainForestShade;\nreflectedLight.directSpecular *= 1.0 - terrainCover;`);
  };
  material.customProgramCacheKey = () => 'garmisch-terrain-cdlod';
  material.addEventListener('dispose', () => density.dispose());
  return material;
}

/** Depth material for the terrain's shadow caster: the same vertex program on the caster's coarser grid. */
export function createTerrainDepthMaterial(cdlod: CdlodUniforms): MeshDepthMaterial {
  const material = new MeshDepthMaterial();
  material.onBeforeCompile = (shader) => {
    Object.assign(shader.uniforms, cdlod);
    shader.vertexShader = shader.vertexShader
      .replace('#include <common>', `#include <common>\n${CDLOD_VERTEX_PARS}`)
      .replace('#include <begin_vertex>', CDLOD_BEGIN_VERTEX);
  };
  material.customProgramCacheKey = () => 'garmisch-terrain-cdlod-depth';
  return material;
}
