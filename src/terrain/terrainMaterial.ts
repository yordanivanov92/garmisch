/**
 * The terrain surface: a MeshStandardMaterial on the quadtree terrain's instanced node grids (cdlodShader.ts places the
 * vertices). Lighting uses the normals of the terrain tiles drawn, blended across a node's morph exactly as its heights
 * are, and mipmapped so that distant slopes read their coarser normals instead of shimmering. Snow and rock are told
 * apart by the slope of the logic grid's normal (10 m), which does not depend on the level of detail, so the split never
 * moves as nodes morph: snow covers everything below the rock onset; steep faces show rock with soft, irregular strata,
 * the edge between them thresholded on noise, crisp close up. Sky openness comes from a whole-map texture on the logic
 * grid. Land cover (landcover.zl's forest share, in the whole-map texture's green) says where forest is, cut away on
 * faces steeper than about 55°; where trees are drawn, their own cover (ForestTint.cover, trees per 20 m square)
 * counts too, cut only above about 64°, so the ground under every drawn tree is forest floor; and there land cover counts
 * only as far as the trees' own cover bears it out, so ground cleared of trees (a lift's lane, a station) is not. On the
 * map's edge the node skirts are the block's walls: a cut through earth and rock, darker towards the floor.
 *
 * The fragment program runs in stages: terrainSnow (groundSnow.ts: how much of the ground is white by the snow frames) ->
 * terrainColour (the terrain's albedo: snow, rock) -> forestFloor (under forest
 * cover the ground is a snowy forest floor, rock or not, in the forest's shade) -> forestStandIn (the floor veiled
 * towards the crowns' mean colour where the canopy hides it; where the drawn trees do not stand for all of the forest,
 * the share the forest view works out per tree, crowns stand in for the rest, so the two add up to the same forest at
 * every moment) -> townStandIn (beyond the buildings' range, built-up land in a subdued roof-and-street tone) ->
 * terrainPaint (paint.ts: snow paint over infrastructure, each with its own coverage), then three's
 * lighting. Paint is cleared ground: the forest neither shades it nor takes its sheen.
 */
import {
  Color, DataTexture, LinearFilter, LinearMipmapLinearFilter, MeshDepthMaterial, MeshStandardMaterial, RGBAFormat,
  RGFormat, UnsignedByteType, Vector3, Vector4, type DataArrayTexture, type Vector2, type Texture,
} from 'three';
import { FOREST_GLSL, type ForestTint } from '../forest/forestView';
import type { Heightfield } from '../geo/heightfield';
import {
  CDLOD_BEGIN_NORMAL_LIT, CDLOD_BEGIN_VERTEX, CDLOD_BEGIN_VERTEX_LIT, CDLOD_FRAGMENT_PARS, CDLOD_NORMAL_PARS, CDLOD_VERTEX_PARS,
} from './cdlodShader';
import { PAINT_FRAGMENT, PAINT_VERTEX, PAINT_VERTEX_PARS } from './paint';
import { addSky, skyMaterial } from '../live/skyGlsl';
import { snowGlsl, SNOW_UNIFORMS } from '../snow/snowGlsl';
import { BARE_COLOURS, GROUND_SNOW_GLSL } from './groundSnow';

export type { ForestTint };

/**
 * The crowns that stand in for the trees not drawn: one to a cell of FOREST_CROWN_CELL_M (about the real forest's
 * spacing), jittered, FOREST_CROWN_RADIUS of a cell across from its centre (± a fifth), each kept where the land
 * cover's forest share and the share of the trees not drawn pass its own hashes. Seen from overhead they hide
 * FOREST_CROWN_COVER of the ground; seen lower, more (their sides hide the gaps behind them). Their flank towards the sun
 * is lit and the far one shaded, and snow lies on their tops, FOREST_CROWN_SNOW of what shows. Where a pixel spans
 * several crowns the tint is their mean.
 */
const FOREST_CROWN_CELL_M = 7;
const FOREST_CROWN_RADIUS = 0.42;
const FOREST_CROWN_COVER = 0.5;
const FOREST_CROWN_SNOW = 0.18;
/** How far a half-and-half mix of snow and canopy is turned to grey (see forestMix). */
const FOREST_GREY = 0.4;
/** Share of the sunlight the forest keeps off its floor: between drawn trees, and where the crowns stand in. */
const FOREST_SHADE = 0.3;
const FOREST_CANOPY_SHADE = 0.15;
/**
 * The crown pattern shows while a pixel spans less than the first share of a cell, and gives way to its mean by the
 * second (a crown is then about 6 and 2 pixels across): smaller, it would only sparkle.
 */
const FOREST_DETAIL_CELLS = [0.15, 0.5];
/**
 * The crown pattern belongs to the forest whose trees are not drawn: as the trees thin out with distance (their share
 * falls from 1 at FULL_SHARE_DISTANCE of the reach to none at the reach, now and FADE_S ago), the pattern takes their
 * place, all of it beyond the reach; and under the chunks within it that are not taken up (left to the tint, or not
 * loaded: forestTakenUp). Where the trees stand whole (near ones, arriving ones) the stand-in draws the crowns' mean only.
 */
/**
 * How far the crowns' mean veils the floor between drawn trees (times the share they would hide from this angle), once
 * a pixel spans between the two footprints (m): the cards leave more of it open than the real crowns do from afar.
 */
