/** Synthetic maps for the snow grid tests: a logic grid of 10 m cells holding an analytic height. */
import type { MapMeta } from '../../../src/data/formats';
import { SNOW_CELL, type SnowGridInputs } from '../../../src/snow/grid';

export function syntheticMeta(W: number, H: number): MapMeta {
  return { format: 'garmisch-map-2', W, H, mPerPx: 10, originE: 650000, originN: 5260000, utmZone: 32, minElev: 0, maxElev: 4000,
    source: 'synthetic' };
}

/** Inputs for a W × H logic-cell map whose cells hold height(x, z) at their centres; no forest, no pistes. */
export function synthetic(W: number, H: number, height: (x: number, z: number) => number): SnowGridInputs {
  const meta = syntheticMeta(W, H);
  const logic = new Uint16Array(W * H);
  for (let j = 0; j < H; j++) {
    for (let i = 0; i < W; i++) {
      const x = (i + 0.5) * meta.mPerPx - (W * meta.mPerPx) / 2;
      const z = (j + 0.5) * meta.mPerPx - (H * meta.mPerPx) / 2;
      logic[j * W + i] = Math.round(height(x, z) * 10);
    }
  }
  const cells = (W / SNOW_CELL) * (H / SNOW_CELL);
  return { meta, logic, landcover: new Uint8Array(W * H * 2), pisteShare: new Float32Array(cells),
    snowmakingShare: new Float32Array(cells) };
}
