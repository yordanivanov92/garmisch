/**
 * A low-triangle version of a bare tree's mesh, for the middle distances (between its full mesh and its impostor
 * card): quadric-error edge collapse (Garland and Heckbert), each edge collapsing onto one of its own vertices, so
 * every vertex kept is an original one with its own normal, uv, shade and occlusion. The thinnest twigs cost the
 * least error and go first, shrinking into the branch they grow from, so the tree loses its finest twigs from the tips
 * inwards and keeps its trunk and limbs with their silhouette: tips taper, nothing is cut off square. Collapses that
 * would turn a triangle over are refused. Deterministic.
 */

/** Positions (x, y, z per vertex) and triangles (vertex indices); returns the triangles kept, in the same vertices. */
export function pruneMesh(pos: Float32Array, idx: readonly number[], targetTriangles: number, maxTurnDeg = 78): number[] {
  const minCos = Math.cos((maxTurnDeg * Math.PI) / 180);
  const nv = pos.length / 3;
  // Weld vertices that share a position (uv seams), so the surface is one connected sheet.
  const keyOf = (i: number) => `${pos[i * 3]},${pos[i * 3 + 1]},${pos[i * 3 + 2]}`;
  const weldOf = new Map<string, number>();
  const wid = new Int32Array(nv);
  const rep: number[] = [];
  for (let i = 0; i < nv; i++) {
    const k = keyOf(i);
    let w = weldOf.get(k);
    if (w === undefined) { w = rep.length; weldOf.set(k, w); rep.push(i); }
    wid[i] = w;
  }
  const W = rep.length;
  const P = (w: number) => [pos[rep[w] * 3], pos[rep[w] * 3 + 1], pos[rep[w] * 3 + 2]];
  // Faces: welded corners, and the original vertex at each corner.
  const faces: { w: number[]; o: number[]; alive: boolean }[] = [];
  for (let t = 0; t < idx.length; t += 3) {
    const w = [wid[idx[t]], wid[idx[t + 1]], wid[idx[t + 2]]];
    if (w[0] === w[1] || w[1] === w[2] || w[0] === w[2]) continue;
    faces.push({ w, o: [idx[t], idx[t + 1], idx[t + 2]], alive: true });
  }
  const around: Set<number>[] = Array.from({ length: W }, () => new Set());
  faces.forEach((f, i) => f.w.forEach((w) => around[w].add(i)));
  const normalOf = (a: number[], b: number[], c: number[]) => {
    const e1 = [b[0] - a[0], b[1] - a[1], b[2] - a[2]];
    const e2 = [c[0] - a[0], c[1] - a[1], c[2] - a[2]];
    return [e1[1] * e2[2] - e1[2] * e2[1], e1[2] * e2[0] - e1[0] * e2[2], e1[0] * e2[1] - e1[1] * e2[0]];
  };
  // Quadrics (10 coefficients of a symmetric 4 x 4): area-weighted face planes, plus planes along open edges.
  const Q = Array.from({ length: W }, () => new Float64Array(10));
  const addPlane = (q: Float64Array, n: number[], d: number, wgt: number) => {
    const [a, b, c] = n;
    const v = [a * a, a * b, a * c, a * d, b * b, b * c, b * d, c * c, c * d, d * d];
    for (let k = 0; k < 10; k++) q[k] += v[k] * wgt;
  };
  const edgeFaces = new Map<string, number[]>();
  const ek = (a: number, b: number) => (a < b ? `${a}:${b}` : `${b}:${a}`);
  faces.forEach((f, i) => {
    const [a, b, c] = f.w.map(P);
    const n = normalOf(a, b, c);
    const len = Math.hypot(n[0], n[1], n[2]);
    if (len === 0) return;
    const u = n.map((x) => x / len);
    const d = -(u[0] * a[0] + u[1] * a[1] + u[2] * a[2]);
    for (const w of f.w) addPlane(Q[w], u, d, len / 2);
    for (let k = 0; k < 3; k++) {
      const key = ek(f.w[k], f.w[(k + 1) % 3]);
      const l = edgeFaces.get(key);
      if (l) l.push(i); else edgeFaces.set(key, [i]);
    }
  });
  for (const [key, fs] of edgeFaces) {
    if (fs.length !== 1) continue;
    const [a, b] = key.split(':').map(Number);
    const f = faces[fs[0]];
    const [pa, pb, pc] = f.w.map(P);
    const n = normalOf(pa, pb, pc);
    const e = [P(b)[0] - P(a)[0], P(b)[1] - P(a)[1], P(b)[2] - P(a)[2]];
    // The plane through the edge, at right angles to the face.
    let m = [e[1] * n[2] - e[2] * n[1], e[2] * n[0] - e[0] * n[2], e[0] * n[1] - e[1] * n[0]];
    const ml = Math.hypot(m[0], m[1], m[2]);
    if (ml === 0) continue;
    m = m.map((x) => x / ml);
    const pa2 = P(a);
    const d = -(m[0] * pa2[0] + m[1] * pa2[1] + m[2] * pa2[2]);
    const wgt = (e[0] * e[0] + e[1] * e[1] + e[2] * e[2]) * 4;
    addPlane(Q[a], m, d, wgt);
    addPlane(Q[b], m, d, wgt);
  }
  const errorAt = (q: Float64Array, p: number[]) => {
    const [x, y, z] = p;
    return q[0] * x * x + 2 * q[1] * x * y + 2 * q[2] * x * z + 2 * q[3] * x + q[4] * y * y + 2 * q[5] * y * z + 2 * q[6] * y
      + q[7] * z * z + 2 * q[8] * z + q[9];
  };
  const alive = new Uint8Array(W).fill(1);
  const version = new Int32Array(W);
  // A binary heap of candidate collapses u -> v.
  type Cand = { cost: number; u: number; v: number; vu: number; vv: number };
  const heap: Cand[] = [];
  const less = (a: Cand, b: Cand) => a.cost < b.cost || (a.cost === b.cost && (a.u < b.u || (a.u === b.u && a.v < b.v)));
  const push = (c: Cand) => {
    heap.push(c);
    let i = heap.length - 1;
    while (i > 0) { const p = (i - 1) >> 1; if (!less(heap[i], heap[p])) break; [heap[i], heap[p]] = [heap[p], heap[i]]; i = p; }
  };
  const pop = (): Cand => {
    const top = heap[0];
    const last = heap.pop()!;
    if (heap.length > 0) {
      heap[0] = last;
      let i = 0;
      for (;;) {
        const l = 2 * i + 1; const r = l + 1; let m = i;
        if (l < heap.length && less(heap[l], heap[m])) m = l;
        if (r < heap.length && less(heap[r], heap[m])) m = r;
        if (m === i) break;
        [heap[i], heap[m]] = [heap[m], heap[i]]; i = m;
      }
    }
    return top;
  };
  const neighbours = (w: number) => {
    const s = new Set<number>();
    for (const f of around[w]) for (const x of faces[f].w) if (x !== w) s.add(x);
    return s;
  };
  const sumQ = (a: number, b: number) => { const q = new Float64Array(10); for (let k = 0; k < 10; k++) q[k] = Q[a][k] + Q[b][k]; return q; };
  const offer = (u: number, v: number) => {
    const q = sumQ(u, v);
    push({ cost: errorAt(q, P(v)), u, v, vu: version[u], vv: version[v] });
  };
  for (let w = 0; w < W; w++) for (const x of neighbours(w)) offer(w, x);
  let live = faces.length;
  while (live > targetTriangles && heap.length > 0) {
    const c = pop();
    const { u, v } = c;
    if (!alive[u] || !alive[v] || c.vu !== version[u] || c.vv !== version[v]) continue;
    // Refuse a collapse that turns any remaining triangle round u over.
    const pv = P(v);
    let flips = false;
    for (const fi of around[u]) {
      const f = faces[fi];
      if (f.w.includes(v)) continue;
      const before = normalOf(...(f.w.map(P) as [number[], number[], number[]]));
      const after = normalOf(...(f.w.map((x) => (x === u ? pv : P(x))) as [number[], number[], number[]]));
      const dot = before[0] * after[0] + before[1] * after[1] + before[2] * after[2];
      const la = Math.hypot(after[0], after[1], after[2]);
      if (la === 0 || dot <= minCos * Math.hypot(before[0], before[1], before[2]) * la) { flips = true; break; }
    }
    if (flips) continue;
    // Collapse: faces with both die, the others take v (and one of v's original vertices) for u.
    const vOrig = rep[v];
    for (const fi of [...around[u]]) {
      const f = faces[fi];
      if (f.w.includes(v)) {
        f.alive = false; live--;
        for (const x of f.w) if (x !== u) around[x].delete(fi);
      } else {
        const k = f.w.indexOf(u);
        f.w[k] = v;
        f.o[k] = vOrig;
        around[v].add(fi);
      }
    }
    around[u].clear();
    alive[u] = 0;
    for (let k = 0; k < 10; k++) Q[v][k] += Q[u][k];
    version[v]++;
    for (const x of neighbours(v)) { version[x]++; }
    for (const x of neighbours(v)) { offer(v, x); offer(x, v); for (const y of neighbours(x)) if (y !== v) { offer(x, y); offer(y, x); } }
  }
  const out: number[] = [];
  for (const f of faces) if (f.alive) out.push(...f.o);
  return out;
}

