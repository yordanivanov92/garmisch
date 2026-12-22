/**
 * The name labels over the map: DOM text in the #labels layer, placed by labelModel.ts. They are placed again only when
 * the camera, the view's size, the controls they keep clear of or the labels themselves change: a frame that only moves
 * the lifts' carriers or fades the trees places nothing, and nothing here asks for a frame. A label fades in and out
 * over 200 ms (CSS, on the compositor: the frame loop does not run for it), at once in still mode.
 *
 * Steadiness while the camera moves: a label's box is recomputed from its anchor every frame the camera moves, drawn at
 * whole device pixels in the same animation frame as the map, so it stays on its point; and among labels of one
 * priority those already shown are placed first (PlaceOptions.kept), so a shown label goes only when it must (it leaves
 * the screen or its distance, the terrain hides it, or a label of higher priority needs its place), never because a
 * newcomer of its own rank came along.
 */
import { Vector3, type PerspectiveCamera } from 'three';
import type { MapFeatures } from '../data/formats';
import {
  LABEL_MARGIN, LABEL_MAX, MARKER_LOOKS_MS, areaOf, labelCandidates, labelLeft, labelTop, markerSpot, modelledLabels, occludedOn, placeLabels, type LabelCandidate,
  type LabelKind, type LabelModels, type PlacedLabel, type ScreenBox,
} from './labelModel';
import { webcamMarkerHtml } from './webcamLabels';

/** The controls labels keep clear of: the chips, the preset and round buttons, the time bar, diagnostics, a card. */
const OBSTACLES = '#hud-chips > *, #hud .presets, #hud .round, #time-bar, #diag, #card, #webcam-card';
/** How long a label fades, ms (styles.css .label). */
const FADE_MS = 200;
/** Labels made and measured ahead per idle moment. */
const MEASURE_BATCH = 40;

export interface LabelViewOptions {
  /** Still mode: labels appear and go at once. */
  still: boolean;
  /** Whether labels are shown. */
  on: boolean;
  /** The ground's height at x, z (the logic grid), for occlusion. */
  heightAt: (x: number, z: number) => number;
  /** The drawn models (lifts/liftView.ts): huts' and lifts' labels wait for them (labelModel.ts modelledLabels). */
  models: Readonly<LabelModels>;
  /** The webcams' markers (webcamLabels.ts webcamCandidates), and whether they start shown: a switch of their own, not
   *  the names'. Default none. */
  webcams?: { markers: LabelCandidate[]; on: boolean };
}

export interface LabelStats {
  /** Labels the features give; shown now; placements so far; the last and the slowest placement, ms. */
  candidates: number; shown: number; placements: number; lastMs: number; worstMs: number;
}

interface Shown { el: HTMLElement; w: number; h: number; c: LabelCandidate; on: boolean; offAt: number; spot: number }

export class LabelView {
  private readonly layer: HTMLElement;
  private readonly heightAt: (x: number, z: number) => number;
  private readonly models: LabelViewOptions['models'];
  /** Every label the features give, and those to place given what is drawn (modelledLabels; known: for which state). */
  private candidates: LabelCandidate[];
  private readonly all: LabelCandidate[];
  private known = '';
  private ids: Map<string, LabelCandidate[]> | null = null;
  private marks: ReadonlyMap<string, string> = new Map();
  /** Labels' elements and sizes, made the first time a label comes within its distance. */
  private readonly items = new Map<string, Shown>();
  /** Their sizes by kind and text (what placeLabels measures by), CSS px. */
  private readonly sizes = new Map<string, { w: number; h: number }>();
  /** Place kinds by id (their labels are sized by it). */
  private readonly placeKinds = new Map<string, string>();
  private on: boolean;
  private webcamsOn: boolean;
  private still: boolean;
  /** The timer of lookAgain. */
  private again = 0;
  private readonly corner = { x: 0, y: 0 };
  /** The camera and view size of the last placement (16 + 16 + 2 numbers), and whether something else changed since. */
  private readonly key = new Float64Array(34);
  private dirty = true;
  private camera: PerspectiveCamera | null = null;
  private width = 0;
  private height = 0;
  private obstacleKey = '';
  private obstacles: ScreenBox[] = [];
  private safe = { top: 0, right: 0, bottom: 0, left: 0 };
  private safeFor = '';
  private readonly probe: HTMLElement;
  private placed: PlacedLabel[] = [];
  private readonly v = new Vector3();
  private readonly st: LabelStats = { candidates: 0, shown: 0, placements: 0, lastMs: 0, worstMs: 0 };

