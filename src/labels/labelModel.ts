/**
 * The map's name labels: which features are labelled, with what text, where and how important each is (labelCandidates),
 * and which of them are shown in a view (placeLabels): greedy by priority, never overlapping one another, the controls or
 * the edge of the screen. No DOM and no camera here: labelView.ts measures, projects and draws.
 */
import type { CarPark, Lift, MapFeatures } from '../data/formats';
import { cableY } from '../lifts/cable';
import { AREA_BOXES } from '../live/areas';
import type { Area } from '../live/resort';

export type LabelKind = 'peak' | 'place' | 'lift' | 'piste' | 'hut' | 'lake' | 'parking' | 'area' | 'webcam';

/** A feature that may be labelled: its text, its anchor (world metres), its priority and how far away it is still labelled. */
export interface LabelCandidate { id: string; kind: LabelKind; text: string; x: number; y: number; z: number; priority: number; maxDistance: number;
  /** A car park's label: the ids of the car parks it stands for (its own among them). */
  lots?: string[] }

/** A label as placed: its box in CSS pixels (left, top, width, height). */
export interface PlacedLabel { id: string; kind: LabelKind; text: string; x: number; y: number; w: number; h: number;
  /** A webcam's marker: where it stands about its point (markerSpot). */
  spot?: number }

/** A box in CSS pixels. */
export interface ScreenBox { x: number; y: number; w: number; h: number }

/** A webcam's marker so far: whether it is shown, since when it is not (offAt, ms), and where it stands or last stood
 *  about its point (markerSpot). */
export interface MarkerMemory { on: boolean; offAt: number; spot: number }

export interface PlaceOptions {
  /** Where a world point appears, in CSS pixels; visible: in front of the camera and on screen. */
  project(x: number, y: number, z: number): { x: number; y: number; visible: boolean };
  /** Distance from the eye to a world point, m. */
  distance(x: number, y: number, z: number): number;
  /** Whether the terrain hides a world point from the eye (occludedOn). */
  occluded(x: number, y: number, z: number): boolean;
  /** A label's size in CSS pixels. */
  measure(text: string, kind: LabelKind): { w: number; h: number };
  /** The view's size and its safe-area insets (display cut-outs, system bars), CSS pixels. */
  width: number; height: number;
  safe: { top: number; right: number; bottom: number; left: number };
  /** The controls over the map that labels keep clear of. */
  obstacles: ScreenBox[];
  /** The most labels shown at once (LABEL_MAX). */
  max: number;
  /**
   * The labels shown before this placement: among labels of one priority these go first, so a label stays where it is
   * while the view moves, unless a label of higher priority needs its place or it must go (off screen, hidden, too far).
   */
  kept?: ReadonlySet<string>;
  /** What the webcams' markers did before (by id; other labels' entries are not read), and the time now on the clock of
   *  their offAt, ms. */
  markers?: ReadonlyMap<string, MarkerMemory>;
  nowMs?: number;
}

/** Room kept round each label (from other labels and the controls), CSS px. */
export const LABEL_PAD = 6;
/** Room kept between a label and the safe edges of the screen, CSS px. */
export const LABEL_MARGIN = 8;
/** Room between a label's box and its anchor under it, CSS px. */
export const LABEL_GAP = 2;
/** The most labels at once, holding the phone upright and on its side. */
export const LABEL_MAX = { portrait: 18, landscape: 26 } as const;
/** The most webcam markers at once; they are not counted among the labels' LABEL_MAX. */
export const WEBCAM_MAX = 8;
/** Occlusion: the ray is sampled every stepM and is hidden where it passes more than toleranceM under the ground. */
export const OCCLUSION = { stepM: 25, toleranceM: 5 } as const;
/** Anchors other than lifts' and pistes' stand this far over their point, m (at least: huts stand over their roofs). */
export const ANCHOR_RISE_M = 3;

