/**
 * Bakes the terrain heightmap for the map block from Mapzen Terrain Tiles (terrarium encoding).
 *
 * Downloads every zoom-13 tile covering the requested box (cached in .cache/dem/), stitches
 * them into one raster with row 0 at the northern edge, and writes:
 *   public/data/height.bin  W*H Uint16 little-endian, decimetres, row-major from the north-west
 *   public/data/meta.json   MapMeta; bounds are the outer edges of the stitched tile block
 *
 * Re-running with a warm cache produces byte-identical output.
 */
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { PNG } from 'pngjs';
import type { MapMeta } from '../../src/geo/projection';

const ZOOM = 13;
const BOX = { north: 47.56, south: 47.39, west: 10.95, east: 11.17 };
const TILE_URL = 'https://s3.amazonaws.com/elevation-tiles-prod/terrarium/{z}/{x}/{y}.png';
const SOURCE = 'Mapzen Terrain Tiles (AWS Open Data), zoom 13';
const TILE = 256;
const MAX_ATTEMPTS = 5;
const EQUATOR_M = 40075016.686;

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const CACHE_DIR = join(ROOT, '.cache/dem');
const OUT_DIR = join(ROOT, 'public/data');

const DEG = Math.PI / 180;
const n = 2 ** ZOOM;

const lonToTileX = (lon: number) => Math.floor(((lon + 180) / 360) * n);
const latToTileY = (lat: number) => Math.floor(((1 - Math.asinh(Math.tan(lat * DEG)) / Math.PI) / 2) * n);
const tileXToLon = (x: number) => (x / n) * 360 - 180;
const tileYToLat = (y: number) => Math.atan(Math.sinh(Math.PI * (1 - (2 * y) / n))) / DEG;

/** Decodes a tile PNG; throws unless it is a complete 256 x 256 image. */
function decodeTile(buf: Buffer): PNG {
  const png = PNG.sync.read(buf);
  if (png.width !== TILE || png.height !== TILE) {
    throw new Error(`tile is ${png.width} x ${png.height}, expected ${TILE} x ${TILE}`);
  }
  return png;
}

/** Returns the decoded tile, from the cache or downloaded with curl (through the environment's proxy). */
function loadTile(x: number, y: number): PNG {
  const path = join(CACHE_DIR, String(ZOOM), String(x), `${y}.png`);
  if (existsSync(path)) return decodeTile(readFileSync(path));

  mkdirSync(dirname(path), { recursive: true });
  const url = TILE_URL.replace('{z}', String(ZOOM)).replace('{x}', String(x)).replace('{y}', String(y));
  const part = `${path}.part`;
  let lastError: unknown;
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    try {
      execFileSync('curl', ['--silent', '--show-error', '--fail', '--max-time', '120', '--output', part, url], {
        stdio: ['ignore', 'ignore', 'pipe'],
      });
      const png = decodeTile(readFileSync(part));
      renameSync(part, path);
      console.log(`downloaded ${ZOOM}/${x}/${y}`);
      return png;
    } catch (err) {
      lastError = err;
      rmSync(part, { force: true });
      console.warn(`tile ${ZOOM}/${x}/${y} attempt ${attempt}/${MAX_ATTEMPTS} failed: ${String(err).split('\n')[0]}`);
    }
  }
  throw new Error(`tile ${ZOOM}/${x}/${y} failed after ${MAX_ATTEMPTS} attempts`, { cause: lastError });
}

function bake(): void {
  const x0 = lonToTileX(BOX.west);
  const x1 = lonToTileX(BOX.east);
  const y0 = latToTileY(BOX.north);
  const y1 = latToTileY(BOX.south);
  const nx = x1 - x0 + 1;
  const ny = y1 - y0 + 1;
  const W = nx * TILE;
  const H = ny * TILE;
  console.log(`tiles x ${x0}..${x1}, y ${y0}..${y1}: ${nx} x ${ny}, raster ${W} x ${H}`);

  const out = Buffer.alloc(W * H * 2);
  let minDm = Infinity;
  let maxDm = -Infinity;
  for (let ty = 0; ty < ny; ty++) {
    for (let tx = 0; tx < nx; tx++) {
      const { data } = loadTile(x0 + tx, y0 + ty);
      for (let py = 0; py < TILE; py++) {
        for (let px = 0; px < TILE; px++) {
          const k = (py * TILE + px) * 4;
          const metres = data[k] * 256 + data[k + 1] + data[k + 2] / 256 - 32768;
          const dm = Math.round(metres * 10);
          if (dm < 0 || dm > 0xffff) {
            throw new Error(`elevation ${metres} m in tile ${x0 + tx}/${y0 + ty} does not fit Uint16 decimetres`);
          }
          const col = tx * TILE + px;
          const row = ty * TILE + py; // row 0 is the northern edge
          out.writeUInt16LE(dm, (row * W + col) * 2);
          if (dm < minDm) minDm = dm;
          if (dm > maxDm) maxDm = dm;
        }
      }
    }
  }

  const centreLat = (BOX.north + BOX.south) / 2;
  const meta: MapMeta = {
    W,
    H,
    lonW: tileXToLon(x0),
    lonE: tileXToLon(x1 + 1),
    latN: tileYToLat(y0),
    latS: tileYToLat(y1 + 1),
    mPerPx: (EQUATOR_M * Math.cos(centreLat * DEG)) / n / TILE,
    minElev: minDm / 10,
    maxElev: maxDm / 10,
    source: SOURCE,
  };

  mkdirSync(OUT_DIR, { recursive: true });
  writeFileSync(join(OUT_DIR, 'height.bin'), out);
  writeFileSync(join(OUT_DIR, 'meta.json'), `${JSON.stringify(meta, null, 2)}\n`);
  console.log(`wrote public/data/height.bin and meta.json:`, meta);
}

bake();