const FOREST_FLOOR_VEIL = 0.8;
const FOREST_VEIL_SPREAD_M = [0.3, 1.5];
/** The gaps between the crowns that stand in lie partly in their shadow: what of the light reaches them. */
const FOREST_GAP_LIGHT = 1.0;

/**
 * For tests (setForestProbe): while on, every terrain pixel where the stand-in draws its crown pattern where the trees
 * stand whole (closer to the eye than FULL_SHARE_DISTANCE of the reach now) is drawn magenta, (255, 0, 255), where its
 * chunk's trees are drawn (its arrival above 0), and cyan, (0, 255, 255), elsewhere. Off, the terrain's program carries none of it.
 */
let forestProbeOn = false;
const terrainMaterials = new Set<MeshStandardMaterial>();
export function setForestProbe(on: boolean): void {
  if (on === forestProbeOn) return;
  forestProbeOn = on;
  for (const m of terrainMaterials) {
    if (on) m.defines = { ...m.defines, FOREST_PROBE: '' };
    else delete m.defines!.FOREST_PROBE;
    m.needsUpdate = true;
  }
}

/** Land-cover forest share at which ground counts as forest (the cover's edge). */
const FOREST_COVER_EDGE = 0.35;
/** The forest floor stays forest on ground up to the first slope (degrees), and gives way to rock by the second. */
const FOREST_STEEP_DEG = [52, 58];
/**
 * The trees' own cover counts in full where the drawn trees stand for at least 1 / TREE_COVER_GAIN of the forest
 * (forestTreeShare), so the floor stays under the last trees of the thinning ring, and is gone where none is drawn.
 */
const TREE_COVER_GAIN = 4;
/** Where the trees stand (ForestTint.cover), the floor stays forest up to the first slope, and is rock by the second. */
const TREE_STEEP_DEG = [60, 68];
/**
 * Where trees are drawn, land cover counts as forest only up to this many times the trees' own cover there: a square
 * holding a single tree keeps land cover's edge, one the bake cleared of trees has no floor.
 */
const TREE_COVER_BEARS = 3;

/**
 * With the snow model (groundSnow.ts) the rock among the trees frays into them. The land cover has no forest on the steep
 * steps of a wooded slope, and drawn cell by cell each would be an even brown oval with a rim round it. From
 * FOREST_FRAY_DEG of slope on, the forest's edge is moved by up to about FOREST_FRAY_M of noise, and brush grows on the rock
 * in patches, the more the more wooded the ground is round it (the land cover over 2^FOREST_ROUND_LOD cells: a cliff
 * above the trees stays bare); and where it gives way to cliffs, it does so on a line up to FOREST_RAGGED_DEG off.
 */
/** How white the forest's floor is under thin snow, of the open ground's; as white from 40 mm of water content. */
const FOREST_THIN_SNOW = 0.45;
const FOREST_FRAY_DEG = [33, 39];
const FOREST_FRAY_M = 15;
const FOREST_ROUND_LOD = 4.3;
const FOREST_RAGGED_DEG = 14;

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

/**
 * The far town (townStandIn): beyond the buildings' range a town is not plain snow with roads. The land cover's
 * built-up share gives it three times over (townShares). Its mean over about 170 m (TOWN_AREA_CELLS, a box blur
 * twice) says whether a place is a town at all (TOWN_GATE): Garmisch-Partenkirchen, Farchant, Grainau and the villages,
 * and not the farmsteads and barns scattered over the fields. Its mean over about 70 m (TOWN_OUTLINE_CELLS) draws the
 * town's outline where it passes TOWN_EDGE, crisp, antialiased over a pixel. Inside, the ground takes the tone its
 * buildings and streets average to from far, a little paler where the share itself (blurred over one cell) is high:
 * the roofs, and greyer between them, the streets and yards; the town's own structure, not a noise. It comes in over
 * the eye distances the streets go out over (uStreetReach), which end where the buildings are half faded: close up the
 * buildings and streets are the town, further out this; where both show, the roofs stand over it. Steep ground keeps
 * none.
 */
const TOWN_AREA_CELLS = 8;
/** The share over the town's area from which a place counts as a town, and by which it fully does. */
const TOWN_GATE = [0.08, 0.14];
const TOWN_OUTLINE_CELLS = 3;
const TOWN_EDGE = 0.12;
const TOWN_EDGE_HALF = 0.01;
/**
 * How far the ground goes to uTownTone (a cool grey, two thirds of the snow's albedo): together about 0.85 of the snow,
 * the mean a town's snowy roofs, walls, shadows and streets come to where the buildings are drawn (measured at
 * Garmisch from 4.5 km), so the hand-over from the buildings neither brightens nor darkens the town.
 */
const TOWN_STRENGTH = 0.45;
/** How much paler the roofs (share 1) and greyer the gaps (share 0) are than the town's mean tone, as a share of it. */
const TOWN_ROOFS = 0.6;
const TOWN_STEEP_DEG = [20, 35];
/**
 * A gap in a town's outline (a park, a sports ground, a yard) of at most this many cells (about a 150 m disc) is filled:
 * from afar it would read as a small white hole. Larger open land inside a town, and land open to the outside, stay.
 */
const TOWN_HOLE_CELLS = Math.round((Math.PI * 75 * 75) / 100);

/** The block's wall colour at the top and at the floor (linear), shaded by the square root of the height above the floor. */
const WALL_TOP = [0.3, 0.255, 0.22];
const WALL_LOW = [0.09, 0.075, 0.07];

const vec3 = (c: number[]) => `vec3(${c.map((v) => v.toFixed(4)).join(', ')})`;

