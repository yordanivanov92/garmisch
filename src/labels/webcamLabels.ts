/**
 * The webcams' markers in the label layer (labelView.ts draws them, labelModel.ts places them): one for the cameras
 * that stand within WEBCAM_GROUP_M of one another (five on the Zugspitze's summit), since at any distance their markers
 * would lie on one another; the card (ui/webcamCard.ts) goes through a marker's cameras. No DOM and no camera here.
 */
import type { MapMeta } from '../data/formats';
import { utmToWorld } from '../live/geo';
import { WEBCAMS, type Webcam } from '../live/webcams';
import { ANCHOR_RISE_M, LABEL_RULES, type LabelCandidate } from './labelModel';

/** Cameras chained by steps of at most this share a marker, m. */
export const WEBCAM_GROUP_M = 150;
/** A marker takes taps over a square this wide round its middle, CSS px (it is drawn smaller). */
export const WEBCAM_TAP_PX = 44;

/** A marker: its cameras (in the table's order) and where it stands, in the app's world. */
export interface WebcamGroup { id: string; cams: readonly Webcam[]; x: number; y: number; z: number }

/** The markers of the cameras that stand on the map; heightAt: the ground's height at the app's x, z. */
export function webcamGroups(meta: Pick<MapMeta, 'W' | 'H' | 'mPerPx' | 'originE' | 'originN'>, heightAt: (x: number, z: number) => number): WebcamGroup[] {
  // the live frame (geo.ts) and the app's are UTM 32N moved to an origin each
  const o = utmToWorld(meta.originE, meta.originN);
  const halfX = (meta.W * meta.mPerPx) / 2, halfZ = (meta.H * meta.mPerPx) / 2;
  const at = (c: Webcam) => ({ x: c.x - o.x, z: c.z - o.z });
  const groups: Webcam[][] = [];
  for (const c of WEBCAMS) {
    const p = at(c);
    if (Math.abs(p.x) > halfX || Math.abs(p.z) > halfZ) continue;
    const near = groups.filter((g) => g.some((q) => Math.hypot(q.x - c.x, q.z - c.z) <= WEBCAM_GROUP_M));
    const joined = [...near.flat(), c];
    for (const g of near) groups.splice(groups.indexOf(g), 1);
    groups.push(joined);
  }
  return groups.map((cams) => {
    // at the camera on the highest ground: seen from the most sides
    const [top] = cams.map((c) => { const p = at(c); return { ...p, y: heightAt(p.x, p.z) }; }).sort((a, b) => b.y - a.y);
    return { id: `webcam:${cams[0].id}`, cams, x: top.x, y: top.y + ANCHOR_RISE_M, z: top.z };
  });
}

/** The markers for the label layer. The text says how many cameras there are (drawn from two on) and names the first. */
export function webcamCandidates(groups: readonly WebcamGroup[]): LabelCandidate[] {
  const r = LABEL_RULES.webcam;
  return groups.map((g) => ({ id: g.id, kind: 'webcam', text: `${g.cams.length > 1 ? `${g.cams.length} webcams` : 'Webcam'} ${g.cams[0].name}`,
    x: g.x, y: g.y, z: g.z, priority: r.priority, maxDistance: r.distance }));
}

/** A camera, seen from the side. */
const CAMERA = `<svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true">
  <path d="M3.5 7.5 h10 a2 2 0 0 1 2 2 v5 a2 2 0 0 1 -2 2 h-10 a2 2 0 0 1 -2 -2 v-5 a2 2 0 0 1 2 -2 Z M17 10.6 L22 7.6 V16.4 L17 13.4 Z" fill="currentColor"/>
</svg>`;

/** What a marker's element holds, by its text: the camera, and how many there are from two on. */
export function webcamMarkerHtml(text: string): string {
  const n = /^(\d+) /.exec(text)?.[1];
  return n ? `${CAMERA}<b>${n}</b>` : CAMERA;
}

/**
 * The marker a tap at (px, py) means, among the labels shown (their boxes, CSS px): the nearest whose square of
 * WEBCAM_TAP_PX holds it; null when there is none, or when the tap is on a name's own text.
 */
export function tappedWebcam(labels: readonly { id: string; kind: string; x: number; y: number; w: number; h: number }[], px: number, py: number): string | null {
  let best: string | null = null, bestD = Infinity;
  for (const l of labels) {
    const own = px >= l.x && px <= l.x + l.w && py >= l.y && py <= l.y + l.h;
    if (l.kind !== 'webcam') {
      if (own) return null;
      continue;
    }
    const dx = Math.abs(px - l.x - l.w / 2), dy = Math.abs(py - l.y - l.h / 2);
    if (dx > Math.max(WEBCAM_TAP_PX, l.w) / 2 || dy > Math.max(WEBCAM_TAP_PX, l.h) / 2) continue;
    const d = Math.hypot(dx, dy);
    if (d < bestD) { best = l.id; bestD = d; }
  }
  return best;
}