/** Vertex data the cut works on: positions and normals (3 per vertex), uvs (2), and per-vertex scalars (1 each). */
export interface PruneVertices { pos: Float32Array; nor: Float32Array; uv: Float32Array; scalars: Float32Array[] }

/**
 * Each vertex's branch thickness: the distance a ray from it, into the surface (against its normal), travels before
 * it leaves the branch on the far side; the median over its triangles' centroids' rays, which are more robust.
 */
export function thickness(pos: Float32Array, nor: Float32Array, idx: readonly number[]): Float32Array {
  const T = idx.length / 3;
  const v0 = new Float64Array(T * 3); const e1 = new Float64Array(T * 3); const e2 = new Float64Array(T * 3);
  for (let t = 0; t < T; t++) {
    for (let k = 0; k < 3; k++) {
      v0[t * 3 + k] = pos[idx[t * 3] * 3 + k];
      e1[t * 3 + k] = pos[idx[t * 3 + 1] * 3 + k] - v0[t * 3 + k];
      e2[t * 3 + k] = pos[idx[t * 3 + 2] * 3 + k] - v0[t * 3 + k];
    }
  }
  const ray = (o: number[], d: number[], skip: number) => {
    let best = Infinity;
    for (let s = 0; s < T; s++) {
      if (s === skip) continue;
      const a = [e1[s * 3], e1[s * 3 + 1], e1[s * 3 + 2]]; const b = [e2[s * 3], e2[s * 3 + 1], e2[s * 3 + 2]];
      const h = [d[1] * b[2] - d[2] * b[1], d[2] * b[0] - d[0] * b[2], d[0] * b[1] - d[1] * b[0]];
      const det = a[0] * h[0] + a[1] * h[1] + a[2] * h[2];
      if (Math.abs(det) < 1e-14) continue;
      const f = 1 / det;
      const sv = [o[0] - v0[s * 3], o[1] - v0[s * 3 + 1], o[2] - v0[s * 3 + 2]];
      const u = f * (sv[0] * h[0] + sv[1] * h[1] + sv[2] * h[2]);
      if (u < 0 || u > 1) continue;
      const qv = [sv[1] * a[2] - sv[2] * a[1], sv[2] * a[0] - sv[0] * a[2], sv[0] * a[1] - sv[1] * a[0]];
      const v = f * (d[0] * qv[0] + d[1] * qv[1] + d[2] * qv[2]);
      if (v < 0 || u + v > 1) continue;
      const dist = f * (b[0] * qv[0] + b[1] * qv[1] + b[2] * qv[2]);
      if (dist > 1e-6 && dist < best) best = dist;
    }
    return best;
  };
  const perTri = new Float64Array(T);
  for (let t = 0; t < T; t++) {
    const o = [0, 1, 2].map((k) => v0[t * 3 + k] + (e1[t * 3 + k] + e2[t * 3 + k]) / 3);
    const n = [0, 1, 2].map((k) => -(nor[idx[t * 3] * 3 + k] + nor[idx[t * 3 + 1] * 3 + k] + nor[idx[t * 3 + 2] * 3 + k]));
    const l = Math.hypot(n[0], n[1], n[2]) || 1;
    perTri[t] = ray(o, n.map((x) => x / l), t);
  }
  const lists: number[][] = Array.from({ length: pos.length / 3 }, () => []);
  for (let t = 0; t < T; t++) for (let k = 0; k < 3; k++) if (Number.isFinite(perTri[t])) lists[idx[t * 3 + k]].push(perTri[t]);
  return Float32Array.from(lists, (l) => {
    if (l.length === 0) return 0;
    const s = [...l].sort((a, b) => a - b);
    return s[s.length >> 1];
  });
}