  constructor(layer: HTMLElement, features: MapFeatures | null, opts: LabelViewOptions) {
    this.layer = layer;
    this.heightAt = opts.heightAt;
    this.models = opts.models;
    this.on = opts.on;
    this.webcamsOn = opts.webcams?.on ?? false;
    this.all = [...(features ? labelCandidates(features) : []), ...(opts.webcams?.markers ?? [])];
    this.candidates = [];
    this.st.candidates = this.all.length;
    for (const p of features?.places ?? []) this.placeKinds.set(p.id, p.kind);
    this.still = opts.still;
    layer.classList.toggle('still', opts.still);
    // Reads the safe-area insets (display cut-outs, system bars) as the CSS resolves them.
    this.probe = document.createElement('div');
    this.probe.className = 'label-safe-probe';
    layer.appendChild(this.probe);
    if (!opts.still) this.measureAhead();
  }

  get enabled(): boolean {
    return this.on;
  }

  /** Shows or hides the webcams' markers; placed at once from the last frame's camera. */
  setWebcams(on: boolean): void {
    if (on === this.webcamsOn) return;
    this.webcamsOn = on;
    this.dirty = true;
    if (this.camera) this.update(this.camera, this.width, this.height);
  }

  /** Shows or hides the labels; placed at once from the last frame's camera. */
  setEnabled(on: boolean): void {
    if (on === this.on) return;
    this.on = on;
    this.dirty = true;
    if (this.camera) this.update(this.camera, this.width, this.height);
  }

  /**
   * Changes labels' texts (an area's busyness, a lift's wait, a closed piste): those that change are measured again at
   * once, together, and all placed again once from the last frame's camera; nothing for an id without a label or with
   * its text already.
   */
  setTexts(texts: Iterable<readonly [id: string, text: string]>): void {
    const read: Shown[] = [];
    let changed = false;
    for (const [id, text] of texts) {
      for (const c of this.byId().get(id) ?? []) {
        if (c.text === text) continue;
        changed = true;
        c.text = text;
        const it = this.items.get(c.id);
        if (!it) continue;
        it.c.text = text;
        it.el.textContent = text;
        read.push(it);
      }
    }
    if (!changed) return;
    // the labels to place are the same objects, but for the huts' (modelledLabels), whose texts do not change
    // written first, then read: the page lays them out once
    for (const it of read) {
      const r = it.el.getBoundingClientRect();
      it.w = r.width;
      it.h = r.height;
      this.sizes.set(sizeKey(it.c.kind, it.c.text), { w: it.w, h: it.h });
    }
    this.dirty = true;
    if (this.camera) this.update(this.camera, this.width, this.height);
  }

  /** The labels by id; an area's label stands at any of several points (labelModel areaOf): all of them by its id. */
  private byId(): Map<string, LabelCandidate[]> {
    if (this.ids) return this.ids;
    this.ids = new Map();
    for (const c of this.all) {
      const id = c.kind === 'area' ? areaOf(c.id) : c.id;
      this.ids.set(id, [...(this.ids.get(id) ?? []), c]);
    }
    return this.ids;
  }

  /** The car-park labels' badges by label id (styles.css .label-parking); those left out as they always are. */
  setMarks(marks: ReadonlyMap<string, string>): void {
    this.marks = marks;
    for (const it of this.items.values()) if (it.c.kind === 'parking') this.mark(it.el, it.c.id);
  }

  private mark(el: HTMLElement, id: string): void {
    const m = this.marks.get(id);
    if (m === undefined) delete el.dataset.status;
    else el.dataset.status = m;
  }

  /** The labels shown, as placed (CSS px boxes). */
  labels(): PlacedLabel[] {
    return this.placed.map((p) => ({ ...p }));
  }

  stats(): LabelStats {
    return { ...this.st };
  }

  /**
   * After a frame is drawn with this camera, in a view of this size (CSS px): places the labels again if anything they
   * depend on changed since the last placement; otherwise does nothing.
   */
  update(camera: PerspectiveCamera, width: number, height: number): void {
    this.camera = camera;
    const known = `${this.models.hutsKnown} ${this.models.liftsKnown} ${this.on} ${this.webcamsOn}`;
    if (known !== this.known) {
      this.known = known;
      this.candidates = modelledLabels(this.all, this.models).filter((c) => (c.kind === 'webcam' ? this.webcamsOn : this.on));
      // Elements made ahead keep the label they show up to date (a hut's label fading out follows its raised anchor).
      for (const c of this.candidates) {
        const it = this.items.get(c.id);
        if (it) it.c = c;
      }
      this.dirty = true;
    }
    // Off, and taken off already: nothing to place until they are turned on (setEnabled places them then).
    if (!this.on && !this.webcamsOn && !this.dirty) return;
    // The controls are read before anything here is written: one layout at most.
    this.readObstacles(width, height);
    const k = this.key;
    const m = camera.matrixWorld.elements;
    const p = camera.projectionMatrix.elements;
    let moved = k[32] !== width || k[33] !== height;
    for (let i = 0; i < 16; i++) moved ||= k[i] !== m[i] || k[16 + i] !== p[i];
    if (!moved && !this.dirty) return;
    for (let i = 0; i < 16; i++) { k[i] = m[i]; k[16 + i] = p[i]; }
    k[32] = width;
    k[33] = height;
    this.width = width;
    this.height = height;
    this.dirty = false;
    this.place(camera);
  }

