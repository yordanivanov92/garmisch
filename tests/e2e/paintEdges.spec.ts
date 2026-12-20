import { expect, test } from '@playwright/test';
import { Color } from 'three';
import { INFRA_KINDS } from '../../src/data/formats';
import { PAINT_COLOURS } from '../../src/terrain/paint';
import { ASPECT_FREE } from './helpers';
import { probePaint, type ProbeImage, type ProbeMask } from './paintProbe';

// Every test here has a page of its own: they run in parallel across the workers (playwright.config.ts).
test.describe.configure({ mode: 'parallel' });

// Edges the paint draws between mask pixels, drawn by the terrain material's own paint stage (paintProbe.ts: the shader
// in the browser's WebGL2, square from above, on masks of our making) and measured against the true shapes.

const KIND = (k: string) => INFRA_KINDS.indexOf(k as (typeof INFRA_KINDS)[number]);
const S = 5;
/** How far beyond a shape's edge the bake codes its kind at 5 m pixels (formats.ts: max(0.75 s, s √2 / 2 - threshold)). */
const reach = (halfMin: number) => Math.max(0.75 * S, (S * Math.SQRT2) / 2 - Math.min(0, halfMin - 0.6 * S));

/** Bilinear sample of a probe image's channel at image coordinates (x, y), pixel centres at integers. */
function sample(img: ProbeImage, ch: (i: number) => number, x: number, y: number): number {
  const x0 = Math.max(0, Math.min(img.w - 2, Math.floor(x)));
  const y0 = Math.max(0, Math.min(img.h - 2, Math.floor(y)));
  const [tx, ty] = [x - x0, y - y0];
  const v = (i: number, j: number) => ch((y0 + j) * img.w + x0 + i);
  return (v(0, 0) * (1 - tx) + v(1, 0) * tx) * (1 - ty) + (v(0, 1) * (1 - tx) + v(1, 1) * tx) * ty;
}

/** Where, along the ray from world (x, z) in direction (ux, uz), a channel first crosses level (m; NaN where it does not). */
function crossing(img: ProbeImage, view: { x0: number; z0: number; px: number }, ch: (i: number) => number, x: number, z: number,
    ux: number, uz: number, level: number, from: number, to: number): number {
  const at = (s: number) => sample(img, ch, (x + s * ux - view.x0) / view.px - 0.5, (z + s * uz - view.z0) / view.px - 0.5);
  const step = view.px / 2;
  let prev = at(from);
  for (let s = from + step; s <= to; s += step) {
    const v = at(s);
    if ((prev - level) * (v - level) <= 0 && prev !== v) return s - step + (step * (level - prev)) / (v - prev);
    prev = v;
  }
  return NaN;
}

// Aspect-free (ASPECT_FREE: the landscape project leaves them out): paintProbe.ts draws into a canvas of its own, of a
// fixed size (view.w x view.h), never into the page; the page's viewport plays no part.
test.describe('a straight narrow street at any angle has straight edges', () => {
  // A street 4 m wide (half 2 m) at 45°, 30° and 15° to the 5 m pixel grid, its centreline off the pixels' centres: the
  // mask as the bake writes it (each pixel its exact distance from the street's edge in 0.25 m steps, coded street up to
  // the bake's reach beyond it). Close up (0.05 m a pixel) the street is drawn 1.25 m wider than it is (formats.ts
  // paintThresholdM): its drawn edges lie 3.25 m either side of the centreline. Every 0.25 m along the street, each
  // drawn edge lies within 0.15 m of that line, in every mask cell the edges cross (at worst 0.11 to 0.12 m: the
  // distances' 0.25 m steps). Before the edges were drawn from the cells around (paintLineAround), the edges in cells
  // whose pixels mix street and none were drawn from the bilinear distances: they strayed by 0.41, 0.44 and 0.49 m at
  // 45°, 30° and 15°, rippling at the pixels' period.
  for (const deg of [45, 30, 15]) {
    test(`at ${deg}°`, { tag: ASPECT_FREE }, async ({ page }) => {
      const h = 2;
      const [ux, uz] = [Math.cos((deg * Math.PI) / 180), Math.sin((deg * Math.PI) / 180)];
      const [nx, nz] = [-uz, ux];
      const [cx, cz] = [641.3, 638.9];
      const mask: ProbeMask = {
        pixelAt: (c, r) => {
          const [x, z] = [(c + 0.5) * S - cx, (r + 0.5) * S - cz];
          const d = Math.max(-32, h - Math.abs(x * nx + z * nz));
          return { kind: d >= -reach(1.75) ? KIND('road_street') : 0, d };
        },
      };
      const view = { x0: cx - 24, z0: cz - 24, px: 0.05 };
      const img = await probePaint(page, mask, { x0: view.x0, z0: view.z0, x1: cx + 24, z1: cz + 24, w: 960, h: 960 });
      const cover = (i: number) => img.cover[i];
      const worst = new Map<string, number>();
      for (let a = -18; a <= 18; a += 0.25) {
        for (const side of [-1, 1]) {
          const [x, z] = [cx + a * ux, cz + a * uz];
          const e = crossing(img, view, cover, x, z, side * nx, side * nz, 0.5, 0, 6);
          expect(e, `an edge ${a} m along`).not.toBeNaN();
          const [ex, ez] = [x + e * side * nx, z + e * side * nz];
          const cell = `${Math.floor(ex / S - 0.5)},${Math.floor(ez / S - 0.5)}`;
          worst.set(cell, Math.max(worst.get(cell) ?? 0, Math.abs(e - 3.25)));
        }
      }
      const bad = [...worst].filter(([, v]) => v > 0.15).map(([c, v]) => `${c}: ${v.toFixed(2)} m`);
      console.log(`${deg}°: worst ${Math.max(...worst.values()).toFixed(3)} m over ${worst.size} cells`);
      expect(bad, 'cells whose drawn edge strays more than 0.15 m').toEqual([]);
    });
  }
});

