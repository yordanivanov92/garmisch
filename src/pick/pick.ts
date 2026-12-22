/**
 * What a tap on the map picks, and the card that says what it is. No DOM and no camera here: the context projects,
 * casts the tap's ray and reads the drawn paint (app.ts), and ui/card.ts shows the card.
 *
 * Order: a label's text under the tap (it names a piste, a lift, a hut, a car park or a ski area); then the pois and stations on screen within
 * PICK_RADIUS_PX.point, the nearest; then the lifts whose drawn cable passes within PICK_RADIUS_PX.lift, the nearest;
 * then the ground the tap's ray meets on the logic grid: the snow paint drawn there, else the nearest piste or
 * cross-country track within GROUND_SEARCH_M. Roads, railways, streets and car parks on the ground are never picked: a
 * tap there is empty ground (a car park is picked by its label). Something the terrain hides from the eye is not picked; a lift is picked only once it is drawn (it has
 * a line in the context's cables) and while its cable is drawn at least half opaque, and a station only for a lift that
 * is drawn.
 */
import {
  PAINT_MIN_WIDTH_M, type Lift, type LiftType, type MapFeatures, type NordicTrack, type Piste, type Poi,
} from '../data/formats';
import type { Heightfield } from '../geo/heightfield';
import { AREA_LABELS, areaOf, occludedOn } from '../labels/labelModel';
import { areaCardText } from '../live/busyText';
import { CABLE } from '../lifts/liftView';

export type PickHit = { kind: 'piste' | 'lift' | 'poi' | 'station' | 'nordic' | 'area' | 'carPark'; id: string };
export const PICK_RADIUS_PX = { point: 28, lift: 20 };
export const GROUND_SEARCH_M = 8;

export interface PickContext {
  /** Where a world point appears, CSS px; visible: in front of the camera and on screen; inFront: in front of it. */
  project(x: number, y: number, z: number): { x: number; y: number; visible: boolean; inFront?: boolean };
  /** The ray from the eye through CSS pixel (px, py); dir is a unit vector. */
  ray(px: number, py: number): { origin: [number, number, number]; dir: [number, number, number] };
  hf: Heightfield;
  /** The snow paint id drawn at (x, z) (MapFeatures.paint), 0 where none is drawn. */
  paintIdAt(x: number, z: number): number;
  features: MapFeatures;
  /**
   * The drawn lifts' lines by lift id (lifts/liftView.ts cableLines): flat x, y, z, runs split by a NaN point. A lift
   * not in it is not drawn and not picked, nor are stations of no drawn lift.
   */
  cables: Map<string, Float32Array>;
  /** The name labels shown (labels/labelModel.ts PlacedLabel boxes, CSS px); none when labels are off. */
  labels?: readonly { id: string; kind: string; x: number; y: number; w: number; h: number }[];
}

/** Points stand this far over their ground point (a hut's or a station's body), m. */
const POINT_RISE_M = 5;
/** A label's box takes taps this far round its text, CSS px. */
export const LABEL_SLOP_PX = 4;
/** The ground ray's march step, and the precision bisection then finds the ground to, m. */
const MARCH_M = 5;
const BISECT_M = 0.01;

