import type { MapMeta } from '../data/formats';
import { fromUtm, toUtm } from './utm';

/**
 * The Stage 1 heightmap's description (public/data/meta.json), which the Stage 1 bake
 * (tools/bake/terrain.ts) still imports from here under the name MapMeta. The app no longer
 * reads that file.
 * @deprecated The map is described by MapMeta in src/data/formats.ts.
 */
interface Stage1MapMeta {
  W: number; H: number;
  lonW: number; lonE: number; latN: number; latS: number;
  mPerPx: number; minElev: number; maxElev: number; source: string;
}
export type { Stage1MapMeta as MapMeta };

/**
 * Maps lat/lon to world metres and back. World axes: x east, z south, in ETRS89 / UTM 32N:
 * x = E − originE, z = originN − N, so north is −z. The map's origin is its centre: the map spans
 * ±sizeX / 2 and ±sizeZ / 2.
 */
export class Projection {
  readonly sizeX: number;
  readonly sizeZ: number;
  private readonly originE: number;
  private readonly originN: number;

  constructor(meta: MapMeta) {
    this.sizeX = meta.W * meta.mPerPx;
    this.sizeZ = meta.H * meta.mPerPx;
    this.originE = meta.originE;
    this.originN = meta.originN;
  }

  toWorld(lat: number, lon: number): { x: number; z: number } {
    const u = toUtm(lat, lon);
    return { x: u.E - this.originE, z: this.originN - u.N };
  }

  toLatLon(x: number, z: number): { lat: number; lon: number } {
    return fromUtm(x + this.originE, this.originN - z);
  }
}
