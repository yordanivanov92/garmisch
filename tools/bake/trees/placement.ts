/**
 * Tree placement rules, pure (no files): the treeline and slope factors, the forest edge fade, value noise, seeded
 * random numbers, a Bridson Poisson disc sampler that continues across chunk borders, and the forest cover of a window
 * (the union of the forest polygons: an exact inside test and the distance to the union's edge).
 */

export interface Pt { x: number; z: number }

/** Trees thin out above this height (m) ... */
export const TREELINE_FULL_M = 1550;
/** ... and none stand above this plus the treeline noise (± TREELINE_NOISE_M). */
export const TREELINE_ZERO_M = 1800;
export const TREELINE_NOISE_M = 60;
export const TREELINE_NOISE_WAVELENGTH_M = 400;
export const TREELINE_NOISE_SEED = 1;
/** Slopes steeper than this thin out, to none at SLOPE_ZERO_DEG. */
export const SLOPE_FULL_DEG = 35;
export const SLOPE_ZERO_DEG = 42;
/** The forest polygon's edge fades in over this many metres inward, shifted by up to ± EDGE_NOISE_M of value noise. */
export const EDGE_FADE_M = 9;
export const EDGE_START_M = 1;
export const EDGE_NOISE_M = 3;
export const EDGE_NOISE_WAVELENGTH_M = 30;
export const EDGE_NOISE_SEED = 2;

const clamp01 = (v: number): number => (v < 0 ? 0 : v > 1 ? 1 : v);

/** 1 at or below 1550 m, falling linearly to 0 at 1800 m + noise (noise ∈ [−60, 60]). */
export function treelineFactor(y: number, noise: number): number {
  const top = TREELINE_ZERO_M + noise;
  return clamp01((top - y) / (top - TREELINE_FULL_M));
}

/** 1 below 35°, falling linearly to 0 at 42°. */
export function slopeFactor(slopeDeg: number): number {
  return clamp01((SLOPE_ZERO_DEG - slopeDeg) / (SLOPE_ZERO_DEG - SLOPE_FULL_DEG));
}

/**
 * The forest edge fade: 0 at the polygon edge, rising linearly from EDGE_START_M inside to 1 at EDGE_START_M +
 * EDGE_FADE_M, the whole ramp shifted outward or inward by EDGE_NOISE_M · noise (noise ∈ [−1, 1]). `d`: distance
 * inside the forest's edge in metres (≤ 0 outside).
 */
export function edgeFactor(d: number, noise: number): number {
  if (d <= 0) return 0;
  return clamp01((d - EDGE_START_M + EDGE_NOISE_M * noise) / EDGE_FADE_M);
}

// ------------------------------------------------------------------------------------------------ random numbers

/** A 32-bit integer hash of three integers. */
export function hash3(a: number, b: number, c: number): number {
  let h = Math.imul(a | 0, 0x27d4eb2d) ^ Math.imul(b | 0, 0x165667b1) ^ Math.imul(c | 0, 0x9e3779b1);
  h ^= h >>> 15;
  h = Math.imul(h, 0x85ebca6b);
  h ^= h >>> 13;
  h = Math.imul(h, 0xc2b2ae35);
  h ^= h >>> 16;
  return h >>> 0;
}

/** Uniform in [0, 1) from three integers. */
export const hash01 = (a: number, b: number, c: number): number => hash3(a, b, c) / 4294967296;

