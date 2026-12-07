import { PAINT_FRAGMENT } from '../../src/terrain/paint';
import { probeFragment, type ProbeImage } from './paintProbe';

/**
 * The infrastructure kinds' drawn areas in a probe image (paintProbe.ts), and the pieces of each that lie apart from
 * the rest of it.
 */

/** Where paintLevel sets a level's colour from its two kinds and their blend: the kind it shows is the one weighed more. */
const SHOWN_AT = '    L.infraBase = mix(PAINT_INFRA[ks], PAINT_INFRA[kt], blend);';

/**
 * The paint stage, drawing for each fragment the infrastructure kind it shows (red: (kind + 1) / 16) and the
 * infrastructure's cover (alpha): the kind of the colour it draws, read from the shader's own choice, not guessed from
 * the colour (two kinds' blend may lie nearest a third's). source: the paint stage (this build's; another's to compare).
 */
export function shownKindFragment(source = PAINT_FRAGMENT): string {
  if (!source.includes(SHOWN_AT)) throw new Error('paintLevel no longer sets infraBase as the test reads it');
  const paint = source
    .replace('float paintInfraCover = 0.0;', 'float paintInfraCover = 0.0;\nint paintShownKind = -1;')
    .replace(SHOWN_AT, `${SHOWN_AT}\n    paintShownKind = blend >= 0.5 ? kt : ks;`);
  return probeFragment(paint,
    'terrainPaint(vec3(1.0), vec3(0.0, 1.0, 0.0), 0.0); outColour = vec4(float(paintShownKind + 1) / 16.0, 0.0, 0.0, paintInfraCover);');
}

/** Each image pixel's kind code where the infrastructure covers it more than half (from shownKindFragment), else -1. */
export function shownKinds(img: ProbeImage): Int8Array {
  const out = new Int8Array(img.w * img.h).fill(-1);
  for (let i = 0; i < img.w * img.h; i++) if (img.cover[i] > 0.5) out[i] = Math.round(img.rgb[i * 3] * 16) - 1;
  return out;
}

/** A disc's opening (erosion, then dilation, radius r image pixels) of a mask: what is thinner than 2r goes. */
function opening(mask: Uint8Array, w: number, h: number, r: number): Uint8Array {
  const disc: [number, number][] = [];
  for (let j = -r; j <= r; j++) for (let i = -r; i <= r; i++) if (i * i + j * j <= r * r) disc.push([i, j]);
  const eroded = new Uint8Array(w * h);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      if (!mask[y * w + x]) continue;
      let all = 1;
      for (const [i, j] of disc) {
        const xx = x + i, yy = y + j;
        // Beyond the image counts as inside: a piece cut by the image's edge is not thinned there.
        if (xx >= 0 && yy >= 0 && xx < w && yy < h && !mask[yy * w + xx]) { all = 0; break; }
      }
      eroded[y * w + x] = all;
    }
  }
  const out = new Uint8Array(w * h);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      if (!eroded[y * w + x]) continue;
      for (const [i, j] of disc) {
        const xx = x + i, yy = y + j;
        if (xx >= 0 && yy >= 0 && xx < w && yy < h) out[yy * w + xx] = mask[yy * w + xx];
      }
    }
  }
  return out;
}

export interface Piece { kind: number; area: number; x: number; y: number; enclosed: number }

/**
 * The pieces of each kind's area (8-connected) that touch no edge of the image and are smaller than maxArea m²: apart
 * from the rest of that kind's area as far as the image shows it. px: the metres an image pixel spans. With neck (m),
 * each kind's area is first opened by a disc of that radius, so a piece hanging on by a neck narrower than twice that
 * counts as apart too. enclosed: the share of the ring a pixel wide around a piece that other infrastructure covers
 * (not snow): 1 for a piece lying inside other kinds.
 */
export function detachedPieces(kinds: Int8Array, w: number, h: number, px: number, maxArea: number, neck = 0): Piece[] {
  const out: Piece[] = [];
  const codes = new Set<number>();
  for (const k of kinds) if (k >= 0) codes.add(k);
  for (const k of codes) {
    let mask: Uint8Array = new Uint8Array(w * h);
    for (let i = 0; i < w * h; i++) if (kinds[i] === k) mask[i] = 1;
    if (neck > 0) mask = opening(mask, w, h, Math.max(1, Math.round(neck / px)));
    const seen = new Uint8Array(w * h);
    const stack: number[] = [];
    for (let s = 0; s < w * h; s++) {
      if (!mask[s] || seen[s]) continue;
      let n = 0, sx = 0, sy = 0, edge = false;
      const members: number[] = [];
      seen[s] = 1;
      stack.push(s);
      while (stack.length) {
        const p = stack.pop()!;
        const x = p % w, y = (p - x) / w;
        n++; sx += x; sy += y;
        members.push(p);
        if (x === 0 || y === 0 || x === w - 1 || y === h - 1) edge = true;
        for (let j = -1; j <= 1; j++) {
          for (let i = -1; i <= 1; i++) {
            const xx = x + i, yy = y + j;
            if (xx < 0 || yy < 0 || xx >= w || yy >= h) continue;
            const q = yy * w + xx;
            if (mask[q] && !seen[q]) { seen[q] = 1; stack.push(q); }
          }
        }
      }
      const area = n * px * px;
      if (edge || area >= maxArea) continue;
      // The ring around it: the pixels beside a member that are not members.
      const ring = new Set<number>();
      for (const p of members) {
        const x = p % w, y = (p - x) / w;
        for (let j = -1; j <= 1; j++) for (let i = -1; i <= 1; i++) if (!mask[(y + j) * w + x + i]) ring.add((y + j) * w + x + i);
      }
      let inside = 0;
      for (const q of ring) if (kinds[q] >= 0) inside++;
      out.push({ kind: k, area: Math.round(area * 100) / 100, x: Math.round(sx / n), y: Math.round(sy / n),
        enclosed: Math.round((100 * inside) / Math.max(ring.size, 1)) / 100 });
    }
  }
  return out;
}

