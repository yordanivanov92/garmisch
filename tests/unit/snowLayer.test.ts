import type { DataTexture } from 'three';
import { ClampToEdgeWrapping, LinearFilter, NoColorSpace, RGBAFormat, UnsignedByteType } from 'three';
import { expect, test, vi } from 'vitest';
import type { SnowClient } from '../../src/snow/client';
import { COVER, coverShare } from '../../src/snow/cover';
import { decodeValue, encodeValue, FRAME_MAX, type SnowFrame } from '../../src/snow/frames';
import { snowGlsl } from '../../src/snow/snowGlsl';
import { CHANNEL_FULL, FADE_S, SnowLayer } from '../../src/snow/snowLayer';
import { GROUND_SNOW } from '../../src/terrain/groundSnow';
import { glslFunctions } from './glsl';

const HOUR = 3_600_000;
const T0 = Date.UTC(2026, 11, 5, 9);
const W = 4, H = 5;
/** 40 m cells about the origin. */
const RECT = { x0: -80, z0: -100, width: 160, depth: 200 };

/** A frame with one value (mm of water, on and off the pistes; new snow; depth) in every cell. */
function frame(at: number, swe: number, piste = swe, fresh = 0, depth = 4 * swe): SnowFrame {
  const rgba = new Uint8Array(W * H * 4);
  const code = [encodeValue(swe, FRAME_MAX.sweMm), encodeValue(piste, FRAME_MAX.sweMm), encodeValue(fresh, FRAME_MAX.freshMm), encodeValue(depth, FRAME_MAX.depthMm)];
  for (let i = 0; i < rgba.length; i++) rgba[i] = code[i % 4];
  return { at, w: W, h: H, rgba };
}

/** A client whose frames are set by hand. */
function fakeClient(first: SnowFrame[] = []) {
  let frames = first;
  const listeners = new Set<() => void>();
  const client: SnowClient = {
    view: () => null, frames: () => frames, refresh: () => {}, depthAt: () => Promise.resolve(null), dispose: () => {},
    onChange: (cb) => { listeners.add(cb); return () => { listeners.delete(cb); }; },
  };
  return { client, listeners, set: (f: SnowFrame[]) => { frames = f; for (const cb of listeners) cb(); } };
}

const tex = (t: unknown) => t as DataTexture;
const codes = (t: unknown) => [...(tex(t).image.data as Uint8Array).subarray(0, 4)];
const near = (v: number, q: number, max: number = FRAME_MAX.sweMm) => {
  const c = encodeValue(q, max);
  expect(Math.abs(v - q)).toBeLessThanOrEqual(decodeValue(Math.min(255, c + 1), max) - decodeValue(Math.max(0, c - 1), max));
};

test('without frames everything reads as deep snow, nothing is asked for, and no point has a sample', () => {
  const render = vi.fn();
  const layer = new SnowLayer(fakeClient().client, RECT, render);
  const u = layer.uniforms;
  expect(codes(u.uSnowA.value)).toEqual([255, 255, 255, 255]);
  expect(codes(u.uSnowB.value)).toEqual([255, 255, 255, 255]);
  expect(u.uSnowMix.value).toBe(0);
  expect(u.uSnowRect.value.toArray()).toEqual([-80, -100, 1 / 160, 1 / 200]);
  expect(layer.sampleAt(0, 0)).toBeNull();
  layer.setTime(T0);
  expect(layer.update(0.1, T0)).toBe(false);
  expect(render).not.toHaveBeenCalled();
});