export function pickAt(px: number, py: number, ctx: PickContext): PickHit | null {
  const f = ctx.features;
  const { origin, dir } = ctx.ray(px, py);
  const eye = { x: origin[0], y: origin[1], z: origin[2] };
  const hidden = (x: number, y: number, z: number) => occludedOn((u, v) => ctx.hf.heightAt(u, v), eye, { x, y, z });

  // 1. A label's text.
  for (const l of ctx.labels ?? []) {
    if (px < l.x - LABEL_SLOP_PX || px > l.x + l.w + LABEL_SLOP_PX || py < l.y - LABEL_SLOP_PX || py > l.y + l.h + LABEL_SLOP_PX) continue;
    if (l.kind === 'piste' && f.pistes.some((p) => p.id === l.id)) return { kind: 'piste', id: l.id };
    if (l.kind === 'hut' && f.pois.some((p) => p.id === l.id)) return { kind: 'poi', id: l.id };
    if (l.kind === 'lift' && ctx.cables.has(l.id)) return { kind: 'lift', id: l.id };
    if (l.kind === 'parking' && f.carParks.some((p) => p.id === l.id)) return { kind: 'carPark', id: l.id };
    if (l.kind === 'area' && AREA_LABELS.some((a) => a.id === areaOf(l.id))) return { kind: 'area', id: areaOf(l.id) };
  }

  // 2. Points: pois and the stations of drawn lifts, the nearest on screen.
  let best: PickHit | null = null;
  let bestPx: number = PICK_RADIUS_PX.point;
  const point = (kind: 'poi' | 'station', id: string, x: number, y: number, z: number) => {
    const p = ctx.project(x, y + POINT_RISE_M, z);
    if (!p.visible) return;
    const d = Math.hypot(p.x - px, p.y - py);
    if (d > bestPx || hidden(x, y + POINT_RISE_M, z)) return;
    best = { kind, id };
    bestPx = d;
  };
  for (const p of f.pois) point('poi', p.id, p.x, p.y, p.z);
  for (const s of f.stations) if (s.liftIds.some((id) => ctx.cables.has(id))) point('station', s.id, s.x, s.y, s.z);
  if (best) return best;

  // 3. Lifts: the drawn line nearest on screen.
  bestPx = PICK_RADIUS_PX.lift;
  const types = new Map(f.lifts.map((l) => [l.id, l.type]));
  for (const [id, line] of ctx.cables) {
    const far = pickFar(types.get(id) ?? 'cable_car');
    let prev: { x: number; y: number; inFront: boolean } | null = null;
    for (let k = 0; k + 2 < line.length; k += 3) {
      if (Number.isNaN(line[k])) { prev = null; continue; }
      const q = ctx.project(line[k], line[k + 1], line[k + 2]);
      const cur = { x: q.x, y: q.y, inFront: q.inFront ?? q.visible };
      if (prev && prev.inFront && cur.inFront) {
        const { d, t } = segmentDistance(px, py, prev.x, prev.y, cur.x, cur.y);
        if (d <= bestPx) {
          const x = line[k - 3] + t * (line[k] - line[k - 3]);
          const y = line[k - 2] + t * (line[k + 1] - line[k - 2]);
          const z = line[k - 1] + t * (line[k + 2] - line[k - 1]);
          if (Math.hypot(x - eye.x, y - eye.y, z - eye.z) <= far && !hidden(x, y, z)) {
            best = { kind: 'lift', id };
            bestPx = d;
          }
        }
      }
      prev = cur;
    }
  }
  if (best) return best;

  // 4. The ground.
  const g = groundHit(origin, dir, ctx.hf);
  if (!g || !ctx.hf.contains(g.x, g.z)) return null;
  let id = ctx.paintIdAt(g.x, g.z);
  if (!(id > 0 && id < f.paint.length && (f.paint[id].kind === 'piste' || f.paint[id].kind === 'nordic'))) id = nearestSnowId(g.x, g.z, f);
  return id > 0 ? snowHit(id, f) : null;
}

/** How far from the eye a lift's line is picked, m: up to the middle of its cable's fade (liftView.ts CABLE). */
function pickFar(type: LiftType): number {
  const [a, b] = CABLE[type].fade;
  return type === 'magic_carpet' ? CABLE.drag_lift.fade[0] : (a + b) / 2;
}

/**
 * Where the ray from origin along dir (a unit vector) first meets the heightfield: marched in MARCH_M steps through the
 * heights the map spans, then bisected. Null where it meets none (into the sky, off the map) or starts under it.
 */
export function groundHit(origin: readonly [number, number, number], dir: readonly [number, number, number],
  hf: Heightfield): { x: number; y: number; z: number } | null {
  const [ox, oy, oz] = origin;
  const [dx, dy, dz] = dir;
  const above = (t: number) => oy + t * dy - hf.heightAt(ox + t * dx, oz + t * dz);
  const point = (t: number) => {
    const x = ox + t * dx;
    const z = oz + t * dz;
    return { x, y: hf.heightAt(x, z), z };
  };
  const { minElev, maxElev } = hf.meta;
  // The part of the ray within the heights the map spans ...
  let t0 = 0;
  let t1: number;
  if (dy < 0) {
    if (oy > maxElev) t0 = (oy - maxElev) / -dy;
    t1 = (oy - minElev) / -dy;
  } else {
    if (oy > maxElev) return null;
    t1 = dy > 0 ? (maxElev - oy) / dy : Infinity;
  }
  // ... and over the map: beyond it the heightfield only repeats its edge.
  t1 = Math.min(t1, Math.hypot(hf.proj.sizeX, hf.proj.sizeZ) + Math.hypot(ox, oz));
  if (above(t0) <= 0) return t0 === 0 ? null : point(t0);
  let a = t0;
  for (;;) {
    const b = Math.min(a + MARCH_M, t1);
    if (above(b) <= 0) {
      let lo = a;
      let hi = b;
      while (hi - lo > BISECT_M) {
        const m = (lo + hi) / 2;
        if (above(m) > 0) lo = m;
        else hi = m;
      }
      return point(hi);
    }
    if (b >= t1) return null;
    a = b;
  }
}