  private place(camera: PerspectiveCamera): void {
    const t0 = performance.now();
    const eye = camera.position;
    const { width, height } = this;
    let placed: PlacedLabel[] = [];
    if (this.on || this.webcamsOn) {
      this.measureNew(eye);
      placed = placeLabels(this.candidates, {
        project: (x, y, z) => this.project(camera, x, y, z),
        distance: (x, y, z) => Math.hypot(x - eye.x, y - eye.y, z - eye.z),
        occluded: (x, y, z) => occludedOn(this.heightAt, eye, { x, y, z }),
        measure: (text, kind) => this.sizes.get(sizeKey(kind, text)) ?? UNMEASURED,
        width, height, safe: this.safe, obstacles: this.obstacles,
        max: height >= width ? LABEL_MAX.portrait : LABEL_MAX.landscape,
        kept: new Set(this.placed.map((l) => l.id)),
        // (in still mode nothing depends on what was shown before)
        markers: this.still ? undefined : this.items, nowMs: t0,
      });
    }
    this.show(camera, placed, t0);
    this.placed = placed;
    const ms = performance.now() - t0;
    this.st.shown = placed.length;
    this.st.placements++;
    this.st.lastMs = ms;
    this.st.worstMs = Math.max(this.st.worstMs, ms);
  }

  /** Writes the placed labels' positions and turns labels on and off; those fading out follow their points meanwhile. */
  private show(camera: PerspectiveCamera, placed: PlacedLabel[], now: number): void {
    const dpr = window.devicePixelRatio || 1;
    // Whole device pixels: crisp text that steps with the map, not across it.
    const at = (x: number, y: number) => `translate(${Math.round(x * dpr) / dpr}px, ${Math.round(y * dpr) / dpr}px)`;
    const showing = new Set<string>();
    for (const l of placed) {
      showing.add(l.id);
      const it = this.items.get(l.id)!;
      it.el.style.transform = at(l.x, l.y);
      if (l.spot !== undefined) it.spot = l.spot;
      if (!it.on) {
        it.on = true;
        it.el.classList.add('on');
      }
    }
    for (const it of this.items.values()) {
      if (showing.has(it.c.id)) continue;
      if (it.on) {
        it.on = false;
        it.offAt = now;
        it.el.classList.remove('on');
        if (it.c.kind === 'webcam') this.lookAgain();
      }
      if (now - it.offAt < FADE_MS + 50) {
        const p = this.project(camera, it.c.x, it.c.y, it.c.z);
        const left = this.safe.left + LABEL_MARGIN;
        const right = this.width - this.safe.right - LABEL_MARGIN;
        if (!p.inFront) continue;
        if (it.c.kind === 'webcam') {
          markerSpot(it.spot, p.x, p.y, it.w, it.h, this.corner);
          it.el.style.transform = at(this.corner.x, this.corner.y);
        } else it.el.style.transform = at(labelLeft(p.x, it.w, left, right), labelTop(p.y, it.h));
      }
    }
  }

  /** Places the labels again when a marker that went may come back (MARKER_LOOKS_MS), should the camera rest by then: the
   *  labels alone, no frame is asked for. `k`: the look to wait for; a marker that goes meanwhile begins them anew. */
  private lookAgain(k = 0): void {
    if (this.still) return;
    window.clearTimeout(this.again);
    this.again = window.setTimeout(() => {
      if (k + 1 < MARKER_LOOKS_MS.length) this.lookAgain(k + 1);
      if (this.camera) this.place(this.camera);
    }, k === 0 ? MARKER_LOOKS_MS[0] + 20 : MARKER_LOOKS_MS[k] - MARKER_LOOKS_MS[k - 1]);
  }

  /** Where a world point appears, CSS px; visible: in front of the camera and on screen. */
  private project(camera: PerspectiveCamera, x: number, y: number, z: number): { x: number; y: number; visible: boolean; inFront: boolean } {
    const v = this.v.set(x, y, z).project(camera);
    const inFront = v.z >= -1 && v.z <= 1;
    return { x: ((v.x + 1) / 2) * this.width, y: ((1 - v.y) / 2) * this.height, visible: inFront && Math.abs(v.x) <= 1 && Math.abs(v.y) <= 1, inFront };
  }

