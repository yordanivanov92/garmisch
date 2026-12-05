/**
 * Ground paint: pistes, cross-country tracks, roads, railways, lakes, rivers and car parks, drawn onto the terrain from
 * the paint masks of src/data/formats.ts (read its comment on `terrain/{level}/{tx}_{tz}.mask.zl` first). Pure: the
 * colours and codes, the paint-info table and the GLSL of the terrain material's paint stage. terrainRenderer.ts
 * streams the masks into a texture array and gives every node its masks; terrainMaterial.ts runs this stage between the
 * terrain's own colour and the lighting.
 *
 * What a fragment draws (formats.ts's drawing rule, with the amendments of the paint task):
 * - A mask pixel holds two codes: the snow paint id (an index into MapFeatures.paint, whose entries the paint-info
 *   table describes) and the infrastructure kind (INFRA_KINDS; coloured by kind, no table). Codes are read at the
 *   nearest pixel with integer fetches; distances (sdfSnow, sdfInfra) bilinearly, in metres.
 * - A layer is drawn where its distance exceeds paintThresholdM(kind, pixel size), anti-aliased over about a pixel:
 *   fwidth(d), but no more than the four nearest pixels' gradient says, so the middle of a ribbon a pixel or two wide
 *   stays solid (paintEdgeWidth). Snow lies over infrastructure. Gaps under 1.5 mask pixels between infrastructure
 *   shapes are closed by the bake, so sdfInfra is positive across them.
 *   Every distance the look measures (a road's bank, a shore's drift) is from the true edge, d = 0; the piste's edge
 *   band close up is from the drawn edge (the threshold), so that it is EDGE_BAND_M wide as drawn.
 * - Colours and thresholds where pistes, or infrastructure kinds, meet blend over the four nearest pixels' codes with
 *   the bilinear weights; codes are never blended, and a kind's look fades out where another kind takes over.
 * - A node blends its own mask level with its parent's by the vertex morph, so paint changes level as smoothly as the
 *   ground does; a mask tile that arrives late fades in over what was drawn (maskBlend).
 * - The difficulty band widens in screen space once it would be thinner than 1.25 pixels, and pales as it does. A
 *   ribbon too narrow, as drawn, to hold a band along each edge and a middle is filled with a paler difficulty colour,
 *   by its width (paint-info), the mask pixel and the screen pixel alone: far away a piste reads as a calm ribbon of its
 *   colour, and the change from band to filled is the same all along it.
 * - Paint drawn from a coarser mask is drawn wider by its lower threshold; roads and railways (one fixed width each)
 *   are drawn paler by as much, so they do not widen as the mask level changes.
 * - Paint fades out on steep ground by the logic grid's slope (smooth), not by the drawn normals' detail.
 * - Fine detail (corduroy, cracks, bays, the grain of tracks and ballast) is drawn only where a pixel is small enough to
 *   show it and d can be trusted, and not at all at quality low. Tracks and railways (4 m) are narrower than a mask pixel
 *   at every level, so nothing inside them is placed by d: no grooves, no skating lane, no rails, only an even grain.
 *
 * Texture fetches per fragment of a node with a mask: one filtered fetch per mask level sampled (one, or two where the
 * morph blends two levels); where paint can be drawn, also four integer fetches of the nearest pixels per level and
 * one paint-info fetch per distinct snow id among them (usually one).
 */
import { Color } from 'three';
import {
  INFRA_KINDS, MASK_LEVELS, MASK_SAMPLES, PAINT_MIN_WIDTH_M, SDF_UNIT, SDF_ZERO, tileSize, type Difficulty, type MapFeatures, type PaintKind,
} from '../data/formats';
import { DataError } from '../data/load';
import { FADE_SECONDS } from './cdlod';

export const PAINT_COLOURS = {
  groomed: '#f9fcff', nordic: '#c8dcef', road: '#8d949c', railway: '#5b5552', ice: '#d4e8f3', river: '#2f4b5c', parking: '#a7adb4',
  // unknown: '#8a96a8' darkened by 3 per channel, so that it stands out from groomed snow (WCAG contrast 3.0, was 2.9).
  edge: { novice: '#2b6fd6', easy: '#2b6fd6', intermediate: '#d63a34', advanced: '#1d1f24', expert: '#1d1f24', freeride: '#e8891c', unknown: '#8793a5' },
} as const;
/** Difficulty-coloured band inside a piste's outer edge, in metres. */
export const EDGE_BAND_M = 1.6;

/** Paint kind codes. The infrastructure kinds' codes are their INFRA_KINDS indices, the codes the masks store. */
export const KIND_CODE: Record<PaintKind, number> = {
  none: 0, road_major: 1, road_minor: 2, railway: 3, river: 4, lake: 5, parking: 6, piste: 7, nordic: 8,
};
export const DIFFICULTY_CODE: Record<Difficulty, number> = {
  unknown: 0, novice: 1, easy: 2, intermediate: 3, advanced: 4, expert: 5, freeride: 6,
};
/** Paint-info flags (blue channel). Tracks are track-set, so groomed; their style is classic, skating or both. */
export const PAINT_FLAG = { groomed: 1, snowmaking: 2, area: 4, classic: 8, skating: 16 } as const;
export const PAINT_INFO_WIDTH = 1024;
/**
 * How the green channel holds a difficulty code (low bits) and half the ribbon's width in metres (high bits; areas and
 * anything wider than the field holds: its largest value).
 */
export const PAINT_G = { difficultyMask: 0x07, halfWidthShift: 3, halfWidthMax: 31 } as const;
/** Half a ribbon's width as the paint-info table holds it: whole metres, at most PAINT_G.halfWidthMax. */
export function halfWidthCode(widthM: number): number {
  return Math.min(PAINT_G.halfWidthMax, Math.max(0, Math.round(widthM / 2)));
}

