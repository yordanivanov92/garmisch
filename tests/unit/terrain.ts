import { existsSync, readFileSync } from 'node:fs';
import type { MapMeta } from '../../src/data/formats';
import { Heightfield } from '../../src/geo/heightfield';
import { halfResolution } from '../../src/terrain/terrainView';

// Reads the baked map in public/data/ (map.json and the logic grid terrain/logic.bin) into a Heightfield for tests.
const MAP_URL = new URL('../../public/data/map.json', import.meta.url);
const LOGIC_URL = new URL('../../public/data/terrain/logic.bin', import.meta.url);
for (const [name, url] of [['public/data/map.json', MAP_URL], ['public/data/terrain/logic.bin', LOGIC_URL]] as const) {
  if (!existsSync(url)) {
    throw new Error(`${name} is missing: these tests need the real baked map. Copy the bake's map.json and terrain/ into public/data/.`);
  }
}
export const meta: MapMeta = JSON.parse(readFileSync(MAP_URL, 'utf8'));
export const bytes = readFileSync(LOGIC_URL);
export const samples = new Uint16Array(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.length));
export const hf = new Heightfield(meta, samples);
/** The copy of the logic grid the terrain view draws, as the app makes it. */
export const drawn = halfResolution(hf);