  /** Makes and measures the elements of the labels within their distance that have none yet (measured while idle, mostly). */
  private measureNew(eye: Vector3): void {
    this.measure(this.candidates.filter((c) => !this.items.has(c.id) && Math.hypot(c.x - eye.x, c.y - eye.y, c.z - eye.z) <= c.maxDistance));
  }

  /** Leaves still mode (App.goLive, for tests): labels fade in and out, and are measured ahead, as in the live loop. */
  goLive(): void {
    if (!this.still) return;
    this.still = false;
    this.layer.classList.remove('still');
    this.measureAhead();
  }

  /**
   * Out of still mode, every label's element is made and measured ahead, a few dozen at a time while the page is idle, so
   * that a frame that brings many labels into view (a flight to another valley) does not wait for their layout.
   */
  private measureAhead(): void {
    const idle = window.requestIdleCallback ?? ((cb: () => void) => window.setTimeout(cb, 50));
    let next = 0;
    const step = () => {
      const batch = this.all.slice(next, next + MEASURE_BATCH).filter((c) => !this.items.has(c.id));
      next += MEASURE_BATCH;
      this.measure(batch);
      if (next < this.all.length) idle(step);
    };
    idle(step);
  }

  /** Makes the labels' elements and reads their sizes: all appended first, then all read, so that the page lays them out once. */
  private measure(list: LabelCandidate[]): void {
    const fresh: Shown[] = [];
    for (const c of list) {
      const it: Shown = { el: this.element(c), w: 0, h: 0, c, on: false, offAt: -Infinity, spot: 0 };
      this.items.set(c.id, it);
      fresh.push(it);
    }
    if (fresh.length === 0) return;
    this.layer.append(...fresh.map((it) => it.el));
    for (const it of fresh) {
      const r = it.el.getBoundingClientRect();
      it.w = r.width;
      it.h = r.height;
      this.sizes.set(sizeKey(it.c.kind, it.c.text), { w: it.w, h: it.h });
    }
  }

  /** A label's element: its text, with the parts its kind sets apart (a peak's height, a car park's P). */
  private element(c: LabelCandidate): HTMLElement {
    const el = document.createElement('div');
    el.className = `label label-${c.kind}`;
    const place = this.placeKinds.get(c.id);
    if (place) el.classList.add(`label-${place}`);
    const peak = c.kind === 'peak' ? /^(.*) (\d+ m)$/.exec(c.text) : null;
    if (peak) {
      el.append(`${peak[1]} `, span('ele', peak[2]));
    } else if (c.kind === 'parking' && /^P\d*[a-z]? /.test(c.text)) {
      // The P (or the lot's number, P1) in a badge.
      const cut = c.text.indexOf(' ');
      el.append(span('p', c.text.slice(0, cut)), c.text.slice(cut));
      this.mark(el, c.id);
    } else if (c.kind === 'webcam') {
      el.innerHTML = webcamMarkerHtml(c.text);
    } else {
      el.textContent = c.text;
    }
    el.style.transform = 'translate(-9999px, -9999px)';
    return el;
  }

  /** The controls' boxes, and the safe-area insets when the view's size changed; a change to either places again. */
  private readObstacles(width: number, height: number): void {
    const boxes: ScreenBox[] = [];
    for (const el of document.querySelectorAll<HTMLElement>(OBSTACLES)) {
      if (el.hidden || el.getClientRects().length === 0) continue;
      const r = el.getBoundingClientRect();
      if (r.width > 0 && r.height > 0) boxes.push({ x: r.left, y: r.top, w: r.width, h: r.height });
    }
    const key = boxes.map((b) => `${b.x},${b.y},${b.w},${b.h}`).join(';');
    if (key !== this.obstacleKey) {
      this.obstacleKey = key;
      this.obstacles = boxes;
      this.dirty = true;
    }
    const size = `${width}x${height}`;
    if (size !== this.safeFor) {
      this.safeFor = size;
      const cs = getComputedStyle(this.probe);
      this.safe = { top: parseFloat(cs.paddingTop) || 0, right: parseFloat(cs.paddingRight) || 0,
        bottom: parseFloat(cs.paddingBottom) || 0, left: parseFloat(cs.paddingLeft) || 0 };
    }
  }
}

const sizeKey = (kind: LabelKind, text: string) => `${kind}\n${text}`;
/** The size of a label not measured yet: it fits nowhere. */
const UNMEASURED = { w: Infinity, h: Infinity };

function span(className: string, text: string): HTMLSpanElement {
  const s = document.createElement('span');
  s.className = className;
  s.textContent = text;
  return s;
}