/** Priority and how far away each kind is labelled, m. Peaks: 100 − rank, at least 60; the ten highest from 40 km. */
export const LABEL_RULES = {
  peak: { minPriority: 60, topRank: 10, topDistance: 40_000, distance: 12_000 },
  town: { priority: 90, distance: 30_000 },
  village: { priority: 70, distance: 20_000 },
  hamlet: { priority: 40, distance: 8_000 },
  lift: { priority: 60, distance: 9_000 },
  lake: { priority: 55, distance: 15_000 },
  hut: { priority: 50, distance: 5_000 },
  piste: { priority: 45, distance: 6_000 },
  parking: { priority: 20, distance: 3_000 },
  // under the lifts (their labels carry the waits), over the pistes and huts the area's anchors stand among: an area's
  // label has many anchors, so it finds room where a single lift or piste label would not
  area: { priority: 52, distance: 40_000 },
  // the webcams' markers (webcamLabels.ts), under every name: a marker never takes a name's place, it goes round it (markerSpot)
  webcam: { priority: 10, distance: 7_000 },
} as const;

/**
 * The ski areas' labels (the areas of the resort's status, src/live/names.ts AREA_BOXES): their ids and names. The app
 * adds each area's busyness level to its text (areaText).
 */
export const AREA_LABELS: readonly { id: string; area: Area; name: string }[] = Object.freeze([
  { id: 'area:zugspitze', area: 'zugspitze', name: 'Zugspitze' },
  { id: 'area:garmisch-classic', area: 'garmisch-classic', name: 'Garmisch-Classic' },
  { id: 'area:wank', area: 'wank', name: 'Wank' },
]);
/** An area's label stands this far over the point it is anchored at, m: over its pistes, clear of their own labels. */
export const AREA_RISE_M = 120;
/** An area's label may stand over any of its pistes' label points this close to their middle, m. */
export const AREA_ANCHOR_M = 2500;
/** Car parks that serve a lift: above huts (50) and pistes (45), so a valley station's car park keeps its label. */
export const LIFT_PARKING_PRIORITY = 52;

/**
 * The names the bake gives a lift, a piste or a hut that has none (tools/bake/features: lifts.ts TYPE_NAME, pistes.ts
 * FALLBACK_NAME, points.ts KIND_NAME): such features are not labelled.
 */
export const GENERIC_NAMES: ReadonlySet<string> = new Set(['Cable car', 'Gondola', 'Mixed lift', 'Chair lift', 'Drag lift', 'T-bar', 'J-bar', 'Platter lift',
  'Rope tow', 'Magic carpet', 'Funicular', 'Blue run', 'Red run', 'Black run', 'Ski route', 'Piste',
  'Alpine hut', 'Shelter', 'Restaurant', 'Café', 'Bar', 'Beer garden', 'Snack bar']);
const named = (name: string | null): name is string => !!name && name.trim() !== '' && !GENERIC_NAMES.has(name.trim());

/** Car parks with one label text this close to one another (chained) share one label, m. */
const PARKING_GROUP_M = 500;

/** Every label the features could show. */
export function labelCandidates(f: MapFeatures): LabelCandidate[] {
  const out: LabelCandidate[] = [];
  const R = LABEL_RULES;
  for (const p of f.peaks) {
    if (!named(p.name)) continue;
    const top = p.rank <= R.peak.topRank;
    out.push({ id: p.id, kind: 'peak', text: `${p.name} ${Math.round(p.ele ?? p.y)} m`, x: p.x, y: p.y + ANCHOR_RISE_M, z: p.z,
      priority: Math.max(R.peak.minPriority, 100 - p.rank), maxDistance: top ? R.peak.topDistance : R.peak.distance });
  }
  for (const p of f.places) {
    if (!named(p.name)) continue;
    const r = R[p.kind];
    out.push({ id: p.id, kind: 'place', text: p.name, x: p.x, y: p.y + ANCHOR_RISE_M, z: p.z, priority: r.priority, maxDistance: r.distance });
  }
  for (const l of f.lifts) {
    if (!named(l.name) || l.supports.length < 2) continue;
    const [x, y, z] = liftMidpoint(l);
    out.push({ id: l.id, kind: 'lift', text: l.name, x, y, z, priority: R.lift.priority, maxDistance: R.lift.distance });
  }
  for (const w of f.waters) {
    if (w.kind !== 'lake' || !named(w.name)) continue;
    out.push({ id: w.id, kind: 'lake', text: w.name, x: w.x, y: w.y + ANCHOR_RISE_M, z: w.z, priority: R.lake.priority, maxDistance: R.lake.distance });
  }
  for (const p of f.pois) {
    if (!named(p.name)) continue;
    out.push({ id: p.id, kind: 'hut', text: p.name, x: p.x, y: p.y + ANCHOR_RISE_M, z: p.z, priority: R.hut.priority, maxDistance: R.hut.distance });
  }
  for (const p of f.pistes) {
    if (!named(p.name)) continue;
    const [x, y, z] = p.label;
    out.push({ id: p.id, kind: 'piste', text: p.name, x, y, z, priority: R.piste.priority, maxDistance: R.piste.distance });
  }
  out.push(...parkingCandidates(f));
  out.push(...areaCandidates(f));
  return out;
}

