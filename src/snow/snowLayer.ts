/**
 * The snow as the map draws it: the two display frames round the time shown, as textures, and how far to mix them. The
 * shaders read them through these uniforms (snowGlsl.ts); the page reads the same mix through sampleAt.
 *
 * With no frames (snow off, or not loaded yet) both textures are one texel of deep snow and uSnowModel is 0: the map
 * draws as without the snow model. Exactly two frame textures live on the graphics chip; a frame goes up only when it
 * becomes one of the two and neither holds the same bytes already, and the one two neighbouring pairs share stays where it
 * is. A texture is 1.3 MB: where both are new, one goes up with this drawn frame and the other with the next (put).
 *
 * The first frames come a moment after the map's first picture, and new ones every half hour: they fade in over FADE_S.
 * A fade is a mix like any other, between two pictures made for it: what was shown, and what comes. They are made off the
 * frame loop (`later`), and the map is drawn again only once they are there, and only if they differ in anything drawn.
 * Water content above COVER.deepMm draws the same however much it is (all of it is white), so a cell that goes from deep
 * to thin snow starts its fade at COVER.deepMm: it then melts out over the fade, not in its last moment.
 * A time picked (setTime, more than JUMP_MS from the one shown) and a test field do not fade: they are shown at once.
 */
import {
  ClampToEdgeWrapping, DataTexture, LinearFilter, NoColorSpace, RGBAFormat, UnsignedByteType, Vector4, type Texture,
} from 'three';
import type { SnowClient } from './client';
import { COVER } from './cover';
import { bracket, encodeValue, FRAME_MAX, type FrameSample, type SnowFrame } from './frames';

/** What the shaders read: the two frames, the mix (0 = A, 1 = B), how far the snow model draws (0: no frames, the map as
 *  without it; between, while the first ones fade in), and the grid: world x and z of its north-west corner, 1 / width,
 *  1 / depth. Quantities are mixed, not their codes (snowGlsl.ts snowAt). */
export interface SnowUniforms {
  uSnowA: { value: Texture };
  uSnowB: { value: Texture };
  uSnowMix: { value: number };
  uSnowModel: { value: number };
  uSnowRect: { value: Vector4 };
}

/** How long new frames take to fade in, s. */
export const FADE_S = 1.5;
/** Rows of a fade's two pictures made in one go: a grid of 640 takes ten, a few milliseconds each on a phone. */
const FADE_ROWS = 64;
/** A time further than this from the one shown is a jump: it ends a fade (what comes is shown for the new time), ms. */
const JUMP_MS = 30 * 60_000;
/** The clock moves the mix on in steps of this, ms (a frame's part of six hours is far below a colour step). */
const CLOCK_STEP_MS = 1000;
/** A test field's cell, m (the display frames' own size). */
const TEST_CELL_M = 40;
/** The ramp-east test field's water content at its eastern edge, mm; it grows evenly from 0 at the western one. */
const RAMP_MM = 40;

/** 'none': no frames, the map as without the snow model. */
export type SnowTestField = 'none' | 'bare' | 'deep' | 'ramp-east' | ((x: number, z: number) => FrameSample);

function frameTexture(data: Uint8Array, w: number, h: number): DataTexture {
  const t = new DataTexture(data, w, h, RGBAFormat, UnsignedByteType);
  t.minFilter = LinearFilter;
  t.magFilter = LinearFilter;
  t.wrapS = ClampToEdgeWrapping;
  t.wrapT = ClampToEdgeWrapping;
  t.generateMipmaps = false;
  t.premultiplyAlpha = false;
  t.flipY = false;
  t.colorSpace = NoColorSpace;
  t.unpackAlignment = 4;
  t.needsUpdate = true;
  return t;
}

/** Deep snow everywhere: every code at full scale. */
const deepTexture = (): DataTexture => frameTexture(new Uint8Array([255, 255, 255, 255]), 1, 1);

/** Uniforms that read as deep snow everywhere (no frames). */
export function deepSnowUniforms(): SnowUniforms {
  const deep = deepTexture();
  return { uSnowA: { value: deep }, uSnowB: { value: deep }, uSnowMix: { value: 0 }, uSnowModel: { value: 0 },
    uSnowRect: { value: new Vector4(0, 0, 1, 1) } };
}

const CHANNEL_MAX = [FRAME_MAX.sweMm, FRAME_MAX.sweMm, FRAME_MAX.freshMm, FRAME_MAX.depthMm] as const;
/** From these on, a quantity draws the same however much more it is (a fade starts from there). The depth draws nothing. */
export const CHANNEL_FULL = [COVER.deepMm, COVER.deepMm, COVER.freshOnTreesFullMm, 0] as const;