const PARS = /* glsl */ `
uniform sampler2D uMapNormal;
uniform sampler2D uMapCover;
uniform vec4 uMapRect; // west x, north z, 1 / size x, 1 / size z
uniform vec2 uWallRange; // floor y, top y of the wall shading
uniform vec3 uSnowToneA;
uniform vec3 uSnowToneB;
uniform vec3 uRockA;
uniform vec3 uRockB;
${FOREST_GLSL}
uniform sampler2D uForestCover;
uniform vec3 uForestFloor;
uniform vec3 uForestCanopy;
uniform vec3 uTownTone;
uniform vec3 uTownBareTone;
// Share of the sunlight kept off the ground here by the forest, set by forestFloor.
float terrainForestShade = 0.0;
#ifdef FOREST_PROBE
// For tests (setForestProbe): where the stand-in draws its crown pattern where the trees stand whole, 1 where its
// chunk's trees are drawn, 2 elsewhere.
float forestProbeHit = 0.0;
#endif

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

${snowGlsl}
${GROUND_SNOW_GLSL}
// The snow's own colour here, set by terrainColour (the paint lays a snowed piste on it).
vec3 terrainWhite = vec3(1.0);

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

// terrainWooded: the forest's cover here (forestCover).
vec3 terrainColour(vec3 n, vec3 litN, float terrainWooded) {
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

  vec3 snow = terrainSnowTone(mix(uSnowToneA, uSnowToneB, smoothstep(0.3, 0.7, terrainFbm(xz / 2600.0))), terrainSnowNow.x);
  terrainWhite = snow;
  // (Under forest or rock that covers it whole the ground is not made.)
  if (terrainGroundSnow < 1.0 && rock < 1.0 && terrainWooded < 1.0) snow = mix(terrainBare(slopeDeg), snow, terrainGroundSnow);

  if (rock <= 0.0 || terrainWooded >= 1.0) return snow;

  // Strata: beds that dip gently in a slowly turning direction and wander with noise; each bed
  // has its own shade, thickness varies, and the banding fades in and out across the face.
  vec2 dip = 0.12 * vec2(terrainNoise(xz / 5000.0) - 0.5, terrainNoise(xz / 5000.0 + 7.3) - 0.5);
  float bed = h + dot(xz, dip) + 90.0 * (terrainFbm(xz / 1100.0) - 0.5) + 14.0 * (terrainNoise(xz / 90.0) - 0.5);
  float thin = terrainNoise(vec2(bed / 23.0, 8.7));
  float beds = 0.7 * terrainNoise(vec2(bed / 60.0, 3.1)) + 0.3 * thin;
  float banding = smoothstep(0.3, 0.8, terrainFbm(xz / 700.0 + 41.0));
  float shade = mix(terrainRockDetail(litN, 160.0), beds, 0.2 + 0.6 * banding);
  vec3 rockColour = mix(uRockA, uRockB, smoothstep(0.15, 0.85, shade));
  if (terrainModelled > 0.0) rockColour = mix(rockColour, terrainBareRock(shade, banding * smoothstep(0.32, 0.16, thin), litN.y), terrainModelled);

  return mix(snow, rockColour, rock);
}

// Forest cover of the ground here, in [0, 1]: the land cover's forest share of the 10 m cell, kept off cliffs, firmed
// up so forest edges read as edges, and frayed a little so they do not run along the cells.
float forestCover(vec3 n) {
  float slopeDeg = degrees(acos(clamp(n.y, 0.0, 1.0)));
  // Where trees are drawn, the ground they stand on is forest too, land cover or not (in step with their share, so
  // beyond them land cover alone says where forest is, whatever chunks were loaded before).
  vec2 treeUv = (vTerrainPos.xz - uForestChunks.xy) / (vec2(textureSize(uForestArrival, 0)) / uForestChunks.z);
  vec2 xz = vTerrainPos.xz;
  vec2 at = terrainMapUv();
  // With the snow model the rock among the trees frays into them (FOREST_FRAY_DEG).
  float fray = terrainModelled > 0.0 ? terrainModelled * smoothstep(${FOREST_FRAY_DEG[0].toFixed(1)}, ${FOREST_FRAY_DEG[1].toFixed(1)}, slopeDeg) : 0.0;
  float brush = 0.0;
  if (fray > 0.0) {
    // (No forest round here, as on the walls above the trees: no edge to fray, and no noise made.)
    float around = textureLod(uMapCover, at, ${FOREST_ROUND_LOD.toFixed(1)}).g;
    if (around > 0.0) {
      float wooded = smoothstep(0.15, 0.55, around);
      // (Where a pixel spans the patches, their mean: brush all over.)
      float near = 1.0 - smoothstep(4.0, 12.0, terrainPixel);
      float n1 = near > 0.0 ? near * snowNoise(xz / 23.0 + 7.0) : 0.0;
      float n2 = near > 0.0 ? near * snowNoise(xz / 8.0 + 9.0) : 0.0;
      brush = fray * wooded * smoothstep(-0.35, 0.45, n1 + 0.5 * n2 + 0.9 * (wooded - 0.4));
      at += ${FOREST_FRAY_M.toFixed(1)} * fray * (vec2(snowNoise(xz / 47.0 + 3.0), snowNoise(xz / 47.0 + 31.0)) + 0.6 * vec2(n2, n1)) * uMapRect.zw;
      slopeDeg += ${FOREST_RAGGED_DEG.toFixed(1)} * fray * n1;
    }
  }
  // Land cover gives way to rock on cliffs; the trees' own cover only on ground too steep to stand on.
  float land = texture2D(uMapCover, at).g
    * (1.0 - smoothstep(${FOREST_STEEP_DEG[0].toFixed(1)}, ${FOREST_STEEP_DEG[1].toFixed(1)}, slopeDeg));
  float drawn = min(1.0, ${TREE_COVER_GAIN.toFixed(1)} * forestTreeShare(vTerrainPos));
  float treeCover = texture2D(uForestCover, treeUv).r;
  float trees = treeCover * drawn * (1.0 - smoothstep(${TREE_STEEP_DEG[0].toFixed(1)}, ${TREE_STEEP_DEG[1].toFixed(1)}, slopeDeg));
  // Where the trees are drawn, the floor follows where they stand: land cover counts (for its finer edge) only as far as
  // the trees' own cover bears it out, so ground the trees were cleared from (a station, a lift's lane) is no forest floor.
  land = mix(land, min(land, ${TREE_COVER_BEARS.toFixed(1)} * treeCover), drawn);
  float forest = max(max(land, trees), brush) + 0.16 * (terrainNoise(vTerrainPos.xz / 13.0) - 0.5);
  // A crisp edge: over a narrow band of cover, or a pixel where the land cover is minified.
  float edge = max(0.08, fwidth(forest));
  return smoothstep(${FOREST_COVER_EDGE.toFixed(3)} - edge, ${FOREST_COVER_EDGE.toFixed(3)} + edge, forest);
}

// Mixes snow towards the dark canopy through grey: a straight mix of cool snow and dark green
// reads teal (tone mapping crushes the mix's red), and a green-tinted snow reads as a sage wash.
vec3 forestMix(vec3 snowy, vec3 canopy, float t, float grey) {
  vec3 c = mix(snowy, canopy, t);
  float luma = dot(c, vec3(0.2126, 0.7152, 0.0722));
  return mix(c, vec3(luma), grey * 4.0 * t * (1.0 - t));
}

// The pixel's footprint on the ground (m), from its angle, the distance and the smooth normal n, so that a distant
// hillside's triangles, each facing the eye a little differently, do not show as patches of pattern among its mean.
float forestSpread(vec3 n) {
  vec3 toEye = cameraPosition - vTerrainPos;
  float far = length(toEye);
  vec3 v = toEye / far;
  return far * length(fwidth(normalize(-toEye))) / max(abs(dot(v, n)), 0.15);
}

// The forest floor stage. Under forest cover the ground is the forest floor: snow, a little uneven (needles, hollows),
// rock or not; and the forest keeps the sun off it (terrainForestShade), the drawn trees' share by their own shade and
// the rest by the canopy's. n: the drawn normal (smooth across the terrain's triangles), for the pixel's footprint.
vec3 forestFloor(vec3 ground, float cover, vec3 n) {
  float trees = forestTreeShare(vTerrainPos);
  float spread = forestSpread(n);
  // (After the derivatives in forestSpread: off the forest the ground stays as it is.)
  if (cover <= 0.0) return ground;
  float floorMottle = mix(terrainFbm(vTerrainPos.xz / 23.0), 0.5, smoothstep(4.0, 12.0, spread));
  vec3 floorColour = uForestFloor;
  // (Thin snow under trees is broken by needles, trunks and what drips off the crowns: less white than in the open.)
  if (terrainModelled > 0.0) floorColour = mix(uBareForest, floorColour,
    terrainGroundSnow * mix(1.0, ${FOREST_THIN_SNOW.toFixed(2)} + ${(1 - FOREST_THIN_SNOW).toFixed(2)} * smoothstep(8.0, 40.0, terrainSnowNow.x), terrainModelled));
  floorColour *= 0.86 + 0.28 * floorMottle;
  terrainForestShade = cover * mix(${FOREST_CANOPY_SHADE.toFixed(3)}, ${FOREST_SHADE.toFixed(3)}, trees);
  return mix(ground, floorColour, cover);
}

// The forest stand-in stage, on the floor (base). The trees drawn stand on it (their share of the forest,
// forestTreeShare); between them, once a pixel spans metres, the crowns' mean veils the floor. For the share not drawn,
// crowns stand in (see FOREST_CROWN_CELL_M): dark blue-green, lit on the flank towards the sun L (world, towards the
// light) and shaded on the other, snow on their tops, the floor between them in their shade; their mean where a pixel
// spans several. n: the drawn normal, for the pixel's footprint on the ground.
vec3 forestStandIn(vec3 base, float cover, vec3 n, vec3 L) {
  float trees = forestTreeShare(vTerrainPos);
  vec3 toEye = cameraPosition - vTerrainPos;
  vec3 v = toEye / length(toEye);
  float spread = forestSpread(n);
  if (cover <= 0.001) return base;

  // The crowns' look from here: how much of the ground they hide at this elevation of the view, and how lit their
  // flank seen from here is.
  float sinEl = clamp(v.y, 0.12, 1.0);
  float hidden = 1.0 - pow(1.0 - ${FOREST_CROWN_COVER.toFixed(3)}, 1.0 / sinEl);
  float sunH = length(L.xz);
  vec2 sunDir = sunH > 1e-3 ? L.xz / sunH : vec2(0.0);
  float sunLow = sunH * smoothstep(-0.05, 0.1, L.y);
  vec2 eyeDir = length(v.xz) > 1e-3 ? normalize(v.xz) : vec2(0.0);
  float litMean = 0.95 + 0.35 * sunLow * (1.0 - sinEl) * dot(eyeDir, sunDir);
  // (Snow on them as on the trees drawn: treeSnow, by the new snow.)
  float crownSnow = ${FOREST_CROWN_SNOW.toFixed(3)} * treeSnow(terrainSnowNow.z);
  vec3 canopy = mix(uBareCanopy, uForestCanopy, treeSnow(terrainSnowNow.z));
  vec3 crownMean = mix(canopy, uSnowToneB * 0.85, crownSnow) * litMean;
  // Between the trees (drawn, or the crowns standing in), once a pixel spans metres, the floor shows less than their
  // shapes leave open (their branches, and the trees beyond, close the gaps): the crowns' mean veils it, evenly, as
  // much as they would hide.
  base = forestMix(base, crownMean, cover * hidden * ${FOREST_FLOOR_VEIL.toFixed(3)}
    * smoothstep(${FOREST_VEIL_SPREAD_M[0].toFixed(2)}, ${FOREST_VEIL_SPREAD_M[1].toFixed(2)}, spread), ${FOREST_GREY.toFixed(3)});
  float standIn = cover * (1.0 - trees);
  if (standIn <= 0.001) return base;
  float gapLight = mix(1.0, ${FOREST_GAP_LIGHT.toFixed(3)}, standIn);
  vec3 meanColour = forestMix(base * gapLight, crownMean, hidden * standIn, ${FOREST_GREY.toFixed(3)});
  float detail = 1.0 - smoothstep(${FOREST_DETAIL_CELLS[0].toFixed(2)} * ${FOREST_CROWN_CELL_M.toFixed(1)},
    ${FOREST_DETAIL_CELLS[1].toFixed(2)} * ${FOREST_CROWN_CELL_M.toFixed(1)}, spread);
  // The share of the trees thinned away by distance, now and FADE_S ago (whichever leaves more of them).
  float beyond = 1.0 - max(forestShareNow(vTerrainPos), forestShareThen(vTerrainPos));
  // Within the reach, under a chunk not taken up, the far forest's pattern all the same.
  float patternWeight = detail > 0.0 ? detail * max(beyond, 1.0 - forestTakenUp(vTerrainPos.xz)) : 0.0;
  if (patternWeight <= 0.0) return meanColour;

  // The nearest crown kept, among the 3 x 3 cells round this one.
  vec2 p = vTerrainPos.xz / ${FOREST_CROWN_CELL_M.toFixed(1)};
  vec2 home = floor(p);
  float reach = min(inversesqrt(sinEl), 1.8);
  float best = 1e9;
  vec2 bestDir = vec2(0.0);
  for (int j = -1; j <= 1; j++) {
    for (int i = -1; i <= 1; i++) {
      vec2 cell = home + vec2(float(i), float(j));
      if (terrainHash(cell + 51.0) >= cover || terrainHash(cell + 67.0) < trees) continue;
      vec2 centre = cell + 0.5 + 0.7 * (vec2(terrainHash(cell + 11.0), terrainHash(cell + 23.0)) - 0.5);
      float r = ${FOREST_CROWN_RADIUS.toFixed(3)} * (0.8 + 0.4 * terrainHash(cell + 37.0));
      // Seen lower, a crown hides the ground on its far side: stretched away from the eye.
      vec2 off = (p - centre) / r;
      float along = dot(off, eyeDir);
      off -= eyeDir * along * (1.0 - 1.0 / reach) * step(along, 0.0);
      float d = length(off);
      if (d < best) { best = d; bestDir = (p - centre) / r; }
    }
  }
  vec3 patternColour = base * gapLight;
  if (best < 1.0) {
    float lit = mix(0.6, 1.3, clamp(0.5 + 0.7 * sunLow * dot(bestDir, sunDir), 0.0, 1.0));
    // Snow dusts each crown unevenly, as much on the whole as in the mean (rings or caps of it would sparkle).
    float snow = crownSnow * 2.0 * terrainNoise(vTerrainPos.xz / 1.3 + 7.0 * terrainHash(home));
    patternColour = mix(canopy, uSnowToneB * 0.85, snow) * lit;
  }
#ifdef FOREST_PROBE
  if (distance(vTerrainPos, uForestEye) < uForestFade.x) forestProbeHit = forestChunkTexel(vTerrainPos.xz).r > 0.0 ? 1.0 : 2.0;
#endif
  return mix(meanColour, patternColour, patternWeight);
}
`;