/** Groomed as the snow bake counts it (tools/bake/features/pistes.ts isGroomed, or snowmaking). */
function groomed(difficulty: Difficulty, grooming: string | null, snowmaking: boolean): boolean {
  return snowmaking || (difficulty !== 'freeride' && grooming !== 'backcountry' && grooming !== 'no');
}

/**
 * The paint-info table: RGBA8 per paint id (row-major, PAINT_INFO_WIDTH ids per row): R kind code, G the difficulty
 * code and half the ribbon's width (PAINT_G; tracks: 0 and their 4 m), B flags (PAINT_FLAG), A highlight (0; picking
 * sets 255). Throws a DataError for an entry it cannot place.
 */
export function paintInfo(f: MapFeatures): { width: typeof PAINT_INFO_WIDTH; height: number; data: Uint8Array } {
  const height = Math.max(1, Math.ceil(f.paint.length / PAINT_INFO_WIDTH));
  const data = new Uint8Array(PAINT_INFO_WIDTH * height * 4);
  const tracks = new Map(f.nordic.map((t) => [t.id, t]));
  f.paint.forEach((entry, id) => {
    const o = id * 4;
    if ((id === 0) !== (entry.kind === 'none')) throw new DataError(`features.json: paint entry ${id} is of kind ${entry.kind}`);
    if (id === 0) return;
    if (entry.kind === 'piste') {
      const m = entry.ref === null ? null : /^seg:(\d+)$/.exec(entry.ref);
      const seg = m ? f.segments[Number(m[1])] : undefined;
      if (!seg) throw new DataError(`features.json: piste paint entry ${id} refers to ${JSON.stringify(entry.ref)}, not a segment`);
      data[o] = KIND_CODE.piste;
      const half = seg.area ? PAINT_G.halfWidthMax : halfWidthCode(seg.widthM);
      data[o + 1] = (DIFFICULTY_CODE[seg.difficulty] ?? DIFFICULTY_CODE.unknown) | (half << PAINT_G.halfWidthShift);
      data[o + 2] = (groomed(seg.difficulty, seg.grooming, seg.snowmaking) ? PAINT_FLAG.groomed : 0)
        | (seg.snowmaking ? PAINT_FLAG.snowmaking : 0) | (seg.area ? PAINT_FLAG.area : 0);
    } else if (entry.kind === 'nordic') {
      const track = entry.ref === null ? undefined : tracks.get(entry.ref);
      if (!track) throw new DataError(`features.json: track paint entry ${id} refers to ${JSON.stringify(entry.ref)}, not a track`);
      data[o] = KIND_CODE.nordic;
      data[o + 1] = halfWidthCode(PAINT_MIN_WIDTH_M.nordic) << PAINT_G.halfWidthShift;
      data[o + 2] = PAINT_FLAG.groomed | (track.style === 'classic' || track.style === 'both' ? PAINT_FLAG.classic : 0)
        | (track.style === 'skating' || track.style === 'both' ? PAINT_FLAG.skating : 0);
    } else {
      throw new DataError(`features.json: paint entry ${id} is of kind ${entry.kind}; paint holds entry 0 (none) and snow entries only`);
    }
  });
  return { width: PAINT_INFO_WIDTH, height, data };
}

// ---------------------------------------------------------------------------------------------- mask decoding

/** How a mask pixel's bytes b0, b1 hold its two codes (formats.ts maskSnowId, maskInfraKind). */
const MASK_CODE = { snowHighMask: 0x0f, snowHighShift: 8, infraShift: 4 } as const;

/** The shader's decoding of a pixel's codes, in JavaScript: [snow id, infrastructure kind]. */
export function decodeMaskCodes(b0: number, b1: number): [number, number] {
  return [b0 | ((b1 & MASK_CODE.snowHighMask) << MASK_CODE.snowHighShift), b1 >> MASK_CODE.infraShift];
}
/** The same in GLSL, on a pixel's bytes b (integers). */
export const MASK_CODE_GLSL = /* glsl */ `
int paintSnowId(ivec4 b) { return b.x | ((b.y & ${MASK_CODE.snowHighMask}) << ${MASK_CODE.snowHighShift}); }
int paintInfraKind(ivec4 b) { return b.y >> ${MASK_CODE.infraShift}; }
`;

/** A distance byte in metres, as the shader reads it. */
export function decodeSdf(byte: number): number {
  return (byte - SDF_ZERO) * SDF_UNIT;
}

/** Share of a mask pixel by which paintThresholdM lowers the threshold of a narrow kind (formats.ts). */
const THRESHOLD_PIXEL_SHARE = 0.6;
/** Half of each kind's narrowest width, by kind code, as the shader holds it (outline-only kinds: far beyond any pixel). */
const HALF_MIN_WIDTH: number[] = (() => {
  const out: number[] = [];
  for (const [kind, code] of Object.entries(KIND_CODE) as [PaintKind, number][]) {
    const w = PAINT_MIN_WIDTH_M[kind];
    out[code] = Number.isFinite(w) ? w / 2 : 1e6;
  }
  return out;
})();
/**
 * Half the width of the kinds the bake paints at one fixed width (tools/bake/masks.ts PAINT_WIDTH_M: roads and
 * railways, at their narrowest), by kind code; 50 m for the rest (rivers have their own widths, areas their outlines).
 * A coarser mask draws these wider, and the shader pales them by as much (terrainPaint).
 */
