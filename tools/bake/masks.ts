/**
 * Bakes the ground-paint masks (npm run bake:masks): for every terrain tile of levels 0–2, MASK_SAMPLES² pixels of
 * [snow paint id and infrastructure kind code, signed distance to snow paint, signed distance to infrastructure paint]
 * (src/data/formats.ts), from public/data/features.json (pistes, nordic tracks, the paint table) and, for infrastructure,
 * the elements features/paint.ts selectInfrastructure picks from the frozen extract (tools/bake/sources/osm/; lib/osm.ts
 * extractChoice fails when it is missing or incomplete).
 *
 * Painted shapes: piste lines widthM wide, piste areas their outline; nordic tracks 4 m; road_major 9 m; road_minor
 * 6.5 m; railways 4 m; river lines 14 m; lakes, river polygons and parking their outline (lib/sdf.ts paints them).
 * The ground between the ends of a yard's tracks is railway too (features/yard.ts).
 * At each level, parts of car parks narrower than 1.5 pixels are not painted (lib/sdf.ts openedArea), nor pieces of what
 * remains under PARKING_PAINT_M2, before the closing; a car park level 1 would lose whole though level 2 paints it is
 * painted there widened to 1.5 pixels.
 * Each channel's union is closed per level as drawn: gaps between its shapes, as the app draws them, under 1.5 pixels
 * fill (lib/sdf.ts closingRadiusM, drawnMarginM).
 * A tile gets a file iff any pixel, apron included, has a code in either channel; terrain/index.json's hasMask flags are rewritten
 * to match and stale mask files removed, so the bake runs again on a fresh pyramid. Writes tools/bake/reports/masks.json
 * and mask-classic.png (or, with GARMISCH_DATA_DIR=<dir>, into <dir> and <dir>/../reports).
 * A pure function of its inputs: re-running gives byte-identical files.
 */
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { deflateSync, inflateSync } from 'node:zlib';
import { PNG } from 'pngjs';
import {
  INFRA_KINDS, MASK_LEVELS, MASK_SAMPLES, PAINT_MIN_WIDTH_M, SDF_UNIT, SDF_ZERO, TILE_CELLS, TILE_SAMPLES, levelSpacing, maskInfraKind,
  maskSnowId, paintThresholdM, tileKey, tileSize, type Difficulty, type MapFeatures, type PaintKind, type TerrainIndex,
} from '../../src/data/formats';
import { DATA_DIR, TERRAIN_REPORTS_DIR } from './lib/dataDir';
import { PARKING_PAINT_M2, selectInfrastructure, type InfraElement } from './features/paint';
import { extractChoice, linesOf, osmId, readExtract, ringsOf, type OsmElement, type OsmQueryName } from './lib/osm';
import { pointAt2 } from './features/common';
import { EASE_M, riverRibbons, taperedCapsule, type RiverPolygon } from './features/riverWidth';
import { yardEnds } from './features/yard';
import { MaskPainter, PAINT_ORDER, closingRadiusM, idReachM, type PaintShape, type Pt } from './lib/sdf';
import { DETAIL_AREAS, LOGIC } from './lib/world';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const HALF_W = (LOGIC.W * LOGIC.mPerPx) / 2;
const HALF_H = (LOGIC.H * LOGIC.mPerPx) / 2;
const N = MASK_SAMPLES;
const L2_PIXEL_M2 = levelSpacing(2) ** 2;

/** Ribbon widths in metres by paint kind (pistes carry their own widthM): the contract's PAINT_MIN_WIDTH_M, so the bake
 *  paints the width the app's drawing threshold assumes. */
export const PAINT_WIDTH_M: Partial<Record<PaintKind, number>> = Object.fromEntries((['nordic', 'road_major', 'road_minor', 'railway', 'river'] as const)
  .map((k) => [k, PAINT_MIN_WIDTH_M[k]]));
