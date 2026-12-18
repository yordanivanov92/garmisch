/**
 * Imports the tree models (tools/models/sources/trees/, see treeSources.ts) into the app's compact mesh data,
 * src/forest/trees/assets/treeMeshes.zl (layout in src/forest/trees/meshData.ts). The app ships no glTF parser.
 *
 *   npm run models:trees
 *
 * For each model: bark and needle cards in one vertex list (bark first); degenerate triangles dropped; each triangle
 * wound so its front face is the side its vertex normals face (the models are drawn double-sided with the normal
 * turned to the viewer, so a triangle wound against its normals would light inside out); the trunk's base ring
 * centred on the y axis, the model's ground plane kept at y = 0, scaled to 1 high. Each vertex gets an occlusion term,
 * the share of the sky it sees past the tree itself (needle cards alpha-tested), from depth maps rendered in software
 * from SKY_DIRECTIONS directions: the inside of the crown and the lower boughs darken, which gives the crown its form
 * without the tree shadowing itself (see treeMaterials.ts). Also written: the needle cards' coverage mask, and each
 * bark texture as brightness. Deterministic: the same sources give the same bytes (tests/unit/treeMeshes.test.ts).
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { deflateSync } from 'node:zlib';
import { PNG } from 'pngjs';
import {
  KINDS, NAME_BYTES, NORMAL_SCALE, POSITION_SCALE, TREE_MESH_MAGIC, TREE_MESH_VERSION, UV_SCALE,
} from '../../src/forest/trees/meshData';
import { cutThin, pruneMesh, thickness } from './pruneTree';
import { TREE_SOURCES } from './treeSources';

export const SOURCES_DIR = join(import.meta.dirname, 'sources/trees');
export const OUTPUT = join(import.meta.dirname, '../../src/forest/trees/assets/treeMeshes.zl');

/** Needle mask and bark textures as the app gets them, in texels per side. */
const NEEDLE_MASK_SIZE = 512;
const BARK_SIZE = 256;
/** Needle cards are opaque where their texture's alpha reaches this (the app tests the same, see treeMaterials.ts). */
export const NEEDLE_ALPHA_CUT = 0.5;
/** Occlusion: sky directions sampled, from this many degrees below the horizon up, and the depth maps' resolution. */
const SKY_DIRECTIONS = 96;
const SKY_LOWEST_DEG = -10;
const OCCLUSION_RES = 384;
/** The middle level keeps branches at least this thick (tree heights; see pruned). */
const PRUNE_MIN_THICKNESS = 0.009;
/** A vertex sees a direction if nothing lies further than this (in tree heights) in front of it there. */
const OCCLUSION_BIAS = 0.006;

interface Part { pos: Float32Array; nor: Float32Array; uv: Float32Array; col: Float32Array; idx: Uint32Array }

function readGltf(file: string): { bark: Part; leaves: Part | null } {
  const j = JSON.parse(readFileSync(join(SOURCES_DIR, `${file}.gltf`), 'utf8'));
  const bin = readFileSync(join(SOURCES_DIR, j.buffers[0].uri));
  const acc = (i: number): Float32Array | Uint32Array => {
    const a = j.accessors[i];
    const bv = j.bufferViews[a.bufferView];
    const n = ({ SCALAR: 1, VEC2: 2, VEC3: 3, VEC4: 4 } as Record<string, number>)[a.type];
    const off = bin.byteOffset + bv.byteOffset + (a.byteOffset ?? 0);
    if (a.componentType === 5126) return new Float32Array(bin.buffer.slice(off, off + a.count * n * 4));
    if (a.componentType === 5123) return Uint32Array.from(new Uint16Array(bin.buffer.slice(off, off + a.count * n * 2)));
    if (a.componentType === 5125) return new Uint32Array(bin.buffer.slice(off, off + a.count * n * 4));
    throw new Error(`${file}: accessor ${i} has component type ${a.componentType}`);
  };
  if (j.nodes.length !== 1 || j.nodes[0].matrix || j.nodes[0].rotation || j.nodes[0].scale || j.nodes[0].translation) {
    throw new Error(`${file}: expected one untransformed node`);
  }
  let bark: Part | null = null;
  let leaves: Part | null = null;
  for (const p of j.meshes[0].primitives) {
    const col4 = acc(p.attributes.COLOR_0) as Float32Array;
    const part: Part = {
      pos: acc(p.attributes.POSITION) as Float32Array, nor: acc(p.attributes.NORMAL) as Float32Array,
      uv: acc(p.attributes.TEXCOORD_0) as Float32Array, col: Float32Array.from({ length: col4.length / 4 }, (_, i) => col4[i * 4]),
      idx: acc(p.indices) as Uint32Array,
    };
    if (/^Leaves/.test(j.materials[p.material].name)) leaves = part; else if (/^Bark/.test(j.materials[p.material].name)) bark = part;
    else throw new Error(`${file}: unknown material ${j.materials[p.material].name}`);
  }
  if (!bark) throw new Error(`${file}: no bark`);
  return { bark, leaves };
}