/** The signed distance (m, positive inside) from the edge of a union of rectangles (each: centre, unit direction along,
 * half length, half width), and which rectangle a point lies in (-1: none), exactly: by the union's boundary, sampled
 * every 2 cm. */
interface Rect { cx: number; cz: number; ux: number; uz: number; len: number; half: number }
function rectDepth(r: Rect, x: number, z: number): number {
  const [dx, dz] = [x - r.cx, z - r.cz];
  const a = Math.abs(dx * r.ux + dz * r.uz) - r.len;
  const b = Math.abs(-dx * r.uz + dz * r.ux) - r.half;
  const out = Math.hypot(Math.max(a, 0), Math.max(b, 0));
  return out > 0 ? -out : -Math.max(a, b);
}
function unionSdf(rects: Rect[]): (x: number, z: number) => number {
  const edge: [number, number][] = [];
  for (const r of rects) {
    const [vx, vz] = [-r.uz, r.ux];
    const corners = [[-1, -1], [1, -1], [1, 1], [-1, 1]].map(([i, j]) =>
      [r.cx + i * r.len * r.ux + j * r.half * vx, r.cz + i * r.len * r.uz + j * r.half * vz]);
    for (let k = 0; k < 4; k++) {
      const [p, q] = [corners[k], corners[(k + 1) % 4]];
      const n = Math.ceil(Math.hypot(q[0] - p[0], q[1] - p[1]) / 0.02);
      for (let i = 0; i <= n; i++) {
        const [x, z] = [p[0] + ((q[0] - p[0]) * i) / n, p[1] + ((q[1] - p[1]) * i) / n];
        if (rects.every((o) => o === r || rectDepth(o, x, z) < -1e-6)) edge.push([x, z]);
      }
    }
  }
  return (x, z) => {
    const inside = rects.some((r) => rectDepth(r, x, z) > 0);
    if (!inside) return Math.max(...rects.map((r) => rectDepth(r, x, z)));
    let best = Infinity;
    for (const [ex, ez] of edge) best = Math.min(best, (ex - x) ** 2 + (ez - z) ** 2);
    return Math.sqrt(best);
  };
}