/** A street's width by highway=* where it has no usable width tag, in metres: a town street's carriageway, the median
 *  of the extract's 36 tagged residential widths (4 m; 5 m painted a lane between houses onto their walls); an
 *  access road's single lane; the rest, with few tags, as a town street with its kerbs. */
export const STREET_WIDTH_M: Record<string, number> = { residential: 4, living_street: 4.5, unclassified: 5,
  pedestrian: 5, service: 3.5 };
/** The widest street width tag taken at its word, in metres: a road_major's width (PAINT_MIN_WIDTH_M), so no street is
 *  painted wider than a main road; wider tags count as this. */
export const STREET_MAX_WIDTH_M = 9;
/**
 * A street's painted width: its width tag (metres) when it has one, between PAINT_MIN_WIDTH_M.road_street (the width
 * the app's drawing threshold assumes) and STREET_MAX_WIDTH_M; otherwise STREET_WIDTH_M by highway.
 */
export function streetWidthM(tags: Record<string, string>): number {
  const tagged = Number.parseFloat((tags.width ?? '').replace(',', '.'));
  const w = Number.isFinite(tagged) && tagged > 0 ? Math.min(tagged, STREET_MAX_WIDTH_M) : STREET_WIDTH_M[tags.highway];
  if (w === undefined) throw new Error(`street: highway=${tags.highway} has no width`);
  return Math.max(PAINT_MIN_WIDTH_M.road_street, w);
}

const sha256 = (data: Buffer | Uint8Array): string => createHash('sha256').update(data).digest('hex');
function log(msg: string): void {
  const rss = process.memoryUsage().rss / 2 ** 20;
  process.stdout.write(`[${(performance.now() / 1000).toFixed(1).padStart(6)} s, ${rss.toFixed(0).padStart(5)} MB] ${msg}\n`);
}
const plan = (line: number[]): Pt[] => {
  const out: Pt[] = [];
  for (let i = 0; i < line.length; i += 3) out.push({ x: line[i], z: line[i + 2] });
  return out;
};
const ring = (flat: number[]): Pt[] => {
  const out: Pt[] = [];
  for (let i = 0; i < flat.length; i += 2) out.push({ x: flat[i], z: flat[i + 1] });
  return out;
};

/**
 * The shapes to paint: every snow entry of the paint table (id = paint id) from features.json, then the selected
 * infrastructure (ids after the table's, in selection order; the mask stores only their kind).
 */
export function paintShapes(features: MapFeatures, infra: InfraElement[]): PaintShape[] {
  const shapes: PaintShape[] = [];
  const segments = new Map(features.segments.map((s) => [s.paintId, s]));
  const tracks = new Map(features.nordic.map((t) => [t.paintId, t]));
  features.paint.forEach((p, id) => {
    if (p.kind === 'none') return;
    if (p.kind === 'piste') {
      const s = segments.get(id);
      if (!s) throw new Error(`paint ${id}: no piste segment has this paint id`);
      shapes.push(s.area ? { id, kind: 'piste', rings: [ring(s.outline!)] } : { id, kind: 'piste', lines: [plan(s.line)], halfWidth: s.widthM / 2 });
      return;
    }
    if (p.kind === 'nordic') {
      const t = tracks.get(id);
      if (!t) throw new Error(`paint ${id}: no nordic track has this paint id`);
      shapes.push({ id, kind: 'nordic', lines: [plan(t.line)], halfWidth: PAINT_WIDTH_M.nordic! / 2 });
      return;
    }
    throw new Error(`paint ${id}: kind ${p.kind} is not snow; the paint table holds snow entries only`);
  });
  const riverPolygons: RiverPolygon[] = infra.filter((e) => e.kind === 'river' && e.polygon)
    .map((e) => ({ ...ringsOf(e.element), rivers: e.rivers }));
  infra.forEach(({ kind, element, polygon, lines }, k) => {
    const id = features.paint.length + k;
    if (kind === 'none' || kind === 'piste' || kind === 'nordic') throw new Error(`infrastructure ${k}: kind ${kind}`);
    if (polygon) {
      const { outer, inner } = ringsOf(element);
      shapes.push({ id, kind, rings: [...outer, ...inner] });
    } else if (kind === 'river') {
      shapes.push(...riverShapes(id, element, riverPolygons));
    } else if (kind === 'road_street') {
      shapes.push({ id, kind, lines: lines ?? linesOf(element), halfWidth: streetWidthM(element.tags) / 2 });
    } else {
      shapes.push({ id, kind, lines: linesOf(element), halfWidth: PAINT_WIDTH_M[kind]! / 2 });
    }
  });
  // The ground between a yard's track ends, its edge as far outside them as the tracks' own round ends.
  const railways = infra.filter((e) => e.kind === 'railway');
  for (const { element, ring: r } of yardEnds(railways.map((e) => e.element))) {
    const id = features.paint.length + infra.findIndex((e) => e.kind === 'railway' && e.element === element);
    shapes.push({ id, kind: 'railway', rings: [r] }, { id, kind: 'railway', lines: [r], halfWidth: PAINT_WIDTH_M.railway! / 2 });
  }
  return shapes;
}

