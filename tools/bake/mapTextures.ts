/**
 * Bakes the terrain's whole-map textures (npm run bake:map-textures): public/data/mapTextures.zl, the bytes of
 * src/terrain/terrainMaterial.ts buildMapTextures (classification steepness, the slope snow paint ends by, openness to
 * the sky, the far town's shares) from public/data/map.json, terrain/logic.bin and landcover.zl (when there is one), so
 * the app reads them instead of computing them for seconds before its first frame (format: src/terrain/mapTextures.ts).
 * Run it after bake:pyramid (logic.bin) and bake:trees (landcover.zl), and after a change to buildMapTextures (which
 * bumps MAP_TEXTURES_VERSION): the app computes the textures, with a warning, while the file does not match its data.
 * With GARMISCH_DATA_DIR=<dir> it reads and writes <dir>. A pure function of its inputs: re-running gives the same file.
 */
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { constants, deflateSync, inflateSync } from 'node:zlib';
import type { MapMeta } from '../../src/data/formats';
import { Heightfield } from '../../src/geo/heightfield';
import { encodeMapTextures, inputsHash } from '../../src/terrain/mapTextures';
import { mapTextureData } from '../../src/terrain/terrainMaterial';
import { DATA_DIR } from './lib/dataDir';

/** The file's bytes (deflated) for this map, logic grid and land cover (inflated; null: none). */
export function mapTexturesFile(meta: MapMeta, logic: Uint16Array, landcover: Uint8Array | null): Buffer {
  const data = mapTextureData(new Heightfield(meta, logic), landcover);
  return deflateSync(encodeMapTextures(data, meta.W, meta.H, inputsHash(logic, landcover), landcover !== null),
    // (filtered: the planes are prediction residues, small values near 0)
    { level: 9, strategy: constants.Z_FILTERED });
}

/** Reads the map, logic grid and land cover in dir and writes dir/mapTextures.zl; returns its size in bytes. */
export function bakeMapTextures(dir = DATA_DIR): number {
  const meta = JSON.parse(readFileSync(join(dir, 'map.json'), 'utf8')) as MapMeta;
  const bytes = readFileSync(join(dir, 'terrain/logic.bin'));
  // a copy: aligned for the Uint16Array
  const logic = new Uint16Array(new Uint8Array(bytes).buffer);
  if (logic.length !== meta.W * meta.H) throw new Error(`terrain/logic.bin holds ${logic.length} cells, map.json says ${meta.W} x ${meta.H}`);
  const lcPath = join(dir, 'landcover.zl');
  const landcover = existsSync(lcPath) ? new Uint8Array(inflateSync(readFileSync(lcPath))) : null;
  if (landcover && landcover.length !== meta.W * meta.H * 2) throw new Error(`landcover.zl holds ${landcover.length} bytes, expected ${meta.W * meta.H * 2}`);
  const out = mapTexturesFile(meta, logic, landcover);
  writeFileSync(join(dir, 'mapTextures.zl'), out);
  return out.length;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const t0 = performance.now();
    const size = bakeMapTextures();
    console.log(`mapTextures.zl: ${size} bytes in ${((performance.now() - t0) / 1000).toFixed(1)} s (${DATA_DIR})`);
  } catch (err) {
    console.error(err);
    process.exitCode = 1;
  }
}
