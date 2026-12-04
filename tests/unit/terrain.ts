import { readFileSync } from 'node:fs';
import { Heightfield } from '../../src/geo/heightfield';
import type { MapMeta } from '../../src/geo/projection';

// Reads the committed bake output in public/data/ into a Heightfield for tests.
export const meta: MapMeta = JSON.parse(readFileSync(new URL('../../public/data/meta.json', import.meta.url), 'utf8'));
export const bytes = readFileSync(new URL('../../public/data/height.bin', import.meta.url));
export const samples = new Uint16Array(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.length));
export const hf = new Heightfield(meta, samples);