/**
 * A river line's painted width: its `width` tag (metres) when it has one, but never under PAINT_MIN_WIDTH_M.river (the
 * width the app's drawing threshold assumes); otherwise that width.
 */
export function riverWidthM(tags: Record<string, string>): number {
  const tagged = Number.parseFloat((tags.width ?? '').replace(',', '.'));
  return Math.max(PAINT_WIDTH_M.river!, Number.isFinite(tagged) ? tagged : 0);
}

/**
 * The shapes of a river line (features/riverWidth.ts): the whole line at its own width, inside the river polygons too
 * (where a polygon is narrower than the line's width it then never paints narrower), plus, outside the polygons, a
 * tapered capsule per step where the ribbon eases to a polygon's cross-section (not where the line is a tributary of
 * the polygon's river).
 */
function riverShapes(id: number, element: OsmElement, polys: RiverPolygon[]): PaintShape[] {
  const own = riverWidthM(element.tags) / 2;
  const out: PaintShape[] = [{ id, kind: 'river', lines: linesOf(element), halfWidth: own }];
  for (const line of linesOf(element)) {
    for (const piece of riverRibbons(line, polys, 2 * own, EASE_M, PAINT_WIDTH_M.river!, element.tags.name)) {
      for (let i = 0; i + 1 < piece.centre.length; i++) {
        if (!piece.eased.some(Boolean)) break;
        const onLine = (k: number) => piece.halfWidth[k] === own && Math.hypot(piece.centre[k].x - pointAt2(line, piece.s[k]).x,
          piece.centre[k].z - pointAt2(line, piece.s[k]).z) < 1e-9;
        if (onLine(i) && onLine(i + 1)) continue;   // the line's own ribbon covers it
        out.push({ id, kind: 'river', rings: [taperedCapsule(piece.centre[i], piece.halfWidth[i], piece.centre[i + 1], piece.halfWidth[i + 1])] });
      }
    }
  }
  return out;
}

/** Pixel (c, r) of a mask, c, r ∈ [−1, 256]: the byte offset. */
const at = (c: number, r: number): number => 4 * ((r + 1) * N + c + 1);
/** The code of channel 0 (snow id) or 1 (infrastructure kind) at byte offset k. */
const codeAt = (m: Uint8Array, k: number, channel: number): number => (channel === 0 ? maskSnowId(m[k], m[k + 1]) : maskInfraKind(m[k + 1]));
const STREET_CODE = INFRA_KINDS.indexOf('road_street');