/**
 * The areas' labels: one for each label point of the area's pistes (those whose label lies in the area's boxes) within
 * AREA_ANCHOR_M of their middle, or where it has none for each of its lift stations, AREA_RISE_M high; an area with
 * neither is not labelled. The one nearest the middle has the area's id (AREA_LABELS), the others that id and "#n"
 * (areaOf gives the area's id). They share the area's text, so only one of them is shown (placeLabels: one label per
 * name within SAME_NAME_M), wherever the area is in view. The text is the area's name (the app adds the busyness).
 */
function areaCandidates(f: MapFeatures): LabelCandidate[] {
  const out: LabelCandidate[] = [];
  for (const a of AREA_LABELS) {
    const inside = (x: number, z: number) => AREA_BOXES[a.area].some((b) => x >= b.x0 && x <= b.x1 && z >= b.z0 && z <= b.z1);
    const points = f.pistes.map((p) => p.label).filter(([x, , z]) => inside(x, z));
    if (points.length === 0) points.push(...f.stations.filter((s) => inside(s.x, s.z)).map((s) => [s.x, s.y, s.z] as [number, number, number]));
    if (points.length === 0) continue;
    const mx = points.reduce((s, p) => s + p[0], 0) / points.length;
    const mz = points.reduce((s, p) => s + p[2], 0) / points.length;
    // the nearest to the middle always, the others within AREA_ANCHOR_M of it
    const near = points.map((p) => ({ p, d: Math.hypot(p[0] - mx, p[2] - mz) })).sort((u, v) => u.d - v.d)
      .filter((q, i) => i === 0 || q.d <= AREA_ANCHOR_M);
    near.forEach(({ p: [x, y, z] }, i) => {
      out.push({ id: i === 0 ? a.id : `${a.id}#${i}`, kind: 'area', text: a.name, x, y: y + AREA_RISE_M, z,
        priority: LABEL_RULES.area.priority, maxDistance: LABEL_RULES.area.distance });
    });
  }
  return out;
}

/** The area label id (AREA_LABELS) a label of kind 'area' stands for. */
export function areaOf(labelId: string): string {
  const k = labelId.indexOf('#');
  return k < 0 ? labelId : labelId.slice(0, k);
}

/** Horizontal length of a lift's line, m. */
function runOf(lift: Lift): number {
  const s = lift.supports;
  let m = 0;
  for (let i = 0; i + 1 < s.length; i++) m += Math.hypot(s[i + 1].x - s[i].x, s[i + 1].z - s[i].z);
  return m;
}

/** The middle of a lift's cable: half way along the line (horizontally), on the cable as it sags there. */
export function liftMidpoint(lift: Lift): [number, number, number] {
  const s = lift.supports;
  let left = runOf(lift) / 2;
  for (let i = 0; i + 1 < s.length; i++) {
    const a = s[i];
    const b = s[i + 1];
    const span = Math.hypot(b.x - a.x, b.z - a.z);
    if (left <= span || i + 2 === s.length) {
      const t = span > 0 ? Math.min(1, left / span) : 0;
      return [a.x + t * (b.x - a.x), cableY(lift.type, a, b, t), a.z + t * (b.z - a.z)];
    }
    left -= span;
  }
  return [s[0].x, s[0].topY, s[0].z];
}

/** Lifts a valley station is known by: the cable cars and gondolas (a car park without a name is named after one). */
const MAIN_LIFTS = new Set<Lift['type']>(['cable_car', 'gondola', 'mixed_lift', 'funicular']);

/** A car park's name that is only a lot number ("P1", "PP 2", "Parkplatz 3"): its number as "P{n}". */
function lotNumber(name: string): string | null {
  const m = /^\s*(?:P|PP|Parkplatz)\s*(\d+[a-z]?)\s*$/i.exec(name);
  return m ? `P${m[1]}` : null;
}