test('exactly two textures; a frame uploads once', () => {
  const frames = [0, 6, 12, 18].map((h, k) => frame(T0 + h * HOUR, 10 + 10 * k));
  const layer = new SnowLayer(fakeClient(frames).client, RECT, () => {});
  layer.update(Infinity, T0);
  const u = layer.uniforms;
  const uploads = new Map<unknown, number>();
  const count = () => {
    for (const t of [u.uSnowA.value, u.uSnowB.value]) uploads.set(t, tex(t).source.version);
    return [...uploads.values()].reduce((a, b) => a + b, 0);
  };
  layer.setTime(T0 + 3 * HOUR);
  const first = count();
  for (const t of [u.uSnowA.value, u.uSnowB.value]) {
    expect([tex(t).image.width, tex(t).image.height]).toEqual([W, H]);
    expect([tex(t).format, tex(t).type, tex(t).colorSpace]).toEqual([RGBAFormat, UnsignedByteType, NoColorSpace]);
    expect([tex(t).minFilter, tex(t).magFilter, tex(t).wrapS, tex(t).wrapT]).toEqual([LinearFilter, LinearFilter, ClampToEdgeWrapping, ClampToEdgeWrapping]);
    expect([tex(t).generateMipmaps, tex(t).premultiplyAlpha, tex(t).flipY]).toEqual([false, false, false]);
  }
  // within the same two frames: only the mix moves
  layer.setTime(T0 + 5 * HOUR);
  expect(count()).toBe(first);
  // on to the next pair: the frame both share stays, one goes up
  layer.setTime(T0 + 8 * HOUR);
  expect(count()).toBe(first + 1);
  expect(tex(u.uSnowA.value).image.data).toBe(frames[1].rgba);
  expect(tex(u.uSnowB.value).image.data).toBe(frames[2].rgba);
  layer.setTime(T0 + 13 * HOUR);
  expect(count()).toBe(first + 2);
  // back again: one more
  layer.setTime(T0 + 8 * HOUR);
  expect(count()).toBe(first + 3);
  expect(uploads.size).toBe(2);
});

test('setTime mixes between the bracketing frames and asks for one render per change', () => {
  const render = vi.fn();
  const layer = new SnowLayer(fakeClient([frame(T0, 0), frame(T0 + 6 * HOUR, 100, 200, 40, 500)]).client, RECT, render);
  layer.update(Infinity, T0);
  render.mockClear();
  layer.setTime(T0 + 3 * HOUR);
  expect(render).toHaveBeenCalledTimes(1);
  expect(layer.uniforms.uSnowMix.value).toBeCloseTo(0.5, 6);
  // the same time again: nothing
  layer.setTime(T0 + 3 * HOUR);
  expect(render).toHaveBeenCalledTimes(1);
  // the quantities are mixed, not their codes
  const s = layer.sampleAt(0, 0)!;
  near(s.sweMm, 50);
  near(s.pisteSweMm, 100);
  near(s.freshMm, 20, FRAME_MAX.freshMm);
  near(s.depthMm, 250, FRAME_MAX.depthMm);
  // past times clamp to the first frame, later ones to the last
  layer.setTime(T0 - 9 * HOUR);
  expect(render).toHaveBeenCalledTimes(2);
  expect(layer.sampleAt(0, 0)!.sweMm).toBe(0);
  layer.setTime(T0 - 20 * HOUR);
  expect(render).toHaveBeenCalledTimes(2);
  layer.setTime(T0 + 99 * HOUR);
  near(layer.sampleAt(0, 0)!.sweMm, 100);
});

test('a frame that follows the clock moves the mix without asking for another', () => {
  const render = vi.fn();
  const layer = new SnowLayer(fakeClient([frame(T0, 0), frame(T0 + 6 * HOUR, 100)]).client, RECT, render);
  layer.update(Infinity, T0);
  render.mockClear();
  expect(layer.update(0.016, T0 + 3 * HOUR)).toBe(false);
  expect(layer.uniforms.uSnowMix.value).toBeCloseTo(0.5, 6);
  expect(render).not.toHaveBeenCalled();
});

/** What the shaders read from a code (snowGlsl.ts snowQuantity). */
const read = (code: number, max: number) => glslFunctions(snowGlsl, ['snowQuantity']).snowQuantity(code / 255, max);
/** The natural water content the shader reads from the two textures, first cell. */
const drawn = (layer: SnowLayer) => {
  const u = layer.uniforms;
  const [a, b] = [codes(u.uSnowA.value)[0], codes(u.uSnowB.value)[0]].map((c) => read(c, FRAME_MAX.sweMm));
  return a + (b - a) * u.uSnowMix.value;
};

test('snow that comes after the first frame fades in from the covered map: no jump, then the frames themselves', () => {
  const render = vi.fn();
  const c = fakeClient();
  const layer = new SnowLayer(c.client, RECT, render);
  layer.update(0.016, T0);
  const bare = [frame(T0, 0)];
  c.set(bare);
  expect(render).toHaveBeenCalledTimes(1);
  // the first frame after the snow came still draws covered ground
  expect(layer.update(0, T0)).toBe(true);
  let last = coverShare(drawn(layer), 1);
  expect(last).toBe(1);
  let steps = 0;
  while (layer.update(0.016, T0)) {
    const now = coverShare(drawn(layer), 1);
    expect(now).toBeLessThanOrEqual(last);
    expect(last - now).toBeLessThan(0.06);
    last = now;
    steps++;
  }
  expect(steps * 0.016).toBeGreaterThan(FADE_S - 0.1);
  expect(coverShare(drawn(layer), 1)).toBe(0);
  expect(tex(layer.uniforms.uSnowA.value).image.data).toBe(bare[0].rgba);
  // the snow card reads the frames at once, not the fade
  expect(layer.sampleAt(0, 0)!.sweMm).toBe(0);
});

