/**
 * The whole-map textures (terrainMaterial.ts buildMapTextures) as baked data: mapTextures.zl (npm run
 * bake:map-textures). Computing them takes seconds on the main thread before anything can be drawn; the bake stores
 * their bytes, and the app reads them instead (decodeMapTextures), byte for byte what buildMapTextures computes.
 *
 * Format (src/data/formats.ts): zlib of a 24-byte header and five planes of W*H bytes each, in cell order.
 *   header: 'GMTX', u16 version (MAP_TEXTURES_VERSION), u16 flags (bit 0: baked with the land cover), u32 W, u32 H,
 *           u32 the inputs' hash (inputsHash of the logic grid and the inflated land cover), u32 0
 *   planes: normal R, normal G, cover R, cover B, cover A (cover G is the land cover's forest share: copied from it)
 * Each plane is stored as the difference from its prediction by the cells to the west, north and north-west (a + b - c,
 * clamped to 0..255; 0 outside the map), modulo 256: the smooth fields then deflate a third smaller.
 *
 * The app takes the baked bytes only if they were baked from the logic grid and land cover it has loaded (the hash),
 * by the current code (the version: a change to buildMapTextures' output bumps it, see tests/unit/mapTextures.test.ts).
 */
import type { MapTextureData } from './terrainMaterial';

/** Bumped whenever buildMapTextures' output changes for the same inputs (the baked files then no longer apply). */
export const MAP_TEXTURES_VERSION = 1;
export const MAP_TEXTURES_MAGIC = 'GMTX';
const HEADER = 24;
/** The planes stored, as [texture, channel]: cover's green (1) is the land cover's own. */
const PLANES: readonly (readonly ['normal' | 'cover', number])[] = [['normal', 0], ['normal', 1], ['cover', 0], ['cover', 2], ['cover', 3]];

/**
 * A hash of the inputs the textures are computed from (32 bits: tells another bake from this one, not a check against
 * tampering): the logic grid's bytes, then the land cover's (none: nothing).
 */
export function inputsHash(logic: Uint16Array, landcover: Uint8Array | null): number {
  let h = 0x811c9dc5;
  const mix = (bytes: Uint8Array): void => {
    const words = bytes.byteOffset % 4 === 0 ? new Uint32Array(bytes.buffer, bytes.byteOffset, bytes.length >> 2) : null;
    const whole = bytes.length & ~3;
    if (words) {
      for (let k = 0; k < words.length; k++) h = Math.imul(h ^ words[k], 0x01000193) ^ (h >>> 15);
    } else {
      const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.length);
      for (let k = 0; k < whole; k += 4) h = Math.imul(h ^ dv.getUint32(k, true), 0x01000193) ^ (h >>> 15);
    }
    for (let k = whole; k < bytes.length; k++) h = Math.imul(h ^ bytes[k], 0x01000193) ^ (h >>> 15);
    h = Math.imul(h ^ bytes.length, 0x01000193);
  };
  mix(new Uint8Array(logic.buffer, logic.byteOffset, logic.byteLength));
  if (landcover) mix(landcover);
  return h >>> 0;
}

/** The predicted value of cell k from its west (a), north (b) and north-west (c) neighbours. */
const predict = (a: number, b: number, c: number): number => {
  const p = a + b - c;
  return p < 0 ? 0 : p > 255 ? 255 : p;
};