/**
 * Drops every part of the surface thinner than minThickness (the finest twigs), and closes each cut with a short cone
 * along the branch, so a cut limb ends in a tapered tip as the model's own tips do. Returns the new vertex data (the
 * old vertices, then one apex per cut) and triangles.
 */
export function cutThin(v: PruneVertices, idx: readonly number[], thick: Float32Array, minThickness: number): { v: PruneVertices; idx: number[] } {
  const nv = v.pos.length / 3;
  const key = (i: number) => `${v.pos[i * 3]},${v.pos[i * 3 + 1]},${v.pos[i * 3 + 2]}`;
  const keep = new Uint8Array(idx.length / 3);
  for (let t = 0; t < idx.length; t += 3) keep[t / 3] = Math.max(thick[idx[t]], thick[idx[t + 1]], thick[idx[t + 2]]) >= minThickness ? 1 : 0;
  // A piece the cut leaves on its own, smaller than it was (a thick-looking scrap of a twig), goes too.
  const pieces = (sel: (t: number) => boolean) => {
    const parent = new Map<string, string>();
    const find = (x: string): string => { let r = x; while (parent.get(r) !== r) r = parent.get(r)!; parent.set(x, r); return r; };
    const of = new Int32Array(idx.length / 3).fill(-1);
    for (let t = 0; t < idx.length / 3; t++) {
      if (!sel(t)) continue;
      const ks = [0, 1, 2].map((k) => key(idx[t * 3 + k]));
      for (const k of ks) if (!parent.has(k)) parent.set(k, k);
      parent.set(find(ks[1]), find(ks[0]));
      parent.set(find(ks[2]), find(ks[0]));
    }
    const ids = new Map<string, number>();
    const size: number[] = [];
    for (let t = 0; t < idx.length / 3; t++) {
      if (!sel(t)) continue;
      const r = find(key(idx[t * 3]));
      if (!ids.has(r)) { ids.set(r, size.length); size.push(0); }
      of[t] = ids.get(r)!;
      size[of[t]]++;
    }
    return { of, size };
  };
  const before = pieces(() => true);
  const after = pieces((t) => keep[t] === 1);
  for (let t = 0; t < keep.length; t++) {
    if (keep[t] && after.size[after.of[t]] < before.size[before.of[t]] && after.size[after.of[t]] < 40) keep[t] = 0;
  }
  const kept: number[] = [];
  const dropped: number[] = [];
  for (let t = 0; t < idx.length; t += 3) (keep[t / 3] ? kept : dropped).push(idx[t], idx[t + 1], idx[t + 2]);
  // Edges by position (seams welded); cut edges: once in the kept triangles, and also in a dropped one.
  const ek = (a: number, b: number) => { const ka = key(a); const kb = key(b); return ka < kb ? `${ka}|${kb}` : `${kb}|${ka}`; };
  const count = new Map<string, number>();
  for (let t = 0; t < kept.length; t += 3) for (let k = 0; k < 3; k++) { const e = ek(kept[t + k], kept[t + (k + 1) % 3]); count.set(e, (count.get(e) ?? 0) + 1); }
  const droppedEdge = new Map<string, number[]>();
  for (let t = 0; t < dropped.length; t += 3) for (let k = 0; k < 3; k++) {
    const e = ek(dropped[t + k], dropped[t + (k + 1) % 3]);
    const l = droppedEdge.get(e); const c = [0, 1, 2].map((j) => (v.pos[dropped[t] * 3 + j] + v.pos[dropped[t + 1] * 3 + j] + v.pos[dropped[t + 2] * 3 + j]) / 3);
    if (l) l.push(...c); else droppedEdge.set(e, c);
  }
  // Directed cut edges (as the kept triangle has them), chained into loops.
  const next = new Map<number, { to: number; away: number[] }>();
  for (let t = 0; t < kept.length; t += 3) for (let k = 0; k < 3; k++) {
    const a = kept[t + k]; const b = kept[t + (k + 1) % 3];
    const e = ek(a, b);
    if (count.get(e) === 1 && droppedEdge.has(e)) next.set(b, { to: a, away: droppedEdge.get(e)! });
  }
  const pos = Array.from(v.pos); const nor = Array.from(v.nor); const uv = Array.from(v.uv);
  const scalars = v.scalars.map((s) => Array.from(s));
  const out = [...kept];
  const seen = new Set<number>();
  for (const start of next.keys()) {
    if (seen.has(start)) continue;
    const loop: number[] = [];
    const away: number[][] = [];
    let cur = start;
    while (!seen.has(cur) && next.has(cur)) { seen.add(cur); loop.push(cur); const n = next.get(cur)!; away.push(n.away); cur = n.to; }
    if (loop.length < 3 || cur !== start) continue;
    const c = [0, 1, 2].map((k) => loop.reduce((s, i) => s + v.pos[i * 3 + k], 0) / loop.length);
    const r = loop.reduce((s, i) => s + Math.hypot(v.pos[i * 3] - c[0], v.pos[i * 3 + 1] - c[1], v.pos[i * 3 + 2] - c[2]), 0) / loop.length;
    // Out along the branch: towards the dropped part.
    const a = [0, 1, 2].map((k) => away.reduce((s, p) => s + p[k], 0) / away.length - c[k]);
    const al = Math.hypot(a[0], a[1], a[2]) || 1;
    const apex = nv + (pos.length / 3 - nv);
    for (let k = 0; k < 3; k++) { pos.push(c[k] + (a[k] / al) * r * 3); nor.push(a[k] / al); }
    uv.push(v.uv[loop[0] * 2], v.uv[loop[0] * 2 + 1]);
    scalars.forEach((s, j) => s.push(loop.reduce((t, i) => t + v.scalars[j][i], 0) / loop.length));
    // The loop runs the kept triangles' way round reversed, so (i, next, apex) faces out.
    for (let i = 0; i < loop.length; i++) out.push(loop[i], loop[(i + 1) % loop.length], apex);
  }
  return { v: { pos: Float32Array.from(pos), nor: Float32Array.from(nor), uv: Float32Array.from(uv), scalars: scalars.map((s) => Float32Array.from(s)) }, idx: out };
}