test('a fade of a whole map\'s frames is made over several frames, the map as it was meanwhile', () => {
  const c = fakeClient();
  const layer = new SnowLayer(c.client, RECT, () => {});
  layer.update(0.016, T0);
  const big = { at: T0, w: 512, h: 640, rgba: new Uint8Array(512 * 640 * 4) };
  c.set([big]);
  const deep = layer.uniforms.uSnowA.value;
  let made = 0;
  while (layer.uniforms.uSnowA.value === deep) {
    expect(layer.update(0.016, T0)).toBe(true);
    made++;
  }
  expect(made).toBe(10);
  expect(coverShare(drawn(layer), 1)).toBe(1);
  expect(layer.uniforms.uSnowMix.value).toBe(0);
});

test('a new set of frames fades over; one that shows the same does not', () => {
  const render = vi.fn();
  const c = fakeClient([frame(T0, 50)]);
  const layer = new SnowLayer(c.client, RECT, render);
  layer.update(Infinity, T0);
  c.set([frame(T0 + HOUR, 50)]);
  expect(layer.update(0.016, T0 + HOUR)).toBe(false);
  c.set([frame(T0 + 2 * HOUR, 5)]);
  expect(layer.update(0, T0 + 2 * HOUR)).toBe(true);
  expect(coverShare(drawn(layer), 1)).toBe(1);
  // still mode: at once
  expect(layer.update(Infinity, T0 + 2 * HOUR)).toBe(false);
  near(drawn(layer), 5);
  // a view without new frames changes nothing
  render.mockClear();
  c.set(c.client.frames() as SnowFrame[]);
  expect(render).not.toHaveBeenCalled();
  // the snow failing (no frames any more): the covered map again, faded
  c.set([]);
  expect(layer.update(0, T0)).toBe(true);
  while (layer.update(0.1, T0)) { /* fades */ }
  expect(codes(layer.uniforms.uSnowA.value)).toEqual([255, 255, 255, 255]);
  expect(layer.sampleAt(0, 0)).toBeNull();
});

test('a time far from the one shown ends a fade; a clock moving on does not', () => {
  const c = fakeClient();
  const layer = new SnowLayer(c.client, RECT, () => {});
  layer.update(0, T0);
  c.set([frame(T0, 0), frame(T0 + 6 * HOUR, 100)]);
  expect(layer.update(0.5, T0)).toBe(true);
  expect(layer.update(0.1, T0 + 60_000)).toBe(true);
  layer.setTime(T0 + 3 * HOUR);
  expect(layer.update(0.016, T0 + 3 * HOUR)).toBe(false);
  near(drawn(layer), 50);
});

test('sampleAt reads between cell centres, and nothing outside the grid', () => {
  const f = frame(T0, 0);
  // the two western columns bare, the third holds 80 mm, the fourth 80 mm
  for (let r = 0; r < H; r++) for (const col of [2, 3]) f.rgba[(r * W + col) * 4] = encodeValue(80, FRAME_MAX.sweMm);
  const layer = new SnowLayer(fakeClient([f]).client, RECT, () => {});
  layer.setTime(T0);
  expect(layer.sampleAt(-60, 0)!.sweMm).toBe(0);
  near(layer.sampleAt(20, 0)!.sweMm, 80);
  // half way between the centres at x = -20 and x = 20: as the texture's filter has it (in codes)
  expect(layer.sampleAt(0, 0)!.sweMm).toBeCloseTo(read(encodeValue(80, FRAME_MAX.sweMm) / 2, FRAME_MAX.sweMm), 3);
  expect(layer.sampleAt(-80, -100)).not.toBeNull();
  expect(layer.sampleAt(-81, 0)).toBeNull();
  expect(layer.sampleAt(0, 101)).toBeNull();
  expect(layer.sampleAt(NaN, 0)).toBeNull();
});