/**
 * A car park's own name as its label: "P {name}", a leading "Parkplatz " left off (the P says it). A name that itself
 * starts with a lot token ("P1 Zugspitzstraße", "P 4 Hotel", "PP BUS") gets no second P: the token is the badge
 * ("P1 Zugspitzstraße", "P4 Hotel", "P BUS").
 */
function ownParkingText(name: string): string {
  const own = name.trim().replace(/^Parkplatz\s+/, '');
  const m = /^PP?\s*(\d+[a-z]?)?\s+(\S.*)$/.exec(own);
  return m ? `P${m[1] ?? ''} ${m[2]}` : `P ${own}`;
}

/**
 * Car parks. A usable name of its own (not empty, not one the data step invents, not a bare lot number) is kept:
 * "P {name}", a leading "Parkplatz " left off (the P says it). A car park serving a lift (nearLiftIds) without a usable
 * name is named after the lift: "P {lift}", or "P1 {lift}" where its name is the lot number P1. The lift is the longest
 * cable car or gondola served by its group (car parks chained within PARKING_GROUP_M that serve a lift in common), else
 * the group's longest named lift, so the lots of one valley station share one name. Car parks with one text close
 * together (chained within PARKING_GROUP_M) are one label, standing on the member nearest their middle. A car park
 * serving a lift has priority LIFT_PARKING_PRIORITY (it must hold its own against the huts round a valley station);
 * the others LABEL_RULES.parking. Unusable and serving no lift: no label.
 */
export function parkingCandidates(f: MapFeatures): LabelCandidate[] {
  const lifts = new Map(f.lifts.map((l) => [l.id, l]));
  const serving = f.carParks.filter((c) => c.nearLiftIds.some((id) => named(lifts.get(id)?.name ?? null)));
  const liftName = new Map<CarPark, string>();
  for (const group of chained(serving, PARKING_GROUP_M, (a, b) => a.nearLiftIds.some((id) => b.nearLiftIds.includes(id)))) {
    const served = [...new Set(group.flatMap((c) => c.nearLiftIds))].map((id) => lifts.get(id))
      .filter((l): l is Lift => !!l && named(l.name)).sort((a, b) => runOf(b) - runOf(a));
    const name = (served.find((l) => MAIN_LIFTS.has(l.type)) ?? served[0]).name;
    for (const c of group) liftName.set(c, name);
  }
  const text = new Map<CarPark, string>();
  for (const c of f.carParks) {
    const lot = c.name ? lotNumber(c.name) : null;
    const own = c.name && named(c.name) && !lot ? ownParkingText(c.name) : null;
    const lift = liftName.get(c);
    const t = own ?? (lift ? `${lot ?? 'P'} ${lift}` : null);
    if (t) text.set(c, t);
  }
  const byText = new Map<string, CarPark[]>();
  for (const [c, t] of text) byText.set(t, [...(byText.get(t) ?? []), c]);
  const out: LabelCandidate[] = [];
  for (const [t, members] of byText) {
    for (const group of chained(members, PARKING_GROUP_M)) {
      const mx = group.reduce((s, c) => s + c.x, 0) / group.length;
      const mz = group.reduce((s, c) => s + c.z, 0) / group.length;
      const at = group.reduce((a, c) => (Math.hypot(c.x - mx, c.z - mz) < Math.hypot(a.x - mx, a.z - mz) ? c : a));
      out.push({ id: at.id, kind: 'parking', text: t, x: at.x, y: at.y + ANCHOR_RISE_M, z: at.z,
        priority: group.some((c) => liftName.has(c)) ? LIFT_PARKING_PRIORITY : LABEL_RULES.parking.priority,
        maxDistance: LABEL_RULES.parking.distance, lots: group.map((c) => c.id) });
    }
  }
  return out;
}

/** What the drawn models tell the labels: the huts' tops (lifts/liftView.ts) and which lifts are drawn. */
export interface LabelModels {
  /** The huts are placed: hutTop answers (a hut's top as drawn, m; null where no model is drawn). */
  hutsKnown: boolean; hutTop(id: string): number | null;
  /** The lifts are placed: liftDrawn answers. */
  liftsKnown: boolean; liftDrawn(id: string): boolean;
}

/** A hut's label stands this far over the top of its chalet or building, m. */
export const HUT_CLEAR_M = 2;