/** The file's bytes before deflating: header and planes (see the module's comment). */
export function encodeMapTextures(data: MapTextureData, W: number, H: number, hash: number, withLandcover: boolean): Uint8Array {
  const n = W * H;
  if (data.normal.length !== n * 2 || data.cover.length !== n * 4) throw new Error(`map textures: not ${W} x ${H}`);
  const out = new Uint8Array(HEADER + PLANES.length * n);
  const dv = new DataView(out.buffer);
  for (let k = 0; k < 4; k++) out[k] = MAP_TEXTURES_MAGIC.charCodeAt(k);
  dv.setUint16(4, MAP_TEXTURES_VERSION, true);
  dv.setUint16(6, withLandcover ? 1 : 0, true);
  dv.setUint32(8, W, true);
  dv.setUint32(12, H, true);
  dv.setUint32(16, hash, true);
  PLANES.forEach(([tex, ch], p) => {
    const src = data[tex], stride = tex === 'normal' ? 2 : 4, at = HEADER + p * n;
    for (let j = 0; j < H; j++) {
      for (let i = 0; i < W; i++) {
        const k = j * W + i;
        const a = i > 0 ? src[(k - 1) * stride + ch] : 0;
        const b = j > 0 ? src[(k - W) * stride + ch] : 0;
        const c = i > 0 && j > 0 ? src[(k - W - 1) * stride + ch] : 0;
        out[at + k] = (src[k * stride + ch] - predict(a, b, c)) & 255;
      }
    }
  });
  return out;
}

/** What the header says: the file's version, the map's size, the inputs' hash and whether the land cover was used. */
export interface MapTexturesHeader { version: number; W: number; H: number; hash: number; withLandcover: boolean }

/** The header of the inflated file, or a reason it is not one. */
export function readMapTexturesHeader(bytes: Uint8Array): MapTexturesHeader | string {
  if (bytes.length < HEADER) return `${bytes.length} bytes, shorter than its header`;
  const magic = String.fromCharCode(bytes[0], bytes[1], bytes[2], bytes[3]);
  if (magic !== MAP_TEXTURES_MAGIC) return `magic is ${JSON.stringify(magic)}, expected "${MAP_TEXTURES_MAGIC}"`;
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.length);
  const h = { version: dv.getUint16(4, true), W: dv.getUint32(8, true), H: dv.getUint32(12, true), hash: dv.getUint32(16, true),
    withLandcover: (dv.getUint16(6, true) & 1) === 1 };
  const expected = HEADER + PLANES.length * h.W * h.H;
  if (bytes.length !== expected) return `expected ${expected} bytes, got ${bytes.length}`;
  return h;
}

/**
 * The textures' bytes from the inflated file, if it was baked from these inputs by this code; otherwise the reason it
 * does not apply (another version, map size, logic grid or land cover).
 */
export function decodeMapTextures(bytes: Uint8Array, W: number, H: number, logic: Uint16Array, landcover: Uint8Array | null): MapTextureData | string {
  const h = readMapTexturesHeader(bytes);
  if (typeof h === 'string') return h;
  if (h.version !== MAP_TEXTURES_VERSION) return `version ${h.version}, the app's is ${MAP_TEXTURES_VERSION}`;
  if (h.W !== W || h.H !== H) return `${h.W} x ${h.H} cells, the map has ${W} x ${H}`;
  if (h.withLandcover !== (landcover !== null)) return h.withLandcover ? 'baked with the land cover, which is not loaded' : 'baked without the land cover';
  if (h.hash !== inputsHash(logic, landcover)) return 'baked from another logic grid or land cover';
  const n = W * H;
  const normal = new Uint8Array(n * 2);
  const cover = new Uint8Array(n * 4);
  const out = { normal, cover };
  PLANES.forEach(([tex, ch], p) => {
    const dst = out[tex], stride = tex === 'normal' ? 2 : 4, at = HEADER + p * n;
    // the first row: only the west neighbour
    let west = 0;
    for (let i = 0; i < W; i++) {
      west = (bytes[at + i] + west) & 255;
      dst[i * stride + ch] = west;
    }
    for (let j = 1; j < H; j++) {
      const row = j * W;
      let a = 0, c = 0;
      for (let i = 0; i < W; i++) {
        const k = row + i;
        const b = dst[(k - W) * stride + ch];
        let p0 = a + b - c;
        p0 = p0 < 0 ? 0 : p0 > 255 ? 255 : p0;
        a = (bytes[at + k] + p0) & 255;
        dst[k * stride + ch] = a;
        c = b;
      }
    }
  });
  if (landcover) for (let k = 0; k < n; k++) cover[k * 4 + 1] = landcover[k * 2];
  return out;
}
