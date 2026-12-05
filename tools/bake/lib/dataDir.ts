/**
 * Where the terrain bake writes and the data tests read. Default: public/data, with the bake's reports in
 * tools/bake/reports. GARMISCH_DATA_DIR=<dir> sends both elsewhere, to bake beside a live public/data without touching
 * it: the data goes to <dir>, the reports to <dir>/../reports. Copy them into place to adopt that bake.
 */
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
const override = process.env.GARMISCH_DATA_DIR;

export const DATA_DIR = override ? resolve(override) : join(ROOT, 'public/data');
export const TERRAIN_REPORTS_DIR = override ? resolve(override, '..', 'reports') : join(ROOT, 'tools/bake/reports');