/**
 * The labels to place given what is drawn: huts' labels only once the huts are placed, standing HUT_CLEAR_M over their
 * model's top (never under their point + ANCHOR_RISE_M); lifts' labels only once the lifts are placed, and only for
 * lifts that are drawn.
 */
export function modelledLabels(all: readonly LabelCandidate[], m: LabelModels): LabelCandidate[] {
  const out: LabelCandidate[] = [];
  for (const c of all) {
    if (c.kind === 'hut') {
      if (!m.hutsKnown) continue;
      const top = m.hutTop(c.id);
      out.push(top === null ? c : { ...c, y: Math.max(c.y, top + HUT_CLEAR_M) });
    } else if (c.kind === 'lift') {
      if (m.liftsKnown && m.liftDrawn(c.id)) out.push(c);
    } else {
      out.push(c);
    }
  }
  return out;
}

/** Splits points into groups whose members are chained by steps of at most r, m, between members that also match. */
function chained<T extends { x: number; z: number }>(items: T[], r: number, match: (a: T, b: T) => boolean = () => true): T[][] {
  const parent = items.map((_, i) => i);
  const root = (i: number): number => (parent[i] === i ? i : (parent[i] = root(parent[i])));
  for (let i = 0; i < items.length; i++) {
    for (let j = i + 1; j < items.length; j++) {
      if (Math.hypot(items[i].x - items[j].x, items[i].z - items[j].z) <= r && match(items[i], items[j])) parent[root(i)] = root(j);
    }
  }
  const out = new Map<number, T[]>();
  items.forEach((it, i) => out.set(root(i), [...(out.get(root(i)) ?? []), it]));
  return [...out.values()];
}

const overlaps = (a: ScreenBox, b: ScreenBox, pad: number) =>
  a.x - pad < b.x + b.w && b.x < a.x + a.w + pad && a.y - pad < b.y + b.h && b.y < a.y + a.h + pad;

/** Whether a box padded by pad overlaps one of these. */
function overlapsAny(a: ScreenBox, boxes: readonly ScreenBox[], pad: number): boolean {
  for (let i = 0; i < boxes.length; i++) if (overlaps(a, boxes[i], pad)) return true;
  return false;
}

/**
 * A label box's left edge: centred over its anchor at x, but slid sideways to stay between left and right where the
 * anchor is near the edge (so a label near the side of the screen moves smoothly with its point rather than vanishing).
 */
export function labelLeft(x: number, w: number, left: number, right: number): number {
  return Math.max(left, Math.min(right - w, x - w / 2));
}

/** A label box's top edge for its anchor at y: a name stands LABEL_GAP over its point. */
export function labelTop(y: number, h: number): number {
  return y - h - LABEL_GAP;
}

/** The places a webcam's marker may stand at about its point, tried in this order; those of the second ring stand
 *  MARKER_RING_PX farther out. */
export const MARKER_SPOTS = 14;
const MARKER_RING_PX = 20;
/** A marker that went stays away this long, ms (longer than it fades: it never comes back half gone), and longer before
 *  it comes back at another place: names brushing past it make it neither blink nor wander about its point. */
export const MARKER_HOLD_MS = 1000;
export const MARKER_ELSEWHERE_MS = 3000;
/** After this long away it is as one not seen before, ms: what it did is forgotten. */
const MARKER_FORGET_MS = 6000;
/** When the labels are to be placed again after a marker went, ms, should the camera rest by then: a map at rest shows
 *  what one just opened does. */
export const MARKER_LOOKS_MS: readonly number[] = [MARKER_HOLD_MS, MARKER_ELSEWHERE_MS, MARKER_FORGET_MS];
/** The room, CSS px, that a marker shown needs round it to stay, and one that comes back to come. */
const MARKER_STAY_PAD = 0;
const MARKER_BACK_PAD = 12;
/** More room than this makes no place better, CSS px; and what a px of the way there counts against a px of room. */
const MARKER_MOST_ROOM = 60;
const MARKER_TRAVEL = 0.2;
/** One that is shown is hidden by the ground only when a point this far over its own is too, m. */
const MARKER_OVER_M = 10;
/**
 * The corner of a marker's box (w by h, CSS px) at one of them for its point at (x, y), written to `out`: under the
 * point, clear (LABEL_PAD) of the name standing over the same point (the summit's peak and its cameras); right, left;
 * under to the right, to the left; over it to the right, to the left; then the same farther out. Names come first
 * everywhere, so where they crowd it a marker goes round its point before it goes altogether.
 */