/** Core pixels inside the channel's paint whose code none of their eight neighbours shares. */
function lonePixels(m: Uint8Array, channel: number): number {
  let lone = 0;
  for (let r = 0; r < TILE_CELLS; r++) {
    for (let c = 0; c < TILE_CELLS; c++) {
      const k = at(c, r);
      const code = codeAt(m, k, channel);
      if (code === 0 || m[k + 2 + channel] < SDF_ZERO) continue;
      let shared = false;
      for (let dr = -1; dr <= 1 && !shared; dr++) for (let dc = -1; dc <= 1 && !shared; dc++) if (dr || dc) shared = codeAt(m, at(c + dc, r + dr), channel) === code;
      if (!shared) lone++;
    }
  }
  return lone;
}

// ------------------------------------------------------------------------------------------------ pictures

const DIFFICULTY_RGB: Record<Difficulty, [number, number, number]> = { novice: [60, 170, 70], easy: [40, 100, 210], intermediate: [215, 45, 45],
  advanced: [30, 30, 30], expert: [30, 30, 30], freeride: [240, 140, 20], unknown: [150, 60, 170] };
const KIND_RGB: Partial<Record<PaintKind, [number, number, number]>> = { nordic: [0, 165, 180], road_major: [105, 105, 105],
  road_minor: [140, 140, 140], railway: [80, 70, 60], parking: [170, 170, 170], river: [60, 140, 220], lake: [60, 140, 220],
  road_street: [195, 195, 195] };

export interface RenderWindow { level: number; x0: number; z0: number; widthM: number; heightM: number; scale: number; contoursM?: number;
  /** Colour snow by paint id (a hue per id) rather than by difficulty. */
  idColours?: boolean }

/**
 * A colour picture of baked masks, drawn with the app's rule (formats.ts): hillshaded terrain, infrastructure by
 * kind, snow by difficulty (nordic teal), edges antialiased from the bilinear signed distance; with contoursM, lines
 * where the snow distance crosses its multiples.
 * `scale` picture pixels per mask pixel.
 */