/** A PNG's channel c as values in [0, 1], and its size. */
function readChannel(file: string, c: number): { size: number; v: Float32Array } {
  const png = PNG.sync.read(readFileSync(join(SOURCES_DIR, file)));
  if (png.width !== png.height) throw new Error(`${file} is not square`);
  const v = new Float32Array(png.width * png.width);
  for (let i = 0; i < v.length; i++) v[i] = png.data[i * 4 + c] / 255;
  return { size: png.width, v };
}

/** Box-filters a square map down to size. */
function shrink(src: { size: number; v: Float32Array }, size: number): Float32Array {
  const k = src.size / size;
  const out = new Float32Array(size * size);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      let s = 0;
      for (let j = 0; j < k; j++) for (let i = 0; i < k; i++) s += src.v[(y * k + j) * src.size + x * k + i];
      out[y * size + x] = s / (k * k);
    }
  }
  return out;
}

const srgbToLinear = (c: number) => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);

/** A bark texture as linear brightness, its mean at 0.5. */
function barkBrightness(file: string): Uint8Array {
  const png = PNG.sync.read(readFileSync(join(SOURCES_DIR, file)));
  const lum = new Float32Array(png.width * png.width);
  for (let i = 0; i < lum.length; i++) {
    lum[i] = 0.2126 * srgbToLinear(png.data[i * 4] / 255) + 0.7152 * srgbToLinear(png.data[i * 4 + 1] / 255)
      + 0.0722 * srgbToLinear(png.data[i * 4 + 2] / 255);
  }
  const small = shrink({ size: png.width, v: lum }, BARK_SIZE);
  const mean = small.reduce((s, v) => s + v, 0) / small.length;
  return Uint8Array.from(small, (v) => Math.min(255, Math.round((v / mean) * 0.5 * 255)));
}

interface Model {
  pos: Float32Array; nor: Float32Array; uv: Float32Array; col: Float32Array; leaf: Uint8Array;
  idx: number[]; barkIndexCount: number; barkVertices: number; sourceHeight: number;
}

/** Joins bark and needles, drops degenerate triangles, winds each triangle to face its normals, and normalises. */
export function assemble(file: string): Model {
  const { bark, leaves } = readGltf(file);
  const parts = leaves ? [bark, leaves] : [bark];
  const nv = parts.reduce((s, p) => s + p.pos.length / 3, 0);
  const pos = new Float32Array(nv * 3);
  const nor = new Float32Array(nv * 3);
  const uv = new Float32Array(nv * 2);
  const col = new Float32Array(nv);
  const leaf = new Uint8Array(nv);
  const idx: number[] = [];
  let base = 0;
  let barkIndexCount = 0;
  parts.forEach((p, k) => {
    const n = p.pos.length / 3;
    pos.set(p.pos, base * 3); nor.set(p.nor, base * 3); uv.set(p.uv, base * 2); col.set(p.col, base);
    if (k === 1) leaf.fill(1, base, base + n);
    for (let t = 0; t < p.idx.length; t += 3) {
      let [a, b, c] = [p.idx[t] + base, p.idx[t + 1] + base, p.idx[t + 2] + base];
      const e1 = [0, 1, 2].map((i) => pos[b * 3 + i] - pos[a * 3 + i]);
      const e2 = [0, 1, 2].map((i) => pos[c * 3 + i] - pos[a * 3 + i]);
      const fn = [e1[1] * e2[2] - e1[2] * e2[1], e1[2] * e2[0] - e1[0] * e2[2], e1[0] * e2[1] - e1[1] * e2[0]];
      if (Math.hypot(fn[0], fn[1], fn[2]) < 1e-9) continue;
      const vn = [0, 1, 2].map((i) => nor[a * 3 + i] + nor[b * 3 + i] + nor[c * 3 + i]);
      if (fn[0] * vn[0] + fn[1] * vn[1] + fn[2] * vn[2] < 0) [b, c] = [c, b];
      idx.push(a, b, c);
    }
    if (k === 0) barkIndexCount = idx.length;
    base += n;
  });
  // The trunk's base ring: the lowest bark vertices.
  let minY = Infinity;
  for (let i = 0; i < bark.pos.length / 3; i++) minY = Math.min(minY, pos[i * 3 + 1]);
  let cx = 0;
  let cz = 0;
  let n = 0;
  for (let i = 0; i < bark.pos.length / 3; i++) {
    if (pos[i * 3 + 1] < minY + 0.02) { cx += pos[i * 3]; cz += pos[i * 3 + 2]; n++; }
  }
  cx /= n;
  cz /= n;
  let top = -Infinity;
  for (let i = 0; i < nv; i++) top = Math.max(top, pos[i * 3 + 1]);
  for (let i = 0; i < nv; i++) {
    pos[i * 3] = (pos[i * 3] - cx) / top;
    pos[i * 3 + 1] /= top;
    pos[i * 3 + 2] = (pos[i * 3 + 2] - cz) / top;
    // As stored, so the sphere and occlusion below are worked out on the positions the app gets.
    for (let c = 0; c < 3; c++) pos[i * 3 + c] = Math.round(pos[i * 3 + c] * POSITION_SCALE) / POSITION_SCALE;
    const l = Math.hypot(nor[i * 3], nor[i * 3 + 1], nor[i * 3 + 2]) || 1;
    for (let c = 0; c < 3; c++) nor[i * 3 + c] /= l;
  }
  return { pos, nor, uv, col, leaf, idx, barkIndexCount, barkVertices: bark.pos.length / 3, sourceHeight: top };
}

