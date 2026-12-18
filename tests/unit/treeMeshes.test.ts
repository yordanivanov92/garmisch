import { readFileSync } from 'node:fs';
import { inflateSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import { parseTreeMeshes } from '../../src/forest/trees/meshData';
import { loadTreeAssetData, TreeAssetError, type TreeAssetRequest } from '../../src/forest/trees/treeAssetData';
import { uploadBands } from '../../src/forest/trees/treeAssets';
import { ATLAS_SIDE_PX } from '../../src/forest/trees/textureMemory';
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
    for (const [k, v] of data.variants.entries()) {
      const p = v.positions;
      let minY = Infinity;
      let maxY = -Infinity;
      for (let i = 1; i < p.length; i += 3) { minY = Math.min(minY, p[i]); maxY = Math.max(maxY, p[i]); }
      // A middle level keeps its full mesh's frame: the top twig's tip, collapsed, may sit a little lower.
      if (TREE_VARIANTS[k].middleOf === undefined) expect(maxY).toBeCloseTo(1, 3);
      else { expect(maxY).toBeLessThanOrEqual(1); expect(maxY).toBeGreaterThan(0.99); }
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
      expect(n).toBeGreaterThan(TREE_VARIANTS[k].middleOf === undefined ? 4 : 2);
      for (let i = 0; i < v.barkVertices; i++) if (ring(i)) reach = Math.max(reach, Math.hypot(p[i * 3], p[i * 3 + 2]));
      // A middle level's base ring keeps a few of its vertices, so their mean sits less exactly on the axis.
      expect(Math.hypot(sx / n, sz / n)).toBeLessThan(TREE_VARIANTS[k].middleOf === undefined ? 0.01 : 0.02);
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

  it("prunes the bare tree's middle level to a few hundred triangles that keep the full tree's outline", () => {
    const mids = TREE_VARIANTS.flatMap((t, i) => (t.middleOf === undefined ? [] : [[i, t.middleOf] as const]));
    expect(mids.length).toBeGreaterThan(0);
    for (const [m, f] of mids) {
      const mid = data.variants[m];
      const full = data.variants[f];
      expect(mid.kind).toBe(full.kind);
      expect(mid.barkIndex).toBe(full.barkIndex);
      expect(mid.index.length / 3).toBeLessThanOrEqual(700);
      expect(mid.index.length / 3).toBeLessThan(full.index.length / 3 / 8);
      // Same outline: the crown's reach in eight directions round the trunk and its height bands stay within a few
      // per cent of the tree's height of the full mesh's (twigs are cut back to their limbs, limbs are not lost).
      const reach = (p: Float32Array) => {
        const r = new Float32Array(8 * 4);
        for (let i = 0; i < p.length; i += 3) {
          const a = Math.floor(((Math.atan2(p[i + 2], p[i]) / (2 * Math.PI) + 1) % 1) * 8) % 8;
          const b = Math.min(3, Math.max(0, Math.floor(p[i + 1] * 4)));
          r[b * 8 + a] = Math.max(r[b * 8 + a], Math.hypot(p[i], p[i + 2]));
        }
        return r;
      };
      const rf = reach(full.positions);
      const rm = reach(mid.positions);
      // Upper three bands: the crown (the lowest holds only the trunk).
      for (let k = 8; k < 32; k++) { expect(rm[k]).toBeLessThanOrEqual(rf[k] + 1e-6); expect(rm[k]).toBeGreaterThan(rf[k] - 0.06); }
      expect(mid.sphereRadius).toBeGreaterThan(full.sphereRadius * 0.9);
    }
  });

  it('is reproduced byte for byte by the import tool from the committed sources', () => {
    const built = buildTreeMeshes();
    expect(built.length).toBe(committed.length);
    expect(Buffer.from(built).equals(committed)).toBe(true);
  }, 120_000);
});

describe('tree asset loading', () => {
  const req: TreeAssetRequest = { meshesUrl: 'meshes.zl', atlasUrls: [['p-a.png', 'p-b.png', 'p-d.png']], atlasHalf: [false], atlasSpeckCut: [null], atlasLevel: 0, barks: [] };
  const bytes = readFileSync(new URL('../../src/forest/trees/assets/treeMeshes.zl', import.meta.url));
  const fetchOk = async () => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
  const image = (side: number) => ({ width: side, height: side, data: new Uint8Array(side * side * 4) });
  const decodeOk = async (url: string) => image(url.endsWith('-d.png') ? ATLAS_SIDE_PX / 2 : ATLAS_SIDE_PX);

  const failure = (p: Promise<unknown>) => p.then(() => { throw new Error('resolved'); }, (e: unknown) => e as TreeAssetError);

  it('rejects with a TreeAssetError naming the asset that failed', async () => {
    const e1 = await failure(loadTreeAssetData(req, async () => { throw new Error('HTTP 404'); }, decodeOk));
    expect(e1).toBeInstanceOf(TreeAssetError);
    expect(e1.asset).toBe('meshes.zl');
    expect(e1.message).toContain('HTTP 404');
    const e2 = await failure(loadTreeAssetData(req, fetchOk, async (url) => (url === 'p-d.png' ? image(ATLAS_SIDE_PX) : decodeOk(url))));
    expect(e2.asset).toBe('p-d.png');
    expect(e2.reason).toMatch(/expected 512 square/);
    const e3 = await failure(loadTreeAssetData(req, fetchOk, async (url) => { if (url === 'p-b.png') throw new Error('bad PNG'); return decodeOk(url); }));
    expect(e3.asset).toBe('p-b.png');
  });

  it('uploads in bands of rows no larger than the slice, covering each row once', () => {
    for (const [w, h, texel] of [[1024, 4096, 4], [512, 2048, 2], [8, 32, 1], [1, 4, 2]]) {
      const bands = uploadBands(w, h, texel, 256 * 1024);
      let y = 0;
      for (const b of bands) {
        expect(b.y).toBe(y);
        expect(b.rows * w * texel <= 256 * 1024 || b.rows === 1).toBe(true);
        y += b.rows;
      }
      expect(y).toBe(h);
    }
    expect(uploadBands(1024, 4096, 4, 256 * 1024)).toHaveLength(64);
  });
});