test('test fields take the place of the client frames, and give them back', () => {
  const render = vi.fn();
  const c = fakeClient([frame(T0, 100)]);
  const layer = new SnowLayer(c.client, RECT, render);
  layer.update(Infinity, T0);
  render.mockClear();
  layer.setTestField('bare');
  expect(render).toHaveBeenCalledTimes(1);
  expect(layer.update(0.016, T0)).toBe(false);
  expect(layer.sampleAt(0, 0)).toEqual({ sweMm: 0, pisteSweMm: 0, freshMm: 0, depthMm: 0 });
  layer.setTestField('deep');
  expect(layer.sampleAt(0, 0)!.sweMm).toBeGreaterThan(200);
  layer.setTestField('ramp-east');
  const west = layer.sampleAt(-60, 0)!.sweMm, east = layer.sampleAt(60, 0)!.sweMm;
  expect(west).toBeLessThan(7);
  expect(east).toBeGreaterThan(20);
  layer.setTestField((x) => ({ sweMm: x < 0 ? 3 : 30, pisteSweMm: 60, freshMm: 0, depthMm: 0 }));
  near(layer.sampleAt(-60, 0)!.sweMm, 3);
  near(layer.sampleAt(-60, 0)!.pisteSweMm, 60);
  // the client's frames keep coming meanwhile, and show once the field is gone
  c.set([frame(T0, 40)]);
  near(layer.sampleAt(-60, 0)!.sweMm, 3);
  layer.setTestField(null);
  near(layer.sampleAt(-60, 0)!.sweMm, 40);
  expect(layer.update(0.016, T0)).toBe(false);
});

test('dispose lets go of the client and the textures', () => {
  const c = fakeClient([frame(T0, 1), frame(T0 + 6 * HOUR, 2)]);
  const render = vi.fn();
  const layer = new SnowLayer(c.client, RECT, render);
  layer.setTime(T0 + HOUR);
  const freed: unknown[] = [];
  for (const t of [layer.uniforms.uSnowA.value, layer.uniforms.uSnowB.value]) tex(t).addEventListener('dispose', () => freed.push(t));
  render.mockClear();
  layer.dispose();
  expect(freed).toHaveLength(2);
  expect(c.listeners.size).toBe(0);
  expect(codes(layer.uniforms.uSnowA.value)).toEqual([255, 255, 255, 255]);
  expect(render).not.toHaveBeenCalled();
});

/** How many textures the next drawn frame sends: call once a frame. */
function sender(layer: SnowLayer): () => number {
  const seen = new Map<unknown, number>();
  return () => {
    let n = 0;
    for (const t of new Set([layer.uniforms.uSnowA.value, layer.uniforms.uSnowB.value])) {
      const v = tex(t).source.version;
      if (tex(t).image.width > 1 && seen.get(t) !== v) n++;
      seen.set(t, v);
    }
    return n;
  };
}

test('of two new textures one goes up a drawn frame: at the first fade, at its end, and at a jump of the time', () => {
  const c = fakeClient();
  const layer = new SnowLayer(c.client, RECT, () => {});
  const sent = sender(layer);
  layer.update(0.016, T0 + 3 * HOUR);
  sent();
  c.set([0, 6, 12, 18].map((h) => frame(T0 + h * HOUR, h)));
  let all = 0;
  let last = drawn(layer);
  const run = (t: number, step: number) => {
    let n = 0;
    for (let more = true; more; n++) {
      more = layer.update(0.016, t);
      const now = sent();
      expect(now).toBeLessThanOrEqual(1);
      all += now;
      expect(Math.abs(coverShare(drawn(layer), 1) - coverShare(last, 1))).toBeLessThan(step);
      last = drawn(layer);
    }
    return n;
  };
  run(T0 + 3 * HOUR, 0.06);
  // the fade's two pictures, then the frames of 0 h and 6 h
  expect(all).toBe(4);
  near(drawn(layer), 3);
  layer.setTime(T0 + 15 * HOUR);
  expect(run(T0 + 15 * HOUR, 1)).toBe(2);
  expect(all).toBe(6);
  near(drawn(layer), 15);
  expect(sent()).toBe(0);
  // still mode: whole at once
  layer.setTime(T0 + 3 * HOUR);
  expect(layer.update(Infinity, T0 + 3 * HOUR)).toBe(false);
  near(drawn(layer), 3);
});

