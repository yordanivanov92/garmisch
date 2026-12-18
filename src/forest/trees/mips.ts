/**
 * Mip chains for alpha-tested textures that keep their coverage. Averaging an alpha-tested texture's coverage makes thin
 * shapes (needles, twigs) fall below the test and vanish with distance; here each level's coverage is scaled, frame by
 * frame, so that the share of texels at or above the test (0.5) stays what it is at full size. The other channels are
 * averaged over covered texels only, so the colour of an edge never mixes with the empty texels around it. A channel
 * that is later thresholded (the impostors' snow catch) can be ranked: after averaging, each frame's values are
 * replaced, rank for rank, by the full-size frame's values at the same coverage-weighted quantile, so any threshold
 * picks out the same share of the frame at every level (averaging alone pulls values to the middle, and a threshold
 * then whitens all or nothing). Pure.
 */

export interface CoverageLevel {
  /** RGBA8, coverage in alpha. */
  a: Uint8Array;
  /** One more 8-bit channel averaged like the RGB of a (R8). */
  b: Uint8Array | null;
  /** More 8-bit channels averaged the same way, one array each, if given. */
  extra?: Uint8Array[];
  width: number;
  height: number;
}

const CUT = 0.5;
/** Bins of a ranked channel's histograms (16 per 8-bit step). */
const BINS = 4096;

/** Share of the frame's texels whose scaled coverage reaches CUT. */
function shareAt(cov: Float32Array, w: number, x0: number, y0: number, f: number, scale: number): number {
  let n = 0;
  const cut = CUT / scale;
  for (let y = y0; y < y0 + f; y++) {
    const row = y * w;
    for (let x = x0; x < x0 + f; x++) if (cov[row + x] >= cut) n++;
  }
  return n / (f * f);
}

/** A frame's coverage-weighted histogram of one channel (values 0..255), cumulative, BINS bins. */
function cumulativeHistogram(values: Float32Array, stride: number, k: number, cov: Float32Array, w: number,
  x0: number, y0: number, f: number): Float64Array {
  const h = new Float64Array(BINS);
  for (let y = y0; y < y0 + f; y++) {
    for (let x = x0; x < x0 + f; x++) {
      const i = y * w + x;
      if (cov[i] > 0) h[Math.min(BINS - 1, Math.floor((values[i * stride + k] / 256) * BINS))] += cov[i];
    }
  }
  for (let b = 1; b < BINS; b++) h[b] += h[b - 1];
  return h;
}

/** The value (0..255) at coverage-weighted quantile q of a cumulative histogram, interpolated within its bin. */
function quantileOf(cum: Float64Array, q: number): number {
  const target = q * cum[BINS - 1];
  let lo = 0;
  let hi = BINS - 1;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (cum[mid] < target) lo = mid + 1; else hi = mid;
  }
  const before = lo > 0 ? cum[lo - 1] : 0;
  const inBin = cum[lo] - before;
  const t = inBin > 0 ? (target - before) / inBin : 0.5;
  return ((lo + t) / BINS) * 256;
}

/**
 * The level and `levels` more below it (each half the size), for a texture cut into square frames of framePx (use the
 * whole texture's side for one frame). Level 0 is returned as given. rankedChannels: channels of a (0..2) to rank.
 */