/** Distance from (px, py) to the segment a–b, and where along it (0..1) the nearest point lies. */
export function segmentDistance(px: number, py: number, ax: number, ay: number, bx: number, by: number): { d: number; t: number } {
  const ux = bx - ax;
  const uy = by - ay;
  const len2 = ux * ux + uy * uy;
  const t = len2 > 0 ? Math.max(0, Math.min(1, ((px - ax) * ux + (py - ay) * uy) / len2)) : 0;
  return { d: Math.hypot(px - ax - t * ux, py - ay - t * uy), t };
}

/** Horizontal distance from (x, z) to a polyline of x, y, z points. */
function lineDistance(x: number, z: number, line: readonly number[]): number {
  if (line.length < 3) return Infinity;
  let d = Math.hypot(x - line[0], z - line[2]);
  for (let k = 3; k + 2 < line.length; k += 3) d = Math.min(d, segmentDistance(x, z, line[k - 3], line[k - 1], line[k], line[k + 2]).d);
  return d;
}

/** Signed distance from (x, z) to a closed ring of x, z points: negative inside. */
function ringDistance(x: number, z: number, ring: readonly number[]): number {
  let d = Infinity;
  let inside = false;
  for (let i = 0, j = ring.length - 2; i + 1 < ring.length; j = i, i += 2) {
    const [ax, az, bx, bz] = [ring[j], ring[j + 1], ring[i], ring[i + 1]];
    d = Math.min(d, segmentDistance(x, z, ax, az, bx, bz).d);
    if ((az > z) !== (bz > z) && x < ax + ((z - az) * (bx - ax)) / (bz - az)) inside = !inside;
  }
  return inside ? -d : d;
}

/** The paint id of the piste segment or cross-country track whose edge is nearest (x, z), within GROUND_SEARCH_M; else 0. */
function nearestSnowId(x: number, z: number, f: MapFeatures): number {
  let best = 0;
  let bestM = GROUND_SEARCH_M;
  for (const s of f.segments) {
    const d = s.area && s.outline ? ringDistance(x, z, s.outline) : lineDistance(x, z, s.line) - s.widthM / 2;
    if (d <= bestM && s.paintId > 0) { best = s.paintId; bestM = d; }
  }
  for (const t of f.nordic) {
    const d = lineDistance(x, z, t.line) - PAINT_MIN_WIDTH_M.nordic / 2;
    if (d <= bestM && t.paintId > 0) { best = t.paintId; bestM = d; }
  }
  return best;
}

/** The piste or track a snow paint id is part of. */
function snowHit(id: number, f: MapFeatures): PickHit | null {
  const e = f.paint[id];
  if (e.kind === 'piste') {
    const m = e.ref === null ? null : /^seg:(\d+)$/.exec(e.ref);
    const seg = m ? f.segments[Number(m[1])] : undefined;
    return seg && f.pistes.some((p) => p.id === seg.pisteId) ? { kind: 'piste', id: seg.pisteId } : null;
  }
  if (e.kind === 'nordic' && e.ref !== null && f.nordic.some((t) => t.id === e.ref)) return { kind: 'nordic', id: e.ref };
  return null;
}

/** The snow paint ids a hit is drawn with (MapFeatures.paint): a piste's segments', a track's; none for the others. */
export function paintIdsOf(hit: PickHit | null, f: MapFeatures): number[] {
  if (hit?.kind === 'piste') {
    const p = f.pistes.find((q) => q.id === hit.id);
    return p ? p.segments.map((i) => f.segments[i]?.paintId ?? 0).filter((id) => id > 0) : [];
  }
  if (hit?.kind === 'nordic') {
    const t = f.nordic.find((q) => q.id === hit.id);
    return t && t.paintId > 0 ? [t.paintId] : [];
  }
  return [];
}

