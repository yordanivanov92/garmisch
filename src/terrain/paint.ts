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
 * - Where pistes meet, each piste's band and fill are worked out from its own width (paint-info) and then weighted with
 *   the bilinear weights; widths are never blended. The difficulty colour follows how strongly each piste paints.
 * - Where infrastructure kinds meet, the kind is chosen from the codes of the 5 x 5 pixels around the point with cubic
 *   B-spline weights of 1.25 pixels' scale (KIND_SPREAD; the kind's sum against all others', the heavier wins), blended
 *   with the other over about a screen pixel: a smooth boundary, not the pixel grid, and along a pixel staircase a
 *   nearly straight one. Codes are never blended. A railway a pixel or two wide beside another kind is drawn there as
 *   the line through its pixels (their principal axis) at the finest level's width, so its edge beside a street, a road
 *   or a car park is straight, not the staircase where the codes meet.
 * - A node blends its own mask level with its parent's by the vertex morph, so paint changes level as smoothly as the
 *   ground does; a mask tile that arrives late fades in over what was drawn (maskBlend).
 * - The difficulty band widens in screen space once it would be thinner than 1.25 pixels, and pales as it does; it
 *   stops half a pixel short of where d dips on a ribbon's middle, so the middle never shows beads. Close up (the band
 *   over 6 to 10 pixels) it is soft: both edges feathered over a third of it, at most 0.8. A ribbon under about 3 pixels
 *   wide, as drawn, is one even tint of its colour, by its own width and the screen pixel alone.
 * - Freeride dashes are laid along each freeride piste's edge by arc length (freerideDashLines: 6 m on, 4 m off, mitred
 *   at bends), so they stay regular round bends; an even 60 % once a dash would be too short to see.
 * - A road or railway alone in a cell is drawn as a straight line through its four pixels: at its own width, no
 *   thinner than INK_MIN_PX pixels, fainter only below INK_FULL_PX (a railway: RAIL_MIN_PX, RAIL_INK_FLOOR), in its own
 *   colour, at every mask level alike. Where kinds meet, a road's or railway's code counts more on a pixel much wider
 *   than it (pixelPull), so a railway beside a road at the coarse levels is not lost.
 *   Elsewhere paint drawn from a coarser mask is drawn wider by its lower threshold, and roads and railways paler by as
 *   much.
 * - Cross-country tracks are drawn as a trail map draws them: far away a calm line of one colour (TRACK_COLOUR), no
 *   thinner than TRACK_MIN_PX pixels, the same from every mask level; close up a groomed surface with a quiet, soft edge
 *   in that colour; between, the edges grow to the line's colour before the middle fills in, so nearer is never
 *   stronger and never a pale wash (trackAmount). Drawn as a straight line where one fits, from the cells around
 *   (paintTrackAround: line, fit and width run on smoothly from cell to cell); where none does (junctions, tight
 *   bends, tracks merged side by side) from the distances, its fill only (trackInside: no edge band, which the
 *   distances cannot place), paler where a coarser level draws it wider. The line's edge band fades out where its edge
 *   leaves the track's own (a junction), so it never cuts across a track.
 * - A railway's surface wider than a couple of tracks is a snowed-in yard: a light, snow-dusted bed inside a dark rim
 *   (railYard), by its depth inside the union of all infrastructure and inside the railway's own pixels (yardDepth), so
 *   the rim runs along a street or car park beside the yard too, and a line with a street beside it is never a yard;
 *   single lines are drawn as before.
 * - Town streets (road_street) are in the finest mask level only (formats.ts paintedAt): a light, quiet tone, packed
 *   snow and grit over tarmac (PAINT_COLOURS.street), no thinner than STREET_MIN_PX pixels and fainter by as much
 *   (streetLook). Where a node blends level 2 into level 1, which holds none, the two levels' drawings cross-fade where
 *   level 2 draws a street (streetFade, streetHandOver), instead of morphing: the street fades out evenly with distance.
 * - After sunset roads, streets, the railway and car parks take darker night tones (NIGHT_TONES, uPaintNight), so they
 *   keep their contrast against night snow and are not lost among the moon's shadows.
 * - An infrastructure kind code past the shader's table (a newer bake's) draws nothing (paintKnownKind), nor does a kind
 *   the mask level does not paint (a street code at level 1 or 0).
 * - Paint fades out on steep ground by the logic grid's slope (smooth), not by the drawn normals' detail: infrastructure
 *   from 50° to 65°; snow paint (no piste or track is that steep) is gone at 68° (softened over a few pixels, never from
 *   below 65°) of the steepest slope within 10 m, smoothed (terrainMaterial.ts snowPaintSlope), so a piste mapped over a
 *   cliff's lip ends at the lip on a smooth line.
 * - Fine detail (corduroy, cracks, the grain of tracks and ballast) is drawn only where a pixel is small enough to
 *   show it and d can be trusted, and not at all at quality low. Tracks and railways (4 m) are narrower than a mask pixel
 *   at every level, so nothing inside them is placed by d: no grooves, no skating lane, no rails, only an even grain.
 *
 * Texture fetches per fragment of a node with a mask: one filtered fetch per mask level sampled (one, or two where the
 * morph blends two levels); where paint can be drawn, also four integer fetches of the nearest pixels per level and
 * one paint-info fetch per distinct snow id among them (usually one); where two infrastructure kinds meet, and on a
 * railway alone among the four more than RAIL_YARD_FROM_M - 1 m inside the union (a yard), 21 more integer fetches for the
 * kind's share (paintKindShare: the 5 x 5 nearest, of which the four nearest are read already);
 * where a track's pixel is among the four, 21 more integer fetches per level for its line (paintTrackAround: the 5 x 5
 * nearest) and a paint-info fetch for each snow id among the 3 x 3 nearest not among the four's (usually none); on a
 * freeride piste close enough for dashes, one fetch per freeride segment (at most FREERIDE_MAX_SEGMENTS) and one more
 * for the nearest. The night tones, the streets' width and their cross-fade read nothing more.
 * "Where paint can be drawn": d within its levels' reach of a kind's edge (paintReachSnow, paintReachInfra), and for
 * snow also within the widest a track can be drawn on screen (paintTrackReach): that is lower than the levels' own reach
 * only where a pixel spans more than about 2.6, 5.3 or 10.6 m (mask levels of 5, 10 and 20 m), and is near any snow
 * paint's edge then, pistes' too; it never goes below the distances' stored range, so the early-out still fires there
 * away from paint.
 */
import { Color } from 'three';
import {
  INFRA_KINDS, levelSpacing, MASK_LEVELS, MASK_SAMPLES, PAINT_MAX_PIXEL_M, PAINT_MIN_WIDTH_M, SDF_UNIT, SDF_ZERO, paintedAt, tileSize, type Difficulty,
  type MapFeatures, type PaintKind,
} from '../data/formats';
import { DataError } from '../data/load';
import { FADE_SECONDS } from './cdlod';

export const PAINT_COLOURS = {
  groomed: '#f9fcff', nordic: '#c8dcef', road: '#8d949c', railway: '#5b5552', ice: '#d4e8f3', river: '#2f4b5c', parking: '#a7adb4',
  // Town streets: packed snow and grit over tarmac, lighter and quieter than a road, warmer than a car park.
  street: '#bdb2a1',
  // unknown: '#8a96a8' darkened by 3 per channel, so that it stands out from groomed snow (WCAG contrast 3.0, was 2.9).
  edge: { novice: '#2b6fd6', easy: '#2b6fd6', intermediate: '#d63a34', advanced: '#1d1f24', expert: '#1d1f24', freeride: '#e8891c', unknown: '#8793a5' },
} as const;
/**
 * A cross-country track's colour, as a trail map draws its tracks: a calm line far away, a quiet edge close up
 * (trackAmount). Violet: no piste difficulty's colour, no road's grey, not the river's dark teal, not the forest's green.
 */
export const TRACK_COLOUR = '#ab3fc8';
/** Difficulty-coloured band inside a piste's outer edge, in metres. */
export const EDGE_BAND_M = 1.6;

