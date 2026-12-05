import { readFileSync } from 'node:fs';
import type { MapMeta } from '../../src/data/formats';
import { Heightfield } from '../../src/geo/heightfield';
import { halfResolution } from '../../src/terrain/terrainView';

// Reads the baked map in public/data/ (map.json and the logic grid terrain/logic.bin) into a Heightfield for tests.
export const meta: MapMeta = JSON.parse(readFileSync(new URL('../../public/data/map.json', import.meta.url), 'utf8'));
export const bytes = readFileSync(new URL('../../public/data/terrain/logic.bin', import.meta.url));
export const samples = new Uint16Array(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.length));
export const hf = new Heightfield(meta, samples);
/** The copy of the logic grid the terrain view draws, as the app makes it. */
export const drawn = halfResolution(hf);