/** mulberry32: a small seeded generator, uniform in [0, 1). */
export function seededRandom(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Value noise in [−1, 1]: random values on a square lattice of the given wavelength, smoothstep-interpolated. */
export function valueNoise(x: number, z: number, wavelength: number, seed: number): number {
  const u = x / wavelength;
  const v = z / wavelength;
  const i = Math.floor(u);
  const j = Math.floor(v);
  const fu = u - i;
  const fv = v - j;
  const su = fu * fu * (3 - 2 * fu);
  const sv = fv * fv * (3 - 2 * fv);
  const at = (a: number, b: number) => 2 * hash01(a, b, seed) - 1;
  const top = at(i, j) + su * (at(i + 1, j) - at(i, j));
  const bottom = at(i, j + 1) + su * (at(i + 1, j + 1) - at(i, j + 1));
  return top + sv * (bottom - top);
}

/** Fisher–Yates in place with seededRandom(seed); returns the array. */
export function shuffle<T>(items: T[], seed: number): T[] {
  const rnd = seededRandom(seed);
  for (let i = items.length - 1; i > 0; i--) {
    const j = Math.floor(rnd() * (i + 1));
    const t = items[i];
    items[i] = items[j];
    items[j] = t;
  }
  return items;
}

/** The prefix shares (of a dense, maximal r-disc set) that evenOrder's passes aim at. */
export const EVEN_ORDER_SHARES = [0.05, 0.1, 0.2, 0.4];

/**
 * An order of an evenly spread point set (a chunk's Poisson candidates) in which every prefix is evenly spread too:
 * Fisher–Yates with the seed, then passes that take, in that order, each point with no point taken so far within
 * r / √share (EVEN_ORDER_SHARES; a disc set of radius R holds about (r / R)² of a maximal r-disc set), then the rest.
 * Each prefix is thus a disc set of growing density (no clumps, no holes) plus a uniform random part of the next.
 * Apply it to evenly spread points only: on a set of mixed density its first passes favour the sparse parts.
 * Returns the points in that order.
 */
export function evenOrder<T extends Pt>(points: T[], r: number, seed: number): T[] {
  const order = shuffle([...points], seed);
  const taken = new Uint8Array(order.length);
  const out: T[] = [];
  for (const share of EVEN_ORDER_SHARES) {
    const R = r / Math.sqrt(share);
    const cell = R / Math.SQRT2;   // at most one taken point per cell: they are at least R apart
    const grid = new Map<number, number>();
    const key = (i: number, j: number) => i * 1_000_003 + j;
    for (let k = 0; k < out.length; k++) grid.set(key(Math.floor(out[k].x / cell), Math.floor(out[k].z / cell)), k);
    const R2 = R * R;
    for (let n = 0; n < order.length; n++) {
      if (taken[n]) continue;
      const p = order[n];
      const i = Math.floor(p.x / cell);
      const j = Math.floor(p.z / cell);
      let free = true;
      for (let dj = -2; dj <= 2 && free; dj++) {
        for (let di = -2; di <= 2; di++) {
          const k = grid.get(key(i + di, j + dj));
          if (k !== undefined && (out[k].x - p.x) ** 2 + (out[k].z - p.z) ** 2 < R2) {
            free = false;
            break;
          }
        }
      }
      if (!free) continue;
      taken[n] = 1;
      grid.set(key(i, j), out.length);
      out.push(p);
    }
  }
  for (let n = 0; n < order.length; n++) if (!taken[n]) out.push(order[n]);
  return out;
}

/**
 * The trees of a chunk in prefix order: its evenly spread candidates are ranked with evenOrder, then thinned, and the
 * survivors keep their rank. `keep` returns a candidate's tree, or null to drop it. Since the rank does not depend on
 * which candidates survive, any prefix keeps about the same share of every part of the chunk, closed forest and thin
 * forest alike, and stays evenly spread within each.
 */
export function rankedSurvivors<T>(candidates: readonly Pt[], r: number, seed: number, keep: (p: Pt) => T | null): T[] {
  const out: T[] = [];
  for (const p of evenOrder([...candidates], r, seed)) {
    const tree = keep(p);
    if (tree !== null) out.push(tree);
  }
  return out;
}

// ------------------------------------------------------------------------------------------------ Poisson disc

const ATTEMPTS = 30;

/**
 * Bridson's Poisson disc sampling of the square [x0, x0 + size) × [z0, z0 + size): points at least r apart, none
 * farther than 2r from its nearest neighbour, from seededRandom(seed). `fixed`: points already placed around the square
 * (by neighbouring chunks); the new points keep r from them too, and the sampler grows from them as well as from its
 * own first point, so the pattern runs on across the border without a gap or a doubling. Candidates are drawn by
 * rejection in the annulus [r, 2r] (no trigonometry, so the points are the same on every platform). Returns only the
 * new points, in the order they were placed.
 */
export function poissonDisc(x0: number, z0: number, size: number, r: number, seed: number, fixed: readonly Pt[] = []): Pt[] {
  const rnd = seededRandom(seed);
  const cell = r / Math.SQRT2;
  const gx0 = x0 - 2 * r;
  const gz0 = z0 - 2 * r;
  const n = Math.ceil((size + 4 * r) / cell);
  const grid = new Int32Array(n * n).fill(-1);
  const xs: number[] = [];
  const zs: number[] = [];
  const active: number[] = [];
  const r2 = r * r;
  const cellOf = (x: number, z: number): number => {
    const i = Math.floor((x - gx0) / cell);
    const j = Math.floor((z - gz0) / cell);
    return i < 0 || j < 0 || i >= n || j >= n ? -1 : j * n + i;
  };
  const free = (x: number, z: number): boolean => {
    const i = Math.floor((x - gx0) / cell);
    const j = Math.floor((z - gz0) / cell);
    for (let dj = -2; dj <= 2; dj++) {
      const jj = j + dj;
      if (jj < 0 || jj >= n) continue;
      for (let di = -2; di <= 2; di++) {
        const ii = i + di;
        if (ii < 0 || ii >= n) continue;
        const k = grid[jj * n + ii];
        if (k >= 0 && (xs[k] - x) ** 2 + (zs[k] - z) ** 2 < r2) return false;
      }
    }
    return true;
  };
  const add = (x: number, z: number): void => {
    const k = xs.length;
    xs.push(x);
    zs.push(z);
    const c = cellOf(x, z);
    if (c >= 0) grid[c] = k;
    active.push(k);
  };
  const own = (x: number, z: number): boolean => x >= x0 && x < x0 + size && z >= z0 && z < z0 + size;

  for (const p of fixed) if (cellOf(p.x, p.z) >= 0) add(p.x, p.z);
  const nFixed = xs.length;
  for (let k = 0; k < ATTEMPTS; k++) {
    const x = x0 + rnd() * size;
    const z = z0 + rnd() * size;
    if (free(x, z)) {
      add(x, z);
      break;
    }
  }
  while (active.length > 0) {
    const a = Math.floor(rnd() * active.length);
    const p = active[a];
    let placed = false;
    for (let k = 0; k < ATTEMPTS; k++) {
      const dx = (2 * rnd() - 1) * 2 * r;
      const dz = (2 * rnd() - 1) * 2 * r;
      const d2 = dx * dx + dz * dz;
      if (d2 < r2 || d2 > 4 * r2) continue;
      const x = xs[p] + dx;
      const z = zs[p] + dz;
      if (!own(x, z) || !free(x, z)) continue;
      add(x, z);
      placed = true;
      break;
    }
    if (!placed) {
      active[a] = active[active.length - 1];
      active.pop();
    }
  }
  const out: Pt[] = [];
  for (let k = nFixed; k < xs.length; k++) out.push({ x: xs[k], z: zs[k] });
  return out;
}

// ------------------------------------------------------------------------------------------------ forest cover

/** A forest polygon: the outer and inner rings of one element, filled even-odd. */
export interface ForestPolygon { outer: Pt[][]; inner: Pt[][] }

const BAND_M = 2;

/**
 * The forest of a square window [x0, x0 + size]²: the union of the polygons (each even-odd over its own rings).
 * `inside` is exact (ray crossing against the polygons' edges); `edgeDistance` is the distance to the union's edge,
 * from a raster of `pixel` metres (the Euclidean distance transform of its non-forest pixels, read bilinearly), so an
 * edge two polygons share inside the forest is no edge. Distances count only edges inside the window: give a window
 * larger than the area of interest by the farthest distance that matters.
 */
export class ForestCover {
  /** Per band of BAND_M metres in z: the edges that span any z in the band, grouped by polygon: [ax, az, bx, bz, polygon]. */
  private readonly bands: Float64Array[];
  /** Per pixel: distance in metres inside the union's edge; −pixel/2 outside. */
  private readonly dist: Float32Array;
  private readonly n: number;
  readonly anyForest: boolean;

  constructor(polygons: readonly ForestPolygon[], readonly x0: number, readonly z0: number, readonly size: number, readonly pixel = 1) {
    const nb = Math.ceil(size / BAND_M) + 1;
    const lists: number[][] = Array.from({ length: nb }, () => []);
    polygons.forEach((poly, id) => {
      for (const ring of [...poly.outer, ...poly.inner]) {
        for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
          const a = ring[j];
          const b = ring[i];
          if (a.z === b.z) continue;   // a horizontal edge never crosses a horizontal ray
          const lo = Math.max(0, Math.floor((Math.min(a.z, b.z) - z0) / BAND_M));
          const hi = Math.min(nb - 1, Math.floor((Math.max(a.z, b.z) - z0) / BAND_M));
          for (let k = lo; k <= hi; k++) lists[k].push(a.x, a.z, b.x, b.z, id);
        }
      }
    });
    this.bands = lists.map((l) => Float64Array.from(l));

    // Raster of the union, pixel centres sampled exactly, then the distance transform of its outside.
    const n = Math.ceil(size / pixel);
    this.n = n;
    const inside = new Uint8Array(n * n);
    const xsAt: number[] = [];
    let any = false;
    for (let r = 0; r < n; r++) {
      const zc = z0 + (r + 0.5) * pixel;
      const e = this.bands[Math.min(nb - 1, Math.floor((zc - z0) / BAND_M))];
      for (let k = 0; k < e.length;) {
        const id = e[k + 4];
        xsAt.length = 0;
        for (; k < e.length && e[k + 4] === id; k += 5) {
          const az = e[k + 1];
          const bz = e[k + 3];
          if ((az > zc) !== (bz > zc)) xsAt.push(e[k] + ((zc - az) * (e[k + 2] - e[k])) / (bz - az));
        }
        xsAt.sort((p, q) => p - q);
        for (let m = 0; m + 1 < xsAt.length; m += 2) {
          const c0 = Math.max(0, Math.ceil((xsAt[m] - x0) / pixel - 0.5));
          const c1 = Math.min(n - 1, Math.ceil((xsAt[m + 1] - x0) / pixel - 0.5) - 1);
          for (let c = c0; c <= c1; c++) inside[r * n + c] = 1;
          if (c1 >= c0) any = true;
        }
      }
    }
    this.anyForest = any;
    this.dist = new Float32Array(n * n);
    if (!any) {
      this.dist.fill(-pixel / 2);
      return;
    }
    const BIG = 1e20;
    const f = new Float64Array(n * n);
    for (let k = 0; k < n * n; k++) f[k] = inside[k] ? BIG : 0;
    const line = new Float64Array(n);
    const out = new Float64Array(n);
    const v = new Int32Array(n);
    const zb = new Float64Array(n + 1);
    for (let c = 0; c < n; c++) {
      for (let r = 0; r < n; r++) line[r] = f[r * n + c];
      edt1d(line, out, v, zb, n);
      for (let r = 0; r < n; r++) f[r * n + c] = out[r];
    }
    for (let r = 0; r < n; r++) {
      for (let c = 0; c < n; c++) line[c] = f[r * n + c];
      edt1d(line, out, v, zb, n);
      for (let c = 0; c < n; c++) {
        const k = r * n + c;
        this.dist[k] = inside[k] ? Math.sqrt(out[c]) * pixel - pixel / 2 : -pixel / 2;
      }
    }
  }

  /** Exactly: is (x, z) inside some polygon? Points off the window are not. */
  inside(x: number, z: number): boolean {
    const b = Math.floor((z - this.z0) / BAND_M);
    if (b < 0 || b >= this.bands.length || x < this.x0 || x > this.x0 + this.size) return false;
    const e = this.bands[b];
    let id = -1;
    let odd = false;
    for (let k = 0; k < e.length; k += 5) {
      if (e[k + 4] !== id) {
        if (odd) return true;
        id = e[k + 4];
        odd = false;
      }
      const az = e[k + 1];
      const bz = e[k + 3];
      if ((az > z) !== (bz > z) && x < e[k] + ((z - az) * (e[k + 2] - e[k])) / (bz - az)) odd = !odd;
    }
    return odd;
  }

  /** Distance in metres inside the forest union's edge, bilinear between pixel centres; ≤ 0 outside. */
  edgeDistance(x: number, z: number): number {
    const n = this.n;
    const u = Math.min(n - 1, Math.max(0, (x - this.x0) / this.pixel - 0.5));
    const w = Math.min(n - 1, Math.max(0, (z - this.z0) / this.pixel - 0.5));
    const i = Math.min(n - 2, Math.floor(u));
    const j = Math.min(n - 2, Math.floor(w));
    const fu = u - i;
    const fv = w - j;
    const d = this.dist;
    const k = j * n + i;
    const top = d[k] + fu * (d[k + 1] - d[k]);
    const bottom = d[k + n] + fu * (d[k + n + 1] - d[k + n]);
    return top + fv * (bottom - top);
  }
}

/** Felzenszwalb–Huttenlocher squared distance transform of one line: out[q] = min_p (q − p)² + f[p]. */
function edt1d(f: Float64Array, out: Float64Array, v: Int32Array, z: Float64Array, n: number): void {
  let k = 0;
  v[0] = 0;
  z[0] = -Infinity;
  z[1] = Infinity;
  for (let q = 1; q < n; q++) {
    let s = (f[q] + q * q - (f[v[k]] + v[k] * v[k])) / (2 * q - 2 * v[k]);
    while (s <= z[k]) {
      k--;
      s = (f[q] + q * q - (f[v[k]] + v[k] * v[k])) / (2 * q - 2 * v[k]);
    }
    k++;
    v[k] = q;
    z[k] = s;
    z[k + 1] = Infinity;
  }
  k = 0;
  for (let q = 0; q < n; q++) {
    while (z[k + 1] < q) k++;
    out[q] = (q - v[k]) ** 2 + f[v[k]];
  }
}