const FIXED_HALF_WIDTH: number[] = (() => {
  const out: number[] = [];
  for (const [kind, code] of Object.entries(KIND_CODE) as [PaintKind, number][]) {
    const fixed = kind === 'road_major' || kind === 'road_minor' || kind === 'railway';
    out[code] = fixed ? PAINT_MIN_WIDTH_M[kind] / 2 : 50;
  }
  return out;
})();
/** The shader's drawing threshold for a kind code at a mask pixel size, in JavaScript. */
export function thresholdLikeShader(kindCode: number, pixelM: number): number {
  return Math.min(0, HALF_MIN_WIDTH[kindCode] - THRESHOLD_PIXEL_SHARE * pixelM);
}

/**
 * How a node's two masks are combined (the shader does the same): pFine and pCoarse are how far each tile has faded
 * in (0: not loaded, 1: fully there), morph the vertex morph (0 wherever the two are one tile). presence scales the
 * paint (it is less than 1 only while tiles fade in), toCoarse is the share of the coarse mask. A tile fading in takes
 * over from what was drawn without it, so a tile arriving never pops; with both there, the morph decides.
 */
export function maskBlend(pFine: number, pCoarse: number, morph: number): { presence: number; toCoarse: number } {
  const aF = pFine * (1 - morph * pCoarse);
  const aC = pCoarse * (1 - pFine * (1 - morph));
  const presence = aF + aC;
  return { presence, toCoarse: presence > 0 ? aC / presence : 0 };
}

// ---------------------------------------------------------------------------------------------- shader

/** Strength of the difficulty band where it is widened in screen space (see paintBand). */
const FAR_BAND_STRENGTH = 0.62;
/** Strength of the difficulty colour on a piste too narrow, as drawn, to hold a band along each edge and a middle. */
const FILL_STRENGTH = 0.58;
/** The finest mask pixel, in metres: paint drawn from a coarser mask is no darker in all than this level would draw it. */
const FINEST_MASK_PIXEL_M = tileSize(MASK_LEVELS - 1) / (MASK_SAMPLES - 2);
/** The freeride band's dashes: noise cells of this size along the ground (m), on where the noise exceeds the level. */
const DASH_CELL_M = 6;
const DASH_LEVEL = 0.44;   // value noise is above 0.44 on about 60 % of the ground
/** Paint fades out on drawn slopes from 50° to 65°: a mask is flat, and on a cliff its edge would run down the face. */
const STEEP_FROM_DEG = 50;
const STEEP_TO_DEG = 65;

const glslFloat = (v: number) => (Number.isInteger(v) ? `${v}.0` : `${v}`);
const linear = (hex: string) => {
  const c = new Color(hex);
  return `vec3(${[c.r, c.g, c.b].map((v) => v.toFixed(5)).join(', ')})`;
};
const byCode = <T extends string>(codes: Record<T, number>, value: (key: T) => string) => {
  const keys = Object.keys(codes) as T[];
  const out: string[] = [];
  for (const k of keys) out[codes[k]] = value(k);
  return out;
};
const INFRA_COLOUR: Record<string, string> = {
  none: PAINT_COLOURS.road, road_major: PAINT_COLOURS.road, road_minor: PAINT_COLOURS.road, railway: PAINT_COLOURS.railway,
  river: PAINT_COLOURS.river, lake: PAINT_COLOURS.ice, parking: PAINT_COLOURS.parking,
};

/** Vertex declarations: the node's masks (terrainRenderer.ts maskSlotsFor) and their fade. */
export const PAINT_VERTEX_PARS = /* glsl */ `
attribute vec4 aMask;
attribute vec4 aParentMask;
attribute vec4 aMaskBorn;
flat varying vec4 vMaskF;
flat varying vec4 vMaskC;
flat varying vec3 vMaskP;
`;
/** After cdlodVertex(): passes the masks on, with how far each has faded in. */
export const PAINT_VERTEX = /* glsl */ `
vMaskF = aMask;
vMaskC = aParentMask;
vMaskP = vec3(clamp((uNow - aMaskBorn.x) / ${glslFloat(FADE_SECONDS)}, 0.0, 1.0),
  clamp((uNow - aMaskBorn.y) / ${glslFloat(FADE_SECONDS)}, 0.0, 1.0), aMaskBorn.z);
`;
/** The per-node instance attributes of the paint (in the order the vertex program declares them). */
export const PAINT_INSTANCE_ATTRIBUTES = ['aMask', 'aParentMask', 'aMaskBorn'] as const;

/**
 * Fragment declarations and the paint stage, terrainPaint(albedo, slopeN): the terrain's colour with the paint on it.
 * It also sets paintSnowCover and paintInfraCover, the two layers' coverages, for the lighting.
 */