/** What is shown: two frames' codes, their mix, and how far the model draws ('deep' in its place: no frames). */
interface Shown { a: Uint8Array; b: Uint8Array; mix: number; model: number }
/** What the second of two new pictures waits for: the whole of what is to be shown; fresh: its first not drawn yet. */
interface Second extends Shown { w: number; h: number; fresh: boolean }
/** A fade: from and to, its two pictures as far as they are made (rows), then its seconds; the time it was made for. */
interface Fade {
  from: Shown | 'deep'; to: Shown | 'deep'; w: number; h: number;
  A: Uint8Array; B: Uint8Array; rows: number; differ: boolean; shown: boolean; s: number; tMs: number;
}

export class SnowLayer {
  readonly uniforms: SnowUniforms;
  private readonly deep: Texture;
  private readonly offClient: () => void;
  /** The client's frames (its own list, to tell a new set by); none: null. */
  private clientFrames: readonly SnowFrame[] | null = null;
  private testFrame: SnowFrame | null = null;
  private testNone = false;
  private tMs = Number.NEGATIVE_INFINITY;
  /** The pair of the time shown, in frames(). */
  private pair = { a: 0, b: 0, mix: 0 };
  private slots: { tex: DataTexture; data: Uint8Array }[] = [];
  /** Both pictures to show were new: one is up (or goes up with the next frame), the other follows a frame later. */
  private second: Second | null = null;
  /** The fade running, if any. */
  private fade: Fade | null = null;
  /** A frame of the map has been stepped: what comes from now on fades in. */
  private seen = false;

  /**
   * `rect`: the grid in the world, m. `uniforms`: those the materials share (they read as deep snow until frames come).
   * `later`: runs a piece of work off the frame loop, for a fade's pictures; without it they are made in update, some
   * rows a frame, each of which it asks for.
   */
  constructor(private readonly client: SnowClient,
    private readonly rect: { x0: number; z0: number; width: number; depth: number },
    private readonly requestRender: () => void, uniforms: SnowUniforms = deepSnowUniforms(),
    private readonly later: ((work: () => void) => void) | null = null) {
    this.uniforms = uniforms;
    this.deep = uniforms.uSnowA.value;
    uniforms.uSnowRect.value.set(rect.x0, rect.z0, 1 / rect.width, 1 / rect.depth);
    this.offClient = client.onChange(() => this.clientChanged());
    this.clientChanged();
  }

  /** The time the snow is shown for; picks the two frames and the mix. Past times clamp to "now". */
  setTime(tMs: number): void {
    if (this.moveTo(tMs)) this.requestRender();
  }

  /**
   * Once a frame, before it is drawn: the time it shows (its clock moving on asks for no other frame), and dt seconds of
   * a fade. True while a fade goes on, or a picture is still to go up: another frame is wanted. An infinite dt ends both at
   * once (still mode).
   */
  update(dt: number, tMs: number): boolean {
    this.seen = true;
    // (Within a second of the time shown, the mix would move by less than anything drawn.)
    if (Math.abs(tMs - this.tMs) >= CLOCK_STEP_MS) this.moveTo(tMs);
    const second = this.second;
    if (second) {
      if (second.fresh && dt !== Infinity) return this.wait();
      this.put(second, second.w, second.h, true);
    }
    const fade = this.fade;
    if (!fade) return false;
    if (dt !== Infinity) {
      if (fade.rows < fade.h) {
        // Its pictures first, off the frames or some rows a frame; the map stays as it was meanwhile.
        if (this.later) return false;
        this.makeRows(fade);
        if (this.fade !== fade) return false;
        if (fade.rows < fade.h) return true;
      }
      if (!fade.shown) {
        fade.shown = true;
        this.put({ a: fade.A, b: fade.B, mix: 0, model: modelOf(fade.from) }, fade.w, fade.h);
        if (this.second) this.second.fresh = false;
        return true;
      }
      fade.s += dt;
      if (fade.s < FADE_S) {
        const t = fade.s / FADE_S;
        this.uniforms.uSnowMix.value = t;
        this.uniforms.uSnowModel.value = modelOf(fade.from) + (modelOf(fade.to) - modelOf(fade.from)) * t;
        return true;
      }
      // Its last picture, whole, stays on while the frames themselves go up.
      this.uniforms.uSnowMix.value = 1;
      this.uniforms.uSnowModel.value = modelOf(fade.to);
    }
    this.fade = null;
    this.show();
    if (!this.second) return false;
    if (dt !== Infinity) return this.wait();
    this.put(this.second, this.second.w, this.second.h, true);
    return false;
  }