export function markerSpot(spot: number, x: number, y: number, w: number, h: number, out: { x: number; y: number }): void {
  const s = spot % 7, side = s === 0 ? 0 : s % 2 === 1 ? 1 : -1;
  // the box's middle from the point
  let dx = side * (LABEL_PAD + w / 2);
  let dy = s === 0 ? LABEL_PAD + h / 2 : s < 3 ? 0 : (s < 5 ? 1 : -1) * (LABEL_GAP + h / 2);
  if (spot >= 7) {
    const k = 1 + MARKER_RING_PX / Math.hypot(dx, dy);
    dx *= k;
    dy *= k;
  }
  out.x = x + dx - w / 2;
  out.y = y + dy - h / 2;
}

/**
 * Two labels whose texts fold to one (sameText) and whose anchors are at most this far apart, m, are one name shown
 * twice: only the first placed is kept. The farthest such pair in the data is a piste in two pieces 3.3 km apart; peaks
 * of one name differ by their height in the text.
 */
export const SAME_NAME_M = 5_000;

/** A label's text folded for comparison: case, ß as ss and runs of white space do not count. */
export function sameText(text: string): string {
  return text.toLocaleLowerCase('de').replace(/ß/g, 'ss').replace(/\s+/g, ' ').trim();
}

/** The box a marker is tried in (placeMarker writes it: nothing is made per try). */
const MARKER = { x: 0, y: 0, w: 0, h: 0 };

/** The room round box a among these, CSS px: under 0 where it overlaps one; at most `most`. */
function roomRound(a: ScreenBox, boxes: readonly ScreenBox[], most: number): number {
  let room = most;
  for (let i = 0; i < boxes.length; i++) {
    const b = boxes[i];
    room = Math.min(room, Math.max(b.x - a.x - a.w, a.x - b.x - b.w, b.y - a.y - a.h, a.y - b.y - b.h));
  }
  return room;
}

/**
 * The place (markerSpot) of a marker whose point appears at p, its box in MARKER; -1 for none. One that is shown stays
 * where it stands or goes, as a name does: it never hops to another place. One that went comes back after
 * MARKER_HOLD_MS where it stood, or after MARKER_ELSEWHERE_MS where it has the most room, the nearer the better: the
 * place it can keep longest. One not seen before, or not for MARKER_FORGET_MS, takes the first place that is free
 * (LABEL_PAD).
 */
function placeMarker(p: { x: number; y: number }, m: MarkerMemory | undefined, o: PlaceOptions, out: readonly ScreenBox[],
  left: number, top: number, right: number, bottom: number): number {
  const b = MARKER;
  const away = m && !m.on ? (o.nowMs ?? Infinity) - m.offAt : 0;
  const seen = m && away < MARKER_FORGET_MS ? m : null;
  if (seen && !seen.on && away < MARKER_HOLD_MS) return -1;
  const pad = !seen ? LABEL_PAD : seen.on ? MARKER_STAY_PAD : MARKER_BACK_PAD;
  const last = seen && (seen.on || away < MARKER_ELSEWHERE_MS) ? 0 : MARKER_SPOTS;
  let best = -1, bestScore = -Infinity, x = 0, y = 0;
  // (-1: where it stood)
  for (let k = seen ? -1 : 0; k < last; k++) {
    markerSpot(k < 0 ? seen!.spot : k, p.x, p.y, b.w, b.h, b);
    if (k < 0) {
      x = b.x;
      y = b.y;
    }
    if (b.x < left || b.y < top || b.x + b.w > right || b.y + b.h > bottom) continue;
    const room = Math.min(roomRound(b, o.obstacles, MARKER_MOST_ROOM), roomRound(b, out, MARKER_MOST_ROOM));
    if (room < pad) continue;
    if (k < 0) return seen!.spot;
    if (!seen) return k;
    const score = room - MARKER_TRAVEL * Math.hypot(b.x - x, b.y - y);
    if (score > bestScore) { best = k; bestScore = score; }
  }
  if (best >= 0) markerSpot(best, p.x, p.y, b.w, b.h, b);
  return best;
}