export function coverageMipChain(level0: CoverageLevel, framePx: number, levels: number, rankedChannels: readonly number[] = []): CoverageLevel[] {
  const out: CoverageLevel[] = [level0];
  const { width: w0, height: h0 } = level0;
  const fx = w0 / framePx;
  const fy = h0 / framePx;
  const n0 = w0 * h0;
  // Work in floats from the previous (scaled) level.
  let rgb = new Float32Array(n0 * 3);
  let cov = new Float32Array(n0);
  for (let i = 0; i < n0; i++) {
    rgb[i * 3] = level0.a[i * 4];
    rgb[i * 3 + 1] = level0.a[i * 4 + 1];
    rgb[i * 3 + 2] = level0.a[i * 4 + 2];
    cov[i] = level0.a[i * 4 + 3] / 255;
  }
  let ch = level0.b ? Float32Array.from(level0.b) : null;
  let ex = (level0.extra ?? []).map((e) => Float32Array.from(e));
  // Target share per frame, and the ranked channels' full-size histograms, frame by frame.
  const target = new Float32Array(fx * fy);
  const spreads = rankedChannels.map(() => new Array<Float64Array>(fx * fy));
  for (let j = 0; j < fy; j++) {
    for (let i = 0; i < fx; i++) {
      target[j * fx + i] = shareAt(cov, w0, i * framePx, j * framePx, framePx, 1);
      rankedChannels.forEach((k, r) => { spreads[r][j * fx + i] = cumulativeHistogram(rgb, 3, k, cov, w0, i * framePx, j * framePx, framePx); });
    }
  }

  let w = w0;
  let h = h0;
  let f = framePx;
  for (let l = 1; l <= levels; l++) {
    const nw = w >> 1;
    const nh = h >> 1;
    f >>= 1;
    const nrgb = new Float32Array(nw * nh * 3);
    const nch = ch ? new Float32Array(nw * nh) : null;
    const nex = ex.map(() => new Float32Array(nw * nh));
    const ncov = new Float32Array(nw * nh);
    for (let y = 0; y < nh; y++) {
      for (let x = 0; x < nw; x++) {
        const p0 = 2 * y * w + 2 * x;
        const p1 = p0 + 1;
        const p2 = p0 + w;
        const p3 = p2 + 1;
        const c0 = cov[p0];
        const c1 = cov[p1];
        const c2 = cov[p2];
        const c3 = cov[p3];
        const c = c0 + c1 + c2 + c3;
        const o = y * nw + x;
        ncov[o] = c / 4;
        for (let k = 0; k < 3; k++) {
          nrgb[o * 3 + k] = c > 0
            ? (rgb[p0 * 3 + k] * c0 + rgb[p1 * 3 + k] * c1 + rgb[p2 * 3 + k] * c2 + rgb[p3 * 3 + k] * c3) / c
            : (rgb[p0 * 3 + k] + rgb[p1 * 3 + k] + rgb[p2 * 3 + k] + rgb[p3 * 3 + k]) / 4;
        }
        if (ch && nch) nch[o] = c > 0 ? (ch[p0] * c0 + ch[p1] * c1 + ch[p2] * c2 + ch[p3] * c3) / c : (ch[p0] + ch[p1] + ch[p2] + ch[p3]) / 4;
        for (let e = 0; e < ex.length; e++) {
          const v = ex[e];
          nex[e][o] = c > 0 ? (v[p0] * c0 + v[p1] * c1 + v[p2] * c2 + v[p3] * c3) / c : (v[p0] + v[p1] + v[p2] + v[p3]) / 4;
        }
      }
    }
    for (let j = 0; j < fy; j++) {
      for (let i = 0; i < fx; i++) {
        const x0 = i * f;
        const y0 = j * f;
        // Rank the ranked channels against the full-size frame (weights: the averaged coverage, before scaling).
        rankedChannels.forEach((k, r) => {
          const full = spreads[r][j * fx + i];
          if (full[BINS - 1] <= 0) return;
          const now = cumulativeHistogram(nrgb, 3, k, ncov, nw, x0, y0, f);
          const total = now[BINS - 1];
          if (total <= 0) return;
          for (let y = y0; y < y0 + f; y++) {
            for (let x = x0; x < x0 + f; x++) {
              const t = y * nw + x;
              if (ncov[t] <= 0) continue;
              const b = Math.min(BINS - 1, Math.floor((nrgb[t * 3 + k] / 256) * BINS));
              const before = b > 0 ? now[b - 1] : 0;
              nrgb[t * 3 + k] = quantileOf(full, (before + (now[b] - before) / 2) / total);
            }
          }
        });
        // Scale the frame's coverage to keep its share of opaque texels.
        const want = target[j * fx + i];
        let lo = 0.25;
        let hi = 8;
        for (let it = 0; it < 20; it++) {
          const mid = Math.sqrt(lo * hi);
          if (shareAt(ncov, nw, x0, y0, f, mid) < want) lo = mid; else hi = mid;
        }
        // The scale whose share is nearest the target.
        const sc = Math.abs(shareAt(ncov, nw, x0, y0, f, lo) - want) < Math.abs(shareAt(ncov, nw, x0, y0, f, hi) - want) ? lo : hi;
        for (let y = y0; y < y0 + f; y++) for (let x = x0; x < x0 + f; x++) ncov[y * nw + x] = Math.min(1, ncov[y * nw + x] * sc);
      }
    }
    const a = new Uint8Array(nw * nh * 4);
    for (let i = 0; i < nw * nh; i++) {
      a[i * 4] = Math.round(nrgb[i * 3]);
      a[i * 4 + 1] = Math.round(nrgb[i * 3 + 1]);
      a[i * 4 + 2] = Math.round(nrgb[i * 3 + 2]);
      a[i * 4 + 3] = Math.round(ncov[i] * 255);
    }
    const bytes = (v: Float32Array) => {
      const u = new Uint8Array(v.length);
      for (let i = 0; i < v.length; i++) u[i] = Math.round(v[i]);
      return u;
    };
    out.push({ a, b: nch ? bytes(nch) : null, ...(level0.extra ? { extra: nex.map(bytes) } : {}), width: nw, height: nh });
    w = nw; h = nh; rgb = nrgb; ch = nch; ex = nex; cov = ncov;
  }
  return out;
}