  /** The frame about to be drawn takes the first of two new pictures: the other goes with the next one, which is wanted. */
  private wait(): true {
    this.second!.fresh = false;
    return true;
  }

  /** Some rows of a fade's pictures. Once they are whole: the fade can start, or is over where nothing drawn differs. */
  private makeRows(fade: Fade): void {
    fadeRows(fade, Math.min(fade.h, fade.rows + FADE_ROWS));
    if (fade.rows < fade.h || fade.differ) return;
    this.fade = null;
    this.show();
  }

  /** Makes a fade's pictures off the frames, some rows at a time; then asks for the frame that starts it. */
  private makeLater(fade: Fade): void {
    this.later!(() => {
      if (this.fade !== fade) return;
      this.makeRows(fade);
      if (this.fade !== fade) return;
      if (fade.rows < fade.h) this.makeLater(fade);
      else this.requestRender();
    });
  }

  /** For tests: fixed fields instead of the client's frames. A function gives the quantities at each cell's centre. */
  setTestField(kind: SnowTestField | null): void {
    const { x0, z0, width, depth } = this.rect;
    this.testNone = kind === 'none';
    if (kind === null || kind === 'none') this.testFrame = null;
    else {
      const w = Math.max(1, Math.round(width / TEST_CELL_M));
      const h = Math.max(1, Math.round(depth / TEST_CELL_M));
      const at = testField(kind, x0, width);
      const rgba = new Uint8Array(w * h * 4);
      for (let r = 0, o = 0; r < h; r++) {
        for (let c = 0; c < w; c++, o += 4) {
          const s = at(x0 + ((c + 0.5) * width) / w, z0 + ((r + 0.5) * depth) / h);
          rgba[o] = encodeValue(s.sweMm, FRAME_MAX.sweMm);
          rgba[o + 1] = encodeValue(s.pisteSweMm, FRAME_MAX.sweMm);
          rgba[o + 2] = encodeValue(s.freshMm, FRAME_MAX.freshMm);
          rgba[o + 3] = encodeValue(s.depthMm, FRAME_MAX.depthMm);
        }
      }
      this.testFrame = { at: 0, w, h, rgba };
    }
    this.fade = null;
    this.pick();
    this.show();
    this.requestRender();
  }

  /**
   * The snow at world (x, z) and the time shown: each frame between its cells' centres as the textures' filter has it,
   * the quantities of the two mixed, each code read as the shaders read it (snowGlsl.ts snowQuantity). Null without frames,
   * and outside the grid.
   */
  sampleAt(x: number, z: number): FrameSample | null {
    const frames = this.frames();
    if (!frames) return null;
    const { x0, z0, width, depth } = this.rect;
    const u = (x - x0) / width;
    const v = (z - z0) / depth;
    if (!(u >= 0 && u <= 1 && v >= 0 && v <= 1)) return null;
    const { a, b, mix } = this.pair;
    const at = (ch: number) => {
      const qa = filtered(frames[a], u, v, ch);
      return a === b ? qa : qa + (filtered(frames[b], u, v, ch) - qa) * mix;
    };
    return { sweMm: at(0), pisteSweMm: at(1), freshMm: at(2), depthMm: at(3) };
  }

  dispose(): void {
    this.offClient();
    this.fade = null;
    this.release();
  }

  private frames(): readonly SnowFrame[] | null {
    if (this.testNone) return null;
    return this.testFrame ? [this.testFrame] : this.clientFrames;
  }

  private clientChanged(): void {
    const list = this.client.frames();
    const next = list.length > 0 ? list : null;
    if (next === this.clientFrames) return;
    if (this.testFrame || this.testNone) {
      this.clientFrames = next;
      return;
    }
    // What is on the map now (the running fade as far as it has come; with a picture still to go up, what the next frame
    // shows), then what comes in its place.
    const from = this.seen ? this.second ?? this.current() : null;
    this.clientFrames = next;
    this.pick();
    this.fade = from ? this.fadeFrom(from) : null;
    if (this.fade && this.later) {
      this.makeLater(this.fade);
      return;
    }
    if (!this.fade) this.show();
    this.requestRender();
  }

  /** Takes the time; true if what is shown changed. */
  private moveTo(tMs: number): boolean {
    if (tMs === this.tMs || Number.isNaN(tMs)) return false;
    this.tMs = tMs;
    const { a, b, mix } = this.pair;
    this.pick();
    if (a === this.pair.a && b === this.pair.b && mix === this.pair.mix) return false;
    if (this.fade) {
      // The fade goes to the time it was made for; the clock has moved on by next to nothing when it ends.
      if (Math.abs(tMs - this.fade.tMs) <= JUMP_MS) return false;
      this.fade = null;
    }
    this.show();
    return true;
  }

