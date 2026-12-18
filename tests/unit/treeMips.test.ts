import { describe, expect, it } from 'vitest';
import { coverageMipChain, dropSpecks, SPECK_SHARE } from '../../src/forest/trees/mips';

/** Share of texels of a w x h channel (stride `stride`, offset `c`) at or above 0.5 coverage, in a frame. */
function share(data: Uint8Array, w: number, x0: number, y0: number, size: number, stride: number, c: number): number {
  let n = 0;
  for (let y = y0; y < y0 + size; y++) for (let x = x0; x < x0 + size; x++) if (data[(y * w + x) * stride + c] >= 128) n++;
  return n / (size * size);
}

describe('coverage-preserving mips', () => {
  // Two 32 px frames side by side: one with thin needles (1 px strokes of uneven length at uneven spacing), one with a
  // solid disc.
  let seed = 3;
  const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
  const needle = new Uint8Array(32 * 32);
  for (let k = 0; k < 14; k++) {
    const x = Math.floor(rnd() * 32);
    const y0 = Math.floor(rnd() * 16);
    const len = 4 + Math.floor(rnd() * 14);
    for (let y = y0; y < Math.min(32, y0 + len); y++) needle[y * 32 + Math.min(31, x + Math.floor((y - y0) / 3))] = 1;
  }
  const W = 64;
  const H = 32;
  const a = new Uint8Array(W * H * 4);
  const b = new Uint8Array(W * H);
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const o = y * W + x;
      const inside = x < 32 ? needle[y * 32 + x] === 1 : Math.hypot(x - 48, y - 16) < 10;
      a[o * 4] = 200; a[o * 4 + 1] = 100; a[o * 4 + 2] = inside ? 255 : 0; a[o * 4 + 3] = inside ? 255 : 0;
      b[o] = inside ? 180 : 0;
    }
  }
  const levels = coverageMipChain({ a, b, width: W, height: H }, 32, 3);

  it('halves each level and keeps the channels in range', () => {
    expect(levels.map((l) => [l.width, l.height])).toEqual([[64, 32], [32, 16], [16, 8], [8, 4]]);
    for (const l of levels) { expect(l.a.length).toBe(l.width * l.height * 4); expect(l.b!.length).toBe(l.width * l.height); }
  });

  it('keeps each frame\'s share of opaque texels, so thin needles do not thin out with distance', () => {
    const s0 = [share(a, W, 0, 0, 32, 4, 3), share(a, W, 32, 0, 32, 4, 3)];
    // Down to frames of 8 px. The share can only move in the steps the averaged coverages allow, so allow 8 points.
    for (const l of levels.slice(1, 3)) {
      const f = l.width / 2;
      expect(Math.abs(share(l.a, l.width, 0, 0, f, 4, 3) - s0[0])).toBeLessThan(0.08);
      expect(Math.abs(share(l.a, l.width, f, 0, f, 4, 3) - s0[1])).toBeLessThan(0.08);
    }
    expect(share(levels[2].a, 16, 0, 0, 8, 4, 3)).toBeGreaterThan(0.08);
  });

  it('averages the other channels over covered texels only, so edges keep their colour', () => {
    const l = levels[2];
    for (let i = 0; i < l.width * l.height; i++) {
      if (l.a[i * 4 + 3] === 0) continue;
      expect(l.a[i * 4]).toBe(200);
      expect(l.a[i * 4 + 2]).toBe(255);
      expect(l.b![i]).toBe(180);
    }
  });

  it('averages extra channels like b, so a needle-ness edge mips to a mix, never to either side', () => {
    // Needle-ness 255 in the left frame's needles, 0 in the disc; a second extra channel constant.
    const needleness = new Uint8Array(W * H);
    const depth = new Uint8Array(W * H).fill(77);
    for (let i = 0; i < W * H; i++) needleness[i] = i % W < 32 && a[i * 4 + 3] ? 255 : 0;
    const ls = coverageMipChain({ a, b, extra: [needleness, depth], width: W, height: H }, 32, 3);
    for (const l of ls.slice(1)) {
      const [n, d] = l.extra!;
      expect(n.length).toBe(l.width * l.height);
      for (let i = 0; i < n.length; i++) {
        if (l.a[i * 4 + 3] === 0) continue;
        expect(n[i]).toBe(i % l.width < l.width / 2 ? 255 : 0);
        expect(d[i]).toBe(77);
      }
    }
    // A texel half needle, half bark averages to the middle.
    const mixed = coverageMipChain({ a: new Uint8Array([0, 0, 0, 255, 0, 0, 0, 255, 0, 0, 0, 255, 0, 0, 0, 255]), b: null,
      extra: [new Uint8Array([255, 0, 255, 0])], width: 2, height: 2 }, 2, 1);
    expect(mixed[1].extra![0][0]).toBe(128);
  });

  it('keeps each frame\'s spread of a ranked channel, so a threshold whitens the same share at every level', () => {
    // A solid disc whose channel 2 is noise: averaging alone would pull every value towards the middle.
    let n = 11;
    const noise = () => (n = (n * 16807) % 2147483647) / 2147483647;
    const w = 64;
    const h = 32;
    const a2 = new Uint8Array(w * h * 4);
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const o = y * w + x;
        const inside = Math.hypot((x % 32) - 16, y - 16) < 14;
        a2[o * 4 + 2] = inside ? Math.round(255 * noise() ** (x < 32 ? 1 : 2)) : 0;
        a2[o * 4 + 3] = inside ? 255 : 0;
      }
    }
    const ranked = coverageMipChain({ a: a2, b: null, width: w, height: h }, 32, 3, [2]);
    /** Share of the frame's covered texels whose channel 2 is at or above t. */
    const above = (l: { a: Uint8Array; width: number }, frame: number, size: number, t: number) => {
      let c = 0;
      let k = 0;
      for (let y = 0; y < size; y++) {
        for (let x = frame * size; x < (frame + 1) * size; x++) {
          const i = y * l.width + x;
          if (l.a[i * 4 + 3] === 0) continue;
          c += l.a[i * 4 + 3];
          if (l.a[i * 4 + 2] >= t) k += l.a[i * 4 + 3];
        }
      }
      return k / c;
    };
    for (const frame of [0, 1]) {
      for (const t of [40, 100, 160, 220]) {
        const s0 = above(ranked[0], frame, 32, t);
        for (const level of [1, 2, 3]) expect(Math.abs(above(ranked[level], frame, 32 >> level, t) - s0)).toBeLessThan(0.07);
      }
    }
  });
});