// ------------------------------------------------------------------ cards

const PISTE_SUB: Record<Piste['difficulty'], string> = {
  novice: 'Blue piste', easy: 'Blue piste', intermediate: 'Red piste', advanced: 'Black piste', expert: 'Black piste', freeride: 'Ski route',
  unknown: 'Piste',
};
const LIFT_SUB: Record<LiftType, string> = {
  cable_car: 'Cable car', gondola: 'Gondola', mixed_lift: 'Combined lift', chair_lift: 'Chairlift', drag_lift: 'Drag lift', 't-bar': 'T-bar',
  'j-bar': 'J-bar', platter: 'Platter lift', rope_tow: 'Rope tow', magic_carpet: 'Magic carpet', funicular: 'Funicular',
};
const POI_SUB: Record<Poi['kind'], string> = {
  alpine_hut: 'Mountain hut', wilderness_hut: 'Shelter', restaurant: 'Restaurant', cafe: 'Café', bar: 'Bar', biergarten: 'Beer garden',
  fast_food: 'Snack bar',
};
const STYLE: Record<NordicTrack['style'], string> = { classic: ' · classic', skating: ' · skating', both: ' · classic and skating', unknown: '' };

/** A whole number with its thousands separated by a comma. */
const whole = (n: number): string => Math.round(n).toLocaleString('en-US');
/** A length: from 1 km in kilometres to a tenth; below, in metres to the nearest 10 m (no "0.0 km" for a short lift). */
const length = (m: number): string => (m >= 1000 ? `${(m / 1000).toFixed(1)} km` : `${whole(Math.round(m / 10) * 10)} m`);
/** Minutes, to a tenth where not whole. */
const minutes = (n: number): string => `${Math.round(n * 10) / 10} min`;

/** The card's texts for a hit: its name, what it is, and the facts known of it. */
export function cardFor(hit: PickHit, f: MapFeatures): { title: string; sub: string; facts: string[] } {
  switch (hit.kind) {
    case 'piste': {
      const p = f.pistes.find((q) => q.id === hit.id)!;
      return { title: p.name, sub: `${PISTE_SUB[p.difficulty]} · ${p.groomed ? 'groomed' : 'ungroomed'}`,
        facts: [length(p.lengthM), `↓ ${whole(p.dropM)} m`] };
    }
    case 'lift': {
      const l: Lift = f.lifts.find((q) => q.id === hit.id)!;
      const seats = l.type === 'chair_lift' && l.occupancy ? ` · ${l.occupancy} seats` : '';
      const facts = [length(l.lengthM), `↑ ${whole(l.riseM)} m`];
      if (l.capacityPerHour) facts.push(`${whole(l.capacityPerHour)} people/h`);
      if (l.durationMin) facts.push(minutes(l.durationMin));
      return { title: l.name, sub: `${LIFT_SUB[l.type]}${seats}`, facts };
    }
    case 'poi': {
      const p = f.pois.find((q) => q.id === hit.id)!;
      return { title: p.name, sub: POI_SUB[p.kind], facts: [`${whole(p.y)} m`] };
    }
    case 'station': {
      const s = f.stations.find((q) => q.id === hit.id)!;
      const names = s.liftIds.map((id) => f.lifts.find((l) => l.id === id)?.name).filter((n): n is string => !!n);
      return { title: s.name, sub: 'Lift station', facts: [...new Set(names)] };
    }
    case 'nordic': {
      const t = f.nordic.find((q) => q.id === hit.id)!;
      return { title: t.name ?? 'Cross-country track', sub: `Cross-country track${STYLE[t.style]}`, facts: [length(t.lengthM)] };
    }
    case 'carPark':
      return { title: f.carParks.find((q) => q.id === hit.id)?.name ?? 'Car park', sub: 'Car park', facts: [] };
    case 'area':
      // without the live data's estimate (the app's card gives it: App.areaCard)
      return areaCardText(AREA_LABELS.find((a) => a.id === hit.id)?.name ?? hit.id, null);
  }
}