export function renderMasks(dataDir: string, features: MapFeatures, w: RenderWindow): PNG {
  const s = levelSpacing(w.level);
  const step = s / w.scale;
  const W = Math.round(w.widthM / step);
  const H = Math.round(w.heightM / step);
  const png = new PNG({ width: W, height: H });
  const masks = new Map<string, Uint8Array | null>();
  const terrain = new Map<string, Buffer | null>();
  const tileOf = (cache: Map<string, Buffer | Uint8Array | null>, key: string, path: string, inflate: boolean) => {
    if (!cache.has(key)) cache.set(key, existsSync(path) ? (inflate ? new Uint8Array(inflateSync(readFileSync(path))) : readFileSync(path)) : null);
    return cache.get(key) ?? null;
  };
  const cols = (2 * HALF_W) / s;
  const rows = (2 * HALF_H) / s;
  /** Pixel (i, j) of the map-wide grid, read from tile (ti, tj) with its aprons. */
  const px = (i: number, j: number, ti: number, tj: number): Uint8Array | null => {
    const m = tileOf(masks, `${ti}_${tj}`, join(dataDir, 'terrain', String(w.level), `${tileKey(ti, tj)}.mask.zl`), true) as Uint8Array | null;
    if (!m) return null;
    const k = at(i - ti * TILE_CELLS, j - tj * TILE_CELLS);
    return m.subarray(k, k + 4);
  };
  const height = (i: number, j: number): number => {
    const ti = Math.min(cols / TILE_CELLS - 1, Math.floor(i / TILE_CELLS));
    const tj = Math.min(rows / TILE_CELLS - 1, Math.floor(j / TILE_CELLS));
    const t = tileOf(terrain, `${ti}_${tj}`, join(dataDir, 'terrain', String(w.level), `${tileKey(ti, tj)}.bin`), false) as Buffer | null;
    if (!t) return 0;
    return t.readUInt16LE(2 * ((j - tj * TILE_CELLS + 1) * TILE_SAMPLES + (i - ti * TILE_CELLS + 1))) / 10;
  };
  const segByPaint = new Map(features.segments.map((sg) => [sg.paintId, sg]));
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const wx = w.x0 + (x + 0.5) * step;
      const wz = w.z0 + (y + 0.5) * step;
      // Terrain: hillshade from the four samples around the point (samples sit on cell corners).
      const gi = Math.floor((wx + HALF_W) / s);
      const gj = Math.floor((wz + HALF_H) / s);
      const h00 = height(gi, gj), h10 = height(gi + 1, gj), h01 = height(gi, gj + 1), h11 = height(gi + 1, gj + 1);
      const dx = (h10 + h11 - h00 - h01) / (2 * s);
      const dz = (h01 + h11 - h00 - h10) / (2 * s);
      const shade = Math.max(0, Math.min(1, (1 - 0.7 * dx + 0.7 * dz) / Math.sqrt(1 + dx * dx + dz * dz)));
      let rgb = [200 + 40 * shade, 205 + 40 * shade, 190 + 40 * shade];
      // Masks: bilinear distances, the id of the pixel containing the point.
      const u = (wx + HALF_W) / s - 0.5;
      const v = (wz + HALF_H) / s - 0.5;
      const i = Math.floor(u);
      const j = Math.floor(v);
      const ti = Math.min(cols / TILE_CELLS - 1, Math.max(0, Math.floor(i / TILE_CELLS)));
      const tj = Math.min(rows / TILE_CELLS - 1, Math.max(0, Math.floor(j / TILE_CELLS)));
      const p00 = px(i, j, ti, tj);
      if (p00) {
        const p10 = px(i + 1, j, ti, tj)!, p01 = px(i, j + 1, ti, tj)!, p11 = px(i + 1, j + 1, ti, tj)!;
        const fu = u - i, fv = v - j;
        const bil = (ch: number) => ((p00[ch] * (1 - fu) + p10[ch] * fu) * (1 - fv) + (p01[ch] * (1 - fu) + p11[ch] * fu) * fv - SDF_ZERO) * SDF_UNIT;
        const near = px(Math.floor((wx + HALF_W) / s), Math.floor((wz + HALF_H) / s), ti, tj)!;   // one of the four, in this tile
        const id = maskSnowId(near[0], near[1]);
        const infraKind = INFRA_KINDS[maskInfraKind(near[1])];
        const cover = (d: number) => Math.max(0, Math.min(1, 0.5 + d / step));
        const mix = (c: number[], a: number) => { rgb = rgb.map((v0, n) => v0 * (1 - a) + c[n] * a); };
        // The drawing rule (formats.ts): each channel's kind is painted where its bilinear distance exceeds that kind's
        // paintThresholdM; snow over infrastructure.
        if (infraKind !== 'none') {
          const infra = bil(3) - paintThresholdM(infraKind, s);
          if (infra > -step) mix(KIND_RGB[infraKind]!, cover(infra));
        }
        const kind = features.paint[id].kind;
        const isSnow = id !== 0;
        const raw = bil(2);
        const snow = isSnow ? raw - paintThresholdM(kind, s) : -Infinity;
        if (snow > -step) {
          const sg = segByPaint.get(id);
          const hue = (id * 0.618034) % 1;
          const c = w.idColours ? [0, 1 / 3, 2 / 3].map((o) => 128 + 110 * Math.cos(2 * Math.PI * (hue + o)))
            : sg ? DIFFICULTY_RGB[sg.difficulty] : kind === 'nordic' ? KIND_RGB.nordic! : [255, 255, 255];
          const tint = c.map((v0) => 255 - 0.55 * (255 - v0));
          mix(tint, cover(snow));
          mix(c, cover(snow) * Math.max(0, 1 - Math.abs(snow) / (0.6 * step)) * 0.9);   // edge line
          if (w.contoursM && raw > 0) {
            const k = raw / w.contoursM;
            const f = Math.abs(k - Math.round(k)) * w.contoursM;   // metres to the nearest contour (the gradient is about 1)
            if (f < 0.6 * step) mix([20, 20, 20], 0.75 * (1 - f / (0.6 * step)));
          }
        }
      }
      const o = 4 * (y * W + x);
      png.data[o] = Math.round(rgb[0]);
      png.data[o + 1] = Math.round(rgb[1]);
      png.data[o + 2] = Math.round(rgb[2]);
      png.data[o + 3] = 255;
    }
  }
  return png;
}

