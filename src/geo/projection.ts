import type { MapMeta } from '../data/formats';
import { fromUtm, toUtm } from './utm';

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