  /** The pair of the time shown (bracket), into this.pair. */
  private pick(): void {
    const frames = this.frames();
    const p = this.pair;
    if (!frames || frames.length === 1 || this.tMs <= frames[0].at) {
      p.a = 0;
      p.b = 0;
      p.mix = 0;
      return;
    }
    const q = bracket(frames, this.tMs);
    p.a = q.a;
    p.b = q.b;
    p.mix = q.mix;
  }

  /** The textures and the mix of the pair picked. */
  private show(): void {
    const frames = this.frames();
    if (!frames) {
      this.release();
      return;
    }
    const { a, b, mix } = this.pair;
    this.put({ a: frames[a].rgba, b: frames[b].rgba, mix, model: 1 }, frames[a].w, frames[a].h);
  }

  /**
   * Shows s: its pictures into the two textures, uploading only what neither holds. Where neither holds either (and a frame
   * was drawn before, and not `whole`), one goes up now and the other a frame later (this.second): meanwhile what was
   * shown stays, where it was one texture's alone, else the picture nearer to what is to be shown stands in for it.
   */
  private put(s: Shown, w: number, h: number, whole = false): void {
    if (this.slots.length > 0 && (this.slots[0].tex.image.width !== w || this.slots[0].tex.image.height !== h)) this.release();
    this.second = null;
    const u = this.uniforms;
    const { a, b, mix, model } = s;
    if (!whole && this.seen && a !== b && !this.slots.some((t) => sameBytes(t.data, a) || sameBytes(t.data, b))) {
      const near = mix < 0.5 ? a : b;
      this.second = { a, b, mix, model, w, h, fresh: true };
      const alone = this.slots.length === 0 ? null : u.uSnowMix.value === 0 ? u.uSnowA.value : u.uSnowMix.value === 1 ? u.uSnowB.value : null;
      const stays = alone && this.slots.find((t) => t.tex === alone);
      const tex = this.holding(near, stays ? stays.data : near, w, h);
      u.uSnowA.value = tex;
      u.uSnowB.value = stays ? stays.tex : tex;
      u.uSnowMix.value = stays ? 1 : 0;
      if (!stays) u.uSnowModel.value = model;
      return;
    }
    const texA = this.holding(a, b, w, h);
    u.uSnowB.value = a === b ? texA : this.holding(b, a, w, h);
    u.uSnowA.value = texA;
    u.uSnowMix.value = mix;
    u.uSnowModel.value = model;
  }

  /** The texture that holds `data`: one that does already, else a second one, else the one not holding `keep`, refilled. */
  private holding(data: Uint8Array, keep: Uint8Array, w: number, h: number): DataTexture {
    let slot = this.slots.find((s) => s.data === data) ?? this.slots.find((s) => sameBytes(s.data, data));
    const image = { data: data as Uint8Array<ArrayBuffer>, width: w, height: h };
    if (slot) {
      // (The same bytes in another array, of a new set: nothing to send.)
      if (slot.data !== data) {
        slot.data = data;
        slot.tex.image = image;
      }
    } else if (this.slots.length < 2) {
      slot = { tex: frameTexture(data, w, h), data };
      this.slots.push(slot);
    } else {
      slot = this.slots.find((s) => !sameBytes(s.data, keep)) ?? this.slots[1];
      slot.data = data;
      slot.tex.image = image;
      slot.tex.needsUpdate = true;
    }
    return slot.tex;
  }

  /** Back to deep snow everywhere: no frame texture. */
  private release(): void {
    this.uniforms.uSnowA.value = this.deep;
    this.uniforms.uSnowB.value = this.deep;
    this.uniforms.uSnowMix.value = 0;
    this.uniforms.uSnowModel.value = 0;
    this.second = null;
    for (const s of this.slots) s.tex.dispose();
    this.slots = [];
  }

  /** What the textures show now. */
  private current(): Shown | 'deep' {
    if (this.slots.length === 0) return 'deep';
    const data = (t: Texture) => this.slots.find((s) => s.tex === t)!.data;
    return { a: data(this.uniforms.uSnowA.value), b: data(this.uniforms.uSnowB.value),
      mix: this.uniforms.uSnowMix.value, model: this.uniforms.uSnowModel.value };
  }