// ------------------------------------------------------------------------------------------------ the bake

export function bakeMasks(): void {
  const choice = extractChoice();
  const dir = relative(ROOT, choice.dir);
  log(`extract: ${choice.kind} (${dir})`);
  const features = JSON.parse(readFileSync(join(DATA_DIR, 'features.json'), 'utf8')) as MapFeatures;
  const indexPath = join(DATA_DIR, 'terrain/index.json');
  const index = JSON.parse(readFileSync(indexPath, 'utf8')) as TerrainIndex;

  const elements = (q: OsmQueryName) => readExtract(q, choice.dir).elements;
  const infra = selectInfrastructure({ roads: elements('roads'), railways: elements('railways'), water: elements('water'),
    waterways: elements('waterways'), parking: elements('parking'), streets: elements('streets') }).painted;
  const shapes = paintShapes(features, infra);
  const painter = new MaskPainter(shapes, PARKING_PAINT_M2);
  const [snowEdges, infraEdges] = painter.edgeCounts;
  log(`${shapes.length} shapes; union edges: snow ${snowEdges}, infrastructure ${infraEdges} segments`);

  const pisteOf = new Map(features.segments.map((s) => [s.paintId, s]));
  const pisteById = new Map(features.pistes.map((p) => [p.id, p]));
  const pisteLabel = (id: string) => `${id} (${pisteById.get(id)!.name}, ${pisteById.get(id)!.difficulty})`;
  // Piste overlaps at level 2 (core pixels): area by relation, and per pair of pistes of different difficulty.
  const overlap = { samePisteM2: 0, otherPisteSameDifficultyM2: 0, differentDifficultyM2: 0 };
  const pairs = new Map<string, { a: string; b: string; px: number; sx: number; sz: number; won: Record<string, number> }>();

  type Channels = { snow: number; infrastructure: number };
  const levels: { level: number; tiles: number; masks: number; bytes: number; speckleCleaned: Channels; lonePixels: Channels;
    thinParking: { dropped: string[]; cut: string[]; widened: string[] }; streetPixels: number }[] = [];
  const osmOf = (id: number) => osmId(infra[id - features.paint.length].element);
  const shaOut: Record<string, string> = {};
  for (let level = 0; level < MASK_LEVELS; level++) {
    const s = levelSpacing(level);
    const entries = index.tiles.filter((t) => t[0] === level);
    let masks = 0, bytes = 0, streetPixels = 0, seams = 0, seamLone = 0, footprint = 0, inroad = 0, ownGap = 0;
    const lone = { snow: 0, infrastructure: 0 }, cleaned = { snow: 0, infrastructure: 0 };
    for (const entry of entries) {
      const [, tx, tz] = entry;
      const x0 = -HALF_W + tx * tileSize(level);
      const z0 = -HALF_H + tz * tileSize(level);
      const covers = new Map<number, number[]>();   // core pixel offset -> pistes covering it
      const listen = level === 2
        ? (c: number, r: number, id: number) => {
          if (c < 0 || r < 0 || c >= TILE_CELLS || r >= TILE_CELLS || !pisteOf.has(id)) return;
          const k = at(c, r);
          const list = covers.get(k);
          if (list) list.push(id); else covers.set(k, [id]);
        }
        : undefined;
      const m = painter.paint(x0, z0, s, listen);
      cleaned.snow += painter.cleaned;
      cleaned.infrastructure += painter.cleanedInfra;
      seams += painter.seams;
      seamLone += painter.seamLone;
      footprint += painter.footprint;
      inroad += painter.inroad;
      ownGap += painter.ownGap;
      for (const [k, ids] of covers) {
        if (ids.length < 2) continue;
        const segs = ids.map((id) => pisteOf.get(id)!);
        const winner = pisteOf.get(codeAt(m, k, 0))?.pisteId ?? 'none';
        const pc = (k / 4) % N - 1, pr = Math.floor(k / 4 / N) - 1;
        let worst = 0;
        for (let a = 0; a < segs.length; a++) {
          for (let b = a + 1; b < segs.length; b++) {
            const rel = segs[a].pisteId === segs[b].pisteId ? 0 : segs[a].difficulty === segs[b].difficulty ? 1 : 2;
            worst = Math.max(worst, rel);
            if (rel !== 2) continue;
            const [pa, pb] = [segs[a].pisteId, segs[b].pisteId].sort();
            const key = `${pa}|${pb}`;
            const e = pairs.get(key) ?? { a: pa, b: pb, px: 0, sx: 0, sz: 0, won: {} };
            if (!pairs.has(key)) pairs.set(key, e);
            e.px++;
            e.sx += x0 + (pc + 0.5) * s;
            e.sz += z0 + (pr + 0.5) * s;
            e.won[winner] = (e.won[winner] ?? 0) + 1;
          }
        }
        if (worst === 0) overlap.samePisteM2 += s * s;
        else if (worst === 1) overlap.otherPisteSameDifficultyM2 += s * s;
        else overlap.differentDifficultyM2 += s * s;
      }
      let any = false;
      for (let k = 0; k < m.length && !any; k += 4) any = m[k] !== 0 || m[k + 1] !== 0;
      const rel = `terrain/${level}/${tileKey(tx, tz)}.mask.zl`;
      const path = join(DATA_DIR, rel);
      if (any) {
        const z = deflateSync(m, { level: 9 });
        writeFileSync(path, z);
        shaOut[rel] = sha256(z);
        masks++;
        bytes += z.length;
        lone.snow += lonePixels(m, 0);
        lone.infrastructure += lonePixels(m, 1);
        for (let r = 0; r < TILE_CELLS; r++) for (let c = 0; c < TILE_CELLS; c++) if (codeAt(m, at(c, r), 1) === STREET_CODE) streetPixels++;
        entry[5] = 1;
      } else {
        entry[5] = 0;
      }
    }
    const thin = painter.thinParking(s);
    const thinParking = { dropped: thin.dropped.map(osmOf), cut: thin.cut.map(osmOf), widened: thin.widened.map(osmOf) };
    levels.push({ level, tiles: entries.length, masks, bytes, speckleCleaned: cleaned, lonePixels: lone, thinParking, streetPixels });
    log(`level ${level}: ${masks} of ${entries.length} tiles have a mask, ${bytes} bytes; speckle pixels cleaned ${JSON.stringify(cleaned)}, lone pixels left ${JSON.stringify(lone)}; car parks thinner than 1.5 px dropped ${thinParking.dropped.length}, cut ${thinParking.cut.length}, widened ${thinParking.widened.length}; street pixels ${streetPixels}; filled-gap pixels given a line at a seam ${seams}, then left alone ${seamLone}; street pixels in a road's footprint given to the road ${footprint}, between road pixels ${inroad}; filled-gap pixels between railway tracks keyed to the railway ${ownGap}`);
  }
  for (const entry of index.tiles) if (entry[0] >= MASK_LEVELS) entry[5] = 0;
  // Mask files of an earlier bake that this one did not write (stale, or beside a tile no longer in the index).
  for (const level of index.grid.map((g) => g.level)) {
    const levelDir = join(DATA_DIR, 'terrain', String(level));
    if (!existsSync(levelDir)) continue;
    for (const f of readdirSync(levelDir)) if (f.endsWith('.mask.zl') && !shaOut[`terrain/${level}/${f}`]) rmSync(join(levelDir, f));
  }
  const indexText = `${JSON.stringify(index)}\n`;
  writeFileSync(indexPath, indexText);

  // The classic area at level 2.
  mkdirSync(TERRAIN_REPORTS_DIR, { recursive: true });
  const classic = DETAIL_AREAS.find((a) => a.name === 'classic')!.l2;
  const png = renderMasks(DATA_DIR, features, { level: 2, x0: -HALF_W + classic[0] * tileSize(2), z0: -HALF_H + classic[1] * tileSize(2),
    widthM: (classic[2] - classic[0] + 1) * tileSize(2), heightM: (classic[3] - classic[1] + 1) * tileSize(2), scale: 1 });
  const pngBytes = PNG.sync.write(png);
  writeFileSync(join(TERRAIN_REPORTS_DIR, 'mask-classic.png'), pngBytes);

  const r1 = (v: number) => Math.round(v * 10) / 10;
  const r2 = (v: number) => Math.round(v * 100) / 100;
  const kinds: Record<string, number> = {};
  for (const p of features.paint) if (p.kind !== 'none') kinds[p.kind] = (kinds[p.kind] ?? 0) + 1;
  const infraKinds: Record<string, number> = {};
  for (const e of infra) infraKinds[e.kind] = (infraKinds[e.kind] ?? 0) + 1;
  const report = {
    format: 'garmisch-masks-report-1',
    extract: choice.kind,
    dir,
    widthsM: { piste: 'widthM of each line segment; areas their outline', ...PAINT_WIDTH_M, lake: 'outline', parking: 'outline', riverPolygons: 'outline' },
    // How far outside a shape of each kind pixels carry its id, and where the app paints it (formats.ts), per level.
    idReachM: Object.fromEntries(PAINT_ORDER.map((k) => [k, [0, 1, 2].map((l) => r2(idReachM(k, levelSpacing(l))))])),
    paintThresholdM: Object.fromEntries(PAINT_ORDER.map((k) => [k, [0, 1, 2].map((l) => r2(paintThresholdM(k, levelSpacing(l))))])),
    // Both channels' unions are closed per level, as drawn, with a disc of this radius: gaps under twice it fill (lib/sdf.ts).
    closingRadiusM: [0, 1, 2].map((l) => r2(closingRadiusM(levelSpacing(l)))),
    // Snow: the paint table's entries (mask snowId); infrastructure: the elements painted, by kind (mask infraKind).
    paint: { entries: features.paint.length, byKind: kinds, infrastructureElements: infraKinds, infraKindCodes: INFRA_KINDS },
    unionEdgeSegments: { snow: snowEdges, infrastructure: infraEdges },
    levels,
    totalBytes: levels.reduce((sum, l) => sum + l.bytes, 0),
    pisteOverlapsLevel2: {
      samePisteM2: overlap.samePisteM2,
      otherPisteSameDifficultyM2: overlap.otherPisteSameDifficultyM2,
      differentDifficultyM2: overlap.differentDifficultyM2,
      largestDifferentDifficulty: [...pairs.values()].sort((p, q) => q.px - p.px || (p.a + p.b < q.a + q.b ? -1 : 1)).slice(0, 12).map((p) => ({
        pistes: [pisteLabel(p.a), pisteLabel(p.b)],
        areaM2: p.px * L2_PIXEL_M2, centre: { x: r1(p.sx / p.px), z: r1(p.sz / p.px) },
        // Which piste's id the overlap pixels carry (a third piste where one lies over both).
        wonByM2: Object.fromEntries(Object.entries(p.won).sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1)).map(([k, v]) => [k, v * L2_PIXEL_M2])),
      })),
    },
    images: { 'mask-classic.png': sha256(pngBytes) },
    sha256: { 'terrain/index.json': sha256(Buffer.from(indexText)), ...Object.fromEntries(Object.entries(shaOut).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) },
  };
  writeFileSync(join(TERRAIN_REPORTS_DIR, 'masks.json'), `${JSON.stringify(report, null, 2)}\n`);
  log(`done: ${report.totalBytes} bytes of masks`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    bakeMasks();
  } catch (err) {
    console.error(err);
    process.exitCode = 1;
  }
}