/**
 * A bare tree's middle level (pruneTree.ts): its twigs thinner than PRUNE_MIN_THICKNESS (in tree heights) cut away,
 * each cut closed with a tapered tip, then edge-collapsed to `target` triangles; its unused vertices dropped.
 */
function pruned(m: Model, occ: Float32Array, target: number): { m: Model; occ: Float32Array } {
  if (m.barkIndexCount !== m.idx.length) throw new Error('only a bare tree (bark only) can be pruned');
  const thick = thickness(m.pos, m.nor, m.idx);
  const cut = cutThin({ pos: m.pos, nor: m.nor, uv: m.uv, scalars: [m.col, occ] }, m.idx, thick, PRUNE_MIN_THICKNESS);
  const kept = pruneMesh(cut.v.pos, cut.idx, target);
  const used = [...new Set(kept)].sort((a, b) => a - b);
  const to = new Map(used.map((v, i) => [v, i]));
  const pick = (src: Float32Array, n: number) => {
    const out = new Float32Array(used.length * n);
    used.forEach((v, i) => { for (let k = 0; k < n; k++) out[i * n + k] = src[v * n + k]; });
    return out;
  };
  const pos = pick(cut.v.pos, 3);
  for (let i = 0; i < pos.length; i++) pos[i] = Math.round(pos[i] * POSITION_SCALE) / POSITION_SCALE;
  const idx = kept.map((v) => to.get(v)!);
  return {
    m: {
      pos, nor: pick(cut.v.nor, 3), uv: pick(cut.v.uv, 2), col: pick(cut.v.scalars[0], 1), leaf: new Uint8Array(used.length),
      idx, barkIndexCount: idx.length, barkVertices: used.length, sourceHeight: m.sourceHeight,
    },
    occ: pick(cut.v.scalars[1], 1),
  };
}

/** The smallest sphere about a point on the y axis holding every vertex: its centre height and radius. */
function axisSphere(pos: Float32Array): { cy: number; r: number } {
  const reach = (cy: number) => {
    let r = 0;
    for (let i = 0; i < pos.length; i += 3) r = Math.max(r, Math.hypot(pos[i], pos[i + 1] - cy, pos[i + 2]));
    return r;
  };
  let lo = 0;
  let hi = 1;
  for (let k = 0; k < 60; k++) {
    const a = lo + (hi - lo) / 3;
    const b = hi - (hi - lo) / 3;
    if (reach(a) < reach(b)) hi = b; else lo = a;
  }
  const cy = (lo + hi) / 2;
  return { cy, r: reach(cy) * (1 + 1e-6) };
}

/**
 * Occlusion per vertex: the weighted share of SKY_DIRECTIONS directions (more weight from above) along which nothing
 * of the tree lies in front of it, from a software depth map per direction with the needle cards alpha-tested.
 */