/**
 * The labels shown in a view. Greedy by priority (among one priority: those shown before first, then the nearer): a
 * label is kept only if it is within its distance, its anchor is on screen, its box (LABEL_GAP above the anchor, centred
 * over it or slid sideways to stay on screen, labelLeft, with the anchor still under it) lies wholly inside the view
 * less the safe-area insets and LABEL_MARGIN, the box padded by LABEL_PAD overlaps
 * no kept label and no obstacle, no kept label within SAME_NAME_M has the same text (sameText), and the terrain does not
 * hide its anchor; at most o.max are kept, and WEBCAM_MAX webcam markers besides (placeMarker). The occlusion test, the
 * costly one, comes last.
 */
export function placeLabels(c: readonly LabelCandidate[], o: PlaceOptions): PlacedLabel[] {
  const order: { c: LabelCandidate; d: number; shown: number }[] = [];
  for (const cand of c) {
    const d = o.distance(cand.x, cand.y, cand.z);
    if (d <= cand.maxDistance) order.push({ c: cand, d, shown: o.kept?.has(cand.id) ? 1 : 0 });
  }
  // (The distances compared by sign: a fractional difference would be boxed at every comparison.)
  order.sort((a, b) => b.c.priority - a.c.priority || b.shown - a.shown || (a.d < b.d ? -1 : a.d > b.d ? 1 : 0)
    || (a.c.id < b.c.id ? -1 : a.c.id > b.c.id ? 1 : 0));
  const left = o.safe.left + LABEL_MARGIN;
  const top = o.safe.top + LABEL_MARGIN;
  const right = o.width - o.safe.right - LABEL_MARGIN;
  const bottom = o.height - o.safe.bottom - LABEL_MARGIN;
  const out: PlacedLabel[] = [];
  const names: { text: string; x: number; z: number }[] = [];
  let cams = 0;
  for (const { c: cand } of order) {
    const cam = cand.kind === 'webcam';
    if (cam ? cams >= WEBCAM_MAX : out.length - cams >= o.max) continue;
    const p = o.project(cand.x, cand.y, cand.z);
    if (!p.visible) continue;
    const text = sameText(cand.text);
    if (names.some((n) => n.text === text && Math.hypot(n.x - cand.x, n.z - cand.z) <= SAME_NAME_M)) continue;
    const { w, h } = o.measure(cand.text, cand.kind);
    const memory = cam ? o.markers?.get(cand.id) : undefined;
    if (cam) {
      MARKER.w = w;
      MARKER.h = h;
      const spot = placeMarker(p, memory, o, out, left, top, right, bottom);
      if (spot < 0 || o.occluded(cand.x, cand.y + (memory?.on ? MARKER_OVER_M : 0), cand.z)) continue;
      out.push({ id: cand.id, kind: cand.kind, text: cand.text, x: MARKER.x, y: MARKER.y, w, h, spot });
      cams++;
      continue;
    }
    const box = { x: labelLeft(p.x, w, left, right), y: labelTop(p.y, h), w, h };
    if (box.x < left || box.y < top || box.x + w > right || box.y + h > bottom || p.x < box.x || p.x > box.x + w) continue;
    if (overlapsAny(box, o.obstacles, LABEL_PAD) || overlapsAny(box, out, LABEL_PAD)) continue;
    if (o.occluded(cand.x, cand.y, cand.z)) continue;
    out.push({ id: cand.id, kind: cand.kind, text: cand.text, ...box });
    names.push({ text, x: cand.x, z: cand.z });
  }
  return out;
}

/**
 * Whether the ground hides p from the eye: the straight ray from the eye to p, sampled every OCCLUSION.stepM, passes
 * more than OCCLUSION.toleranceM under the ground somewhere (heightAt: the ground's height at x, z).
 */
export function occludedOn(heightAt: (x: number, z: number) => number, eye: { x: number; y: number; z: number },
  p: { x: number; y: number; z: number }): boolean {
  const dx = p.x - eye.x;
  const dy = p.y - eye.y;
  const dz = p.z - eye.z;
  const len = Math.hypot(dx, dy, dz);
  const n = Math.ceil(len / OCCLUSION.stepM);
  for (let i = 1; i < n; i++) {
    const t = (i * OCCLUSION.stepM) / len;
    if (heightAt(eye.x + t * dx, eye.z + t * dz) - (eye.y + t * dy) > OCCLUSION.toleranceM) return true;
  }
  return false;
}
