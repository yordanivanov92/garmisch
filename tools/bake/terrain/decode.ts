/**
 * Readers for the elevation sources in .cache/sources/ (downloaded by npm run bake:sources):
 * DGM1 Bayern (1 m GeoTIFF tiles), DGM5 Bayern (5 m "E N H" text in a zip) and Copernicus GLO-30 (lat/lon COG).
 * Georeferencing read from a file is checked against its tile name, so a misplaced tile fails loudly.
 */
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { inflateRawSync } from 'node:zlib';
import { fromFile, type GeoTIFF, type GeoTIFFImage } from 'geotiff';

/** Cell-centred raster: pixel (c, r) centre at (E0 + c*step, N0 − r*step); row 0 is the north edge; NaN = no data. */
export interface UtmRaster { E0: number; N0: number; step: number; w: number; h: number; data: Float32Array }
/** Lat/lon raster: pixel (c, r) centre at (lat0 − r*dLat, lon0 + c*dLon). */
export interface GeoRaster { lat0: number; lon0: number; dLat: number; dLon: number; w: number; h: number; data: Float32Array }

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
const SOURCES_DGM1 = join(ROOT, '.cache/sources/dgm1');
const WORK_DGM1 = join(ROOT, '.cache/work/dgm1');

const DGM1_PX = 1000;
const DGM5_PX = 200;
const DGM5_STEP = 5;
const DGM_NODATA = -9999;

/** Lower-left corner in km from a Bavarian tile name such as "654_5254.tif". */
function tileKm(path: string): { E: number; N: number } {
  const m = /^(\d{3})_(\d{4})\.[a-z0-9]+$/i.exec(basename(path));
  if (!m) throw new Error(`${path}: not a Bavarian tile name "{E_km}_{N_km}.ext"`);
  return { E: Number(m[1]), N: Number(m[2]) };
}

async function withImage<T>(path: string, use: (image: GeoTIFFImage) => Promise<T>): Promise<T> {
  const tiff: GeoTIFF = await fromFile(path);
  try {
    return await use(await tiff.getImage(0));
  } finally {
    await tiff.close();
  }
}

/** Replaces the no-data value with NaN, in place. */
function nodataToNaN(data: Float32Array, nodata: number | null): Float32Array {
  if (nodata === null) return data;
  for (let i = 0; i < data.length; i++) if (data[i] === nodata) data[i] = NaN;
  return data;
}

/**
 * A DGM1 tile: 1000 x 1000, step 1, E0 = E_km*1000 + 0.5, N0 = (N_km+1)*1000 − 0.5; −9999 -> NaN.
 * Tiles cut at the state border hold only part of the square (650_5250.tif: the northern 915 rows); the rest is NaN.
 */
export async function readDgm1(path: string): Promise<UtmRaster> {
  const km = tileKm(path);
  const E0 = km.E * 1000 + 0.5;
  const N0 = (km.N + 1) * 1000 - 0.5;
  return withImage(path, async (image) => {
    const fw = image.getWidth();
    const fh = image.getHeight();
    const [ox, oy] = image.getOrigin();
    const [sx, sy] = image.getResolution();
    // Where the file's first pixel sits in the tile.
    const col0 = ox - km.E * 1000;
    const row0 = (km.N + 1) * 1000 - oy;
    const inTile = Number.isInteger(col0) && Number.isInteger(row0) && col0 >= 0 && row0 >= 0
      && col0 + fw <= DGM1_PX && row0 + fh <= DGM1_PX;
    if (!image.pixelIsArea() || sx !== 1 || sy !== -1 || !inTile) {
      throw new Error(`${path}: ${fw} x ${fh} pixels at (${ox}, ${oy}) step (${sx}, ${sy}) do not fit the tile of its name`);
    }
    const raster = await image.readRasters({ interleave: true });
    if (!(raster instanceof Float32Array)) throw new Error(`${path}: samples are not float32`);
    nodataToNaN(raster, image.getGDALNoData() ?? DGM_NODATA);
    if (fw === DGM1_PX && fh === DGM1_PX) return { E0, N0, step: 1, w: DGM1_PX, h: DGM1_PX, data: raster };
    const data = new Float32Array(DGM1_PX * DGM1_PX).fill(NaN);
    for (let r = 0; r < fh; r++) data.set(raster.subarray(r * fw, (r + 1) * fw), (row0 + r) * DGM1_PX + col0);
    return { E0, N0, step: 1, w: DGM1_PX, h: DGM1_PX, data };
  });
}