function occlusion(m: Model, mask: { size: number; v: Float32Array }, sphere: { cy: number; r: number }): Float32Array {
  const nv = m.pos.length / 3;
  const seen = new Float32Array(nv);
  let total = 0;
  const R = OCCLUSION_RES;
  const depth = new Float32Array(R * R);
  const golden = Math.PI * (3 - Math.sqrt(5));
  const sLow = Math.sin((SKY_LOWEST_DEG * Math.PI) / 180);
  const sx = new Float32Array(nv);
  const sy = new Float32Array(nv);
  const sz = new Float32Array(nv);
  for (let k = 0; k < SKY_DIRECTIONS; k++) {
    // Evenly over the band of the sphere from SKY_LOWEST_DEG to straight up.
    const y = 1 - ((k + 0.5) / SKY_DIRECTIONS) * (1 - sLow);
    const ring = Math.sqrt(1 - y * y);
    const d = [ring * Math.cos(golden * k), y, ring * Math.sin(golden * k)];
    let r = Math.abs(d[1]) > 0.999 ? [1, 0, 0] : [d[2], 0, -d[0]];
    const rl = Math.hypot(r[0], r[1], r[2]);
    r = r.map((v) => v / rl);
    const u = [d[1] * r[2] - d[2] * r[1], d[2] * r[0] - d[0] * r[2], d[0] * r[1] - d[1] * r[0]];
    const scale = R / (2 * sphere.r);
    for (let i = 0; i < nv; i++) {
      const x = m.pos[i * 3];
      const yy = m.pos[i * 3 + 1] - sphere.cy;
      const z = m.pos[i * 3 + 2];
      sx[i] = (x * r[0] + yy * r[1] + z * r[2]) * scale + R / 2;
      sy[i] = (x * u[0] + yy * u[1] + z * u[2]) * scale + R / 2;
      sz[i] = x * d[0] + yy * d[1] + z * d[2];
    }
    depth.fill(-Infinity);
    for (let t = 0; t < m.idx.length; t += 3) {
      const a = m.idx[t];
      const b = m.idx[t + 1];
      const c = m.idx[t + 2];
      const area = (sx[b] - sx[a]) * (sy[c] - sy[a]) - (sx[c] - sx[a]) * (sy[b] - sy[a]);
      if (Math.abs(area) < 1e-12) continue;
      const leaf = m.leaf[a] === 1;
      const x0 = Math.max(0, Math.floor(Math.min(sx[a], sx[b], sx[c])));
      const x1 = Math.min(R - 1, Math.ceil(Math.max(sx[a], sx[b], sx[c])));
      const y0 = Math.max(0, Math.floor(Math.min(sy[a], sy[b], sy[c])));
      const y1 = Math.min(R - 1, Math.ceil(Math.max(sy[a], sy[b], sy[c])));
      for (let py = y0; py <= y1; py++) {
        for (let px = x0; px <= x1; px++) {
          const qx = px + 0.5;
          const qy = py + 0.5;
          const w0 = ((sx[b] - qx) * (sy[c] - qy) - (sx[c] - qx) * (sy[b] - qy)) / area;
          const w1 = ((sx[c] - qx) * (sy[a] - qy) - (sx[a] - qx) * (sy[c] - qy)) / area;
          const w2 = 1 - w0 - w1;
          if (w0 < 0 || w1 < 0 || w2 < 0) continue;
          const z = w0 * sz[a] + w1 * sz[b] + w2 * sz[c];
          const o = py * R + px;
          if (z <= depth[o]) continue;
          if (leaf) {
            const tu = w0 * m.uv[a * 2] + w1 * m.uv[b * 2] + w2 * m.uv[c * 2];
            const tv = w0 * m.uv[a * 2 + 1] + w1 * m.uv[b * 2 + 1] + w2 * m.uv[c * 2 + 1];
            const mx = Math.min(mask.size - 1, Math.max(0, Math.floor((tu - Math.floor(tu)) * mask.size)));
            const my = Math.min(mask.size - 1, Math.max(0, Math.floor((tv - Math.floor(tv)) * mask.size)));
            if (mask.v[my * mask.size + mx] < NEEDLE_ALPHA_CUT) continue;
          }
          depth[o] = z;
        }
      }
    }
    const w = 0.25 + Math.max(0, d[1]);
    total += w;
    for (let i = 0; i < nv; i++) {
      const px = Math.min(R - 1, Math.max(0, Math.floor(sx[i])));
      const py = Math.min(R - 1, Math.max(0, Math.floor(sy[i])));
      if (sz[i] >= depth[py * R + px] - OCCLUSION_BIAS) seen[i] += w;
    }
  }
  return seen.map((s) => s / total);
}

