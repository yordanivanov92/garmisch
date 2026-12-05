/**
 * Whether a world point lies on Bavarian elevation data (DGM5, or DGM1 where the terrain bake makes the 5 m cells from
 * DGM1) or outside it, where the terrain is Copernicus GLO-30 (Tyrol). For the features report only: it says which
 * pistes outside the detail areas lie on 5 m Bavarian terrain and which on 30 m Copernicus terrain.
 *
 * Reads the DGM5 tiles of the manifest from .cache/sources/dgm5 and, for the tiles the manifest has only in DGM1, the
 * decoded DGM1 cache in .cache/work/dgm1 (written by bake:terrain). Returns null when those files are not there, so
 * the report then says "unknown" instead of guessing: the committed report's `side` column is reproducible only with
 * those tiles in .cache (features.json never depends on them). The test is the 5 m cell (or 1 m pixel) nearest the point; the
 * terrain bake's closing of small gaps and seams is not repeated, so a point in a closed gap counts as outside.
 */
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { readDgm5 } from '../terrain/decode';
import { ORIGIN } from '../lib/world';

const DGM1_PX = 1000;

function manifestStems(manifestsDir: string, kind: string): Set<string> {
  const m = JSON.parse(readFileSync(join(manifestsDir, `${kind}.json`), 'utf8')) as { files: { name: string }[] };
  return new Set(m.files.map((f) => f.name.replace(/\.(zip|tif)$/i, '')));
}

export type BavariaAt = (x: number, z: number) => boolean;

/** The lookup, or null when a tile it would need is missing on disk. */
export function bavarianDataAt(root: string): BavariaAt | null {
  const manifests = join(root, 'tools/bake/sources');
  const dgm5Dir = join(root, '.cache/sources/dgm5');
  const dgm1Work = join(root, '.cache/work/dgm1');
  const dgm5 = manifestStems(manifests, 'dgm5');
  const dgm1Only = [...manifestStems(manifests, 'dgm1')].filter((s) => !dgm5.has(s));
  if ([...dgm5].some((s) => !existsSync(join(dgm5Dir, `${s}.zip`)))) return null;
  if (dgm1Only.some((s) => !existsSync(join(dgm1Work, `${s}.f32`)))) return null;
  const tiles = new Map<string, { step: number; px: number; data: Float32Array } | null>();
  const tile = (stem: string): { step: number; px: number; data: Float32Array } | null => {
    if (tiles.has(stem)) return tiles.get(stem)!;
    let t: { step: number; px: number; data: Float32Array } | null = null;
    if (dgm5.has(stem)) {
      const r = readDgm5(join(dgm5Dir, `${stem}.zip`));
      t = { step: r.step, px: r.w, data: r.data };
    } else if (dgm1Only.includes(stem)) {
      const buf = readFileSync(join(dgm1Work, `${stem}.f32`));
      const data = new Float32Array(DGM1_PX * DGM1_PX);
      if (buf.length !== data.byteLength) throw new Error(`${stem}.f32: ${buf.length} bytes, expected ${data.byteLength}; run npm run bake:terrain`);
      new Uint8Array(data.buffer).set(buf);
      t = { step: 1, px: DGM1_PX, data };
    }
    tiles.set(stem, t);
    return t;
  };
  return (x, z) => {
    const E = x + ORIGIN.E;
    const N = ORIGIN.N - z;
    const kE = Math.floor(E / 1000);
    const kN = Math.floor(N / 1000);
    const t = tile(`${kE}_${kN}`);
    if (!t) return false;
    const c = Math.min(t.px - 1, Math.floor((E - kE * 1000) / t.step));
    const r = Math.min(t.px - 1, Math.floor(((kN + 1) * 1000 - N) / t.step));
    const v = t.data[r * t.px + c];
    return v === v;
  };
}