/** The far town's stage (see TOWN_GATE); after the paint's uniforms (uStreetReach). n: the logic grid's slope normal. */
export const TOWN_FRAGMENT = /* glsl */ `
vec3 townStandIn(vec3 ground, vec3 n) {
  float far = smoothstep(uStreetReach.x, uStreetReach.y, length(vViewPosition));
  if (far <= 0.0) return ground;
  vec2 town = texture2D(uMapCover, terrainMapUv()).ba;
  float edgeHalf = max(${TOWN_EDGE_HALF.toFixed(3)}, fwidth(town.x));
  float inside = smoothstep(${TOWN_EDGE.toFixed(3)} - edgeHalf, ${TOWN_EDGE.toFixed(3)} + edgeHalf, town.x);
  if (inside <= 0.0) return ground;
  float level = 1.0 - smoothstep(${TOWN_STEEP_DEG[0].toFixed(1)}, ${TOWN_STEEP_DEG[1].toFixed(1)}, degrees(acos(clamp(n.y, 0.0, 1.0))));
  // Roofs paler, the streets and yards between them greyer: the share itself, about its middle.
  vec3 tone = mix(uTownBareTone, uTownTone, roofSnow(terrainSnowNow.x)) * (1.0 + ${TOWN_ROOFS.toFixed(3)} * (2.0 * town.y - 1.0));
  return mix(ground, tone, ${TOWN_STRENGTH.toFixed(3)} * inside * far * level);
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
 * A box blur of r cells each way, along x then z, edges clamped (applied twice for the far town's area: a tent). Each
 * pass keeps a running sum along its line: the cost does not grow with r.
 */
export function boxBlur(src: Uint8Array, W: number, H: number, r: number): Uint8Array {
  const pass = (from: Uint8Array, n: number, lines: number, at: (line: number, o: number) => number) => {
    const out = new Uint8Array(W * H);
    const width = 2 * r + 1;
    for (let line = 0; line < lines; line++) {
      const get = (o: number) => from[at(line, Math.min(Math.max(o, 0), n - 1))];
      let sum = 0;
      for (let o = -r; o <= r; o++) sum += get(o);
      for (let o = 0; o < n; o++) {
        out[at(line, o)] = Math.round(sum / width);
        sum += get(o + r + 1) - get(o - r);
      }
    }
    return out;
  };
  const along = pass(src, W, H, (j, i) => j * W + i);
  return pass(along, H, W, (i, j) => j * W + i);
}

/**
 * The far town's shares per cell, from the built-up share (0 to 255): outline, its mean over TOWN_OUTLINE_CELLS (a box
 * blur twice), kept only as far as the place is a town (its mean over TOWN_AREA_CELLS, between the TOWN_GATE shares);
 * fine, its mean over one cell each way. Holes in the outline of at most TOWN_HOLE_CELLS are filled (fillTownHoles).
 */
export function townShares(builtUp: Uint8Array, W: number, H: number): { outline: Uint8Array; fine: Uint8Array } {
  const area = boxBlur(boxBlur(builtUp, W, H, TOWN_AREA_CELLS), W, H, TOWN_AREA_CELLS);
  const outline = boxBlur(boxBlur(builtUp, W, H, TOWN_OUTLINE_CELLS), W, H, TOWN_OUTLINE_CELLS);
  const [g0, g1] = TOWN_GATE;
  for (let k = 0; k < W * H; k++) {
    const t = Math.min(1, Math.max(0, (area[k] / 255 - g0) / (g1 - g0)));
    outline[k] = Math.round(outline[k] * t * t * (3 - 2 * t));
  }
  const fine = boxBlur(builtUp, W, H, 1);
  fillTownHoles(outline, fine, area, W, H);
  return { outline, fine };
}

/**
 * Fills each hole in the town's outline (cells under TOWN_EDGE, connected side by side, that touch neither the map's
 * edge nor more than TOWN_HOLE_CELLS cells): its cells take the mean outline of the town cells round it, at least clearly
 * past the edge, so the hole is drawn as town and no edge is drawn round it; and as roof share the town's mean built-up
 * share there (area: over TOWN_AREA_CELLS), the tone the town averages to from afar.
 */
function fillTownHoles(outline: Uint8Array, fine: Uint8Array, area: Uint8Array, W: number, H: number): void {
  const edge = Math.round(TOWN_EDGE * 255);
  const least = Math.round((TOWN_EDGE + 2 * TOWN_EDGE_HALF) * 255);
  const seen = new Uint8Array(W * H);
  const cells: number[] = [];
  const stack: number[] = [];
  for (let k0 = 0; k0 < W * H; k0++) {
    if (outline[k0] >= edge || seen[k0]) continue;
    // The hole (or open land) k0 is in, while it may still be a hole; then the rest of it, only marked as seen.
    cells.length = 0;
    stack.length = 0;
    stack.push(k0);
    seen[k0] = 1;
    let hole = true;
    let ringOutline = 0;
    let ring = 0;
    while (stack.length > 0) {
      const k = stack.pop()!;
      const i = k % W;
      const j = (k - i) / W;
      if (hole) cells.push(k);
      if (i === 0 || j === 0 || i === W - 1 || j === H - 1 || cells.length > TOWN_HOLE_CELLS) hole = false;
      for (const q of [i > 0 ? k - 1 : -1, i < W - 1 ? k + 1 : -1, j > 0 ? k - W : -1, j < H - 1 ? k + W : -1]) {
        if (q < 0) continue;
        if (outline[q] >= edge) {
          ringOutline += outline[q];
          ring++;
        } else if (!seen[q]) {
          seen[q] = 1;
          stack.push(q);
        }
      }
    }
    if (!hole || ring === 0) continue;
    const o = Math.max(least, Math.round(ringOutline / ring));
    for (const k of cells) {
      outline[k] = o;
      fine[k] = area[k];
    }
  }
}

/**
 * Whole-map textures on the logic grid, one texel per cell. normal: red is the steepness of the ground as the east
 * component of a unit normal, mapped from [-1, 1] to [0, 255] (classificationSteepness; unsigned, so filtering never
 * cancels it); the shader rebuilds the up component with the south one 0. Green is the slope snow paint ends by
 * (snowPaintSlope), as degrees over SNOW_SLOPE_FULL_DEG: the paint reads it with the same fetch.
 * cover: red is how
 * open the ground is to the sky, 255 for ridges and plains, darker in gullies and narrow valleys (how far the cell lies
 * below the mean of its surroundings ~100 m and ~400 m out; it darkens only the sky light); green is the land
 * cover's forest share (landcover.zl's first channel; 0 where it is not given); blue and alpha are its built-up share
 * (the second channel) for the far town (townStandIn, townShares): blue its outline, alpha blurred over one cell.
 */
export function buildMapTextures(hf: Heightfield, landcover: Uint8Array | null = null): { normal: DataTexture; cover: DataTexture } {
  return makeMapTextures(mapTextureData(hf, landcover), hf.meta.W, hf.meta.H);
}

/** The whole-map textures' bytes (buildMapTextures): normal W*H*2 (RG), cover W*H*4 (RGBA). The bake stores them
 *  (mapTextures.ts), so the app does not compute them at start-up. */
export interface MapTextureData { normal: Uint8Array; cover: Uint8Array }

/** The bytes of buildMapTextures' textures, computed from the heightfield and the land cover. */
export function mapTextureData(hf: Heightfield, landcover: Uint8Array | null = null): MapTextureData {
  const { W, H } = hf.meta;
  const near = localMean(hf, 8);
  const wide = localMean(hf, 32);
  const steep = classificationSteepness(hf);
  const snowSlope = snowPaintSlope(steep, W, H);
  const builtUp = landcover ? Uint8Array.from({ length: W * H }, (_, k) => landcover[k * 2 + 1]) : null;
  const town = builtUp ? townShares(builtUp, W, H) : null;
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
      if (landcover) cover[k * 4 + 1] = landcover[k * 2];
      cover[k * 4 + 2] = town ? town.outline[k] : 0;
      cover[k * 4 + 3] = town ? town.fine[k] : 0;
    }
  }
  return { normal, cover };
}

/** The whole-map textures (buildMapTextures) over their bytes, W x H texels. */
export function makeMapTextures(data: MapTextureData, W: number, H: number): { normal: DataTexture; cover: DataTexture } {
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
  return { normal: make(data.normal, RGFormat), cover: make(data.cover, RGBAFormat) };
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
}

/**
 * Creates the terrain material for this heightfield, with forest ground tinted by the forest view's share (none drawn
 * without one). cdlod: the vertex
 * program's uniforms; map: the whole-map textures (buildMapTextures), released with the material; paint: the paint
 * stage's uniforms (a node without masks draws no paint).
 */
export function createTerrainMaterial(hf: Heightfield, cdlod: CdlodUniforms, map: { normal: Texture; cover: Texture },
  forest: ForestTint | null, paint: PaintUniforms): MeshStandardMaterial {
  const material = new MeshStandardMaterial({ color: 0xffffff, roughness: 0.92, metalness: 0, dithering: true });
  // Without a forest view, no trees: every cell's arrival 0, so the tint stands in everywhere.
  const noTrees = forest ? null : new DataTexture(new Uint8Array(2), 1, 1, RGFormat, UnsignedByteType);
  if (noTrees) noTrees.needsUpdate = true;
  const { sizeX, sizeZ } = hf.proj;
  const uniforms = {
    ...cdlod,
    ...paint,
    uMapNormal: { value: map.normal },
    uMapCover: { value: map.cover },
    uMapRect: { value: new Vector4(-sizeX / 2, -sizeZ / 2, 1 / sizeX, 1 / sizeZ) },
    uWallRange: { value: [cdlod.uFloorY.value, hf.meta.maxElev] },
    ...SNOW_UNIFORMS,
    uSnowToneA: { value: new Color('#f6faff') },
    uSnowToneB: { value: new Color('#e2eefc') },
    uBareMeadowGreen: { value: new Color(BARE_COLOURS.meadowGreen) },
    uBareMeadowOchre: { value: new Color(BARE_COLOURS.meadowOchre) },
    uBareHighOchre: { value: new Color(BARE_COLOURS.highOchre) },
    uBareHighBrown: { value: new Color(BARE_COLOURS.highBrown) },
    uBareScreeA: { value: new Color(BARE_COLOURS.screeA) },
    uBareScreeB: { value: new Color(BARE_COLOURS.screeB) },
    uBareForest: { value: new Color(BARE_COLOURS.forest) },
    uBareCanopy: { value: new Color(BARE_COLOURS.canopy) },
    uBareRock: { value: new Color(BARE_COLOURS.rock) },
    uBareRockDark: { value: new Color(BARE_COLOURS.rockDark) },
    uRockA: { value: new Color('#767074') },
    uRockB: { value: new Color('#968a80') },
    uForestArrival: forest?.arrival ?? { value: noTrees! },
    uForestCover: forest?.cover ?? { value: noTrees! },
    uForestChunks: forest?.chunks ?? { value: new Vector4(0, 0, 0, 0.05) },
    uForestFade: forest?.fade ?? { value: new Vector4(0, 1, 0, 1) },
    uForestEye: forest?.eye ?? { value: new Vector3() },
    uForestEyeThen: forest?.eyeThen ?? { value: new Vector3() },
    uForestFloor: { value: new Color('#dce6f2') },
    uForestCanopy: { value: new Color('#2b4a36') },
    uTownTone: { value: new Color('#a3a6aa') },
    uTownBareTone: { value: new Color('#746b62') },
  };
  material.defines = forestProbeOn ? { CDLOD_NORMALS: '', FOREST_PROBE: '' } : { CDLOD_NORMALS: '' };
  terrainMaterials.add(material);
  skyMaterial(material);
  material.onBeforeCompile = (shader) => {
    Object.assign(shader.uniforms, uniforms);
    shader.vertexShader = shader.vertexShader
      .replace('#include <common>', `#include <common>\n${CDLOD_NORMAL_PARS}\n${CDLOD_VERTEX_PARS}\n${PAINT_VERTEX_PARS}`)
      .replace('#include <beginnormal_vertex>', CDLOD_BEGIN_NORMAL_LIT)
      .replace('#include <begin_vertex>', `${CDLOD_BEGIN_VERTEX_LIT}\n${PAINT_VERTEX}`);
    shader.fragmentShader = shader.fragmentShader
      .replace('#include <common>', `#include <common>\n${CDLOD_NORMAL_PARS}\n${CDLOD_FRAGMENT_PARS}\n${PARS}\n${PAINT_FRAGMENT}\n${TOWN_FRAGMENT}`)
      .replace('#include <color_fragment>', `#include <color_fragment>
vec3 terrainN = terrainLitNormal();
// The sun's direction (world, towards it): three puts the shadow-casting light first.
vec3 terrainSun = vec3(0.0, 1.0, 0.0);
#if NUM_DIR_LIGHTS > 0
  terrainSun = normalize((vec4(directionalLights[0].direction, 0.0) * viewMatrix).xyz);
#endif
float terrainCover = 0.0;
float terrainOpen = 1.0;
if (vWall > 0.5) {
  diffuseColor.rgb *= terrainWallColour();
} else {
  vec2 mapSlope = texture2D(uMapNormal, terrainMapUv()).rg;
  vec3 slopeN = terrainSlopeNormal(mapSlope);
  // Openness comes from the 10 m logic grid; on a steep face one of its cells spans tens of metres of height, and its
  // gully darkening would run down the face as smears. There the drawn normals carry the relief: keep a third of it.
  float steep = smoothstep(35.0, 60.0, degrees(acos(clamp(terrainN.y, 0.0, 1.0))));
  terrainOpen = mix(1.0, texture2D(uMapCover, terrainMapUv()).r, 1.0 - ${(1 - STEEP_OPENNESS).toFixed(3)} * steep);
  terrainSnow(terrainN, terrainOpen);
  terrainCover = forestCover(slopeN);
  // Stages: the terrain's albedo, the forest, then the paint on it; the lighting follows.
  vec3 terrainAlbedo = terrainColour(slopeN, terrainN, terrainCover);
  // With the snow model the forest is made whole and laid over the ground by its cover; without, each of its parts by the
  // cover: at its edge the pale floor then shows before the crowns do, a light rim round the rock among the trees.
  // (Off the forest terrainWood is 0, and both stages end at once: made whole there too, their search for crowns would
  // run on every fragment of the terrain, for nothing.)
  vec3 terrainOpenGround = terrainAlbedo;
  float terrainWood = terrainCover > 0.0 ? mix(terrainCover, 1.0, terrainModelled) : 0.0;
  terrainAlbedo = forestFloor(terrainAlbedo, terrainWood, terrainN);
  terrainAlbedo = forestStandIn(terrainAlbedo, terrainWood, terrainN, terrainSun);
  if (terrainModelled > 0.0) {
    float whole = terrainWood > 0.0 ? terrainCover / terrainWood : 0.0;
    terrainAlbedo = mix(terrainOpenGround, terrainAlbedo, whole);
    terrainForestShade *= whole;
  }
  terrainAlbedo = townStandIn(terrainAlbedo, slopeN);
  paintGroundSnow = terrainSnowShare;
  paintPisteSnow = terrainPisteSnow;
  paintWhite = terrainWhite;
  paintWhiteAdds = max(terrainPisteSnow - terrainGroundSnow, 0.0);
  terrainAlbedo = terrainPaint(terrainAlbedo, slopeN, terrainSnowSlopeDeg(mapSlope));
  float paintCover = max(paintSnowCover, paintInfraCover);
  terrainForestShade *= 1.0 - paintCover;
  terrainCover *= 1.0 - paintCover;
  diffuseColor.rgb *= terrainAlbedo;
}`)
      // What was tapped, over the finished picture and under the haze (paint.ts paintPickOverlay).
      .replace('#include <colorspace_fragment>', '#include <colorspace_fragment>\ngl_FragColor.rgb = paintPickOverlay(gl_FragColor.rgb);')
      .replace('#include <normal_fragment_maps>', '#include <normal_fragment_maps>\nnormal = normalize((viewMatrix * vec4(terrainN, 0.0)).xyz);')
      // Forest shades its floor from the sun (see forestFloor). A canopy has no sheen: the sun's glancing reflection would turn its dark green khaki.
      .replace('#include <aomap_fragment>', `#include <aomap_fragment>\nreflectedLight.indirectDiffuse *= terrainOpen;\nreflectedLight.directDiffuse *= 1.0 - terrainForestShade;\nreflectedLight.directSpecular *= 1.0 - terrainCover;`)
      .replace('#include <dithering_fragment>', `#include <dithering_fragment>
#ifdef FOREST_PROBE
if (forestProbeHit > 1.5) gl_FragColor = vec4(0.0, 1.0, 1.0, 1.0);
else if (forestProbeHit > 0.5) gl_FragColor = vec4(1.0, 0.0, 1.0, 1.0);
#endif`);
    // The live sky's cloud shadows and slab fog (live/skyGlsl.ts).
    addSky(shader);
  };
  material.customProgramCacheKey = () => 'garmisch-terrain-cdlod';
  material.addEventListener('dispose', () => { noTrees?.dispose(); terrainMaterials.delete(material); });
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