export const PAINT_FRAGMENT = /* glsl */ `
uniform highp sampler2DArray uMasks;
uniform highp sampler2D uPaintInfo;
// 1: fine detail (corduroy, cracks, bays, grain); 0 at quality low.
uniform float uPaintDetail;
// A node's fine and coarse mask: texture layer (-1: no paint), the tile's west x and north z, its pixel size (m).
flat varying vec4 vMaskF;
flat varying vec4 vMaskC;
// How far each has faded in; 1 where the morph blends the two (they are different levels).
flat varying vec3 vMaskP;

// Coverage of the snow paint and of the infrastructure paint under it, as drawn here.
float paintSnowCover = 0.0;
float paintInfraCover = 0.0;

const int PAINT_KIND_ROAD_MAJOR = ${KIND_CODE.road_major};
const int PAINT_KIND_ROAD_MINOR = ${KIND_CODE.road_minor};
const int PAINT_KIND_RAILWAY = ${KIND_CODE.railway};
const int PAINT_KIND_RIVER = ${KIND_CODE.river};
const int PAINT_KIND_LAKE = ${KIND_CODE.lake};
const int PAINT_KIND_PARKING = ${KIND_CODE.parking};
const int PAINT_KIND_PISTE = ${KIND_CODE.piste};
const int PAINT_KIND_NORDIC = ${KIND_CODE.nordic};
const int PAINT_INFRA_KINDS = ${INFRA_KINDS.length};
const int PAINT_DIFFICULTY_FREERIDE = ${DIFFICULTY_CODE.freeride};
const int PAINT_DIFFICULTY_MASK = ${PAINT_G.difficultyMask};
const int PAINT_HALF_WIDTH_SHIFT = ${PAINT_G.halfWidthShift};
const float PAINT_FINEST_PIXEL = ${glslFloat(FINEST_MASK_PIXEL_M)};
const int PAINT_FLAG_GROOMED = ${PAINT_FLAG.groomed};
const int PAINT_FLAG_CLASSIC = ${PAINT_FLAG.classic};
const int PAINT_FLAG_SKATING = ${PAINT_FLAG.skating};
const float PAINT_SDF_NONE = ${glslFloat(decodeSdf(0))};
const float PAINT_EDGE_BAND = ${glslFloat(EDGE_BAND_M)};
const float PAINT_HALF_MIN_WIDTH[${HALF_MIN_WIDTH.length}] = float[](${HALF_MIN_WIDTH.map(glslFloat).join(', ')});
const float PAINT_FIXED_HALF_WIDTH[${FIXED_HALF_WIDTH.length}] = float[](${FIXED_HALF_WIDTH.map(glslFloat).join(', ')});
const vec3 PAINT_EDGE[${Object.keys(DIFFICULTY_CODE).length}] = vec3[](${byCode(DIFFICULTY_CODE, (k) => linear(PAINT_COLOURS.edge[k])).join(', ')});
const vec3 PAINT_INFRA[${INFRA_KINDS.length}] = vec3[](${INFRA_KINDS.map((k) => linear(INFRA_COLOUR[k])).join(', ')});
const vec3 PAINT_GROOMED = ${linear(PAINT_COLOURS.groomed)};
const vec3 PAINT_NORDIC = ${linear(PAINT_COLOURS.nordic)};
const vec3 PAINT_SNOW_BANK = ${linear('#dfe6ee')};
const vec3 PAINT_RAIL = ${linear('#2a2a2c')};
const vec3 PAINT_FROST = ${linear('#b8cad6')};
const vec3 PAINT_DRIFT = ${linear('#eef4fa')};
const vec3 PAINT_BAY_LINE = ${linear('#d8dde2')};
${MASK_CODE_GLSL}

// paintThresholdM of formats.ts for a kind of narrowest half width halfMin, and for a kind code, at mask pixel size s.
float paintThresholdAt(float halfMin, float s) { return min(0.0, halfMin - ${glslFloat(THRESHOLD_PIXEL_SHARE)} * s); }
float paintThreshold(int kind, float s) { return paintThresholdAt(PAINT_HALF_MIN_WIDTH[kind], s); }

// The lowest threshold any snow, or any infrastructure, kind has at pixel size s: below it nothing is drawn.
float paintReachSnow(float s) { return min(paintThreshold(PAINT_KIND_PISTE, s), paintThreshold(PAINT_KIND_NORDIC, s)); }
float paintReachInfra(float s) {
  float r = 0.0;
  for (int k = 1; k < PAINT_INFRA_KINDS; k++) r = min(r, paintThreshold(k, s));
  return r;
}

// Bilinear sdfSnow and sdfInfra, in metres, of mask m at this fragment (one filtered fetch).
vec2 paintDistances(vec4 m) {
  if (m.x < 0.0) return vec2(PAINT_SDF_NONE);
  vec2 uv = ((vTerrainPos.xz - m.yz) / m.w + 1.0) / ${glslFloat(MASK_SAMPLES)};
  return (textureLod(uMasks, vec3(uv, m.x), 0.0).ba * 255.0 - ${glslFloat(SDF_ZERO)}) * ${glslFloat(SDF_UNIT)};
}

// A mask pixel's four bytes, and a paint-info entry (kind code, difficulty code, flags, highlight), as integers.
ivec4 paintTexel(ivec3 p) { return ivec4(texelFetch(uMasks, p, 0) * 255.0 + 0.5); }
ivec4 paintEntry(int id) { return ivec4(texelFetch(uPaintInfo, ivec2(id % ${PAINT_INFO_WIDTH}, id / ${PAINT_INFO_WIDTH}), 0) * 255.0 + 0.5); }

// What one mask level says at this fragment, from its four nearest pixels.
struct PaintLevel {
  float snow;      // 1 if one of the four carries a snow code
  float snowThr;   // the drawing threshold of the four snow codes, with the bilinear weights
  vec4 edge;       // difficulty colour, and 1 for pistes (which have a band), 0 for tracks
  vec4 base;       // groomed or track colour, and its share (0: an ungroomed piste keeps the ground's colour)
  vec4 style;      // corduroy, freeride dashes, track-set classic, track-set skating
  float halfW;     // half the ribbon's width (m; areas: PAINT_G.halfWidthMax)
  vec2 snowGrad;   // gradient of the bilinear sdfSnow (per metre)
  float infra;     // 1 if one of the four carries an infrastructure code
  int infraKind;   // the kind with the largest bilinear weight among the four
  float infraShare;  // its share of the weight
  vec3 infraBase;  // the four kinds' colours with the bilinear weights
  float infraThr;  // and their thresholds
  float infraHalf; // and half their fixed widths (PAINT_FIXED_HALF_WIDTH)
  vec2 infraGrad;
};

void paintAddEntry(inout PaintLevel L, ivec4 e, float w, float s) {
  bool piste = e.x == PAINT_KIND_PISTE;
  int difficulty = e.y & PAINT_DIFFICULTY_MASK;
  L.snowThr += w * paintThreshold(e.x, s);
  float groomed = (e.z & PAINT_FLAG_GROOMED) != 0 ? 1.0 : 0.0;
  L.edge += w * vec4(PAINT_EDGE[difficulty], piste ? 1.0 : 0.0);
  L.base += w * (piste ? vec4(PAINT_GROOMED, groomed) : vec4(PAINT_NORDIC, 1.0));
  L.halfW += w * float(e.y >> PAINT_HALF_WIDTH_SHIFT);
  L.style += w * (piste ? vec4(groomed, difficulty == PAINT_DIFFICULTY_FREERIDE ? 1.0 : 0.0, 0.0, 0.0)
    : vec4(0.0, 0.0, (e.z & PAINT_FLAG_CLASSIC) != 0 ? 1.0 : 0.0, (e.z & PAINT_FLAG_SKATING) != 0 ? 1.0 : 0.0));
}

PaintLevel paintLevel(vec4 m) {
  PaintLevel L = PaintLevel(0.0, 0.0, vec4(0.0), vec4(0.0), vec4(0.0), 0.0, vec2(0.0), 0.0, 0, 0.0, vec3(0.0), 0.0, 0.0, vec2(0.0));
  if (m.x < 0.0) return L;
  // Pixel (c, r) is centred at (c + 0.5) * s from the tile's corner and stored at c + 1.
  vec2 u = (vTerrainPos.xz - m.yz) / m.w + 0.5;
  vec2 i0 = floor(u);
  vec2 t = u - i0;
  ivec3 b = ivec3(clamp(ivec2(i0), ivec2(0), ivec2(${MASK_SAMPLES - 2})), int(m.x + 0.5));
  ivec4 p00 = paintTexel(b);
  ivec4 p10 = paintTexel(b + ivec3(1, 0, 0));
  ivec4 p01 = paintTexel(b + ivec3(0, 1, 0));
  ivec4 p11 = paintTexel(b + ivec3(1, 1, 0));
  vec4 wq = vec4((1.0 - t.x) * (1.0 - t.y), t.x * (1.0 - t.y), (1.0 - t.x) * t.y, t.x * t.y);

  // Snow: the four ids' looks with the bilinear weights, one paint-info fetch per distinct id.
  int s00 = paintSnowId(p00);
  int s10 = paintSnowId(p10);
  int s01 = paintSnowId(p01);
  int s11 = paintSnowId(p11);
  if ((s00 | s10 | s01 | s11) != 0) {
    ivec4 e00 = ivec4(0), e10 = ivec4(0), e01 = ivec4(0), e11 = ivec4(0);
    float sum = 0.0;
    if (s00 != 0) { e00 = paintEntry(s00); paintAddEntry(L, e00, wq.x, m.w); sum += wq.x; }
    if (s10 != 0) { e10 = s10 == s00 ? e00 : paintEntry(s10); paintAddEntry(L, e10, wq.y, m.w); sum += wq.y; }
    if (s01 != 0) { e01 = s01 == s00 ? e00 : s01 == s10 ? e10 : paintEntry(s01); paintAddEntry(L, e01, wq.z, m.w); sum += wq.z; }
    if (s11 != 0) {
      e11 = s11 == s00 ? e00 : s11 == s10 ? e10 : s11 == s01 ? e01 : paintEntry(s11);
      paintAddEntry(L, e11, wq.w, m.w);
      sum += wq.w;
    }
    float inv = 1.0 / max(sum, 1e-6);
    L.edge *= inv;
    L.base *= inv;
    L.style *= inv;
    L.halfW *= inv;
    L.snow = 1.0;
    L.snowThr *= inv;
    vec4 z = vec4(p00.z, p10.z, p01.z, p11.z);
    L.snowGrad = vec2(mix(z.y - z.x, z.w - z.z, t.y), mix(z.z - z.x, z.w - z.y, t.x)) * ${glslFloat(SDF_UNIT)} / m.w;
  }

  // Infrastructure: the four kinds' colours and thresholds with the bilinear weights, as for snow (where two kinds meet,
  // the kind of the nearest pixel would step along the pixel grid); the look of the kind that weighs most.
  ivec4 k = ivec4(paintInfraKind(p00), paintInfraKind(p10), paintInfraKind(p01), paintInfraKind(p11));
  if (k != ivec4(0)) {
    vec4 wk = wq * vec4(notEqual(k, ivec4(0)));
    float sum = wk.x + wk.y + wk.z + wk.w;
    // Each pixel's kind's total weight among the four.
    vec4 same = vec4(
      dot(wk, vec4(equal(k, ivec4(k.x)))), dot(wk, vec4(equal(k, ivec4(k.y)))),
      dot(wk, vec4(equal(k, ivec4(k.z)))), dot(wk, vec4(equal(k, ivec4(k.w)))));
    int top = 0;
    float best = same.x;
    if (same.y > best) { top = 1; best = same.y; }
    if (same.z > best) { top = 2; best = same.z; }
    if (same.w > best) { top = 3; best = same.w; }
    L.infra = 1.0;
    L.infraKind = k[top];
    L.infraShare = best / sum;
    L.infraBase = (wk.x * PAINT_INFRA[k.x] + wk.y * PAINT_INFRA[k.y] + wk.z * PAINT_INFRA[k.z] + wk.w * PAINT_INFRA[k.w]) / sum;
    L.infraThr = (wk.x * paintThreshold(k.x, m.w) + wk.y * paintThreshold(k.y, m.w) + wk.z * paintThreshold(k.z, m.w)
      + wk.w * paintThreshold(k.w, m.w)) / sum;
    L.infraHalf = dot(wk, vec4(PAINT_FIXED_HALF_WIDTH[k.x], PAINT_FIXED_HALF_WIDTH[k.y], PAINT_FIXED_HALF_WIDTH[k.z],
      PAINT_FIXED_HALF_WIDTH[k.w])) / sum;
    vec4 z = vec4(p00.w, p10.w, p01.w, p11.w);
    L.infraGrad = vec2(mix(z.y - z.x, z.w - z.z, t.y), mix(z.z - z.x, z.w - z.y, t.x)) * ${glslFloat(SDF_UNIT)} / m.w;
  }
  return L;
}

// How much a band d < width (from an edge, d = 0) covers, seen at fw metres per pixel: where it would be thinner than
// 1.25 pixels it is widened to that and dimmed by as much, down to floorStrength, so it neither flickers nor vanishes.
float paintBand(float d, float width, float fw, float floorStrength) {
  float wide = max(width, 1.25 * fw);
  float strength = mix(floorStrength, 1.0, width / wide);
  return strength * (1.0 - smoothstep(wide - 0.5 * fw, wide + 0.5 * fw, d));
}

// A line of half width h at distance x from its middle, seen at fw metres per pixel: never thinner than 1.5 pixels; a
// thinner one is widened and dimmed in proportion, so it does not break into beads.
float paintLine(float x, float h, float fw) {
  float hw = max(h, 0.75 * fw);
  return (h / hw) * (1.0 - smoothstep(hw - 0.5 * fw, hw + 0.5 * fw, x));
}

// A coordinate along an edge, from the edge's direction (the gradient of its distance) rounded to 10 degrees, so that
// it is straight wherever the edge is (a coordinate that turned with the edge would race at kilometres from the
// origin); it jumps where the rounded direction changes, so it suits straight edges only (a car park's). Returns the
// coordinate, and the footprint of a pixel along it.
vec2 paintAlong(vec2 grad, vec2 dpx, vec2 dpy) {
  float a = (dot(grad, grad) > 1e-8 ? atan(grad.y, grad.x) : 0.0) + 1.5707963;
  a = floor(a / 0.17453293 + 0.5) * 0.17453293;
  vec2 t = vec2(cos(a), sin(a));
  return vec2(dot(vTerrainPos.xz, t), abs(dot(dpx, t)) + abs(dot(dpy, t)));
}

// How far the bilinear distance d can be trusted as the distance to the true edge: its gradient has length 1 there. On
// a ribbon narrower than a few mask pixels, and on the ridge along a ribbon's middle, it is shorter, and detail laid
// out by d would show the pixel grid; detail placed by d fades out there.
float paintTrust(vec2 grad) { return smoothstep(0.75, 0.92, length(grad)); }

// Snow paint over the ground's colour: the groomed or track colour, its fine detail, and the difficulty band. d: the
// distance from the true edge, thr: the drawing threshold (the drawn edge), fw: how much d changes over a pixel, s: the
// mask pixel size, halfW: half the ribbon's width (areas: PAINT_G.halfWidthMax).
vec3 paintSnowLook(vec3 albedo, float d, float thr, float fw, float s, float halfW, vec4 edge, vec4 base, vec4 style,
    vec2 grad, vec2 dpx, vec2 dpy) {
  vec3 c = mix(albedo, base.rgb, base.a);
  // Where the band is drawn at its width on the ground, it starts at the drawn edge, which lies outside the true one by
  // the threshold (0.5 m at the finest mask): it is EDGE_BAND_M wide as drawn. Once it is widened in screen space it
  // starts at the true edge, as it always did: far away the drawn edge's offset adds to its width.
  float d0 = thr * (1.0 - smoothstep(0.5, 1.0, 1.25 * fw / PAINT_EDGE_BAND));
  // The ridge along a ribbon's middle: between mask pixels, d reads up to half a pixel lower there than halfW.
  float ridge = halfW - 0.5 * s;
  if (uPaintDetail > 0.5 && fw < 0.2) {
    // Corduroy: the groomer's ridges run with the piste (lines of equal d), 0.45 m apart across it, gone once a pixel
    // spans 0.15 m. They end before the ribbon's ridge (on an area: before the distances' range ends, and where d stops
    // growing, on its ridges), each along a line of equal d, so they leave no blocks of the pixel grid; and they fade in
    // beside the band, where the 0.25 m steps of the distances would bend them most against the band's edge.
    float area = smoothstep(25.0, 30.0, halfW);
    float end = min(ridge, 28.0);
    float cord = style.x * (1.0 - smoothstep(0.075, 0.15, fw)) * smoothstep(PAINT_EDGE_BAND + 0.4, PAINT_EDGE_BAND + 2.4, d - d0)
      * (1.0 - smoothstep(end - 2.0, end, d)) * mix(1.0, paintTrust(grad), area);
    if (cord > 0.0) c *= 1.0 - 0.05 * cord * (0.5 + 0.5 * cos(6.2831853 * d / 0.45));
    // Track-set snow: a faint, even grain. A 4 m track is narrower than a mask pixel at every level, so nothing inside
    // it (grooves, the skating lane) can be placed by d: lines laid along its contours wander with the pixel grid.
    float grain = (style.z + style.w > 0.0 ? 1.0 : 0.0) * (1.0 - smoothstep(0.05, 0.12, fw));
    if (grain > 0.0) c *= 1.0 - 0.035 * grain * terrainNoise(vTerrainPos.xz / 0.35);
  }
  float band = paintBand(d - d0, PAINT_EDGE_BAND, fw, ${glslFloat(FAR_BAND_STRENGTH)});
  // A ribbon too narrow, as drawn, to hold a band along each edge and a middle (the ridge's dips would cross the band's
  // inner edge and bead it) is filled with a paler difficulty colour instead. How much is decided by the ribbon's width,
  // the mask pixel and the pixel on screen alone, so it changes smoothly with distance and never along a ribbon.
  float room = ridge - d0 - max(PAINT_EDGE_BAND, 1.25 * fw);
  float lo = 0.5 * fw + 0.5;
  float amount = mix(band, ${glslFloat(FILL_STRENGTH)}, 1.0 - smoothstep(lo, lo + max(1.5, 2.0 * fw), room));
  if (style.y > 0.0) {
    // Freeride: the band broken into irregular dashes, about 60 % on, where a smooth noise over the ground exceeds a
    // level; the noise is fixed to the ground, so the dashes do not shift where the edge turns. An even 60 % where the
    // noise's cells would span under 4 pixels.
    float spread = length(dpx) + length(dpy);
    float n = terrainNoise(vTerrainPos.xz / ${glslFloat(DASH_CELL_M)});
    float aa = 0.75 * spread / ${glslFloat(DASH_CELL_M)};
    float dash = smoothstep(${glslFloat(DASH_LEVEL)} - aa, ${glslFloat(DASH_LEVEL)} + aa, n);
    dash = mix(dash, 0.6, smoothstep(0.25, 0.5, spread / ${glslFloat(DASH_CELL_M)}));
    amount *= mix(1.0, dash, style.y);
  }
  return mix(c, edge.rgb, edge.a * amount);
}

// How surely a band of the given width along the edges of a ribbon of a kind fits inside it, at mask pixel size s:
// between pixels the bilinear d on a ribbon's middle reads up to half a pixel low, so on a ribbon only a pixel or two
// wide a band measured from the edge would fill the whole ribbon in patches along it.
float paintRoom(int kind, float s, float band) { return smoothstep(1.5 * band, 2.5 * band, PAINT_HALF_MIN_WIDTH[kind] - 0.5 * s); }

// Infrastructure of a kind over the ground: its colour and look at distance d from its true edge; s: the mask pixel size.
vec3 paintInfraLook(int kind, vec3 base, float d, float fw, float s, vec2 grad, vec2 dpx, vec2 dpy) {
  vec3 c = base;
  bool fine = uPaintDetail > 0.5;
  vec2 xz = vTerrainPos.xz;
  float spread = length(dpx) + length(dpy);
  if (kind == PAINT_KIND_ROAD_MAJOR || kind == PAINT_KIND_ROAD_MINOR) {
    // A lighter bank of ploughed snow along both edges, where the road is wide enough to hold it and it is over a pixel.
    float bank = paintRoom(kind, s, 0.8) * (1.0 - smoothstep(0.4, 0.8, fw));
    if (bank > 0.0) c = mix(c, PAINT_SNOW_BANK, 0.7 * bank * paintBand(d, 0.8, fw, 0.0));
  } else if (kind == PAINT_KIND_RAILWAY) {
    // Ballast: dark, coarse grain. A 4 m track is narrower than a mask pixel at every level, so its rails cannot be
    // placed by d: lines laid along its contours wander with the pixel grid.
    if (fine) c = mix(c, PAINT_RAIL, 0.35 * terrainNoise(xz / 0.3) * (1.0 - smoothstep(0.04, 0.1, fw)));
  } else if (kind == PAINT_KIND_RIVER) {
    // Frost and shelf ice along the banks, ragged, where the river is wide enough to hold it.
    float frost = 1.0 + 0.8 * (terrainNoise(xz / 3.0) - 0.5) * (1.0 - smoothstep(0.5, 2.0, fw));
    float shelf = paintRoom(kind, s, 1.0) * (1.0 - smoothstep(1.0, 2.0, fw));
    if (shelf > 0.0) c = mix(c, PAINT_FROST, 0.85 * shelf * paintBand(d, frost, fw, 0.0));
  } else if (kind == PAINT_KIND_LAKE) {
    // Ice with snow drifted on it in patches and along the shore; even where a pixel spans metres.
    float drift = smoothstep(0.45, 0.75, terrainFbm(xz / 40.0 + 5.3));
    drift = mix(drift, 0.3, smoothstep(2.0, 8.0, spread));
    c = mix(c, PAINT_DRIFT, 0.65 * drift);
    c = mix(c, PAINT_DRIFT, 0.8 * paintBand(d, 2.5, fw, 0.0));
    if (fine) {
      // Faint cracks: two scales of isolines of noise.
      float n1 = terrainNoise(xz / 14.0);
      float n2 = terrainNoise(xz / 5.0 + 11.0);
      float k1 = 1.0 - smoothstep(0.0, 0.012 + spread / 14.0, abs(n1 - 0.5));
      float k2 = 1.0 - smoothstep(0.0, 0.015 + spread / 5.0, abs(n2 - 0.5));
      float cracks = max(k1, 0.6 * k2) * (1.0 - smoothstep(0.1, 0.4, spread)) * (1.0 - drift);
      c *= 1.0 - 0.12 * cracks;
    }
  } else if (kind == PAINT_KIND_PARKING) {
    // Faint bays: a row along each edge, 5 m deep, 2.5 m wide.
    if (fine && fw < 0.4) {
      vec2 along = paintAlong(grad, dpx, dpy);
      float x = abs(fract(along.x / 2.5) - 0.5) * 2.5;
      float lines = max(paintLine(abs(d - 5.0), 0.06, fw), paintLine(1.25 - x, 0.06, max(along.y, 1e-3)) * step(d, 5.0));
      c = mix(c, PAINT_BAY_LINE, 0.35 * lines * (1.0 - smoothstep(0.2, 0.4, fw)) * paintTrust(grad));
    }
  }
  return c;
}

// How much d changes over a pixel, for the anti-aliasing of a drawn edge: fwidth(d), fw, but no more than the bilinear
// gradient of the four nearest pixels says. Across the middle of a ribbon a pixel or two wide, fwidth spans the ridge of
// d and is large where the ridge dips between mask pixels: the edge's smoothstep would reach the middle there and pale it
// in beads along the ribbon. The cell's own gradient is small on the ridge, so the middle stays solid.
float paintEdgeWidth(float fw, vec2 grad, vec2 dpx, vec2 dpy) {
  return 0.5 * clamp(abs(dot(grad, dpx)) + abs(dot(grad, dpy)), 1e-3, fw);
}

// The paint stage: snow paint over infrastructure paint over the ground's colour (albedo); slopeN is the logic grid's
// slope normal (terrainSlopeNormal), smooth at every level: the drawn normals' detail would fade paint in specks.
vec3 terrainPaint(vec3 albedo, vec3 slopeN) {
  vec2 dpx = dFdx(vTerrainPos.xz);
  vec2 dpy = dFdy(vTerrainPos.xz);
  // The node's two masks (maskBlend in paint.ts).
  float morph = vMaskP.z * clamp(vMorph, 0.0, 1.0);
  float aF = vMaskP.x * (1.0 - morph * vMaskP.y);
  float aC = vMaskP.y * (1.0 - vMaskP.x * (1.0 - morph));
  float presence = aF + aC;
  float toCoarse = presence > 0.0 ? aC / presence : 0.0;
  bool sameTile = vMaskC.x == vMaskF.x;
  bool useF = sameTile || toCoarse < 1.0;
  bool useC = !sameTile && toCoarse > 0.0;
  vec2 dF = useF ? paintDistances(vMaskF) : vec2(PAINT_SDF_NONE);
  vec2 dC = useC ? paintDistances(vMaskC) : dF;
  vec2 d = mix(dF, dC, toCoarse);
  vec2 w = max(fwidth(d), vec2(1e-3));
  float steep = smoothstep(${glslFloat(+Math.cos((STEEP_TO_DEG * Math.PI) / 180).toFixed(5))}, ${glslFloat(+Math.cos((STEEP_FROM_DEG * Math.PI) / 180).toFixed(5))}, slopeN.y);
  float reachS = min(paintReachSnow(vMaskF.w), paintReachSnow(vMaskC.w)) - w.x;
  float reachI = min(paintReachInfra(vMaskF.w), paintReachInfra(vMaskC.w)) - w.y;
  float strength = presence * steep;
  if (strength <= 0.0 || (d.x <= reachS && d.y <= reachI)) return albedo;

  PaintLevel F = paintLevel(useF ? vMaskF : vec4(-1.0));
  PaintLevel C = F;
  if (useC) C = paintLevel(vMaskC);
  vec3 colour = albedo;

  float iF = (1.0 - toCoarse) * F.infra;
  float iC = toCoarse * C.infra;
  if (iF + iC > 0.0) {
    float k = iC / (iF + iC);
    vec2 grad = mix(F.infraGrad, C.infraGrad, k);
    float s = mix(vMaskF.w, vMaskC.w, toCoarse);
    float thr = mix(F.infraThr, C.infraThr, k);
    float aa = paintEdgeWidth(w.y, grad, dpx, dpy);
    // A coarser mask lowers the threshold, and draws a road or railway wider (a railway 6 m wide from the finest mask,
    // 12 m and 24 m from the coarser ones): it is drawn paler by as much, so it looks the same as the mask level changes, but
    // never paler than a pixel's width of it would be (far away, lines stay as dark as a one-pixel line). As much to the
    // eye: the colours mix in linear light, where half the cover darkens snow by less than half (hence ^0.7).
    float halfFixed = mix(F.infraHalf, C.infraHalf, k);
    float pixel = 0.25 * (length(dpx) + length(dpy));   // half a pixel, as a half width
    float ink = max(halfFixed - paintThresholdAt(halfFixed, PAINT_FINEST_PIXEL), pixel) / max(halfFixed - thr, 1e-3);
    paintInfraCover = smoothstep(-aa, aa, d.y - thr) * strength * pow(min(ink, 1.0), 0.7);
    vec3 base = mix(F.infraBase, C.infraBase, k);
    // The look of the kind that weighs most, fading out towards where another kind takes over.
    bool fine = k < 0.5;
    vec3 look = paintInfraLook(fine ? F.infraKind : C.infraKind, base, d.y, w.y, s, grad, dpx, dpy);
    vec3 infra = mix(base, look, smoothstep(0.5, 0.75, fine ? F.infraShare : C.infraShare));
    colour = mix(colour, infra, paintInfraCover);
  }

  float sF = (1.0 - toCoarse) * F.snow;
  float sC = toCoarse * C.snow;
  if (sF + sC > 0.0) {
    float k = sC / (sF + sC);
    vec2 grad = mix(F.snowGrad, C.snowGrad, k);
    float thr = mix(F.snowThr, C.snowThr, k);
    float aa = paintEdgeWidth(w.x, grad, dpx, dpy);
    paintSnowCover = smoothstep(-aa, aa, d.x - thr) * strength;
    float s = mix(vMaskF.w, vMaskC.w, toCoarse);
    vec3 snow = paintSnowLook(albedo, d.x, thr, w.x, s, mix(F.halfW, C.halfW, k), mix(F.edge, C.edge, k), mix(F.base, C.base, k),
      mix(F.style, C.style, k), grad, dpx, dpy);
    colour = mix(colour, snow, paintSnowCover);
  }
  return colour;
}
`;