test('the fade\'s pictures are made off the frames: no frame is drawn for them, and one is asked for once they are whole', () => {
  const render = vi.fn();
  const work: (() => void)[] = [];
  const c = fakeClient();
  const layer = new SnowLayer(c.client, RECT, render, undefined, (w) => work.push(w));
  layer.update(0.016, T0);
  const big = { at: T0, w: 512, h: 640, rgba: new Uint8Array(512 * 640 * 4) };
  c.set([big]);
  let goes = 0;
  while (work.length > 0) {
    expect(render).not.toHaveBeenCalled();
    // a frame drawn for something else meanwhile: the map as it was, and no other frame wanted
    expect(layer.update(0.016, T0)).toBe(false);
    expect(codes(layer.uniforms.uSnowA.value)).toHaveLength(4);
    work.shift()!();
    goes++;
  }
  expect(goes).toBe(10);
  expect(render).toHaveBeenCalledTimes(1);
  expect(layer.update(0.016, T0)).toBe(true);
  expect(coverShare(drawn(layer), 1)).toBe(1);
  while (layer.update(0.1, T0)) { /* fades */ }
  expect(tex(layer.uniforms.uSnowA.value).image.data).toBe(big.rgba);
  // a jump of the time or another set while they are made: the work left over does nothing
  c.set([frame(T0, 9)]);
  layer.setTestField('bare');
  render.mockClear();
  while (work.length > 0) work.shift()!();
  expect(render).not.toHaveBeenCalled();
});

test('a round that changes nothing drawn asks for no frame and sends nothing', () => {
  const render = vi.fn();
  const work: (() => void)[] = [];
  const set = (deep = 100) => [frame(T0, 5, 5, 0, 20), frame(T0 + 6 * HOUR, deep, deep, 0, 400)];
  const c = fakeClient(set());
  const layer = new SnowLayer(c.client, RECT, render, undefined, (w) => work.push(w));
  const sent = sender(layer);
  layer.update(0.016, T0 + 3 * HOUR);
  expect(sent()).toBe(2);
  render.mockClear();
  // the same bytes in new arrays
  c.set(set());
  while (work.length > 0) work.shift()!();
  expect(render).not.toHaveBeenCalled();
  expect(layer.update(0.016, T0 + 3 * HOUR)).toBe(false);
  expect(sent()).toBe(0);
  // on in time: still nothing to send
  layer.setTime(T0 + 4 * HOUR);
  expect(sent()).toBe(0);
  // snow so deep that more of it draws the same
  layer.setTime(T0 + 9 * HOUR);
  layer.update(0.016, T0 + 9 * HOUR);
  sent();
  render.mockClear();
  c.set(set(300));
  while (work.length > 0) work.shift()!();
  expect(render).not.toHaveBeenCalled();
  near(layer.sampleAt(0, 0)!.sweMm, 300);
});

test('only "no frames" is no model: eight metres of snow are the model\'s', () => {
  const c = fakeClient();
  const layer = new SnowLayer(c.client, RECT, () => {});
  const model = () => layer.uniforms.uSnowModel.value;
  expect(model()).toBe(0);
  layer.update(0.016, T0);
  c.set([frame(T0, 2000, 2000, 1000, 9000)]);
  // it comes in with the fade, evenly
  let last = 0;
  while (layer.update(0.1, T0)) {
    expect(model()).toBeGreaterThanOrEqual(last);
    expect(model() - last).toBeLessThan(0.1);
    last = model();
  }
  expect(last).toBeGreaterThan(0.9);
  expect(model()).toBe(1);
  layer.setTestField('none');
  expect(model()).toBe(0);
  expect(layer.sampleAt(0, 0)).toBeNull();
  layer.setTestField(null);
  expect(model()).toBe(1);
  expect(snowGlsl).toContain('if (uSnowModel <= 0.0) return vec4(');
});

test('sampleAt reads a code as the shaders do', () => {
  for (const mm of [1, 5, 8, 20, 60, 400]) {
    const layer = new SnowLayer(fakeClient([frame(T0, mm)]).client, RECT, () => {});
    layer.setTime(T0);
    expect(layer.sampleAt(0, 0)!.sweMm).toBeCloseTo(read(encodeValue(mm, FRAME_MAX.sweMm), FRAME_MAX.sweMm), 2);
  }
});

test('nothing drawn still changes with the quantity where a fade starts from: no step at its end', () => {
  // the tones of old snow (groundSnow.ts) and the roofs' and trees' snow are whole at CHANNEL_FULL or before
  const [swe, piste, fresh] = CHANNEL_FULL;
  expect(GROUND_SNOW.thinMm[1]).toBeLessThanOrEqual(swe);
  expect(GROUND_SNOW.thinMm[1]).toBeLessThanOrEqual(piste);
  expect(GROUND_SNOW.newMm[1]).toBeLessThanOrEqual(fresh);
  expect(COVER.roofFullMm).toBeLessThanOrEqual(swe);
  expect(COVER.freshOnTreesFullMm).toBeLessThanOrEqual(fresh);
});