test('a railway beside a street hands over to the railway alone smoothly where the street ends', { tag: ASPECT_FREE }, async ({ page }) => {
  // A railway 4 m wide at 62° to the grid with a street 5 m wide beside it, edge to edge, that ends 0 m along: the mask
  // as the bake writes it (formats.ts: a pixel takes the kind its centre lies in, else the nearest drawn edge's within
  // its reach; a railway keeps every pixel its centre line crosses; the union's exact distances). Walking along the
  // railway every 0.1 m from 15 m beside the street to 15 m alone, its drawn edges on both sides (where it is halfway
  // from the railway's colour to the street's) move by no more than 0.1 m from one step to the next, and its colour
  // along its middle and 1 m either side of it by no more than 0.02 (of 0 to 1, linear): no steps along cell borders,
  // no colour seams. Before, the band's line, its edge's line and the
  // kinds' shares were each taken over the 5 x 5 pixels nearest the point, with weights cut off at that window's edge
  // and gates on its contents: the edge stepped by up to a metre where the window moved on by a pixel.
  const deg = 62;
  const [ux, uz] = [Math.cos((deg * Math.PI) / 180), Math.sin((deg * Math.PI) / 180)];
  const [nx, nz] = [-uz, ux];
  const [cx, cz] = [640.7, 641.9];
  const rail: Rect = { cx, cz, ux, uz, len: 200, half: 2 };
  const street: Rect = { cx: cx - 100 * ux + 4.5 * nx, cz: cz - 100 * uz + 4.5 * nz, ux, uz, len: 100, half: 2.5 };
  const sdf = unionSdf([rail, street]);
  const railCode = KIND('railway');
  const streetCode = KIND('road_street');
  const mask: ProbeMask = {
    pixelAt: (c, r) => {
      const [x, z] = [(c + 0.5) * S, (r + 0.5) * S];
      if (Math.hypot(x - cx, z - cz) > 60) return { kind: 0, d: -32 };
      const d = Math.max(-32, sdf(x, z));
      const across = (x - cx) * nx + (z - cz) * nz;
      // The centre line crosses the pixel: within half the pixel's extent across the line.
      const crosses = Math.abs(across) <= 0.5 * S * (Math.abs(nx) + Math.abs(nz));
      if (crosses || rectDepth(rail, x, z) > 0) return { kind: railCode, d };
      if (rectDepth(street, x, z) > 0) return { kind: streetCode, d };
      // Outside both: the nearest drawn edge (each drawn beyond its edge by its threshold), within its reach.
      const dr = -rectDepth(rail, x, z) - 1;
      const ds = -rectDepth(street, x, z) - 1.25;
      if (dr <= ds && -rectDepth(rail, x, z) <= reach(2)) return { kind: railCode, d };
      if (-rectDepth(street, x, z) <= reach(1.75)) return { kind: streetCode, d };
      return { kind: -rectDepth(rail, x, z) <= reach(2) ? railCode : 0, d };
    },
  };
  const view = { x0: cx - 24, z0: cz - 24, px: 0.05 };
  const img = await probePaint(page, mask, { x0: view.x0, z0: view.z0, x1: cx + 24, z1: cz + 24, w: 960, h: 960 });
  const luma = (i: number) => 0.2126 * img.rgb[i * 3] + 0.7152 * img.rgb[i * 3 + 1] + 0.0722 * img.rgb[i * 3 + 2];
  const at = (a: number, b: number) => sample(img, luma, (cx + a * ux + b * nx - view.x0) / view.px - 0.5,
    (cz + a * uz + b * nz - view.z0) / view.px - 0.5);
  // An edge of the railway: where the luminance crosses halfway from the railway's to the street's (the snow is lighter).
  const lum = (hex: string) => { const c = new Color(hex); return 0.2126 * c.r + 0.7152 * c.g + 0.0722 * c.b; };
  const level = 0.5 * (lum(PAINT_COLOURS.railway) + lum(PAINT_COLOURS.street));
  const jumps: string[] = [];
  let prev: number[] | null = null;
  for (let a = -15; a <= 15.001; a += 0.1) {
    const [x, z] = [cx + a * ux, cz + a * uz];
    const mid = at(a, 0);
    const edges = [1, -1].map((side) => crossing(img, view, luma, x, z, side * nx, side * nz, level, 0, 6));
    const now = [...edges, mid, at(a, 1), at(a, -1)];
    if (prev) {
      const names = ['edge beside the street', 'edge on the far side', 'middle', '1 m towards the street', '1 m away from it'];
      now.forEach((v, i) => {
        const limit = i < 2 ? 0.1 : 0.02;
        if (!(Math.abs(v - prev![i]) <= limit)) jumps.push(`${names[i]} at ${a.toFixed(1)} m: ${prev![i].toFixed(3)} to ${v.toFixed(3)}`);
      });
    }
    prev = now;
  }
  expect(jumps).toEqual([]);
});