/** A plain box-filtered mip chain of a square single-channel texture, down to 1 x 1. */
export function boxMipChain(data: Uint8Array, size: number): { data: Uint8Array; width: number; height: number }[] {
  const out = [{ data, width: size, height: size }];
  let cur = data;
  for (let s = size >> 1; s >= 1; s >>= 1) {
    const n = new Uint8Array(s * s);
    const p = s * 2;
    for (let y = 0; y < s; y++) {
      for (let x = 0; x < s; x++) {
        n[y * s + x] = Math.round((cur[2 * y * p + 2 * x] + cur[2 * y * p + 2 * x + 1] + cur[(2 * y + 1) * p + 2 * x] + cur[(2 * y + 1) * p + 2 * x + 1]) / 4);
      }
    }
    out.push({ data: n, width: s, height: s });
    cur = n;
  }
  return out;
}

/** A piece smaller than this share of its frame's largest is a speck (see dropSpecks). */
export const SPECK_SHARE = 0.02;
const SIDES = [[1, 0], [-1, 0], [0, 1], [0, -1]] as const;

/**
 * Drops the specks of a level cut into square frames of framePx, in place: in each frame, the pieces (texels whose
 * coverage reaches `cut`, joined across their sides: texels that meet only at a corner part when magnified, their
 * bilinear blend dipping under the cut between them) smaller than SPECK_SHARE of the frame's largest one, and the texels
 * below `cut` that touch them and no other piece. A twig's tip whose coverage dips under the cut on its way out becomes
 * such a piece, which a card shows floating off the limb it came from (the bare tree's, magnified).
 */
export function dropSpecks(level: CoverageLevel, framePx: number, cut: number): void {
  const { a, width: w, height: h } = level;
  const on = (x: number, y: number) => a[(y * w + x) * 4 + 3] >= cut * 255;
  const label = new Int32Array(framePx * framePx);
  for (let fy = 0; fy < h; fy += framePx) {
    for (let fx = 0; fx < w; fx += framePx) {
      label.fill(-1);
      const sizes: number[] = [];
      const stack: number[] = [];
      for (let p = 0; p < label.length; p++) {
        if (label[p] >= 0 || !on(fx + (p % framePx), fy + Math.floor(p / framePx))) continue;
        const id = sizes.length;
        sizes.push(0);
        label[p] = id;
        stack.push(p);
        while (stack.length) {
          const q = stack.pop()!;
          sizes[id]++;
          const qx = q % framePx;
          const qy = Math.floor(q / framePx);
          for (const [dx, dy] of SIDES) {
            const x = qx + dx;
            const y = qy + dy;
            if (x < 0 || y < 0 || x >= framePx || y >= framePx) continue;
            const r = y * framePx + x;
            if (label[r] < 0 && on(fx + x, fy + y)) { label[r] = id; stack.push(r); }
          }
        }
      }
      const largest = Math.max(0, ...sizes);
      const speck = sizes.map((s) => s < SPECK_SHARE * largest);
      if (!speck.some(Boolean)) continue;
      // Each texel's neighbourhood: whether it touches a speck, and whether it touches a piece kept.
      for (let p = 0; p < label.length; p++) {
        const px = p % framePx;
        const py = Math.floor(p / framePx);
        let nearSpeck = false;
        let nearKept = false;
        for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
          const x = px + dx;
          const y = py + dy;
          if (x < 0 || y < 0 || x >= framePx || y >= framePx) continue;
          const l = label[y * framePx + x];
          if (l >= 0) { if (speck[l]) nearSpeck = true; else nearKept = true; }
        }
        const l = label[p];
        if ((l >= 0 && speck[l]) || (l < 0 && nearSpeck && !nearKept)) a[((fy + py) * w + fx + px) * 4 + 3] = 0;
      }
    }
  }
}