describe('dropSpecks', () => {
  it('drops the pieces of a frame much smaller than its largest, and their fringe, frame by frame; keeps the rest', () => {
    // Two 32 px frames: a trunk (4 x 28) with a limb, a floating 2-texel dash above it and its fringe; the second frame
    // only the dash (its largest piece: kept).
    const W = 64;
    const a = new Uint8Array(W * 32 * 4);
    const set = (x: number, y: number, c: number) => { a[(y * W + x) * 4 + 3] = c; };
    for (let y = 4; y < 32; y++) for (let x = 14; x < 18; x++) set(x, y, 255);
    for (let x = 18; x < 28; x++) set(x, 10, 200);
    set(15, 1, 220); set(16, 1, 220); set(14, 1, 60); set(17, 1, 60); set(15, 0, 40);
    // A sub-cut texel between the trunk and the limb's end stays (it touches the trunk).
    set(13, 5, 50);
    set(40, 1, 220); set(41, 1, 220);
    const level = { a, b: null, width: W, height: 32 };
    dropSpecks(level, 32, 0.5);
    const cov = (x: number, y: number) => a[(y * W + x) * 4 + 3];
    for (const [x, y] of [[15, 1], [16, 1], [14, 1], [17, 1], [15, 0]]) expect(cov(x, y)).toBe(0);
    expect(cov(15, 10)).toBe(255);
    expect(cov(27, 10)).toBe(200);
    expect(cov(13, 5)).toBe(50);
    expect(cov(40, 1)).toBe(220);
    expect(cov(41, 1)).toBe(220);
    expect(2 / (4 * 28 + 10)).toBeLessThan(SPECK_SHARE);
  });
});
