/** Describes the baked terrain block: raster size, geographic bounds and elevation range. */
export interface MapMeta {
  W: number; H: number;
  lonW: number; lonE: number; latN: number; latS: number;
  mPerPx: number; minElev: number; maxElev: number; source: string;
}

const DEG = Math.PI / 180;

/** Web-Mercator northing (dimensionless) for a latitude in degrees. */
function mercY(latDeg: number): number {
  return Math.asinh(Math.tan(latDeg * DEG));
}

/**
 * Maps lat/lon to world metres inside the map block and back.
 * World axes: x east, z south, origin at the block centre. The block's edges are the
 * meta bounds; x is linear in longitude and z is linear in Web-Mercator y.
 */
export class Projection {
  readonly sizeX: number;
  readonly sizeZ: number;
  private readonly meta: MapMeta;
  private readonly yN: number;
  private readonly yS: number;

  constructor(meta: MapMeta) {
    this.meta = meta;
    this.sizeX = meta.W * meta.mPerPx;
    this.sizeZ = meta.H * meta.mPerPx;
    this.yN = mercY(meta.latN);
    this.yS = mercY(meta.latS);
  }

  toWorld(lat: number, lon: number): { x: number; z: number } {
    const { lonW, lonE } = this.meta;
    const u = (lon - lonW) / (lonE - lonW);
    const v = (this.yN - mercY(lat)) / (this.yN - this.yS);
    return { x: (u - 0.5) * this.sizeX, z: (v - 0.5) * this.sizeZ };
  }

  toLatLon(x: number, z: number): { lat: number; lon: number } {
    const { lonW, lonE } = this.meta;
    const u = x / this.sizeX + 0.5;
    const v = z / this.sizeZ + 0.5;
    const y = this.yN + v * (this.yS - this.yN);
    return { lat: Math.atan(Math.sinh(y)) / DEG, lon: lonW + u * (lonE - lonW) };
  }
}
