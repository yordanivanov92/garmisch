import { readFileSync } from 'node:fs';
import { inflateSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import { parseTreeMeshes } from '../../src/forest/trees/meshData';
import { TREE_VARIANTS } from '../../src/forest/trees/variants';
import { buildTreeMeshes } from '../../tools/models/importTrees';

const committed = inflateSync(readFileSync(new URL('../../src/forest/trees/assets/treeMeshes.zl', import.meta.url)));
const data = parseTreeMeshes(new Uint8Array(committed.buffer, committed.byteOffset, committed.byteLength));

describe('tree mesh data', () => {
  it('holds the variants the app names, with the triangle counts it budgets for', () => {
    expect(data.variants.map((v) => [v.name, v.kind])).toEqual(TREE_VARIANTS.map((v) => [v.name, v.kind]));
    data.variants.forEach((v, i) => {
      expect(v.index.length / 3).toBe(TREE_VARIANTS[i].triangles);
      expect(v.barkIndex).toBe(TREE_VARIANTS[i].bark);
      expect(v.barkIndexCount % 3).toBe(0);
    });
  });

  it('stands each tree 1 high with its trunk base at the origin', () => {
    for (const v of data.variants) {
      const p = v.positions;
      let minY = Infinity;
      let maxY = -Infinity;
      for (let i = 1; i < p.length; i += 3) { minY = Math.min(minY, p[i]); maxY = Math.max(maxY, p[i]); }
      expect(maxY).toBeCloseTo(1, 3);
      // Only the root flare the model sinks into the ground reaches below its ground plane.
      expect(minY).toBeLessThan(0);
      expect(minY).toBeGreaterThan(-0.05);
      // The trunk's base ring, the lowest bark vertices (the model sinks it a little below its ground plane).
      const ring = (i: number) => i < v.barkVertices && p[i * 3 + 1] < minY + 0.002;
      let sx = 0;
      let sz = 0;
      let n = 0;
      let reach = 0;
      for (let i = 0; i < v.barkVertices; i++) if (ring(i)) { sx += p[i * 3]; sz += p[i * 3 + 2]; n++; }
      expect(n).toBeGreaterThan(4);
      for (let i = 0; i < v.barkVertices; i++) if (ring(i)) reach = Math.max(reach, Math.hypot(p[i * 3], p[i * 3 + 2]));
      expect(Math.hypot(sx / n, sz / n)).toBeLessThan(0.01);
      // A trunk, not a sprawl of roots.
      expect(reach).toBeLessThan(0.08);
    }
  });

  it('has no degenerate triangles, unit normals and in-range attributes', () => {
    for (const v of data.variants) {
      const p = v.positions;
      for (let t = 0; t < v.index.length; t += 3) {
        const [a, b, c] = [v.index[t], v.index[t + 1], v.index[t + 2]];
        const e1 = [0, 1, 2].map((k) => p[b * 3 + k] - p[a * 3 + k]);
        const e2 = [0, 1, 2].map((k) => p[c * 3 + k] - p[a * 3 + k]);
        const area = Math.hypot(e1[1] * e2[2] - e1[2] * e2[1], e1[2] * e2[0] - e1[0] * e2[2], e1[0] * e2[1] - e1[1] * e2[0]) / 2;
        expect(area).toBeGreaterThan(1e-9);
      }
      for (let i = 0; i < v.normals.length; i += 3) expect(Math.hypot(v.normals[i], v.normals[i + 1], v.normals[i + 2])).toBeCloseTo(1, 1);
      for (const s of v.shade) { expect(s).toBeGreaterThanOrEqual(0); expect(s).toBeLessThanOrEqual(1); }
      for (const s of v.occlusion) { expect(s).toBeGreaterThanOrEqual(0); expect(s).toBeLessThanOrEqual(1); }
      // The bounding sphere holds every vertex.
      for (let i = 0; i < p.length; i += 3) expect(Math.hypot(p[i], p[i + 1] - v.sphereCentreY, p[i + 2])).toBeLessThanOrEqual(v.sphereRadius + 1e-6);
    }
  });

  it('darkens the inside of the crown: occlusion is lower on average for needles near the axis', () => {
    for (const v of data.variants.filter((x) => x.kind === 'spruce')) {
      let inner = 0; let ni = 0; let outer = 0; let no = 0;
      for (let i = v.barkVertices; i < v.positions.length / 3; i++) {
        const r = Math.hypot(v.positions[i * 3], v.positions[i * 3 + 2]);
        if (r < 0.08) { inner += v.occlusion[i]; ni++; } else if (r > 0.2) { outer += v.occlusion[i]; no++; }
      }
      expect(inner / ni).toBeLessThan(outer / no);
    }
  });

  it('is reproduced byte for byte by the import tool from the committed sources', () => {
    const built = buildTreeMeshes();
    expect(built.length).toBe(committed.length);
    expect(Buffer.from(built).equals(committed)).toBe(true);
  }, 120_000);
});
