/**
 * The terrain surface: a MeshStandardMaterial whose base colour and shading normal are computed
 * per pixel in world space. Normals and sky openness come from a texture of the full-resolution
 * heightfield, so lighting and the snow-rock split keep their detail on coarse levels of detail.
 * Snow covers everything below the rock onset; steep faces show rock with soft, irregular strata.
 * Forest ground is tinted from the forest density map: lightly where trees are drawn (the shaded
 * floor between them), strongly further out where the tint stands in for the trees themselves.
 */
import {
  Color, DataTexture, LinearFilter, LinearMipmapLinearFilter, MeshDepthMaterial, MeshStandardMaterial, RedFormat, RGBAFormat,
  UnsignedByteType, Vector4,
} from 'three';
import type { DensityMap } from '../forest/placement';
import type { Heightfield } from '../geo/heightfield';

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

const PARS = /* glsl */ `
uniform sampler2D uSurface;
uniform vec4 uMapRect; // west x, north z, 1 / size x, 1 / size z
uniform vec3 uSnowA;
uniform vec3 uSnowB;
uniform vec3 uRockA;
uniform vec3 uRockB;
uniform sampler2D uForestDensity;
uniform vec4 uForestFade; // centre x, centre z, inner radius, outer radius
uniform float uForestShare;
uniform vec3 uForestFloor;
uniform vec3 uForestCanopy;
varying vec3 vTerrainPos;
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

// The full-resolution surface at the current pixel: world-space unit normal, and openness to the sky.
vec4 terrainSurface() {
  vec4 s = texture2D(uSurface, (vTerrainPos.xz - uMapRect.xy) * uMapRect.zw);
  vec2 nxz = s.rg * 2.0 - 1.0;
  return vec4(normalize(vec3(nxz.x, sqrt(max(1.0 - dot(nxz, nxz), 0.0)), nxz.y)), s.b);
}

vec3 terrainColour(vec3 n) {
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
  float shade = mix(terrainFbm(xz / 160.0), beds, 0.2 + 0.6 * banding);
  vec3 rockColour = mix(uRockA, uRockB, smoothstep(0.15, 0.85, shade));

  return mix(snow, rockColour, rock);
}

// Forest cover of the ground here, in [0, 1]: the density map, kept off cliffs (its 52 m cells
// would otherwise spill onto steep pixels), firmed up so forest edges read as edges, and frayed
// a little so they do not run as smooth curves.
float forestCover(vec3 n) {
  float slopeDeg = degrees(acos(clamp(n.y, 0.0, 1.0)));
  float density = texture2D(uForestDensity, (vTerrainPos.xz - uMapRect.xy) * uMapRect.zw).r;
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
 * Surface texture of the full-resolution heightfield, one texel per sample. Red and green: east
 * and south components of the unit normal, mapped from [-1, 1] to [0, 255]; the up component is
 * rebuilt in the shader. Blue: how open the ground is to the sky, 255 for ridges and plains,
 * darker in gullies and narrow valleys (how far the sample lies below the mean of its
 * surroundings ~100 m and ~400 m out). It darkens only the sky light.
 */
function buildSurfaceTexture(hf: Heightfield): DataTexture {
  const { W, H, mPerPx } = hf.meta;
  const near = localMean(hf, 8);
  const wide = localMean(hf, 32);
  const data = new Uint8Array(W * H * 4);
  for (let j = 0; j < H; j++) {
    const jn = Math.max(j - 1, 0);
    const js = Math.min(j + 1, H - 1);
    for (let i = 0; i < W; i++) {
      const iw = Math.max(i - 1, 0);
      const ie = Math.min(i + 1, W - 1);
      const h = hf.cell(i, j);
      const dhdx = (hf.cell(ie, j) - hf.cell(iw, j)) / ((ie - iw) * mPerPx);
      const dhdz = (hf.cell(i, js) - hf.cell(i, jn)) / ((js - jn) * mPerPx);
      const len = Math.hypot(dhdx, 1, dhdz);
      const k = j * W + i;
      const open = 1 - 0.008 * Math.max(near[k] - h, 0) - 0.0015 * Math.max(wide[k] - h, 0);
      data[k * 4] = Math.round((-dhdx / len * 0.5 + 0.5) * 255);
      data[k * 4 + 1] = Math.round((-dhdz / len * 0.5 + 0.5) * 255);
      data[k * 4 + 2] = Math.round(Math.min(Math.max(open, MIN_OPENNESS), 1) * 255);
      data[k * 4 + 3] = 255;
    }
  }
  const tex = new DataTexture(data, W, H, RGBAFormat, UnsignedByteType);
  tex.magFilter = LinearFilter;
  tex.minFilter = LinearMipmapLinearFilter;
  tex.generateMipmaps = true;
  tex.anisotropy = 4;
  tex.needsUpdate = true;
  return tex;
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

/**
 * Creates the terrain material for this heightfield, with forest ground tinted when a forest is
 * given. Geometry is read as world space through modelMatrix and needs a float attribute `skirt`:
 * metres below the surface, 0 on the surface.
 */
export function createTerrainMaterial(hf: Heightfield, forest: ForestTint | null = null): MeshStandardMaterial {
  const material = new MeshStandardMaterial({ color: 0xffffff, roughness: 0.92, metalness: 0, dithering: true });
  const surface = buildSurfaceTexture(hf);
  const density = buildDensityTexture(forest?.density ?? null);
  const { sizeX, sizeZ } = hf.proj;
  const uniforms = {
    uSurface: { value: surface },
    uMapRect: { value: new Vector4(-sizeX / 2, -sizeZ / 2, 1 / sizeX, 1 / sizeZ) },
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
  material.onBeforeCompile = (shader) => {
    Object.assign(shader.uniforms, uniforms);
    // Skirts (see TerrainView) are coloured, lit and shadowed as the surface edge above them, so
    // where one shows at a seam it matches the ground around it.
    shader.vertexShader = shader.vertexShader
      .replace('#include <common>', '#include <common>\nattribute float skirt;\nvarying vec3 vTerrainPos;')
      .replace('#include <begin_vertex>', '#include <begin_vertex>\nvTerrainPos = (modelMatrix * vec4(transformed, 1.0)).xyz;\nvTerrainPos.y += skirt;')
      .replace('#include <worldpos_vertex>', '#include <worldpos_vertex>\n#ifdef USE_SHADOWMAP\nworldPosition.y += skirt;\n#endif');
    shader.fragmentShader = shader.fragmentShader
      .replace('#include <common>', `#include <common>\n${PARS}`)
      .replace('#include <color_fragment>', '#include <color_fragment>\nvec4 terrainS = terrainSurface();\nvec3 terrainN = terrainS.xyz;\nfloat terrainCover = forestCover(terrainN);\ndiffuseColor.rgb *= forestTint(terrainColour(terrainN), terrainCover);')
      .replace('#include <normal_fragment_maps>', '#include <normal_fragment_maps>\nnormal = normalize((viewMatrix * vec4(terrainN, 0.0)).xyz);')
      // Forest shades its floor from the sun (see forestTint). A canopy has no sheen: the sun's glancing reflection would turn its dark green khaki.
      .replace('#include <aomap_fragment>', `#include <aomap_fragment>\nreflectedLight.indirectDiffuse *= terrainS.w;\nreflectedLight.directDiffuse *= 1.0 - terrainForestShade;\nreflectedLight.directSpecular *= 1.0 - terrainCover;`);
  };
  material.customProgramCacheKey = () => 'garmisch-terrain';
  material.addEventListener('dispose', () => { surface.dispose(); density.dispose(); });
  return material;
}

/**
 * Depth material for the terrain's shadow pass: skirts are folded up onto the surface edge they
 * hang from, so where neighbouring tiles differ in detail a skirt never shadows the ground beside it.
 */
export function createTerrainDepthMaterial(): MeshDepthMaterial {
  const material = new MeshDepthMaterial();
  material.onBeforeCompile = (shader) => {
    shader.vertexShader = shader.vertexShader
      .replace('#include <common>', '#include <common>\nattribute float skirt;')
      .replace('#include <begin_vertex>', '#include <begin_vertex>\ntransformed.y += skirt;');
  };
  material.customProgramCacheKey = () => 'garmisch-terrain-depth';
  return material;
}