  /** The fade from what was shown to the pair picked; null where there is none to make. */
  private fadeFrom(from: Shown | 'deep'): Fade | null {
    const frames = this.frames();
    const to: Shown | 'deep' = frames ? { a: frames[this.pair.a].rgba, b: frames[this.pair.b].rgba,
      mix: this.pair.mix, model: 1 } : 'deep';
    const some = to === 'deep' ? from : to;
    if (some === 'deep') return null;
    const n = some.a.length;
    if (from !== 'deep' && from.a.length !== n) return null;
    const { w, h } = frames ? frames[0] : { w: this.slots[0].tex.image.width, h: this.slots[0].tex.image.height };
    // Buffers of its own for each fade: those the textures hold are not written over.
    return { from, to, w, h, A: new Uint8Array(n), B: new Uint8Array(n), rows: 0, differ: modelOf(from) !== modelOf(to), shown: false, s: 0, tMs: this.tMs };
  }
}

const modelOf = (s: Shown | 'deep'): number => (s === 'deep' ? 0 : s.model);

/** Whether two pictures hold the same bytes (compared by fours where they can be). */
function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  const words = a.byteOffset % 4 === 0 && b.byteOffset % 4 === 0 && a.length % 4 === 0;
  const p = words ? new Uint32Array(a.buffer, a.byteOffset, a.length / 4) : a;
  const q = words ? new Uint32Array(b.buffer, b.byteOffset, b.length / 4) : b;
  for (let i = 0; i < p.length; i++) if (p[i] !== q[i]) return false;
  return true;
}

/** The share of a channel's full scale the shaders read code v as: its middle, codes being rounded up (snowQuantity). */
const shareOf = (v: number): number => (Math.max(v - 0.5, 0) / 255) ** 2;
const SHARE = Float64Array.from({ length: 256 }, (_, v) => shareOf(v));

/** The code read nearest to this share of the full scale. */
const codeOf = (share: number): number => (share > 0 ? Math.min(255, Math.max(1, Math.round(Math.sqrt(share) * 255 + 0.5))) : 0);
/** The codes read as CHANNEL_FULL or more. */
const FULL_CODE = CHANNEL_FULL.map((q, k) => q === 0 ? 0 : Math.ceil(Math.sqrt(q / CHANNEL_MAX[k]) * 255 + 0.5));

/** What a mix of two codes reads as, as a code. */
function shownCode(s: Shown | 'deep', i: number): number {
  if (s === 'deep') return 255;
  const a = s.a[i], b = s.b[i];
  return s.mix === 0 || a === b ? a : codeOf(SHARE[a] + (SHARE[b] - SHARE[a]) * s.mix);
}

/** Makes a fade's pictures up to row `end`. */
function fadeRows(f: Fade, end: number): void {
  for (let i = f.rows * f.w * 4, n = end * f.w * 4; i < n; i++) {
    let p = shownCode(f.from, i);
    let q = shownCode(f.to, i);
    const full = FULL_CODE[i & 3];
    // More than draws: as much as draws.
    if (p > full) p = full;
    if (q > full) q = full;
    f.A[i] = p;
    f.B[i] = q;
    if (p !== q) f.differ = true;
  }
  f.rows = end;
}

/** One channel of a frame at (u, v) in 0..1 across the grid, as the texture's linear filter and the shaders read it. */
function filtered(f: SnowFrame, u: number, v: number, ch: number): number {
  const cx = Math.min(f.w - 1, Math.max(0, u * f.w - 0.5));
  const cz = Math.min(f.h - 1, Math.max(0, v * f.h - 0.5));
  const c0 = Math.floor(cx), r0 = Math.floor(cz);
  const c1 = Math.min(f.w - 1, c0 + 1), r1 = Math.min(f.h - 1, r0 + 1);
  const s = cx - c0, t = cz - r0;
  const px = (c: number, r: number) => f.rgba[(r * f.w + c) * 4 + ch];
  const code = (1 - t) * ((1 - s) * px(c0, r0) + s * px(c1, r0)) + t * ((1 - s) * px(c0, r1) + s * px(c1, r1));
  return shareOf(code) * CHANNEL_MAX[ch];
}

function testField(kind: SnowTestField, x0: number, width: number): (x: number, z: number) => FrameSample {
  if (typeof kind === 'function') return kind;
  if (kind === 'bare') return () => ({ sweMm: 0, pisteSweMm: 0, freshMm: 0, depthMm: 0 });
  if (kind === 'deep') return () => ({ sweMm: 500, pisteSweMm: 600, freshMm: 300, depthMm: 1500 });
  return (x) => {
    const q = RAMP_MM * ((x - x0) / width);
    return { sweMm: q, pisteSweMm: q, freshMm: 3 * q, depthMm: 4 * q };
  };
}