class Writer {
  private buf = new Uint8Array(1 << 20);
  private dv = new DataView(this.buf.buffer);
  length = 0;
  private room(n: number): void {
    if (this.length + n <= this.buf.length) return;
    const b = new Uint8Array(Math.max(this.buf.length * 2, this.length + n));
    b.set(this.buf);
    this.buf = b;
    this.dv = new DataView(b.buffer);
  }
  u8(v: number): void { this.room(1); this.dv.setUint8(this.length, v); this.length += 1; }
  i8(v: number): void { this.room(1); this.dv.setInt8(this.length, v); this.length += 1; }
  u16(v: number): void { this.room(2); this.dv.setUint16(this.length, v, true); this.length += 2; }
  i16(v: number): void { this.room(2); this.dv.setInt16(this.length, v, true); this.length += 2; }
  u32(v: number): void { this.room(4); this.dv.setUint32(this.length, v, true); this.length += 4; }
  f32(v: number): void { this.room(4); this.dv.setFloat32(this.length, v, true); this.length += 4; }
  bytes(b: Uint8Array): void { this.room(b.length); this.buf.set(b, this.length); this.length += b.length; }
  result(): Uint8Array { return this.buf.slice(0, this.length); }
}

const q = (v: number, scale: number, lo: number, hi: number) => {
  const r = Math.round(v * scale);
  if (r < lo || r > hi) throw new Error(`value ${v} out of range for scale ${scale}`);
  return r;
};

/** The mesh data file, uncompressed (OUTPUT holds it zlib-compressed). */
export function buildTreeMeshes(): Uint8Array {
  const leafAlpha = readChannel('Leaf_Pine_C.png', 3);
  const needleMask = shrink(leafAlpha, NEEDLE_MASK_SIZE);
  const barkFiles = [...new Set(TREE_SOURCES.map((s) => s.bark))];
  const w = new Writer();
  for (const ch of TREE_MESH_MAGIC) w.u8(ch.charCodeAt(0));
  w.u16(TREE_MESH_VERSION);
  w.u16(TREE_SOURCES.length);
  w.u16(NEEDLE_MASK_SIZE);
  w.u16(BARK_SIZE);
  w.u16(barkFiles.length);
  w.u16(0);
  w.bytes(Uint8Array.from(needleMask, (v) => Math.round(v * 255)));
  for (const f of barkFiles) w.bytes(barkBrightness(f));
  for (const s of TREE_SOURCES) {
    const full = assemble(s.file);
    // The occlusion of the whole tree, so a pruned one shades exactly as its full mesh does where they overlap.
    const occFull = occlusion(full, leafAlpha, axisSphere(full.pos));
    const { m, occ } = s.prune ? pruned(full, occFull, s.prune) : { m: full, occ: occFull };
    const sphere = axisSphere(m.pos);
    const nv = m.pos.length / 3;
    let crown = 0;
    for (let i = 0; i < nv; i++) if (m.pos[i * 3 + 1] > 0.1) crown = Math.max(crown, Math.hypot(m.pos[i * 3], m.pos[i * 3 + 2]));
    const name = new Uint8Array(NAME_BYTES);
    const label = s.name ?? s.file;
    for (let i = 0; i < label.length; i++) name[i] = label.charCodeAt(i);
    w.bytes(name);
    w.u8(KINDS.indexOf(s.kind));
    w.u8(barkFiles.indexOf(s.bark));
    w.u16(0);
    for (const v of [m.sourceHeight, sphere.cy, sphere.r, crown]) w.f32(v);
    for (const v of [nv, m.barkVertices, m.idx.length, m.barkIndexCount]) w.u32(v);
    for (const v of m.pos) w.i16(q(v, POSITION_SCALE, -32768, 32767));
    for (const v of m.nor) w.i8(q(v, NORMAL_SCALE, -127, 127));
    for (const v of m.uv) w.i16(q(v, UV_SCALE, -32768, 32767));
    for (const v of m.col) w.u8(q(Math.min(Math.max(v, 0), 1), 255, 0, 255));
    for (const v of occ) w.u8(q(v, 255, 0, 255));
    for (const v of m.idx) w.u16(q(v, 1, 0, 65535));
  }
  return w.result();
}

if (process.argv[1] && import.meta.filename === process.argv[1]) {
  const raw = buildTreeMeshes();
  const z = deflateSync(raw, { level: 9 });
  writeFileSync(OUTPUT, z);
  console.log(`wrote ${OUTPUT}: ${raw.length} bytes, ${z.length} compressed`);
}