export interface EdgeStray { spread: number; x: number; y: number; points: number }

/**
 * How far a kind's edge beside other infrastructure strays from a straight line (kinds as from shownKinds; px: the
 * metres an image pixel spans): the edge is the kind's pixels that touch another kind's side by side (its edges on
 * snow are not counted), in pieces 8-connected. Around each of its pixels (every few) a line is fitted (principal axis)
 * to the edge's pixels of that piece within radiusM, and their spread across it (largest less smallest offset, m) is
 * that stretch's: a tab, a tick, a jog or a saw in the edge spreads it; a straight edge spreads it by the image's own
 * pixel steps, about px, and an edge curving at 50 m by 0.1 m over 6 m more. Stretches within radiusM of the image's
 * edge are not counted. Returns each piece's worst stretch (image pixel x, y of its middle), worst first.
 */
export function edgeStrays(kinds: Int8Array, w: number, h: number, px: number, kind: number, radiusM = 3): EdgeStray[] {
  const edge = new Uint8Array(w * h);
  for (let y = 1; y < h - 1; y++) {
    for (let x = 1; x < w - 1; x++) {
      const i = y * w + x;
      if (kinds[i] !== kind) continue;
      for (const j of [i - 1, i + 1, i - w, i + w]) if (kinds[j] >= 0 && kinds[j] !== kind) edge[i] = 1;
    }
  }
  const r = radiusM / px;
  const seen = new Uint8Array(w * h);
  const out: EdgeStray[] = [];
  for (let s = 0; s < w * h; s++) {
    if (!edge[s] || seen[s]) continue;
    const pts: [number, number][] = [];
    const stack = [s];
    seen[s] = 1;
    while (stack.length) {
      const p = stack.pop()!;
      const x = p % w, y = (p - x) / w;
      pts.push([x, y]);
      for (let j = -1; j <= 1; j++) {
        for (let i = -1; i <= 1; i++) {
          const q = (y + j) * w + x + i;
          if (x + i >= 0 && x + i < w && y + j >= 0 && y + j < h && edge[q] && !seen[q]) { seen[q] = 1; stack.push(q); }
        }
      }
    }
    // Buckets of the radius' size, for the points near each.
    const grid = new Map<number, [number, number][]>();
    const key = (bx: number, by: number) => by * 100000 + bx;
    for (const p of pts) {
      const k = key(Math.floor(p[0] / r), Math.floor(p[1] / r));
      if (!grid.has(k)) grid.set(k, []);
      grid.get(k)!.push(p);
    }
    let worst: EdgeStray | null = null;
    for (let n = 0; n < pts.length; n += 3) {
      const [cx, cy] = pts[n];
      if (cx < r || cy < r || cx > w - 1 - r || cy > h - 1 - r) continue;
      const near: [number, number][] = [];
      const [bx, by] = [Math.floor(cx / r), Math.floor(cy / r)];
      for (let j = -1; j <= 1; j++) {
        for (let i = -1; i <= 1; i++) {
          for (const p of grid.get(key(bx + i, by + j)) ?? []) if ((p[0] - cx) ** 2 + (p[1] - cy) ** 2 <= r * r) near.push(p);
        }
      }
      if (near.length < 5) continue;
      let [mx, my] = [0, 0];
      for (const p of near) { mx += p[0]; my += p[1]; }
      [mx, my] = [mx / near.length, my / near.length];
      let [qxx, qxy, qyy] = [0, 0, 0];
      for (const p of near) { qxx += (p[0] - mx) ** 2; qxy += (p[0] - mx) * (p[1] - my); qyy += (p[1] - my) ** 2; }
      const a = 0.5 * Math.atan2(2 * qxy, qxx - qyy);
      const [nx, ny] = [-Math.sin(a), Math.cos(a)];
      let [lo, hi] = [Infinity, -Infinity];
      for (const p of near) { const o = (p[0] - mx) * nx + (p[1] - my) * ny; lo = Math.min(lo, o); hi = Math.max(hi, o); }
      const spread = (hi - lo) * px;
      if (!worst || spread > worst.spread) worst = { spread: Math.round(spread * 100) / 100, x: cx, y: cy, points: pts.length };
    }
    if (worst) out.push(worst);
  }
  return out.sort((a, b) => b.spread - a.spread);
}