/** The single member of a zip archive (stored or deflated), read from its central directory. */
function unzipSingle(zipPath: string): Buffer {
  const zip = readFileSync(zipPath);
  // End of central directory: 22 bytes plus a comment of up to 64 KB.
  let eocd = -1;
  for (let i = zip.length - 22; i >= Math.max(0, zip.length - 22 - 0xffff); i--) {
    if (zip.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw new Error(`${zipPath}: not a zip archive`);
  const entries = zip.readUInt16LE(eocd + 10);
  if (entries !== 1) throw new Error(`${zipPath}: ${entries} members, expected 1`);
  const cd = zip.readUInt32LE(eocd + 16);
  if (zip.readUInt32LE(cd) !== 0x02014b50) throw new Error(`${zipPath}: broken central directory`);
  const method = zip.readUInt16LE(cd + 10);
  const compressed = zip.readUInt32LE(cd + 20);
  const size = zip.readUInt32LE(cd + 24);
  const local = zip.readUInt32LE(cd + 42);
  if (zip.readUInt32LE(local) !== 0x04034b50) throw new Error(`${zipPath}: broken local header`);
  const start = local + 30 + zip.readUInt16LE(local + 26) + zip.readUInt16LE(local + 28);
  const body = zip.subarray(start, start + compressed);
  const data = method === 0 ? body : method === 8 ? inflateRawSync(body) : null;
  if (data === null) throw new Error(`${zipPath}: compression method ${method} not supported`);
  if (data.length !== size) throw new Error(`${zipPath}: member is ${data.length} bytes, expected ${size}`);
  return data;
}

/** A DGM5 tile: 200 x 200, step 5, from the "E N H" text; absent points -> NaN. */
export function readDgm5(zipPath: string): UtmRaster {
  const km = tileKm(zipPath);
  const E0 = km.E * 1000 + DGM5_STEP / 2;
  const N0 = (km.N + 1) * 1000 - DGM5_STEP / 2;
  const w = DGM5_PX;
  const h = DGM5_PX;
  const data = new Float32Array(w * h).fill(NaN);
  const text = unzipSingle(zipPath).toString('latin1');
  let line = 0;
  for (const row of text.split('\n')) {
    line++;
    const t = row.trim();
    if (t === '') continue;
    const parts = t.split(/\s+/);
    const E = Number(parts[0]);
    const N = Number(parts[1]);
    const H = Number(parts[2]);
    const c = (E - E0) / DGM5_STEP;
    const r = (N0 - N) / DGM5_STEP;
    if (parts.length !== 3 || !Number.isFinite(H) || !Number.isInteger(c) || !Number.isInteger(r) || c < 0 || c >= w || r < 0 || r >= h) {
      throw new Error(`${zipPath} line ${line}: "${t}" is not a point of the tile's 5 m grid`);
    }
    data[r * w + c] = H === DGM_NODATA ? NaN : H;
  }
  return { E0, N0, step: DGM5_STEP, w, h, data };
}

/**
 * The window of a Copernicus GLO-30 file whose pixel centres cover the box (the outer centres lie on or outside it,
 * so the box can be interpolated), clipped to the file. Throws when the box misses the file.
 */
export async function readCopernicus(
  path: string,
  box: { latS: number; latN: number; lonW: number; lonE: number },
): Promise<GeoRaster> {
  return withImage(path, async (image) => {
    const W = image.getWidth();
    const H = image.getHeight();
    const [ox, oy] = image.getOrigin();
    const [dLon, negDLat] = image.getResolution();
    const dLat = -negDLat;
    if (!(dLon > 0 && dLat > 0)) throw new Error(`${path}: unexpected resolution (${dLon}, ${negDLat})`);
    // Centre of pixel (0, 0).
    const half = image.pixelIsArea() ? 0.5 : 0;
    const lonC = ox + half * dLon;
    const latC = oy - half * dLat;
    const c0 = Math.max(0, Math.floor((box.lonW - lonC) / dLon));
    const c1 = Math.min(W - 1, Math.ceil((box.lonE - lonC) / dLon));
    const r0 = Math.max(0, Math.floor((latC - box.latN) / dLat));
    const r1 = Math.min(H - 1, Math.ceil((latC - box.latS) / dLat));
    if (c0 > c1 || r0 > r1) throw new Error(`${path}: box ${JSON.stringify(box)} is outside the file`);
    const raster = await image.readRasters({ window: [c0, r0, c1 + 1, r1 + 1], interleave: true });
    if (!(raster instanceof Float32Array)) throw new Error(`${path}: samples are not float32`);
    return {
      lat0: latC - r0 * dLat,
      lon0: lonC + c0 * dLon,
      dLat,
      dLon,
      w: c1 - c0 + 1,
      h: r1 - r0 + 1,
      data: nodataToNaN(raster, image.getGDALNoData()),
    };
  });
}

/** Identifies the source file a decoded cache was made from; a cache whose key differs from the source's is stale. */
interface SourceKey { size: number; mtimeMs: number }

/** Writes data to path through a temporary file of this process, so concurrent bakes never share a partial file. */
function writeAtomic(path: string, data: string | Uint8Array): void {
  const part = `${path}.${process.pid}.part`;
  writeFileSync(part, data);
  renameSync(part, path);
}

/** The cached heights, or null when the cache is missing, cut short or was made from another version of the source. */
function readCache(cachePath: string, keyPath: string, key: SourceKey): Float32Array | null {
  if (!existsSync(cachePath) || !existsSync(keyPath)) return null;
  let stored: SourceKey;
  try {
    stored = JSON.parse(readFileSync(keyPath, 'utf8')) as SourceKey;
  } catch {
    return null;
  }
  if (stored.size !== key.size || stored.mtimeMs !== key.mtimeMs) return null;
  const buf = readFileSync(cachePath);
  if (buf.length !== DGM1_PX * DGM1_PX * 4) return null;
  // Copied into a buffer of its own: a Float32Array needs 4-byte alignment.
  const data = new Float32Array(DGM1_PX * DGM1_PX);
  new Uint8Array(data.buffer).set(buf);
  return data;
}

/**
 * A DGM1 tile by name ("654_5254" or "654_5254.tif"): decoded once into {work}/{name}.f32 (raw float32, platform byte
 * order, row 0 north), afterwards read from that cache. {name}.f32.json records the size and modification time of the
 * source .tif the cache was decoded from; when the source changes (a republished tile fetched again) the tile is
 * decoded afresh. The directories default to .cache/sources/dgm1 and .cache/work/dgm1.
 */
export async function cachedDgm1(name: string, dirs: { src: string; work: string } = { src: SOURCES_DGM1, work: WORK_DGM1 }): Promise<UtmRaster> {
  const stem = name.replace(/\.tif$/i, '');
  const km = tileKm(`${stem}.tif`);
  const srcPath = join(dirs.src, `${stem}.tif`);
  const cachePath = join(dirs.work, `${stem}.f32`);
  const keyPath = `${cachePath}.json`;
  const stat = statSync(srcPath);
  const key: SourceKey = { size: stat.size, mtimeMs: stat.mtimeMs };
  const cached = readCache(cachePath, keyPath, key);
  if (cached !== null) {
    return { E0: km.E * 1000 + 0.5, N0: (km.N + 1) * 1000 - 0.5, step: 1, w: DGM1_PX, h: DGM1_PX, data: cached };
  }
  const raster = await readDgm1(srcPath);
  mkdirSync(dirs.work, { recursive: true });
  // The key goes first and comes back last, so an interrupted write leaves a cache that counts as stale.
  rmSync(keyPath, { force: true });
  writeAtomic(cachePath, new Uint8Array(raster.data.buffer, raster.data.byteOffset, raster.data.byteLength));
  writeAtomic(keyPath, `${JSON.stringify(key)}\n`);
  return raster;
}