/** Paint kind codes. The infrastructure kinds' codes are their INFRA_KINDS indices, the codes the masks store. */
export const KIND_CODE: Record<PaintKind, number> = {
  none: 0, road_major: 1, road_minor: 2, railway: 3, river: 4, lake: 5, parking: 6, road_street: 7, piste: 8, nordic: 9,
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

/**
 * An infrastructure kind code as the shader draws it (paintKnownKind) from a mask of pixel size pixelM (the finest by
 * default): a code beyond INFRA_KINDS, from a bake newer than this build, is none, so it draws nothing (and never indexes
 * past the shader's tables); so is a kind the masks of that pixel size do not paint (formats.ts paintedAt: streets at
 * levels 1 and 0), should one ever hold it.
 */
export function knownInfraKind(code: number, pixelM: number = levelSpacing(MASK_LEVELS - 1)): number {
  return code < INFRA_KINDS.length && paintedAt(INFRA_KINDS[code], pixelM) ? code : 0;
}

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

/**
 * How strongly a piste's difficulty colour lies at distance d (m) from its true edge, as the shader draws it
 * (paintPisteAmount): halfW its own id's half width, fw how much d changes over a screen pixel, pxm the metres a screen
 * pixel spans on the map, s the mask pixel, viewPx the metres a screen pixel spans at that distance, square on (the
 * shader's paintViewPixel). The band runs from the drawn edge inward, EDGE_BAND_M wide (wider where that is under 1.25
 * pixels, and paler where the screen pixel is wider than it), but stops short of the ribbon's middle, where d dips between
 * mask pixels; close up it is soft. A ribbon under about 3 pixels wide is filled evenly with the band's colour
 * (FILL_FULL_PX, FILL_NONE_PX).
 */
export function pisteAmount(halfW: number, d: number, fw: number, pxm: number, s: number, viewPx = pxm): number {
  const smooth = (e0: number, e1: number, x: number) => {
    const t = Math.min(1, Math.max(0, (x - e0) / (e1 - e0)));
    return t * t * (3 - 2 * t);
  };
  const thr = thresholdLikeShader(KIND_CODE.piste, s);
  const strengthAt = (px: number) => FAR_BAND_STRENGTH + (1 - FAR_BAND_STRENGTH) * (EDGE_BAND_M / Math.max(EDGE_BAND_M, 1.25 * px));
  const wide = Math.max(EDGE_BAND_M, 1.25 * fw);
  const d0 = thr * (1 - smooth(0.5, 1, (1.25 * pxm) / EDGE_BAND_M));
  const top = Math.min(d0 + wide, halfW - 0.5 * s - 0.5 * pxm);
  const hard = strengthAt(pxm) * (1 - smooth(top - 0.5 * fw, top + 0.5 * fw, d));
  const f = EDGE_BAND_M / 3;
  const x = d - d0;
  const soft = BAND_SOFT_PEAK * smooth(0, f, x) * (1 - smooth(EDGE_BAND_M - f, EDGE_BAND_M, x));
  const softPx = EDGE_BAND_M / Math.max(pxm, BAND_SOFT_VIEW_SHARE * viewPx);
  const band = hard + (soft - hard) * smooth(BAND_SOFT_FROM_PX, BAND_SOFT_TO_PX, softPx);
  const fill = 1 - smooth(FILL_FULL_PX, FILL_NONE_PX, (2 * (halfW - thr)) / pxm);
  return Math.max(band, strengthAt(pxm) * fill);
}

/**
 * A cross-country track's half width as drawn, from every mask level alike: its width at the finest level (4 m drawn
 * 6 m wide there), but no thinner on screen than TRACK_MIN_PX pixels. q: how many metres of the distance across the
 * track one screen pixel spans (in the shader: the screen gradient of the distance from its centreline).
 */
export function trackHalfWidth(q: number): number {
  return Math.max(TRACK_LINE_HALF, 0.5 * TRACK_MIN_PX * q);
}

/** GLSL's smoothstep. */
function smooth(e0: number, e1: number, x: number): number {
  const t = Math.min(1, Math.max(0, (x - e0) / (e1 - e0)));
  return t * t * (3 - 2 * t);
}

/** How far a track's look is from its close look to its far line (0 to 1), by the line's width on screen in pixels. */
function trackFar(linePx: number): number {
  return 1 - smooth(TRACK_FAR_FULL_PX, TRACK_FAR_NONE_PX, linePx);
}

/**
 * How strongly a cross-country track's colour lies all over it, whatever its edge does (paintTrackInside): nothing close
 * up, all of it where the line is narrow on screen (under TRACK_FAR_FULL_PX pixels: a calm line of one colour), filling in
 * once the edges have grown strong.
 */
export function trackInside(linePx: number): number {
  return smooth(0.3, 1, trackFar(linePx));
}

/** The strongest colour of a track's edge band at a line width of linePx pixels: TRACK_EDGE_PEAK close up, rising to full. */
function trackPeak(linePx: number): number {
  return TRACK_EDGE_PEAK + (1 - TRACK_EDGE_PEAK) * smooth(0, 0.5, trackFar(linePx));
}

/**
 * How wide a track's edge band is (m): TRACK_EDGE_M, at least TRACK_EDGE_MIN_PX pixels, but no more than half its half
 * width: its middle is always its fill alone, so where the band fades out (a junction) the middle stays as it was.
 */
function trackRoom(half: number, q: number): number {
  return Math.min(Math.max(TRACK_EDGE_M, TRACK_EDGE_MIN_PX * q), 0.5 * half);
}

/**
 * How strongly a cross-country track's colour lies at e metres inside its drawn edge, as the shader draws it
 * (paintTrackAmount): half its half width as drawn, q as for trackHalfWidth, linePx the line's width on screen in
 * pixels (the shader measures it by the pixel's size, which runs on smoothly where the distances' direction turns), keep
 * how far its edge band can be trusted (1 on a straight line; less where the line's edge leaves the track's own, at a
 * junction: the band fades out there, never cuts across the track). Far away (the line under TRACK_FAR_FULL_PX pixels
 * wide) one even colour over all of it: a calm line. Close up (over TRACK_FAR_NONE_PX) a quiet, soft band along its
 * edges, TRACK_EDGE_M wide (at least TRACK_EDGE_MIN_PX pixels), rising over a third of it and fading inwards over the
 * rest, at most TRACK_EDGE_PEAK: the groomed surface keeps its shape. Between, the edges grow to the line's full colour
 * first, then the middle fills in: always a line or its edges, never the far line's colour spread thin over a wide
 * track, and nearer never stronger.
 */
export function trackAmount(e: number, half: number, q: number, linePx = (2 * half) / q, keep = 1): number {
  const room = trackRoom(half, q);
  const f = Math.max(room / 3, 1e-3);
  const band = keep * trackPeak(linePx) * smooth(0, f, e) * (1 - smooth(f, room, e));
  return band + (1 - band) * trackInside(linePx);
}

/**
 * How far outside a snow paint's edge (in distance metres) the early-out lets fragments through for a track drawn
 * TRACK_MIN_PX pixels wide (paintTrackReach): to the widest line's edge, for a pixel px metres across; no lower than the
 * distances' stored range (less two metres), where they read at their stored end and say nothing.
 */
export function trackReach(px: number): number {
  return Math.max(HALF_MIN_WIDTH[KIND_CODE.nordic] - trackHalfWidth(px), TRACK_REACH_FLOOR);
}

/**
 * The ground paint's tones after sunset, by infrastructure kind: unlit ground under moonlight, so darker than by day,
 * never lighter. Night snow is a mid blue, and the moon's shadows on it a darker blue very near the day's road grey as
 * moonlight draws it: roads, the railway and car parks drawn in their day tones read as shadows and are lost. Darker,
 * they keep their contrast against night snow (tests/unit/paint.test.ts measures it as the lighting and tone mapping
 * draw it) and their order: the railway darkest, then roads, then car parks.
 */
export const NIGHT_TONES = { road: '#5e6670', railway: '#4f4a48', parking: '#7a828c', street: '#86817a' } as const;

/** How far the paint has gone over to its night tones, by the sun's elevation: none at sunset, all of it 6° below. */
export function paintNightShare(sunElevationRad: number): number {
  return Math.min(1, Math.max(0, -sunElevationRad / (6 * Math.PI / 180)));
}

/**
 * How much of a railway's surface is drawn as a snowed-in yard at distance d (m) inside its true edge: none within
 * RAIL_YARD_FROM_M of the edge, all of it beyond RAIL_YARD_TO_M. A single line (4 m, d never over 2 m) or two lines
 * side by side (d up to about 4 m) never, nor a stop's few tracks with their platform (the Hausberg stop, 26 m: d up to
 * 9 m, where a bed from 5 m in showed as a ragged pale streak along the middle); a station yard tens of metres wide,
 * inside a dark rim.
 */
export function railYard(d: number): number {
  const t = Math.min(1, Math.max(0, (d - RAIL_YARD_FROM_M) / (RAIL_YARD_TO_M - RAIL_YARD_FROM_M)));
  return t * t * (3 - 2 * t);
}

/**
 * Where infrastructure kinds meet, each pixel's kind counts by a cubic B-spline of KIND_SPREAD pixels' scale around
 * the point: over the 5 x 5 pixels nearest it. At the B-spline's own scale (the 4 x 4 nearest) a boundary along a pixel
 * staircase (a railway beside a street, one pixel over every two rows) still waved by a quarter of a pixel; at this
 * scale by a fiftieth.
 */
export const KIND_SPREAD = 1.25;
/** The weight of a pixel y pixels from the point, along one axis (paintKindWeight). */
export function kindWeight(y: number): number {
  const u = Math.abs(y) / KIND_SPREAD;
  return u < 1 ? (4 - 6 * u * u + 3 * u ** 3) / 6 : u < 2 ? (2 - u) ** 3 / 6 : 0;
}
/** The pixels (c, r) a point at p (pixel (c, r) centred at (c, r)) weighs, with their weights: the 5 x 5 nearest. */
function kindWindow(p: readonly [number, number]): { c: number; r: number; w: number }[] {
  const [nc, nr] = [Math.round(p[0]), Math.round(p[1])];
  const out: { c: number; r: number; w: number }[] = [];
  for (let j = -2; j <= 2; j++) for (let i = -2; i <= 2; i++) {
    out.push({ c: nc + i, r: nr + j, w: kindWeight(nc + i - p[0]) * kindWeight(nr + j - p[1]) });
  }
  return out;
}

/**
 * The share of a kind at x pixels inside it from a straight edge along the pixel grid (between two rows of pixels), by
 * the weights of paintKindShare: one half on the edge, one from 2 pixels in (paintEdgeShare).
 */
export function edgeShare(x: number): number {
  const r = kindWeight(0.5 - x) + kindWeight(1.5 - x) + kindWeight(2.5 - x) + kindWeight(3.5 - x);
  const o = kindWeight(-0.5 - x) + kindWeight(-1.5 - x);
  return r / (r + o);
}

/**
 * How far inside a kind a point lies from where it meets other kinds, in mask pixels, from the kind's share among the
 * 5 x 5 nearest pixels (paintKindShare): edgeShare's inverse, 0 at a share of one half, 2 at a share of one (no other
 * kind weighs on the point). paintKindDepth in the shader: the same bisection.
 */
export function kindDepth(share: number): number {
  if (share <= 0.5) return 0;
  let [lo, hi] = [0, 2];
  for (let i = 0; i < KIND_DEPTH_STEPS; i++) {
    const m = 0.5 * (lo + hi);
    if (edgeShare(m) < share) lo = m;
    else hi = m;
  }
  return 0.5 * (lo + hi);
}
const KIND_DEPTH_STEPS = 12;

/**
 * The depth (m) by which a railway's surface is told a yard (railYard): its distance d inside the union of all
 * infrastructure, but no more than its depth inside the railway's own pixels where other kinds lie beside it (a street,
 * a road, a car park: the union runs on into them), from the railway's share among the 5 x 5 nearest pixels against all
 * other kinds (kindDepth, mask pixel s m); where none weighs on the point, d alone, reached smoothly.
 * paintYardDepth in the shader.
 */
export function yardDepth(d: number, share: number, s: number): number {
  const t = Math.min(1, Math.max(0, (share - 0.98) / 0.02));
  const free = t * t * (3 - 2 * t);
  return Math.min(d, s * kindDepth(share)) * (1 - free) + d * free;
}

/**
 * The railway's share among the pixels around a point (kindAt(c, r): the kind of pixel (c, r), centred at (c, r); the
 * point at p) against every other kind, each pixel counted by its kind's pull at mask pixel s (paintKindShare); 1 where
 * no other kind weighs on it.
 */
export function railShare(kindAt: (c: number, r: number) => number, p: readonly [number, number], s = MASK_PIXEL_FINEST): number {
  let rail = 0;
  let other = 0;
  for (const { c, r, w } of kindWindow(p)) {
    const k = knownInfraKind(kindAt(c, r), s);
    if (k === KIND_CODE.railway) rail += pixelPull(k, s) * w;
    else if (k !== 0) other += pixelPull(k, s) * w;
  }
  return rail / Math.max(rail + other, 1e-12);
}

/** How much of a railway's surface is drawn as a yard at union depth d among those kinds, as the shader draws it. */
export function yardAmount(d: number, kindAt: (c: number, r: number) => number, p: readonly [number, number], s = MASK_PIXEL_FINEST): number {
  return railYard(yardDepth(d, railShare(kindAt, p, s), s));
}

/**
 * How much of a street the finest mask level draws as a node blends it into level 1 (toCoarse: the coarse level's
 * share, maskBlend), where level 1 holds no streets: all of it at 0, none at 1, falling smoothly and never rising
 * between. paintStreetFade in the shader.
 */
export function streetFade(toCoarse: number): number {
  const t = Math.min(1, Math.max(0, toCoarse));
  return 1 - t * t * (3 - 2 * t);
}

/**
 * How much infrastructure is drawn where a street lies, cross-fading level 2's drawing (coverF) into level 1's (coverC,
 * which holds no streets) by streetFade: where level 1 draws nothing it falls to none, never rising; at toCoarse 1 it is
 * level 1's alone, so nothing changes when the node stops sampling level 2.
 */
export function streetHandOver(coverF: number, coverC: number, toCoarse: number): number {
  const f = streetFade(toCoarse);
  return f * coverF + (1 - f) * coverC;
}

/** Share of a mask pixel a road's or railway's half width must reach for its code to count as one pixel (pixelPull). */
const PULL_SHARE = 0.25;
/** The finest mask pixel, in metres. */
const MASK_PIXEL_FINEST = levelSpacing(MASK_LEVELS - 1);

/**
 * How strongly a pixel of kind code k counts where kinds meet, at mask pixel s metres (paintPull in the shader): a road
 * or railway much narrower than the pixel holds its code on about one pixel only, though it lies on top of the others,
 * so it counts by max(1, PULL_SHARE * s / half width); 1 at the finest level and for kinds without a fixed width.
 */
export function pixelPull(k: number, s: number): number {
  const h = FIXED_HALF_WIDTH[k];
  return h < 50 ? Math.max(1, (PULL_SHARE * s) / h) : 1;
}

/**
 * How much a street's pixels count, against the others', where it meets a road or a car park (giveWay; paintGiveWay in
 * the shader): a road or a car park lies on top. The bake codes a street's last pixel inside a road's edge row, or a car
 * park's way in as a pixel or two of street between the car park and the road; counted in full, each showed as a tan
 * blob in the junction. Rivers and lakes are not given way to: a street over one is a bridge.
 */
export const STREET_GIVES_WAY = 0.5;

/** The factor a street's pixels count by in the share where kinds a and b meet (STREET_GIVES_WAY), else 1. */
export function giveWay(a: number, b: number): number {
  const other = a === KIND_CODE.road_street ? b : b === KIND_CODE.road_street ? a : -1;
  return other === KIND_CODE.road_major || other === KIND_CODE.road_minor || other === KIND_CODE.parking ? STREET_GIVES_WAY : 1;
}

/**
 * Which infrastructure kind a point between mask pixels shows, as the shader decides it (paintLevel, paintKindShare).
 * kindAt(c, r): the kind of pixel (c, r), centred at (c, r) (0: none); the point lies at p, between pixels (0, 0) and
 * (1, 1). The two kinds that meet there are the two heaviest among those four by the bilinear weights; the first one's
 * share against every other kind is then taken over the 5 x 5 nearest pixels (kindWeight), and the heavier wins. Each
 * pixel counts by its kind's pull at mask pixel s (pixelPull), a street's by less where it meets a road or a car park
 * (giveWay); a kind the masks of that pixel size do not paint is none (knownInfraKind).
 * share: the winner's share against the others' (0.5 on the line where they meet; 1 where one kind is alone).
 */
export function infraKindAt(kindAt: (c: number, r: number) => number, p: readonly [number, number], s = MASK_PIXEL_FINEST):
    { top: number; second: number; share: number } {
  const kind = (c: number, r: number) => knownInfraKind(kindAt(c, r), s);
  const near = [kind(0, 0), kind(1, 0), kind(0, 1), kind(1, 1)];
  const w = [(1 - p[0]) * (1 - p[1]), p[0] * (1 - p[1]), (1 - p[0]) * p[1], p[0] * p[1]];
  const sums = new Map<number, number>();
  near.forEach((k, i) => { if (k !== 0) sums.set(k, (sums.get(k) ?? 0) + w[i] * pixelPull(k, s)); });
  const ranked = [...sums].sort((a, b) => b[1] - a[1]);
  if (ranked.length === 0) return { top: 0, second: 0, share: 0 };
  if (ranked.length === 1) return { top: ranked[0][0], second: ranked[0][0], share: 1 };
  let [a, b] = [ranked[0][0], ranked[1][0]];
  const give = giveWay(a, b);
  const pull = (k: number) => pixelPull(k, s) * (k === KIND_CODE.road_street ? give : 1);
  let wa = 0;
  let wb = 0;
  for (const px of kindWindow(p)) {
    const k = kind(px.c, px.r);
    if (k === a) wa += pull(a) * px.w;
    else if (k !== 0) wb += pull(k) * px.w;
  }
  if (wa < wb) [a, b, wa, wb] = [b, a, wb, wa];
  return { top: a, second: b, share: wa / (wa + wb) };
}

/**
 * The freeride pistes' centrelines for the dashes along their edges, as an RGBA float texture's texels: two per segment,
 * (ax, az, bx, bz) and (u on the left, u on the right, 0, 0), where u is the length along that edge (the centreline
 * offset by half the piste's width, mitred at the bends) at the segment's start, measured as the projection onto the
 * segment, so it runs on without a jump round a bend. Left is the side where cross(b - a, p - a) > 0 (x east, z south).
 * A map with more than FREERIDE_MAX_SEGMENTS segments gets none (count 0, overCap): every freeride band is then an even
 * 60 %, as far away, rather than dashes on some pistes measured along a neighbour's line. The caller says so at load.
 * The map today has 14.
 */
export function freerideDashLines(f: MapFeatures): { count: number; data: Float32Array; overCap: boolean } {
  const freeride = f.segments.filter((seg) => seg.difficulty === 'freeride' && !seg.area);
  const total = freeride.reduce((n, seg) => n + Math.max(0, Math.floor(seg.line.length / 3) - 1), 0);
  if (total > FREERIDE_MAX_SEGMENTS) return { count: 0, data: new Float32Array(8), overCap: true };
  const out: number[] = [];
  let count = 0;
  for (const seg of freeride) {
    const pts: [number, number][] = [];
    for (let i = 0; i + 2 < seg.line.length; i += 3) pts.push([seg.line[i], seg.line[i + 2]]);
    const h = Math.max(0, seg.widthM / 2 - EDGE_BAND_M / 2);
    // eL, eR at each vertex: how far the edge on that side runs past (positive) or short of the perpendicular there.
    const turn: number[] = pts.map(() => 0);
    for (let i = 1; i + 1 < pts.length; i++) {
      const a1 = Math.atan2(pts[i][1] - pts[i - 1][1], pts[i][0] - pts[i - 1][0]);
      const a2 = Math.atan2(pts[i + 1][1] - pts[i][1], pts[i + 1][0] - pts[i][0]);
      let da = a2 - a1;
      while (da > Math.PI) da -= 2 * Math.PI;
      while (da < -Math.PI) da += 2 * Math.PI;
      turn[i] = da;
    }
    // A turn towards +cross (left, as defined) shortens the left edge at the bend and lengthens the right one.
    const ext = (i: number, side: number) => -side * h * Math.tan(Math.max(-1.2, Math.min(1.2, turn[i] / 2)));
    const u = [0, 0];
    for (let i = 0; i + 1 < pts.length; i++, count++) {
      const [a, b] = [pts[i], pts[i + 1]];
      const len = Math.hypot(b[0] - a[0], b[1] - a[1]);
      const start = [ext(i, 1), ext(i, -1)];
      const end = [ext(i + 1, 1), ext(i + 1, -1)];
      out.push(a[0], a[1], b[0], b[1], u[0] + start[0], u[1] + start[1], 0, 0);
      for (const side of [0, 1]) u[side] += len + start[side] + end[side];
    }
  }
  return { count, data: new Float32Array(out.length ? out : [0, 0, 0, 0, 0, 0, 0, 0]), overCap: false };
}

// ---------------------------------------------------------------------------------------------- shader

/** Strength of the difficulty band where the screen pixel is much wider than it (paintPisteAmount). */
const FAR_BAND_STRENGTH = 0.62;
/**
 * A piste whose whole ribbon, as drawn, is under about 3 screen pixels wide is filled with its band's colour, evenly:
 * fully under FILL_FULL_PX, fading out to FILL_NONE_PX by the width alone (its own id's, never a neighbour's).
 */
export const FILL_FULL_PX = 2.5;
export const FILL_NONE_PX = 3.5;
/**
 * Close up, where the band spans over BAND_SOFT_FROM_PX to BAND_SOFT_TO_PX screen pixels (about 1 km to 600 m from a
 * phone), it becomes soft: both edges feathered over a third of it, BAND_SOFT_PEAK strong at most. Measured in pixels
 * on the map, but never smaller than BAND_SOFT_VIEW_SHARE times the pixel at that distance square on (paintViewPixel;
 * about the footprint on level ground at the presets' 35° tilt, 1.7 times): by the footprint alone, a slope turned
 * towards the camera (a rock edge 800 m away) read as close up, and its stretch of the outline turned soft and pale
 * among the solid rest.
 */
const BAND_SOFT_PEAK = 0.8;
const BAND_SOFT_FROM_PX = 6;
const BAND_SOFT_TO_PX = 10;
const BAND_SOFT_VIEW_SHARE = 1.5;
/**
 * Roads and railways are drawn at their width at the finest mask level, but no thinner than INK_MIN_PX screen pixels,
 * in their own colour; only one whose width would be under INK_FULL_PX pixels is drawn fainter, by its width's share of
 * that to the power INK_GAMMA (to the eye a thin dark line on snow fades faster than its share of the pixel says), so a
 * railway still reads as a dark line across the whole map; a railway is never drawn fainter than RAIL_INK_FLOOR.
 */
const INK_MIN_PX = 1.2;
const INK_FULL_PX = 0.6;
const INK_GAMMA = 0.4;
/**
 * A railway is drawn as maps draw railways, a dark line across the whole map: no thinner than RAIL_MIN_PX pixels and
 * never fainter than RAIL_INK_FLOOR, however thin it is on screen (at 1.2 pixels and 0.8 it read no darker than a road).
 */
const RAIL_MIN_PX = 1.6;
const RAIL_INK_FLOOR = 1.0;
/** Where a railway's surface is a yard (railYard): from this far inside its edge (m) to this far, its bed's colour. */
export const RAIL_YARD_FROM_M = 8;
export const RAIL_YARD_TO_M = 12;
const RAIL_YARD_BED = '#c4c9d0';
/**
 * A street is drawn no thinner than STREET_MIN_PX screen pixels (as roads, INK_MIN_PX), fainter by as much as it is drawn
 * wider (to the power INK_GAMMA), and no wider than STREET_REACH_SHARE of a level-2 pixel beyond its narrowest edge:
 * its codes reach 0.75 pixel beyond its edge (formats.ts), and past them it would be cut off along the pixel grid.
 */
export const STREET_MIN_PX = 1.2;
const STREET_REACH_SHARE = 0.7;
/**
 * Cross-country tracks (trackHalfWidth, trackAmount): no thinner than TRACK_MIN_PX pixels on screen, as the railway;
 * one even colour under TRACK_FAR_FULL_PX pixels wide, a quiet edge band only over TRACK_FAR_NONE_PX; the band
 * TRACK_EDGE_M wide (at least TRACK_EDGE_MIN_PX pixels) and at most TRACK_EDGE_PEAK strong.
 */
export const TRACK_MIN_PX = 1.6;
export const TRACK_FAR_FULL_PX = 10;
export const TRACK_FAR_NONE_PX = 30;
const TRACK_EDGE_M = 1.2;
export const TRACK_EDGE_PEAK = 0.4;
const TRACK_EDGE_MIN_PX = 2.5;
/** The finest mask pixel, in metres: paint drawn from a coarser mask is no darker in all than this level would draw it. */
const FINEST_MASK_PIXEL_M = tileSize(MASK_LEVELS - 1) / (MASK_SAMPLES - 2);
/**
 * How much more loosely a track's four pixels are taken as a straight line than a road's (paintLineFit): a track is one
 * calm colour with a soft edge, so a line off by a little more draws better than its edge from the distances does.
 */
const TRACK_FIT_SLACK = 2;

/**
 * A street seen at span metres a screen pixel (across it, smoothly: the shader's pxmT): the half width it is drawn at
 * from its narrowest one's true edge (m), and how strongly. As level 2 draws it while that is at least STREET_MIN_PX
 * pixels wide; wider and fainter beyond (paintStreetHalf, paintStreetInk in the shader).
 */
export function streetLook(span: number): [number, number] {
  const h = HALF_MIN_WIDTH[KIND_CODE.road_street];
  const drawn = h - thresholdLikeShader(KIND_CODE.road_street, FINEST_MASK_PIXEL_M);
  const want = Math.max(drawn, 0.5 * STREET_MIN_PX * span);
  const half = Math.min(want, h + STREET_REACH_SHARE * FINEST_MASK_PIXEL_M);
  return [half, want > drawn ? (drawn / want) ** INK_GAMMA : 1];
}

/** Half a cross-country track's width as the finest mask level draws it (its 4 m, wider by that level's threshold). */
export const TRACK_LINE_HALF = HALF_MIN_WIDTH[KIND_CODE.nordic] - thresholdLikeShader(KIND_CODE.nordic, FINEST_MASK_PIXEL_M);
/** The lowest the early-out's room for a wide track goes (trackReach): two metres short of the distances' stored end. */
const TRACK_REACH_FLOOR = 2 - SDF_UNIT * SDF_ZERO;
/** The freeride band's dashes: DASH_ON_M on, the rest of DASH_PERIOD_M off, along the edge (freerideDashLines). */
const DASH_ON_M = 6;
const DASH_PERIOD_M = 10;
/** The most freeride centreline segments the dashes are measured along (freerideDashLines: past it, no dashes at all). */
export const FREERIDE_MAX_SEGMENTS = 128;
/**
 * Paint fades out on steep slopes of the logic grid: a mask is flat, and on a cliff its edge would run down the face.
 * Roads, railways, water and car parks from 50° to 65°. Snow paint (pistes and cross-country tracks) only from 65°:
 * no piste or track is that steep, so where the ground under one reads 50° or more the ground model is coarser than
 * the piste, and fading there left rock showing through pistes and pale stretches of their outline at rock edges.
 * Snow paint ends by the steepest slope within 10 m, smoothed (terrainMaterial.ts snowPaintSlope, read with the slope
 * here): the grid's cells blur a cliff's lip to 60 to 70°, and a piste mapped over the lip was drawn down the face as a
 * pale patch with its outline under it. It is gone where that slope reaches SNOW_CUT_DEG, on a line softened over
 * SNOW_CUT_SOFT_PX screen pixels, but no more than SNOW_CUT_SOFT_DEG of it (about a metre on the ground at a lip), and
 * over a pixel where a pixel spans more, never from below SNOW_STEEP_FROM_DEG. Softened by the slope alone (over 65° to
 * 75°, or 1.5° of it), the cut lay on the face below the lip, which the grid reads at 69 to 71° and which the camera
 * sees square on, as a veil tens of pixels tall; gone by 68°, not 70°, it keeps clear of that face.
 */
const STEEP_FROM_DEG = 50;
const STEEP_TO_DEG = 65;
const SNOW_STEEP_FROM_DEG = 65;
const SNOW_CUT_DEG = 68;
const SNOW_CUT_SOFT_DEG = 1.5;
const SNOW_CUT_SOFT_PX = 4;
/** cos of a slope angle in degrees, as the shader compares it with the slope normal's y. */
const cosDeg = (deg: number): number => +Math.cos((deg * Math.PI) / 180).toFixed(5);
/** A car park's rim: this wide (m), darker by this share. */
const PARKING_RIM_M = 1.5;
const PARKING_RIM_DARKEN = 0.08;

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
  river: PAINT_COLOURS.river, lake: PAINT_COLOURS.ice, parking: PAINT_COLOURS.parking, road_street: PAINT_COLOURS.street,
};
const INFRA_NIGHT_COLOUR: Record<string, string> = {
  ...INFRA_COLOUR, none: NIGHT_TONES.road, road_major: NIGHT_TONES.road, road_minor: NIGHT_TONES.road, railway: NIGHT_TONES.railway,
  parking: NIGHT_TONES.parking, road_street: NIGHT_TONES.street,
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
// The freeride centrelines (freerideDashLines): two texels per segment, and how many segments.
uniform highp sampler2D uFreeride;
uniform int uFreerideCount;
// 1: fine detail (corduroy, cracks, grain); 0 at quality low.
uniform float uPaintDetail;
// How far the paint has gone over to its night tones (paintNightShare): 0 by day, 1 at night.
uniform float uPaintNight;
// A node's fine and coarse mask: texture layer (-1: no paint), the tile's west x and north z, its pixel size (m).
flat varying vec4 vMaskF;
flat varying vec4 vMaskC;
// How far each has faded in; 1 where the morph blends the two (they are different levels).
flat varying vec3 vMaskP;

// Coverage of the snow paint and of the infrastructure paint under it, as drawn here.
float paintSnowCover = 0.0;
float paintInfraCover = 0.0;
// The metres a screen pixel spans at this distance, square on (set by terrainPaint): how close up the paint is seen,
// whatever the slope of the ground.
float paintViewPixel = 0.0;
// The ground here for paintTrackSpan (set by terrainPaint): the smooth slope normal, the view ray along the ground, and
// how squarely the ground faces the view.
vec3 paintGroundN = vec3(0.0, 1.0, 0.0);
vec3 paintAlong = vec3(1.0, 0.0, 0.0);
float paintFacing = 1.0;

// How many metres of the ground's horizontal direction n a screen pixel spans, smoothly: from the pixel square on
// (paintViewPixel), foreshortened along the view by the smooth slope. dFdx of the position is constant over each of the
// mesh's triangles, so a look that follows it (a track's width on screen, its band) steps at the triangles' edges.
float paintTrackSpan(vec2 n) {
  vec3 n3 = vec3(n.x, 0.0, n.y);
  return paintViewPixel * length(vec2(dot(n3, paintAlong) / paintFacing, dot(n3, cross(paintGroundN, paintAlong))));
}

const int PAINT_KIND_ROAD_MAJOR = ${KIND_CODE.road_major};
const int PAINT_KIND_ROAD_MINOR = ${KIND_CODE.road_minor};
const int PAINT_KIND_RAILWAY = ${KIND_CODE.railway};
const int PAINT_KIND_RIVER = ${KIND_CODE.river};
const int PAINT_KIND_LAKE = ${KIND_CODE.lake};
const int PAINT_KIND_PARKING = ${KIND_CODE.parking};
const int PAINT_KIND_ROAD_STREET = ${KIND_CODE.road_street};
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
const float PAINT_FAR_BAND = ${glslFloat(FAR_BAND_STRENGTH)};
const int PAINT_FLAG_AREA = ${PAINT_FLAG.area};
const int PAINT_FREERIDE_MAX = ${FREERIDE_MAX_SEGMENTS};
const float PAINT_HALF_MIN_WIDTH[${HALF_MIN_WIDTH.length}] = float[](${HALF_MIN_WIDTH.map(glslFloat).join(', ')});
const float PAINT_FIXED_HALF_WIDTH[${FIXED_HALF_WIDTH.length}] = float[](${FIXED_HALF_WIDTH.map(glslFloat).join(', ')});
const vec3 PAINT_EDGE[${Object.keys(DIFFICULTY_CODE).length}] = vec3[](${byCode(DIFFICULTY_CODE, (k) => linear(PAINT_COLOURS.edge[k])).join(', ')});
const vec3 PAINT_INFRA_DAY[${INFRA_KINDS.length}] = vec3[](${INFRA_KINDS.map((k) => linear(INFRA_COLOUR[k])).join(', ')});
const vec3 PAINT_INFRA_NIGHT[${INFRA_KINDS.length}] = vec3[](${INFRA_KINDS.map((k) => linear(INFRA_NIGHT_COLOUR[k])).join(', ')});
// The coarsest mask pixel each infrastructure kind is painted at (formats.ts PAINT_MAX_PIXEL_M, a hair over, as the pixel
// sizes come as floats; unlisted kinds at every level).
const float PAINT_MAX_PIXEL[${INFRA_KINDS.length}] = float[](${INFRA_KINDS.map((k) => glslFloat(PAINT_MAX_PIXEL_M[k] !== undefined ? PAINT_MAX_PIXEL_M[k]! * 1.001 : 1e6)).join(', ')});
// The kinds' colours now: by day, after sunset their night tones (set by terrainPaint from uPaintNight).
vec3 PAINT_INFRA[${INFRA_KINDS.length}];
const vec3 PAINT_YARD_BED = ${linear(RAIL_YARD_BED)};
const vec3 PAINT_GROOMED = ${linear(PAINT_COLOURS.groomed)};
const vec3 PAINT_NORDIC = ${linear(PAINT_COLOURS.nordic)};
const vec3 PAINT_TRACK = ${linear(TRACK_COLOUR)};
const float PAINT_TRACK_LINE_HALF = ${glslFloat(TRACK_LINE_HALF)};
const float PAINT_TRACK_FIT_SLACK = ${glslFloat(TRACK_FIT_SLACK)};
const vec3 PAINT_SNOW_BANK = ${linear('#dfe6ee')};
const vec3 PAINT_RAIL = ${linear('#2a2a2c')};
const vec3 PAINT_FROST = ${linear('#b8cad6')};
const vec3 PAINT_DRIFT = ${linear('#eef4fa')};
${MASK_CODE_GLSL}

// paintThresholdM of formats.ts for a kind of narrowest half width halfMin, and for a kind code, at mask pixel size s.
float paintThresholdAt(float halfMin, float s) { return min(0.0, halfMin - ${glslFloat(THRESHOLD_PIXEL_SHARE)} * s); }
float paintThreshold(int kind, float s) { return paintThresholdAt(PAINT_HALF_MIN_WIDTH[kind], s); }

// A street seen at span metres a screen pixel (streetLook in paint.ts): the half width it is drawn at from its narrowest
// one's true edge, no thinner than STREET_MIN_PX pixels nor wider than its codes reach, and how strongly.
float paintStreetHalf(float span) {
  float drawn = ${glslFloat(HALF_MIN_WIDTH[KIND_CODE.road_street])} - paintThresholdAt(${glslFloat(HALF_MIN_WIDTH[KIND_CODE.road_street])}, PAINT_FINEST_PIXEL);
  return min(max(drawn, ${glslFloat(0.5 * STREET_MIN_PX)} * span), ${glslFloat(HALF_MIN_WIDTH[KIND_CODE.road_street] + STREET_REACH_SHARE * FINEST_MASK_PIXEL_M)});
}
float paintStreetInk(float span) {
  float drawn = ${glslFloat(HALF_MIN_WIDTH[KIND_CODE.road_street])} - paintThresholdAt(${glslFloat(HALF_MIN_WIDTH[KIND_CODE.road_street])}, PAINT_FINEST_PIXEL);
  float want = max(drawn, ${glslFloat(0.5 * STREET_MIN_PX)} * span);
  return want > drawn ? pow(drawn / want, ${glslFloat(INK_GAMMA)}) : 1.0;
}
// The street's threshold and strength at this fragment (set by terrainPaint from its smooth pixel size, pxmT).
float paintStreetThr = 0.0;
float paintStreetStrength = 1.0;
// The metres a screen pixel spans on the ground here, smoothly (set by terrainPaint: pxmT).
float paintPxmT = 1.0;
// The threshold a kind is drawn at, at pixel size s: paintThreshold, a street's lowered where it would be thin on screen.
float paintDrawThreshold(int kind, float s) {
  return kind == PAINT_KIND_ROAD_STREET ? min(paintThreshold(kind, s), paintStreetThr) : paintThreshold(kind, s);
}

// The lowest threshold any snow, or any infrastructure, kind has at pixel size s: below it nothing is drawn.
float paintReachSnow(float s) { return min(paintThreshold(PAINT_KIND_PISTE, s), paintThreshold(PAINT_KIND_NORDIC, s)); }
float paintReachInfra(float s) {
  float r = 0.0;
  for (int k = 1; k < PAINT_INFRA_KINDS; k++) if (s <= PAINT_MAX_PIXEL[k]) r = min(r, paintDrawThreshold(k, s));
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
  vec4 edge;       // the pistes' difficulty colour (by how strongly each paints), and the pistes' share
  float amount;    // how strongly the difficulty colour lies here: each piste's own (paintPisteAmount), weighted
  float cordEnd;   // where the corduroy runs: each piste's own, by its width, weighted
  float area;      // the share of area pistes (their width is not in the table)
  vec4 base;       // groomed or track colour, and its share (0: an ungroomed piste keeps the ground's colour)
  vec4 style;      // corduroy, freeride dashes, track-set classic, track-set skating
  vec2 snowGrad;   // gradient of the bilinear sdfSnow (per metre)
  float infra;     // 1 if one of the four carries an infrastructure code
  int infraKind;   // the kind with the largest share of the bilinear weight among the four
  float infraShare;  // its share against the next kind's (0.5 where they meet; 1 alone)
  vec3 infraBase;  // the winning kind's colour, blended with the next one's over about a screen pixel where they meet
  float infraThr;  // the four kinds' thresholds with the bilinear weights
  float infraInk;  // how strongly a line of a fixed width is drawn (paintInk), blended as the colour is
  vec2 infraGrad;
  // A road or railway alone in the cell, as a straight line (paintLine below): the distance from its centreline, that
  // distance's gradient (per metre), the half width to draw it at, and how well a straight line fits the four pixels.
  float lineDist;
  vec2 lineGrad;
  float lineHalf;
  float lineFit;
  float infraUnknown;  // the bilinear share of pixels whose infrastructure kind this build does not know (drawn as none)
  float street;        // the streets' share of infraBase (level 2 only)
  float railShare;     // the railway's share against every other kind among the 5 x 5 nearest (1 where not taken)
  float track;         // the share of cross-country tracks among the four snow ids
  // Cross-country tracks as a straight line, from the cells around (paintTrackAround): the distance from its centreline,
  // the metres across it a screen pixel spans, and how well a line fits (0 where none does).
  float trackDist;
  float trackQ;
  float trackFit;
};

// A line of fixed half width h alone in a cell, from its four pixels' distance bytes z (b00, b10, b01, b11), s the pixel
// size: the distances are h less the distance from its centreline; where the line runs straight across the cell, the
// four of them with the right signs (the sides of the line) are a plane. Returns how well a straight line fits (a plane
// within the distances' 0.25 m steps and a curve's bend, and a slope of one; slack widens both, for a line whose edge
// need not be exact); f: the four signed distances from the centreline, grad: their gradient (per metre).
float paintLinePlane(vec4 z, float h, float s, float slack, out vec4 f, out vec2 grad) {
  vec4 dd = max(vec4(h) - (z - ${glslFloat(SDF_ZERO)}) * ${glslFloat(SDF_UNIT)}, vec4(0.0));
  float twist = 1e9;
  f = dd;
  for (int c = 0; c < 8; c++) {
    vec4 sg = vec4(1.0, (c & 1) != 0 ? -1.0 : 1.0, (c & 2) != 0 ? -1.0 : 1.0, (c & 4) != 0 ? -1.0 : 1.0);
    float tw = abs(dot(dd * sg, vec4(1.0, -1.0, -1.0, 1.0)));
    if (tw < twist) { twist = tw; f = dd * sg; }
  }
  grad = vec2(f.y - f.x + f.w - f.z, f.z - f.x + f.w - f.y) * 0.5 / s;
  return (1.0 - smoothstep((0.5 + 0.05 * s) * slack, (1.0 + 0.1 * s) * slack, twist))
    * (1.0 - smoothstep(0.12 * slack, 0.25 * slack, abs(length(grad) - 1.0)));
}

// The same at t between the four pixels: dist, the distance from the centreline there, interpolated (exact between the
// pixels on a straight line).
float paintLineFit(vec4 z, float h, vec2 t, float s, float slack, out float dist, out vec2 grad) {
  vec4 f;
  float fit = paintLinePlane(z, h, s, slack, f, grad);
  dist = abs(mix(mix(f.x, f.y, t.x), mix(f.z, f.w, t.x), t.y));
  return fit;
}

// A cell's cross-country track as a straight line: how well one fits, its signed distance from the centreline at the
// cell's middle (mid) and its gradient (per metre). zz: the 5 x 5 pixels' distance bytes around the point
// (paintTrackAround), the cell's four at (ci + 1, cj + 1) to (ci + 2, cj + 2); s the pixel size. Its four pixels'
// distances are hN less the distance from the centreline; signed by the side of the line each lies on they are a plane
// (as paintLinePlane, loosely: TRACK_FIT_SLACK). Four distances often fit two lines nearly as well (one along the
// track, one across it), so of the signs that fit, the plane that best says the distances of the twelve pixels around
// the cell is taken: only the line along the track does. All of it from the cell's own 4 x 4 pixels, so every point
// that weighs the cell sees the same line. None unless its four pixels are all a track's or nothing's (ok), and none
// where one lies deeper inside than a single track's half width: tracks merged side by side into one surface (the bake
// closes narrow gaps), which no one line draws.
float paintTrackCell(float zz[25], int ci, int cj, bool ok, float s, out float mid, out vec2 grad) {
  float hN = PAINT_HALF_MIN_WIDTH[PAINT_KIND_NORDIC];
  int o = (cj + 1) * 5 + ci + 1;
  vec4 z = vec4(zz[o], zz[o + 1], zz[o + 5], zz[o + 6]);
  vec4 dd = max(vec4(hN) - (z - ${glslFloat(SDF_ZERO)}) * ${glslFloat(SDF_UNIT)}, vec4(0.0));
  float slack = PAINT_TRACK_FIT_SLACK;
  float best = 1e9;
  float twist = 1e9;
  float ring = 0.0;
  vec4 f = dd;
  for (int c = 0; c < 8; c++) {
    vec4 fc = dd * vec4(1.0, (c & 1) != 0 ? -1.0 : 1.0, (c & 2) != 0 ? -1.0 : 1.0, (c & 4) != 0 ? -1.0 : 1.0);
    float tw = abs(dot(fc, vec4(1.0, -1.0, -1.0, 1.0)));
    if (tw >= (1.0 + 0.1 * s) * slack) continue;
    float m = 0.25 * (fc.x + fc.y + fc.z + fc.w);
    vec2 g = vec2(fc.y - fc.x + fc.w - fc.z, fc.z - fc.x + fc.w - fc.y) * 0.5 / s;
    // The twelve around: how far each lies from this line, against how far its distance says (pixels whose distance
    // says nothing near, or is at the stored range's end, not counted).
    float r = 0.0;
    float n = 0.0;
    for (int j = 0; j < 4; j++) {
      for (int i = 0; i < 4; i++) {
        if ((i == 1 || i == 2) && (j == 1 || j == 2)) continue;
        float zr = zz[(cj + j) * 5 + ci + i];
        float sd = (zr - ${glslFloat(SDF_ZERO)}) * ${glslFloat(SDF_UNIT)};
        float dp = max(hN - sd, 0.0);
        if (zr < 0.0 || sd < -24.0 || dp > hN + 2.5 * s) continue;
        float e = abs(m + dot(g, vec2(float(i) - 1.5, float(j) - 1.5) * s)) - dp;
        r += e * e;
        n += 1.0;
      }
    }
    float rms = sqrt(r / max(n, 1.0));
    float score = rms + tw;
    if (score < best) { best = score; twist = tw; ring = rms; f = fc; }
  }
  grad = vec2(f.y - f.x + f.w - f.z, f.z - f.x + f.w - f.y) * 0.5 / s;
  mid = 0.25 * (f.x + f.y + f.z + f.w);
  float deepest = (max(max(z.x, z.y), max(z.z, z.w)) - ${glslFloat(SDF_ZERO)}) * ${glslFloat(SDF_UNIT)};
  float fit = (1.0 - smoothstep((0.5 + 0.05 * s) * slack, (1.0 + 0.1 * s) * slack, twist))
    * (1.0 - smoothstep(0.12 * slack, 0.25 * slack, abs(length(grad) - 1.0)))
    * (1.0 - smoothstep(0.5 + 0.1 * s, 1.0 + 0.2 * s, ring))
    * (1.0 - smoothstep(hN + 0.25, hN + 0.75, deepest));
  return ok ? fit : 0.0;
}

// A cross-country track as a straight line at this point (PaintLevel.track*), from the cells around it: each of the four
// cells whose middles are nearest gives its line (paintTrackCell: its distance from the centreline here, the plane's
// own, and the metres across it a screen pixel spans, paintTrackSpan) by how well it fits, and they are weighted bilinearly by where the
// point lies between their middles. So the line, how well it fits and how wide it is drawn run on smoothly from cell to
// cell: a cell's own line, fit and width would step at its borders (hooks, boxes and creases at bends and junctions).
// b, z, t: the four nearest pixels as paintLevel reads them; ids and ok4: their snow ids, and whether each is a track's
// or nothing's. 21 more integer fetches (the 5 x 5 pixels nearest, the four nearest read already), and one paint-info
// fetch for each snow id among the 3 x 3 nearest that is not among the four's (usually none).
void paintTrackAround(inout PaintLevel L, ivec3 b, vec4 z, ivec4 ids, bvec4 ok4, vec2 t, float s) {
  // The four cells: the point's own and those on the side it lies towards; their pixels the 3 x 3 from lo, and the
  // pixels around those, the 5 x 5 from lo - 1.
  ivec2 lo = ivec2(t.x > 0.5 ? 0 : -1, t.y > 0.5 ? 0 : -1);
  float zz[25];
  bool ok[9];
  for (int j = 0; j < 5; j++) {
    for (int i = 0; i < 5; i++) {
      ivec2 r = lo + ivec2(i - 1, j - 1);
      bool own = r.x >= 0 && r.x <= 1 && r.y >= 0 && r.y <= 1;
      bool cell = i >= 1 && i <= 3 && j >= 1 && j <= 3;
      if (own) {
        zz[j * 5 + i] = z[r.y * 2 + r.x];
        ok[(j - 1) * 3 + i - 1] = ok4[r.y * 2 + r.x];
      } else {
        ivec2 at = b.xy + r;
        ivec4 p = paintTexel(ivec3(clamp(at, ivec2(0), ivec2(${MASK_SAMPLES - 1})), b.z));
        // Past the tile's apron (a ring pixel of a cell on its edge): none (-1), not counted.
        zz[j * 5 + i] = at == clamp(at, ivec2(0), ivec2(${MASK_SAMPLES - 1})) ? float(p.z) : -1.0;
        if (cell) {
          int id = paintSnowId(p);
          bool known = false;
          bool track = false;
          for (int c = 0; c < 4; c++) {
            if (id == ids[c]) { known = true; track = ok4[c]; }
          }
          ok[(j - 1) * 3 + i - 1] = id == 0 || (known ? track : paintEntry(id).x == PAINT_KIND_NORDIC);
        }
      }
    }
  }
  // The point among the four cells' middles (at 0.5 and 1.5 pixels in the 3 x 3).
  vec2 pos = t - vec2(lo);
  float sum = 0.0;
  float dist = 0.0;
  float q = 0.0;
  for (int j = 0; j < 2; j++) {
    for (int i = 0; i < 2; i++) {
      int n = j * 3 + i;
      vec2 off = pos - vec2(float(i) + 0.5, float(j) + 0.5);
      float w = (1.0 - abs(off.x)) * (1.0 - abs(off.y));
      if (w <= 0.0) continue;
      float mid;
      vec2 g;
      w *= paintTrackCell(zz, i, j, ok[n] && ok[n + 1] && ok[n + 3] && ok[n + 4], s, mid, g);
      if (w <= 0.0) continue;
      vec2 across = g / max(length(g), 1e-3);
      sum += w;
      dist += w * abs(mid + dot(g, off * s));
      q += w * paintTrackSpan(across);
    }
  }
  L.trackFit = sum;
  if (sum > 0.0) {
    L.trackDist = dist / sum;
    L.trackQ = max(q / sum, 1e-4);
  }
}

// An infrastructure kind code as this build draws it: a kind beyond its table (a newer bake's) is none, so it draws nothing.
// So is a kind the masks of pixel size s do not paint (formats.ts paintedAt: streets at levels 1 and 0).
int paintKnownKind(int k, float s) { return k < PAINT_INFRA_KINDS && s <= PAINT_MAX_PIXEL[k] ? k : 0; }

// A pixel's weight y pixels from the point along one axis, where kinds meet (kindWeight in paint.ts): a cubic B-spline of
// KIND_SPREAD pixels' scale; and its slope.
float paintKindWeight(float y) {
  float u = abs(y) / ${glslFloat(KIND_SPREAD)};
  return u < 1.0 ? (4.0 - 6.0 * u * u + 3.0 * u * u * u) / 6.0 : u < 2.0 ? (2.0 - u) * (2.0 - u) * (2.0 - u) / 6.0 : 0.0;
}
float paintKindWeightSlope(float y) {
  float u = abs(y) / ${glslFloat(KIND_SPREAD)};
  float g = u < 1.0 ? -2.0 * u + 1.5 * u * u : u < 2.0 ? -0.5 * (2.0 - u) * (2.0 - u) : 0.0;
  return sign(y) * g / ${glslFloat(KIND_SPREAD)};
}

// A kind's share x pixels inside a straight edge along the pixel grid (edgeShare in paint.ts).
float paintEdgeShare(float x) {
  float r = paintKindWeight(0.5 - x) + paintKindWeight(1.5 - x) + paintKindWeight(2.5 - x) + paintKindWeight(3.5 - x);
  float o = paintKindWeight(-0.5 - x) + paintKindWeight(-1.5 - x);
  return r / (r + o);
}

// How far inside a kind a point lies from where it meets others, in mask pixels, from its share among the 5 x 5 nearest
// (kindDepth in paint.ts): paintEdgeShare's inverse by bisection, 0 at one half, 2 at one.
float paintKindDepth(float share) {
  if (share <= 0.5) return 0.0;
  float lo = 0.0;
  float hi = 2.0;
  ${Array(KIND_DEPTH_STEPS).fill('{ float m = 0.5 * (lo + hi); if (paintEdgeShare(m) < share) lo = m; else hi = m; }').join('\n  ')}
  return 0.5 * (lo + hi);
}

// The depth by which a railway's surface is told a yard (yardDepth in paint.ts): d, the depth inside the union of all
// infrastructure, but no more than its depth inside its own pixels where other kinds lie beside it (share: its share
// against them, s: the mask pixel), so a line with a street or car park beside it is not a yard, and a yard keeps its
// dark rim along them.
float paintYardDepth(float d, float share, float s) {
  float free = smoothstep(0.98, 1.0, share);
  return mix(min(d, s * paintKindDepth(share)), d, free);
}

// How much of a street level 2 draws as the node blends into level 1, which holds none (streetFade in paint.ts).
float paintStreetFade(float toCoarse) { return 1.0 - smoothstep(0.0, 1.0, toCoarse); }

// A cross-country track's look by the line's width on screen, linePx (trackInside in paint.ts: the same in JavaScript):
// how strongly its colour lies all over it, whatever its edge does: nothing close up, all of it on a narrow line.
float paintTrackInside(float linePx) {
  float far = 1.0 - smoothstep(${glslFloat(TRACK_FAR_FULL_PX)}, ${glslFloat(TRACK_FAR_NONE_PX)}, linePx);
  return smoothstep(0.3, 1.0, far);
}

// Its edge band's strongest colour: TRACK_EDGE_PEAK close up, rising to full through the first half of the hand-over.
float paintTrackPeak(float linePx) {
  float far = 1.0 - smoothstep(${glslFloat(TRACK_FAR_FULL_PX)}, ${glslFloat(TRACK_FAR_NONE_PX)}, linePx);
  return ${glslFloat(TRACK_EDGE_PEAK)} + ${glslFloat(1 - TRACK_EDGE_PEAK)} * smoothstep(0.0, 0.5, far);
}

// How wide its edge band is (m), half width hw as drawn, q the metres across it a screen pixel spans: no more than half
// its half width, so its middle is its fill alone.
float paintTrackRoom(float hw, float q) { return min(max(${glslFloat(TRACK_EDGE_M)}, ${glslFloat(TRACK_EDGE_MIN_PX)} * q), 0.5 * hw); }

// How strongly a cross-country track's colour lies at e metres inside its drawn edge (trackAmount in paint.ts: the same
// in JavaScript): keep how far its edge band can be trusted. A calm line where it is narrow on screen; close up a quiet
// soft band along its edges; between, the edges grow to the line's colour first, then the middle fills in.
float paintTrackAmount(float e, float hw, float q, float linePx, float keep) {
  float room = paintTrackRoom(hw, q);
  float f = max(room / 3.0, 1e-3);
  float band = keep * paintTrackPeak(linePx) * smoothstep(0.0, f, e) * (1.0 - smoothstep(f, room, e));
  return band + (1.0 - band) * paintTrackInside(linePx);
}

// A track's half width as drawn (trackHalfWidth in paint.ts): its width at the finest mask level, no thinner than
// TRACK_MIN_PX pixels on screen; q as for paintTrackAmount.
float paintTrackHalf(float q) { return max(PAINT_TRACK_LINE_HALF, ${glslFloat(0.5 * TRACK_MIN_PX)} * q); }

// How far outside a snow paint's edge the early-out lets fragments through for a track drawn wide on screen, px the
// metres a pixel spans (trackReach in paint.ts): no lower than the distances' stored range allows.
float paintTrackReach(float px) {
  return max(${glslFloat(HALF_MIN_WIDTH[KIND_CODE.nordic])} - paintTrackHalf(px), ${glslFloat(TRACK_REACH_FLOOR)});
}

// The paint's difficulty colour at distance d from a piste's true edge (pisteAmount in paint.ts: the same in JavaScript):
// halfW its own half width, fw how much d changes over a pixel, pxm the metres a screen pixel spans, s the mask pixel.
float paintPisteAmount(float halfW, float d, float fw, float pxm, float s) {
  float thr = paintThreshold(PAINT_KIND_PISTE, s);
  // The band: at least 1.25 pixels across (fw: across the edge), paler only where the screen pixel (pxm) is wider than
  // it: where the ground falls away from the camera, fw is large across the edge while the pixel is not, and a band
  // paled by fw there read as pale stretches of the outline.
  float wide = max(PAINT_EDGE_BAND, 1.25 * fw);
  float strength = mix(PAINT_FAR_BAND, 1.0, PAINT_EDGE_BAND / max(PAINT_EDGE_BAND, 1.25 * pxm));
  // Close up the band starts at the drawn edge, 1.6 m wide as drawn; once it is widened in screen space, at the true edge.
  float d0 = thr * (1.0 - smoothstep(0.5, 1.0, 1.25 * pxm / PAINT_EDGE_BAND));
  // It stops half a pixel short of the ribbon's middle where d dips between mask pixels (halfW - s/2), so it never
  // reaches into the middle in beads.
  float top = min(d0 + wide, halfW - 0.5 * s - 0.5 * pxm);
  float hard = strength * (1.0 - smoothstep(top - 0.5 * fw, top + 0.5 * fw, d));
  // Close up (the band over 6 to 10 pixels wide on the map, and not only because a slope is turned to the camera) a soft
  // band: both edges feathered over a third of it, at most 0.8, so the ground's relief under it shows as a gentle waver.
  float f = PAINT_EDGE_BAND / 3.0;
  float x = d - d0;
  float soft = ${glslFloat(BAND_SOFT_PEAK)} * smoothstep(0.0, f, x) * (1.0 - smoothstep(PAINT_EDGE_BAND - f, PAINT_EDGE_BAND, x));
  float band = mix(hard, soft, smoothstep(${glslFloat(BAND_SOFT_FROM_PX)}, ${glslFloat(BAND_SOFT_TO_PX)},
    PAINT_EDGE_BAND / max(pxm, ${glslFloat(BAND_SOFT_VIEW_SHARE)} * paintViewPixel)));
  // A ribbon under about 3 pixels wide, as drawn: one even tint of the band's colour over all of it (by the screen
  // pixel, pxm, which is even across the ribbon; fw is not, on its middle).
  float fill = 1.0 - smoothstep(${glslFloat(FILL_FULL_PX)}, ${glslFloat(FILL_NONE_PX)}, 2.0 * (halfW - thr) / pxm);
  return max(band, mix(PAINT_FAR_BAND, 1.0, PAINT_EDGE_BAND / max(PAINT_EDGE_BAND, 1.25 * pxm)) * fill);
}

void paintAddEntry(inout PaintLevel L, ivec4 e, float w, float s, float d, float fw, float pxm) {
  bool piste = e.x == PAINT_KIND_PISTE;
  int difficulty = e.y & PAINT_DIFFICULTY_MASK;
  L.snowThr += w * paintThreshold(e.x, s);
  float groomed = (e.z & PAINT_FLAG_GROOMED) != 0 ? 1.0 : 0.0;
  L.base += w * (piste ? vec4(PAINT_GROOMED, groomed) : vec4(PAINT_NORDIC, 1.0));
  L.style += w * (piste ? vec4(groomed, difficulty == PAINT_DIFFICULTY_FREERIDE ? 1.0 : 0.0, 0.0, 0.0)
    : vec4(0.0, 0.0, (e.z & PAINT_FLAG_CLASSIC) != 0 ? 1.0 : 0.0, (e.z & PAINT_FLAG_SKATING) != 0 ? 1.0 : 0.0));
  if (piste) {
    float halfW = float(e.y >> PAINT_HALF_WIDTH_SHIFT);
    float a = paintPisteAmount(halfW, d, fw, pxm, s);
    // The colour by how strongly each piste paints here, so a piste's band keeps its own colour beside another's.
    L.edge += vec4(w * (a + 1e-3) * PAINT_EDGE[difficulty], w);
    L.amount += w * a;
    // The corduroy ends 2 m before the ribbon's middle dips (an area's: before the distances' range ends).
    float end = min(halfW - 0.5 * s, 28.0);
    L.cordEnd += w * (1.0 - smoothstep(end - 2.0, end, d));
    L.area += w * ((e.z & PAINT_FLAG_AREA) != 0 ? 1.0 : 0.0);
  } else if (e.x == PAINT_KIND_NORDIC) {
    L.track += w;
  }
}

// How a road or railway whose half width at the finest mask level is hd is drawn, seen at pxm metres a pixel: the half
// width it is drawn at (no thinner than INK_MIN_PX pixels, a railway RAIL_MIN_PX), and how strongly, linearly (fainter only under INK_FULL_PX).
vec2 paintLineLook(int kind, float hd, float pxm) {
  float minPx = kind == PAINT_KIND_RAILWAY ? ${glslFloat(RAIL_MIN_PX)} : ${glslFloat(INK_MIN_PX)};
  return vec2(max(hd, 0.5 * minPx * pxm), min(2.0 * hd / (${glslFloat(INK_FULL_PX)} * pxm), 1.0));
}

// How strongly a road or railway of kind is drawn whose width's share of INK_FULL_PX pixels is y (paintLineLook): y to
// the power INK_GAMMA, and a railway at least RAIL_INK_FLOOR.
float paintLineStrength(int kind, float y) {
  return max(pow(y, ${glslFloat(INK_GAMMA)}), kind == PAINT_KIND_RAILWAY ? ${glslFloat(RAIL_INK_FLOOR)} : 0.0);
}

// How strongly an infrastructure line of a fixed width (roads, railways) is drawn from mask pixels of size s where it
// cannot be drawn as a straight line (paintLineCover): a coarser mask draws it wider by its lower threshold, so it is
// drawn more faintly by as much, to the same amount of colour as the line would have (paintLineLook). Kinds of no fixed
// width (rivers, lakes, car parks): 1.
float paintInk(int kind, float s, float pxm) {
  // A street: fainter only where it is drawn wider than level 2 would (paintStreetInk).
  if (kind == PAINT_KIND_ROAD_STREET) return paintStreetStrength;
  float h = PAINT_FIXED_HALF_WIDTH[kind];
  if (h >= 50.0) return 1.0;
  float drawn = h - paintThreshold(kind, s);
  vec2 line = paintLineLook(kind, h - paintThresholdAt(h, PAINT_FINEST_PIXEL), pxm);
  return pow(min(line.x / max(drawn, 1e-3), 1.0), ${glslFloat(INK_GAMMA)}) * paintLineStrength(kind, line.y);
}

// How strongly a pixel's kind counts where kinds meet (pixelPull in paint.ts): a road or railway much narrower than the
// mask pixel holds its code on about one pixel only, though it lies on top, so it counts by as much more; 1 at the
// finest level and for kinds without a fixed width.
float paintPull(int kind, float s) {
  float h = PAINT_FIXED_HALF_WIDTH[kind];
  return h < 50.0 ? max(1.0, ${glslFloat(PULL_SHARE)} * s / h) : 1.0;
}

// How much a street's pixels count in the share where kinds a and b meet (giveWay in paint.ts): less where a street meets
// a road or a car park, which lie on top; 1 elsewhere.
float paintGiveWay(int a, int b) {
  int o = a == PAINT_KIND_ROAD_STREET ? b : b == PAINT_KIND_ROAD_STREET ? a : -1;
  return o == PAINT_KIND_ROAD_MAJOR || o == PAINT_KIND_ROAD_MINOR || o == PAINT_KIND_PARKING ? ${glslFloat(STREET_GIVES_WAY)} : 1.0;
}

// Kind kt's share against every other kind among the 5 x 5 pixels nearest a point (b: the first of its four nearest, t:
// where it lies between them), each by its weight (paintKindWeight) and its kind's pull, a street's times give
// (paintGiveWay), and how much the share changes over a screen pixel (s: the pixel size). rail: the railway's pixels among them as a line (their weighted principal
// axis: the point's signed distance from it and how widely they spread across it, in pixels), the railway's share
// against every other kind (paintYardDepth), and whether other kinds lie on the point's side of the line (0 to 1).
vec2 paintKindShare(ivec3 b, ivec4 k, vec2 t, int kt, float s, float give, vec2 dpx, vec2 dpy, out vec4 rail) {
  float pT = paintPull(kt, s) * (kt == PAINT_KIND_ROAD_STREET ? give : 1.0);
  float pR = paintPull(PAINT_KIND_RAILWAY, s);
  ivec2 n = ivec2(step(vec2(0.5), t));
  float wxs[5];
  float wys[5];
  float gxs[5];
  float gys[5];
  for (int i = 0; i < 5; i++) {
    vec2 y = vec2(n + ivec2(i - 2)) - t;
    wxs[i] = paintKindWeight(y.x);
    wys[i] = paintKindWeight(y.y);
    gxs[i] = -paintKindWeightSlope(y.x);
    gys[i] = -paintKindWeightSlope(y.y);
  }
  float wT = 0.0, wS = 0.0, rw = 0.0, rP = 0.0, oP = 0.0;
  int kinds[25];
  vec2 gT = vec2(0.0), gS = vec2(0.0), rm = vec2(0.0);
  vec3 rq = vec3(0.0);
  for (int j = 0; j < 5; j++) {
    for (int i = 0; i < 5; i++) {
      ivec2 c = n + ivec2(i - 2, j - 2);
      // The four nearest (k) are read already: twenty-one more fetches, not twenty-five.
      bool inner = c.x >= 0 && c.x <= 1 && c.y >= 0 && c.y <= 1;
      int kind = inner ? k[c.y * 2 + c.x]
        : paintKnownKind(paintInfraKind(paintTexel(ivec3(clamp(b.xy + c, ivec2(0), ivec2(${MASK_SAMPLES - 1})), b.z))), s);
      kinds[j * 5 + i] = kind;
      if (kind == 0) continue;
      float w = wxs[i] * wys[j];
      vec2 g = vec2(gxs[i] * wys[j], wxs[i] * gys[j]);
      float p = paintPull(kind, s);
      float q = p * (kind == PAINT_KIND_ROAD_STREET ? give : 1.0);
      if (kind == kt) { wT += pT * w; gT += pT * g; }
      else { wS += q * w; gS += q * g; }
      if (kind == PAINT_KIND_RAILWAY) {
        vec2 y = vec2(c) - t;
        rw += w;
        rm += w * y;
        rq += w * vec3(y.x * y.x, y.x * y.y, y.y * y.y);
        rP += pR * w;
      } else {
        oP += p * w;
      }
    }
  }
  rail = vec4(1e3, 1e3, rP / max(rP + oP, 1e-6), 0.0);
  if (rw > 0.0) {
    vec2 m = rm / rw;
    vec3 q = rq / rw - vec3(m.x * m.x, m.x * m.y, m.y * m.y);
    float h = 0.5 * (q.x - q.z);
    float r = sqrt(h * h + q.y * q.y);
    // The principal axis: the eigenvector of the larger eigenvalue, (h + r, q.y); (0, 1) where that is nought.
    vec2 v = vec2(h + r, q.y);
    vec2 dir = dot(v, v) > 1e-12 ? normalize(v) : vec2(0.0, 1.0);
    vec2 nrm = vec2(-dir.y, dir.x);
    float at = -dot(nrm, m);
    // The other kinds' weight on the point's side of the line.
    float mine = 0.0;
    float all = rw;
    for (int j = 0; j < 5; j++) {
      for (int i = 0; i < 5; i++) {
        int kind = kinds[j * 5 + i];
        if (kind == 0 || kind == PAINT_KIND_RAILWAY) continue;
        float w = wxs[i] * wys[j];
        all += w;
        if ((dot(nrm, vec2(n + ivec2(i - 2, j - 2)) - t - m) > 0.0) == (at > 0.0)) mine += w;
      }
    }
    rail = vec4(at, sqrt(max(0.5 * (q.x + q.z) - r, 0.0)), rail.z, smoothstep(0.02, 0.1, mine / max(all, 1e-6)));
  }
  float share = wT / max(wT + wS, 1e-6);
  vec2 g = (gT * wS - wT * gS) / max((wT + wS) * (wT + wS), 1e-6) / s;
  return vec2(share, max(0.5 * (abs(dot(g, dpx)) + abs(dot(g, dpy))), 1e-4));
}

PaintLevel paintLevel(vec4 m, float d, float fw, float pxm, vec2 dpx, vec2 dpy) {
  PaintLevel L = PaintLevel(0.0, 0.0, vec4(0.0), 0.0, 0.0, 0.0, vec4(0.0), vec4(0.0), vec2(0.0), 0.0, 0, 0.0, vec3(0.0), 0.0, 1.0,
    vec2(0.0), 1e6, vec2(0.0), 0.0, 0.0, 0.0, 0.0, 1.0, 0.0, 1e6, 0.0, 0.0);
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
    if (s00 != 0) { e00 = paintEntry(s00); paintAddEntry(L, e00, wq.x, m.w, d, fw, pxm); sum += wq.x; }
    if (s10 != 0) { e10 = s10 == s00 ? e00 : paintEntry(s10); paintAddEntry(L, e10, wq.y, m.w, d, fw, pxm); sum += wq.y; }
    if (s01 != 0) { e01 = s01 == s00 ? e00 : s01 == s10 ? e10 : paintEntry(s01); paintAddEntry(L, e01, wq.z, m.w, d, fw, pxm); sum += wq.z; }
    if (s11 != 0) {
      e11 = s11 == s00 ? e00 : s11 == s10 ? e10 : s11 == s01 ? e01 : paintEntry(s11);
      paintAddEntry(L, e11, wq.w, m.w, d, fw, pxm);
      sum += wq.w;
    }
    float inv = 1.0 / max(sum, 1e-6);
    float pistes = 1.0 / max(L.edge.a, 1e-6);
    L.edge = vec4(L.edge.rgb / max(L.amount + 1e-3 * L.edge.a, 1e-9), L.edge.a * inv);
    L.amount *= pistes;
    L.cordEnd *= pistes;
    L.area *= pistes;
    L.base *= inv;
    L.style *= inv;
    L.track *= inv;
    L.snow = 1.0;
    L.snowThr *= inv;
    vec4 z = vec4(p00.z, p10.z, p01.z, p11.z);
    L.snowGrad = vec2(mix(z.y - z.x, z.w - z.z, t.y), mix(z.z - z.x, z.w - z.y, t.x)) * ${glslFloat(SDF_UNIT)} / m.w;
    // Cross-country tracks: drawn as a straight line where one fits (a 4 m track's own distances never reach its middle
    // at any mask level, and its drawn edge would step with the pixel grid), from the cells around (paintTrackAround).
    if (L.track > 0.0) {
      bvec4 ok4 = bvec4(s00 == 0 || e00.x == PAINT_KIND_NORDIC, s10 == 0 || e10.x == PAINT_KIND_NORDIC,
        s01 == 0 || e01.x == PAINT_KIND_NORDIC, s11 == 0 || e11.x == PAINT_KIND_NORDIC);
      paintTrackAround(L, b, z, ivec4(s00, s10, s01, s11), ok4, t, m.w);
    }
  }

  // Infrastructure: which kind shows is decided from the four pixels' kinds with the bilinear weights, as the distance
  // is interpolated (infraKindAt in paint.ts: the same in JavaScript): each kind's share of the weight; the heaviest
  // wins, and where it meets the next heaviest (equal shares) the two colours blend over about a screen pixel. So the
  // line where two kinds meet runs smoothly between pixels, not along the pixel grid; codes are never blended.
  ivec4 raw = ivec4(paintInfraKind(p00), paintInfraKind(p10), paintInfraKind(p01), paintInfraKind(p11));
  ivec4 k = ivec4(paintKnownKind(raw.x, m.w), paintKnownKind(raw.y, m.w), paintKnownKind(raw.z, m.w), paintKnownKind(raw.w, m.w));
  if (k != ivec4(0)) {
    // A kind this build does not know draws nothing: the known kinds fade out towards its pixels as they would towards
    // none, and the distances it shares with them (one union) are not drawn in their colour.
    L.infraUnknown = dot(wq, vec4(notEqual(raw, k)));
    vec4 nz = vec4(notEqual(k, ivec4(0)));
    vec4 wk = wq * nz;
    float sum = wk.x + wk.y + wk.z + wk.w;
    // Each pixel's kind's total weight among the four, each pulled by its kind (paintPull).
    vec4 wp = wk * vec4(paintPull(k.x, m.w), paintPull(k.y, m.w), paintPull(k.z, m.w), paintPull(k.w, m.w));
    vec4 same = vec4(
      dot(wp, vec4(equal(k, ivec4(k.x)))), dot(wp, vec4(equal(k, ivec4(k.y)))),
      dot(wp, vec4(equal(k, ivec4(k.z)))), dot(wp, vec4(equal(k, ivec4(k.w)))));
    int top = 0;
    float best = same.x;
    if (same.y > best) { top = 1; best = same.y; }
    if (same.z > best) { top = 2; best = same.z; }
    if (same.w > best) { top = 3; best = same.w; }
    int kt = k[top];
    vec4 isT = vec4(equal(k, ivec4(kt))) * nz;
    vec4 rest = same * (nz - isT);
    int next = 0;
    float second = rest.x;
    if (rest.y > second) { next = 1; second = rest.y; }
    if (rest.z > second) { next = 2; second = rest.z; }
    if (rest.w > second) { next = 3; second = rest.w; }
    int ks = second > 0.0 ? k[next] : kt;
    vec4 isS = second > 0.0 ? vec4(equal(k, ivec4(ks))) * nz : vec4(0.0);
    float share = 1.0;
    float blend = 1.0;
    vec4 z = vec4(p00.w, p10.w, p01.w, p11.w);
    // A railway alone among the four, deep inside the union of infrastructure (a yard, or a line with a street or a car
    // park beside it): its share among the sixteen too, for how deep inside its own pixels it lies (paintYardDepth).
    float dHere = (mix(mix(z.x, z.y, t.x), mix(z.z, z.w, t.x), t.y) - ${glslFloat(SDF_ZERO)}) * ${glslFloat(SDF_UNIT)};
    bool yardCell = kt == PAINT_KIND_RAILWAY && dHere > ${glslFloat(RAIL_YARD_FROM_M - 1)};
    if (ks != kt || yardCell) {
      // The kinds' shares, from the 4 x 4 nearest pixels with cubic B-spline weights: bilinear weights put the line
      // where they meet on arcs that bulge at every pixel; these bend it smoothly. The heavier kind wins.
      vec4 rail;
      vec2 sh = paintKindShare(b, k, t, kt, m.w, paintGiveWay(kt, ks), dpx, dpy, rail);
      if (ks != kt && sh.x < 0.5) { int swap = kt; kt = ks; ks = swap; sh.x = 1.0 - sh.x; }
      share = sh.x;
      if (ks != kt) blend = smoothstep(0.5 - sh.y, 0.5 + sh.y, share);
      L.railShare = rail.z;
      // A railway beside another kind (a street, a road, a car park), its pixels a band a pixel or two wide: drawn as the
      // line through them (their principal axis), at the finest level's width, so its edge there is
      // straight, not the pixel staircase where the two kinds' codes meet. Only towards the other kind: on its far side
      // (snow, its own shoulder) the railway keeps its edge from the distances.
      if (ks != kt && (kt == PAINT_KIND_RAILWAY || ks == PAINT_KIND_RAILWAY)) {
        float thin = 1.0 - smoothstep(0.85, 1.1, rail.y);
        if (thin > 0.0) {
          int other = kt == PAINT_KIND_RAILWAY ? ks : kt;
          float h = PAINT_FIXED_HALF_WIDTH[PAINT_KIND_RAILWAY];
          vec2 look = paintLineLook(PAINT_KIND_RAILWAY, h - paintThresholdAt(h, PAINT_FINEST_PIXEL), paintPxmT);
          float aaL = 0.5 * paintPxmT;
          float onLine = paintLineStrength(PAINT_KIND_RAILWAY, look.y) * (1.0 - smoothstep(look.x - aaL, look.x + aaL, abs(rail.x) * m.w));
          float shared = kt == PAINT_KIND_RAILWAY ? blend : 1.0 - blend;
          float towards = rail.w;
          float railW = mix(shared, mix(max(onLine, shared), onLine, towards), thin);
          kt = railW >= 0.5 ? PAINT_KIND_RAILWAY : other;
          ks = kt == PAINT_KIND_RAILWAY ? other : PAINT_KIND_RAILWAY;
          blend = kt == PAINT_KIND_RAILWAY ? railW : 1.0 - railW;
          share = max(railW, 1.0 - railW);
        }
      }
    }
    L.street = (kt == PAINT_KIND_ROAD_STREET ? blend : 0.0) + (ks == PAINT_KIND_ROAD_STREET && ks != kt ? 1.0 - blend : 0.0);
    L.infra = 1.0;
    L.infraKind = kt;
    L.infraShare = share;
    L.infraBase = mix(PAINT_INFRA[ks], PAINT_INFRA[kt], blend);
    L.infraInk = mix(paintInk(ks, m.w, pxm), paintInk(kt, m.w, pxm), blend);
    L.infraThr = (wk.x * paintDrawThreshold(k.x, m.w) + wk.y * paintDrawThreshold(k.y, m.w) + wk.z * paintDrawThreshold(k.z, m.w)
      + wk.w * paintDrawThreshold(k.w, m.w)) / sum;
    // A road or railway alone among the four: its distances are its half width less the distance from its centreline.
    // Where that line runs straight across the cell, the four distances with the right signs (the sides of the line) are
    // a plane: interpolated, its size is the distance from the centreline, exact between the pixels. So the line can be
    // drawn at the finest mask's width from every mask level: a coarser one's lower threshold would draw it wider.
    float h = PAINT_FIXED_HALF_WIDTH[kt];
    if (h < 50.0 && dot(isT, vec4(1.0)) == dot(nz, vec4(1.0))) {
      L.lineFit = paintLineFit(vec4(p00.w, p10.w, p01.w, p11.w), h, t, m.w, 1.0, L.lineDist, L.lineGrad);
      L.lineHalf = h - paintThresholdAt(h, PAINT_FINEST_PIXEL);
    }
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

// How far the bilinear distance d can be trusted as the distance to the true edge: its gradient has length 1 there. On
// a ribbon narrower than a few mask pixels, and on the ridge along a ribbon's middle, it is shorter, and detail laid
// out by d would show the pixel grid; detail placed by d fades out there.
float paintTrust(vec2 grad) { return smoothstep(0.75, 0.92, length(grad)); }

// How much of a freeride piste's band is on here: dashes DASH_ON_M long, DASH_PERIOD_M apart, measured along the edge
// from the nearest freeride centreline segment (freerideDashLines), so they keep their length round a bend and do not
// move with the camera; an even 60 % where a dash would span under about 4 pixels, or away from every centreline held.
float paintFreerideDash(float pxm) {
  float far = smoothstep(1.0, 2.5, pxm);
  if (far >= 1.0) return 0.6;
  vec2 p = vTerrainPos.xz;
  float best = 1e9;
  int bi = -1;
  float bt = 0.0;
  float side = 0.0;
  for (int i = 0; i < PAINT_FREERIDE_MAX; i++) {
    if (i >= uFreerideCount) break;
    vec4 ab = texelFetch(uFreeride, ivec2(2 * i, 0), 0);
    vec2 dir = ab.zw - ab.xy;
    float len = max(length(dir), 1e-3);
    dir /= len;
    vec2 q = p - ab.xy;
    float t = dot(q, dir);
    float cr = dir.x * q.y - dir.y * q.x;
    // Nearest by distance to the segment; at a bend, where two are as near, by distance to their lines (the bisector).
    float score = length(q - dir * clamp(t, 0.0, len)) + 0.01 * abs(cr);
    if (score < best) { best = score; bi = i; bt = t; side = cr; }
  }
  if (bi < 0 || best > 60.0) return 0.6;
  vec2 u0 = texelFetch(uFreeride, ivec2(2 * bi + 1, 0), 0).xy;
  float y = fract(((side > 0.0 ? u0.x : u0.y) + bt) / ${glslFloat(DASH_PERIOD_M)}) * ${glslFloat(DASH_PERIOD_M)};
  float aa = max(pxm, 1e-3);
  // On for |y - P/2| < ON/2: a dash centred in the period, so the wrap of y falls in a gap.
  float dash = 1.0 - smoothstep(${glslFloat(DASH_ON_M / 2)} - aa, ${glslFloat(DASH_ON_M / 2)} + aa, abs(y - ${glslFloat(DASH_PERIOD_M / 2)}));
  return mix(dash, 0.6, far);
}

// Snow paint over the ground's colour: the groomed or track colour, its fine detail, and the difficulty band. d: the
// distance from the true edge, thr: the drawing threshold (the drawn edge), fw: how much d changes over a pixel, pxm:
// the metres a screen pixel spans; edge: the pistes' colour and share, amount: how strongly it lies here
// (paintPisteAmount), cordEnd: where the corduroy runs, area: the share of area pistes.
vec3 paintSnowLook(vec3 albedo, float d, float thr, float fw, float pxm, vec4 edge, float amount, float cordEnd, float area,
    vec4 base, vec4 style, vec2 grad, float track) {
  vec3 c = mix(albedo, base.rgb, base.a);
  if (uPaintDetail > 0.5 && fw < 0.2) {
    // Corduroy: the groomer's ridges run with the piste (lines of equal d), 0.45 m apart across it, gone once a pixel
    // spans 0.15 m. They end before the ribbon's middle, by each piste's own width (on an area: before the distances'
    // range ends, and where d stops growing, on its ridges), each along a line of equal d, so they leave no blocks of the
    // pixel grid; and they fade in beside the band, where the 0.25 m steps of the distances would bend them most.
    float d0 = thr * (1.0 - smoothstep(0.5, 1.0, 1.25 * pxm / PAINT_EDGE_BAND));
    float cord = style.x * (1.0 - smoothstep(0.075, 0.15, fw)) * smoothstep(PAINT_EDGE_BAND + 0.4, PAINT_EDGE_BAND + 2.4, d - d0)
      * cordEnd * mix(1.0, paintTrust(grad), area);
    if (cord > 0.0) c *= 1.0 - 0.05 * cord * (0.5 + 0.5 * cos(6.2831853 * d / 0.45));
    // Track-set snow: a faint, even grain. A 4 m track is narrower than a mask pixel at every level, so nothing inside
    // it (grooves, the skating lane) can be placed by d: lines laid along its contours wander with the pixel grid.
    float grain = (style.z + style.w > 0.0 ? 1.0 : 0.0) * (1.0 - smoothstep(0.05, 0.12, fw));
    if (grain > 0.0) c *= 1.0 - 0.035 * grain * terrainNoise(vTerrainPos.xz / 0.35);
  }
  // A cross-country track's colour (paintTrackAmount): its line far away, its quiet edge close up.
  c = mix(c, PAINT_TRACK, track);
  if (style.y > 0.0) amount *= mix(1.0, paintFreerideDash(pxm), style.y);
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
    // A yard (many tracks side by side; railYard in paint.ts) is snowed in: a light, grey, snow-dusted bed inside a dark
    // rim, the ballast showing through faintly unevenly close up, evenly further out. A single line or two never.
    float yard = smoothstep(${glslFloat(RAIL_YARD_FROM_M)}, ${glslFloat(RAIL_YARD_TO_M)}, d);
    if (yard > 0.0) {
      // Broad, low patches of value noise turned off the axes (its lattice would show as squares): a calm bed, not
      // blotches.
      vec2 pq = mat2(0.8, -0.6, 0.6, 0.8) * xz / 12.0;
      float patches = fine ? mix(0.6 * terrainNoise(pq) + 0.4 * terrainNoise(pq * 2.3 + 11.3), 0.5, smoothstep(0.5, 2.0, spread)) : 0.5;
      vec3 bed = mix(PAINT_YARD_BED, base, 0.14 + 0.12 * smoothstep(0.2, 0.8, patches));
      c = mix(c, bed, yard);
    }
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
    // An even cleared surface with a slightly darker rim, ${PARKING_RIM_M} m wide (no bays: laid along an edge's rounded
    // direction they broke and doubled where the direction stepped).
    c *= 1.0 - ${glslFloat(PARKING_RIM_DARKEN)} * paintBand(d, ${glslFloat(PARKING_RIM_M)}, fw, 0.0);
  }
  return c;
}

// How much of a straight road or railway (PaintLevel.line*) covers here, weighted by how well the line fits: as
// paintLineLook and paintLineStrength say.
float paintLineCover(PaintLevel L, float pxm, vec2 dpx, vec2 dpy) {
  if (L.lineFit <= 0.0) return 0.0;
  vec2 look = paintLineLook(L.infraKind, L.lineHalf, pxm);
  float aa = max(0.5 * (abs(dot(L.lineGrad, dpx)) + abs(dot(L.lineGrad, dpy))), 1e-3);
  return L.lineFit * paintLineStrength(L.infraKind, look.y) * (1.0 - smoothstep(look.x - aa, look.x + aa, L.lineDist));
}

// How much d changes over a pixel, for the anti-aliasing of a drawn edge: fwidth(d), fw, but no more than the bilinear
// gradient of the four nearest pixels says. Across the middle of a ribbon a pixel or two wide, fwidth spans the ridge of
// d and is large where the ridge dips between mask pixels: the edge's smoothstep would reach the middle there and pale it
// in beads along the ribbon. The cell's own gradient is small on the ridge, so the middle stays solid.
float paintEdgeWidth(float fw, vec2 grad, vec2 dpx, vec2 dpy) {
  return 0.5 * clamp(abs(dot(grad, dpx)) + abs(dot(grad, dpy)), 1e-3, fw);
}

// Infrastructure as levels F and C draw it at C's share k, at distance dy from its true edge (fwidth wy; sF, sC: the levels'
// pixel sizes): its colour, premultiplied by how much of it covers here, and that cover.
vec4 paintInfraDraw(PaintLevel F, PaintLevel C, float k, float dy, float wy, float sF, float sC, float strength, float pxm,
    vec2 dpx, vec2 dpy) {
  vec2 grad = mix(F.infraGrad, C.infraGrad, k);
  float s = mix(sF, sC, k);
  float thr = mix(F.infraThr, C.infraThr, k);
  float aa = paintEdgeWidth(wy, grad, dpx, dpy);
  // A road or railway drawn wider by a coarser mask is drawn more faintly by as much, per kind (paintInk) ...
  float cover = smoothstep(-aa, aa, dy - thr) * mix(F.infraInk, C.infraInk, k);
  // ... except where it runs straight across the cell: there it is drawn at the finest mask's width from every level,
  // and no thinner than 1.2 screen pixels (paintLineCover).
  float fit = mix(F.lineFit, C.lineFit, k);
  if (fit > 0.0) {
    float line = mix(paintLineCover(F, pxm, dpx, dpy), paintLineCover(C, pxm, dpx, dpy), k);
    cover = cover * (1.0 - fit) + line;
  }
  cover *= strength * (1.0 - mix(F.infraUnknown, C.infraUnknown, k));
  vec3 base = mix(F.infraBase, C.infraBase, k);
  // The look of the kind that weighs most, fading out towards where another kind takes over; a railway's yard by its
  // depth inside its own pixels too (paintYardDepth).
  bool fine = k < 0.5;
  int kind = fine ? F.infraKind : C.infraKind;
  float share = fine ? F.infraShare : C.infraShare;
  float dl = kind == PAINT_KIND_RAILWAY ? paintYardDepth(dy, fine ? F.railShare : C.railShare, fine ? sF : sC) : dy;
  vec3 look = paintInfraLook(kind, base, dl, wy, s, grad, dpx, dpy);
  vec3 infra = mix(base, look, smoothstep(0.5, 0.75, share));
  return vec4(infra * cover, cover);
}

// The paint stage: snow paint over infrastructure paint over the ground's colour (albedo); slopeN is the logic grid's
// slope normal (terrainSlopeNormal), smooth at every level: the drawn normals' detail would fade paint in specks.
// snowSlopeDeg: the steepest slope within 10 m, smoothed (terrainMaterial.ts snowPaintSlope), in degrees.
vec3 terrainPaint(vec3 albedo, vec3 slopeN, float snowSlopeDeg) {
  vec2 dpx = dFdx(vTerrainPos.xz);
  vec2 dpy = dFdy(vTerrainPos.xz);
  // vViewPosition: three's varying of MeshStandardMaterial (the eye-space position, negated), which the terrain
  // material is; the paint stage declares none of its own (tests/unit/paint.test.ts pins that it is there).
  vec3 viewDir = normalize(vViewPosition);
  paintViewPixel = length(vViewPosition) * 0.5 * (length(dFdx(viewDir)) + length(dFdy(viewDir)));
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
  vec2 wF = max(fwidth(dF), vec2(1e-3));
  vec2 wC = max(fwidth(dC), vec2(1e-3));
  float steep = smoothstep(${glslFloat(cosDeg(STEEP_TO_DEG))}, ${glslFloat(cosDeg(STEEP_FROM_DEG))}, slopeN.y);
  // Snow paint is gone where the steepest slope within 10 m (smooth) reaches 68°, on a line softened over a few pixels
  // (no more than about a metre at a lip; a pixel where a pixel spans more; never from below 65°): so a piste mapped
  // over a cliff's lip ends at the lip on a smooth line, and is not drawn down the face half see-through.
  float slopeAa = fwidth(snowSlopeDeg);
  float cutSoft = clamp(max(min(${glslFloat(SNOW_CUT_SOFT_PX)} * slopeAa, ${glslFloat(SNOW_CUT_SOFT_DEG)}), slopeAa), 1e-3,
    ${glslFloat(SNOW_CUT_DEG - SNOW_STEEP_FROM_DEG)});
  float strengthSnow = presence
    * (1.0 - smoothstep(${glslFloat(SNOW_CUT_DEG)} - cutSoft, ${glslFloat(SNOW_CUT_DEG)}, snowSlopeDeg));
  // A cross-country track is drawn no thinner than a few pixels: as far out as the widest a pixel can make it, within
  // the distances' stored range (paintTrackReach). Below the levels' own reach only where a pixel spans metres.
  float reachS = min(min(paintReachSnow(vMaskF.w), paintReachSnow(vMaskC.w)),
    paintTrackReach(length(vec2(length(dpx), length(dpy))))) - w.x;
  // The ground as paintTrackSpan measures it.
  vec3 ray = normalize(vTerrainPos - cameraPosition);
  paintGroundN = slopeN;
  paintAlong = ray - slopeN * dot(slopeN, ray);
  paintAlong /= max(length(paintAlong), 1e-4);
  paintFacing = max(abs(dot(slopeN, ray)), 0.1);
  // The metres a screen pixel spans on the ground, smoothly (paintTrackSpan): how wide a track or street is on screen.
  float pxmT = 0.5 * paintViewPixel * (1.0 + 1.0 / paintFacing);
  paintPxmT = pxmT;
  // A street no thinner than STREET_MIN_PX pixels, fainter by as much (paintStreetHalf, paintStreetInk).
  paintStreetThr = ${glslFloat(HALF_MIN_WIDTH[KIND_CODE.road_street])} - paintStreetHalf(pxmT);
  paintStreetStrength = paintStreetInk(pxmT);
  float reachI = min(paintReachInfra(vMaskF.w), paintReachInfra(vMaskC.w)) - w.y;
  // Where a node blends level 2 into level 1, streets cross-fade (below): each level's own distance may draw.
  float dI = useC && useF ? max(d.y, max(dF.y, dC.y)) : d.y;
  float strength = presence * steep;
  if (max(strength, strengthSnow) <= 0.0 || (d.x <= reachS && dI <= reachI)) return albedo;
  // The kinds' colours now (uniform over the frame; only where paint can be drawn).
  for (int i = 0; i < PAINT_INFRA_KINDS; i++) PAINT_INFRA[i] = mix(PAINT_INFRA_DAY[i], PAINT_INFRA_NIGHT[i], uPaintNight);

  float pxm = 0.5 * (length(dpx) + length(dpy));
  PaintLevel F = paintLevel(useF ? vMaskF : vec4(-1.0), d.x, w.x, pxm, dpx, dpy);
  PaintLevel C = F;
  if (useC) C = paintLevel(vMaskC, d.x, w.x, pxm, dpx, dpy);
  vec3 colour = albedo;

  float iF = (1.0 - toCoarse) * F.infra;
  float iC = toCoarse * C.infra;
  if (iF + iC > 0.0) {
    float k = iC / (iF + iC);
    // The two levels morphed into each other, as the ground is.
    vec4 drawn = paintInfraDraw(F, C, k, d.y, w.y, vMaskF.w, vMaskC.w, strength, pxm, dpx, dpy);
    // Streets are in level 2 only (level 1 holds none, and its distances ignore them): morphed, a street would narrow
    // into dashes as level 1's distance pulled its middle down. Where level 2 draws a street, the two levels' own
    // drawings cross-fade instead (paintStreetFade): the street fades out evenly with distance, whatever lies beside it,
    // and at the blend's end level 1's drawing is all there is, as when the node stops sampling level 2.
    float z = useC ? F.street * F.infra : 0.0;
    if (z > 0.0) {
      float keep = paintStreetFade(toCoarse);
      vec4 fine = paintInfraDraw(F, C, 0.0, dF.y, wF.y, vMaskF.w, vMaskC.w, strength, pxm, dpx, dpy);
      vec4 coarse = C.infra > 0.0 ? paintInfraDraw(F, C, 1.0, dC.y, wC.y, vMaskF.w, vMaskC.w, strength, pxm, dpx, dpy) : vec4(0.0);
      drawn = mix(drawn, keep * fine + (1.0 - keep) * coarse, z);
    }
    paintInfraCover = drawn.a;
    colour = colour * (1.0 - drawn.a) + drawn.rgb;
  }

  float sF = (1.0 - toCoarse) * F.snow;
  float sC = toCoarse * C.snow;
  if (sF + sC > 0.0) {
    float k = sC / (sF + sC);
    vec2 grad = mix(F.snowGrad, C.snowGrad, k);
    float thr = mix(F.snowThr, C.snowThr, k);
    // Cross-country tracks: no thinner than TRACK_MIN_PX pixels on screen (q: the metres across the track a pixel spans,
    // from the distances' direction; on a track's middle, where they have none, the pixel's footprint), so a far track is
    // a line, not beads. Drawn from the distances, only ever wider than the level draws it.
    float track = mix(F.track, C.track, k);
    vec2 across = grad / max(length(grad), 1e-3);
    float qT = length(grad) > 0.3 ? paintTrackSpan(across) : pxmT;
    float lineT = paintTrackHalf(qT);
    float hN = PAINT_HALF_MIN_WIDTH[PAINT_KIND_NORDIC];
    thr = mix(thr, min(thr, hN - lineT), track);
    float aa = paintEdgeWidth(w.x, grad, dpx, dpy);
    // e: the metres inside the drawn edge.
    float e = d.x - thr;
    float cover = smoothstep(-aa, aa, e);
    float trackAmount = 0.0;
    if (track > 0.0) {
      // From the distances: its fill only, no edge band (the distances cannot place it: a 4 m track's never reach its
      // middle), so where the line ends only its band fades out and its middle stays as it was; paler by as much as the
      // level draws it wider than the line (as roads, paintInk), so a coarser level adds no colour. Its width on screen
      // by the pixel's smooth size (pxmT; the distances' direction turns at a bend, and on merged tracks' middle it has
      // none).
      float drawn = hN - thr;
      float ink = pow(min(lineT / max(drawn, 1e-3), 1.0), ${glslFloat(INK_GAMMA)});
      float amount = ink * paintTrackInside(2.0 * lineT / pxmT);
      // As a straight line where one fits, each level's by how well it fits here (both run on smoothly from cell to
      // cell: paintTrackAround): at the finest level's width from every level, its band from its true edge.
      float wF = (1.0 - k) * F.trackFit;
      float wC = k * C.trackFit;
      float fit = wF + wC;
      if (fit > 0.0) {
        float q = (wF * F.trackQ + wC * C.trackQ) / fit;
        float hw = paintTrackHalf(q);
        float eL = hw - (wF * F.trackDist + wC * C.trackDist) / fit;
        // The track's own edge from the distances, no wider than the line's. Where the line's edge lies well inside it
        // (at a junction the line runs on into the other track) its band fades out: it never cuts across the track.
        float eRef = d.x - max(thr, hN - lineT);
        float keep = 1.0 - smoothstep(0.4, 1.0, eRef - eL);
        // Covered: the line, and where it ends (a junction) the track's own surface; a coarser level's wider drawing
        // only as far as no line fits.
        cover = mix(cover, max(smoothstep(-0.5 * q, 0.5 * q, eL), smoothstep(-aa, aa, eRef)), fit * track);
        amount = mix(amount, paintTrackAmount(eL, hw, q, 2.0 * hw / pxmT, keep), fit);
      }
      trackAmount = track * amount;
    }
    paintSnowCover = cover * strengthSnow;
    // The pistes' colour and amounts, weighted by their share at each level.
    float pF = (1.0 - k) * F.edge.a;
    float pC = k * C.edge.a;
    float kp = pC / max(pF + pC, 1e-6);
    vec4 edge = vec4(mix(F.edge.rgb, C.edge.rgb, kp), pF + pC);
    vec3 snow = paintSnowLook(albedo, d.x, thr, w.x, pxm, edge, mix(F.amount, C.amount, kp), mix(F.cordEnd, C.cordEnd, kp),
      mix(F.area, C.area, kp), mix(F.base, C.base, k), mix(F.style, C.style, k), grad, trackAmount);
    colour = mix(colour, snow, paintSnowCover);
  }
  return colour;
}
`;
