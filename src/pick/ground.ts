/**
 * Where a tap's snow is read: on open ground (the snow card), and for the snow line on the card of a piste, a lift or a
 * hut. As pick.ts: no DOM and no camera, the context (app.ts) projects, casts the ray and reads what is drawn.
 *
 * The snow model knows natural snow on open ground, in forest and on pistes. It knows nothing of a lake, a roof, or ground
 * that is cleared: there a tap has no place to read, and no depth is claimed.
 */
import { levelSpacing, MASK_LEVELS, type PaintKind } from '../data/formats';
import { groundHit, LABEL_SLOP_PX, paintIdsOf, segmentDistance, type PickContext, type PickHit } from './pick';

export interface GroundContext extends PickContext {
  /** Distance from origin along dir (a unit vector) to the first building drawn, m; Infinity where it meets none. */
  buildingAt(origin: [number, number, number], dir: [number, number, number]): number;
  /** The road, water or car park drawn at (x, z), and the pixel size of the mask it is drawn from, m. */
  infraAt(x: number, z: number): { kind: PaintKind; pixelM: number };
}

/** A place on the map, world m. */
export interface GroundPoint { x: number; z: number }

/** The mask pixel at which roads, railways, rivers and car parks have their own width; coarser, they are drawn wider. */
const TRUE_WIDTH_PIXEL_M = levelSpacing(MASK_LEVELS - 1);

/**
 * The open ground a tap at CSS pixel (px, py) meets, for a tap that picks nothing (pickAt null): null on a label's text
 * (it names something else), in the sky or off the map, where a drawn building stands in front, on a lake, and on a road,
 * railway, river or car park. Those last count only where they are drawn at their own width: from afar a road is a band
 * many times as wide, mostly over open ground.
 */
export function openGroundAt(px: number, py: number, ctx: GroundContext): GroundPoint | null {
  for (const l of ctx.labels ?? []) {
    if (px >= l.x - LABEL_SLOP_PX && px <= l.x + l.w + LABEL_SLOP_PX && py >= l.y - LABEL_SLOP_PX && py <= l.y + l.h + LABEL_SLOP_PX) return null;
  }
  const { origin, dir } = ctx.ray(px, py);
  const g = groundHit(origin, dir, ctx.hf);
  if (!g || !ctx.hf.contains(g.x, g.z)) return null;
  if (ctx.buildingAt(origin, dir) < Math.hypot(g.x - origin[0], g.y - origin[1], g.z - origin[2])) return null;
  const infra = ctx.infraAt(g.x, g.z);
  if (infra.kind === 'lake' || (infra.kind !== 'none' && infra.pixelM <= TRUE_WIDTH_PIXEL_M)) return null;
  return { x: g.x, z: g.z };
}

/**
 * The place a piste's, lift's or hut's card gives the snow of, for a tap at (px, py) that picked it: on a piste the point
 * tapped, or the nearest point of its line (a tap beside it, or on its label); under a lift's cable where it was tapped;
 * a hut's own place. onPiste: the snow there is the piste's (a groomed one). Null for anything else picked.
 */
export function snowPlaceOf(hit: PickHit, px: number, py: number, ctx: PickContext): (GroundPoint & { onPiste: boolean }) | null {
  const f = ctx.features;
  if (hit.kind === 'poi') {
    const p = f.pois.find((q) => q.id === hit.id);
    return p ? { x: p.x, z: p.z, onPiste: false } : null;
  }
  if (hit.kind === 'lift') {
    const line = ctx.cables.get(hit.id);
    return line ? underCable(line, px, py, ctx) : null;
  }
  const piste = hit.kind === 'piste' ? f.pistes.find((q) => q.id === hit.id) : undefined;
  if (!piste) return null;
  const { origin, dir } = ctx.ray(px, py);
  const g = groundHit(origin, dir, ctx.hf);
  if (!g) return { x: piste.label[0], z: piste.label[2], onPiste: piste.groomed };
  if (paintIdsOf(hit, f).includes(ctx.paintIdAt(g.x, g.z))) return { x: g.x, z: g.z, onPiste: piste.groomed };
  let best = { x: piste.label[0], z: piste.label[2] };
  let bestM = Infinity;
  for (const i of piste.segments) {
    const line = f.segments[i]?.line ?? [];
    for (let k = 3; k + 2 < line.length; k += 3) {
      const { d, t } = segmentDistance(g.x, g.z, line[k - 3], line[k - 1], line[k], line[k + 2]);
      if (d >= bestM) continue;
      bestM = d;
      best = { x: line[k - 3] + t * (line[k] - line[k - 3]), z: line[k - 1] + t * (line[k + 2] - line[k - 1]) };
    }
  }
  return { ...best, onPiste: piste.groomed };
}

/** The ground under the point of a cable's line (flat x, y, z, runs split by a NaN point) nearest the tap on screen. */
function underCable(line: Float32Array, px: number, py: number, ctx: PickContext): (GroundPoint & { onPiste: boolean }) | null {
  let best: GroundPoint | null = null;
  let bestPx = Infinity;
  let prev: { x: number; y: number } | null = null;
  for (let k = 0; k + 2 < line.length; k += 3) {
    const q = Number.isNaN(line[k]) ? null : ctx.project(line[k], line[k + 1], line[k + 2]);
    const cur = q && (q.inFront ?? q.visible) ? q : null;
    if (prev && cur) {
      const { d, t } = segmentDistance(px, py, prev.x, prev.y, cur.x, cur.y);
      if (d < bestPx) {
        bestPx = d;
        best = { x: line[k - 3] + t * (line[k] - line[k - 3]), z: line[k - 1] + t * (line[k + 2] - line[k - 1]) };
      }
    }
    prev = cur;
  }
  return best && { ...best, onPiste: false };
}
