/**
 * Checks that a data folder's mapTextures.zl is there and applies to its map, logic grid and land cover: what the app
 * checks before it takes the file (src/terrain/mapTextures.ts decodeMapTextures). Without it, or with a stale one, the
 * app computes the textures at start-up instead, seconds before its first frame on a phone, which the bake removes.
 * Used by `npm run android:build` (on public/data, before building) and tools/android/verify-apk.sh (on the APK's own
 * data). Usage: tsx tools/android/checkMapTextures.ts <data dir>. Exits 1, saying why, when the file does not apply.
 */
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { inflateSync } from 'node:zlib';
import type { MapMeta } from '../../src/data/formats';
import { inputsHash, MAP_TEXTURES_VERSION, readMapTexturesHeader } from '../../src/terrain/mapTextures';

/** Why the folder's mapTextures.zl does not apply, or null when it does. */
export function mapTexturesProblem(dir: string): string | null {
  const path = (rel: string) => join(dir, rel);
  if (!existsSync(path('mapTextures.zl'))) return 'mapTextures.zl is missing';
  for (const rel of ['map.json', 'terrain/logic.bin']) if (!existsSync(path(rel))) return `${rel} is missing`;
  const meta = JSON.parse(readFileSync(path('map.json'), 'utf8')) as MapMeta;
  const logic = new Uint16Array(new Uint8Array(readFileSync(path('terrain/logic.bin'))).buffer);
  const landcover = existsSync(path('landcover.zl')) ? new Uint8Array(inflateSync(readFileSync(path('landcover.zl')))) : null;
  let bytes: Uint8Array;
  try {
    bytes = new Uint8Array(inflateSync(readFileSync(path('mapTextures.zl'))));
  } catch (e) {
    return `mapTextures.zl is not a zlib stream (${(e as Error).message})`;
  }
  const h = readMapTexturesHeader(bytes);
  if (typeof h === 'string') return `mapTextures.zl: ${h}`;
  if (h.version !== MAP_TEXTURES_VERSION) return `mapTextures.zl is version ${h.version}, the app's is ${MAP_TEXTURES_VERSION}`;
  if (h.W !== meta.W || h.H !== meta.H) return `mapTextures.zl is ${h.W} x ${h.H}, the map ${meta.W} x ${meta.H}`;
  if (h.withLandcover !== (landcover !== null)) return h.withLandcover ? 'mapTextures.zl was baked with a land cover the data does not hold' : 'mapTextures.zl was baked without the land cover';
  if (h.hash !== inputsHash(logic, landcover)) return 'mapTextures.zl was baked from another logic grid or land cover (stale)';
  return null;
}

if (process.argv[1]?.endsWith('checkMapTextures.ts')) {
  const dir = process.argv[2];
  if (!dir) {
    console.error('usage: tsx tools/android/checkMapTextures.ts <data dir>');
    process.exit(2);
  }
  const problem = mapTexturesProblem(dir);
  if (problem) {
    console.error(`FAIL: ${problem} in ${dir} (run: npm run bake:map-textures)`);
    process.exit(1);
  }
  console.log(`mapTextures.zl applies to ${dir}`);
}
