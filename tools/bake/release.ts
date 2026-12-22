/**
 * Finishes the baked data set (npm run bake:release, the last stage of npm run bake:all): checks the whole of
 * public/data, then writes attribution.json, removes the files of the first map (height.bin, meta.json) and writes
 * tools/bake/reports/release.json: the size table and the sha-256 of every file (or, with GARMISCH_DATA_DIR=<dir>, on
 * <dir> and into <dir>/../reports). Nothing is written or removed before everything has been checked.
 *
 * The folder may hold links into a set kept elsewhere (tools/data-links.sh). Such a set is read, never written: when
 * attribution.json is a link out of the folder and not already these credits, it fails.
 *
 * It fails when a file the indexes name is missing, when one they do not name lies in the folder, when mapTextures.zl
 * was baked from another logic grid or land cover, or when a part is over its size cap. NOTICE.md, tracked in git, is
 * not part of the set. A pure function of the folder: a set baked again from the same sources gives the same
 * release.json, which is how two bakes, or two copies of the set, are compared.
 */
import { createHash } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { tileKey, type Attribution, type BuildingIndex, type TerrainIndex, type TreeIndex } from '../../src/data/formats';
import { checkSnowStartMeta } from '../../src/data/load';
import { mapTexturesProblem } from '../android/checkMapTextures';
import { DATA_DIR, TERRAIN_REPORTS_DIR } from './lib/dataDir';

/**
 * What the Copernicus DEM's licence (the GLO-30 tiles' INFO/eula_F.pdf) asks of maps made from it: 6 (b) the notice for
 * adapted data, 6 (c) the sentence on liability "in a licence or any legal warning or notice covering their
 * distribution".
 */
const COPERNICUS_LICENCE = {
  url: 'https://copernicus-dem-30m.s3.amazonaws.com/Copernicus_DSM_COG_10_N47_00_E011_00_DEM/INFO/eula_F.pdf',
  md5: 'cbe4c15f0b316b4ba78addc2eee88022',
  notice: 'produced using Copernicus WorldDEM-30 © DLR e.V. 2010-2014 and © Airbus Defence and Space GmbH 2014-2018 provided under '
    + 'COPERNICUS by the European Union and ESA; all rights reserved',
  liability: 'The organisations in charge of the Copernicus programme by law or by delegation do not incur any liability for any use '
    + 'of the Copernicus WorldDEM-30',
};

export const ATTRIBUTION: Attribution = {
  format: 'garmisch-attribution-1',
  lines: [
    { id: 'bvv', text: 'Terrain and 3D buildings: Bayerische Vermessungsverwaltung – www.geodaten.bayern.de, licence CC BY 4.0. '
      + 'Resampled, merged and simplified for this map.', url: 'https://www.geodaten.bayern.de' },
    { id: 'osm', text: 'Pistes, lifts, huts, forest, water and roads: © OpenStreetMap contributors, ODbL.', url: 'https://www.openstreetmap.org/copyright' },
    { id: 'copernicus', text: `Terrain outside Bavaria ${COPERNICUS_LICENCE.notice}. ${COPERNICUS_LICENCE.liability}.`,
      url: 'https://spacedata.copernicus.eu' },
    { id: 'dwd', text: 'Snow at the start: modelled from station and forecast data of Deutscher Wetterdienst (DWD), CC BY 4.0, via Bright Sky '
      + 'and opendata.dwd.de.', url: 'https://www.dwd.de' },
  ],
};

/** Files of the first map (30 m heights), which nothing reads any more. */
const LEGACY = ['height.bin', 'meta.json'];
const NOTICE = 'NOTICE.md';
const CREDITS = 'attribution.json';
/** The files that name the others. */
const INDEXES = ['terrain/index.json', 'buildings/index.json', 'trees/index.json', 'snow/start.json'];

/** The parts of the set: which files, and the caps on their number and size (bytes; `exact` sizes follow from the format). */
const PARTS: { what: string; is: RegExp; maxBytes: number; maxFiles?: number; exact?: boolean }[] = [
  { what: 'terrain tiles', is: /^terrain\/\d+\/\d+_\d+\.bin$/, maxBytes: 93_376_752, maxFiles: 696, exact: true },
  { what: 'terrain/logic.bin', is: /^terrain\/logic\.bin$/, maxBytes: 10_485_760, exact: true },
  { what: 'masks', is: /\.mask\.zl$/, maxBytes: 20_000_000, maxFiles: 420 },
  { what: 'landcover.zl', is: /^landcover\.zl$/, maxBytes: 4_000_000 },
  { what: 'mapTextures.zl', is: /^mapTextures\.zl$/, maxBytes: 8_000_000 },
  { what: 'features.json', is: /^features\.json$/, maxBytes: 6_000_000 },
  { what: 'buildings', is: /^buildings\/\d+_\d+\.bin$/, maxBytes: 60_000_000 },
  { what: 'trees', is: /^trees\/\d+_\d+\.bin$/, maxBytes: 40_000_000 },
  { what: 'snow', is: /^snow\//, maxBytes: 40_000_000 },
  { what: 'indexes, map.json, attribution.json', is: /^((map|attribution)|(terrain|buildings|trees)\/index)\.json$/, maxBytes: 500_000 },
];
const MAX_TOTAL_BYTES = 250_000_000;

/** The files the indexes in dir name, sorted. */
export function referencedFiles(dir: string): string[] {
  const read = <T>(rel: string): T => JSON.parse(readFileSync(join(dir, rel), 'utf8')) as T;
  const files = ['map.json', 'attribution.json', 'features.json', 'landcover.zl', 'mapTextures.zl', 'terrain/index.json', 'terrain/logic.bin',
    'buildings/index.json', 'trees/index.json', 'snow/grid.zl', 'snow/start.json', 'snow/start/current.zl', 'snow/start/rows.json.gz',
    'snow/start/frame.bin'];
  for (const [level, tx, tz, , , mask] of read<TerrainIndex>('terrain/index.json').tiles) {
    files.push(`terrain/${level}/${tileKey(tx, tz)}.bin`);
    if (mask) files.push(`terrain/${level}/${tileKey(tx, tz)}.mask.zl`);
  }
  for (const c of read<BuildingIndex>('buildings/index.json').chunks) files.push(`buildings/${c.key}.bin`);
  for (const [tx, tz] of read<TreeIndex>('trees/index.json').chunks) files.push(`trees/${tileKey(tx, tz)}.bin`);
  for (const { id } of checkSnowStartMeta('snow/start.json', read('snow/start.json')).keep) files.push(`snow/start/snap-${id}.zl`);
  return files.sort();
}

/** The files in dir, sorted, with '/' between folders. A link counts as what it leads to: a folder's files are in it. */
function filesIn(dir: string): string[] {
  const out: string[] = [];
  const walk = (at: string): void => {
    for (const name of readdirSync(join(dir, at))) {
      const rel = at ? `${at}/${name}` : name;
      if (statSync(join(dir, rel), { throwIfNoEntry: false })?.isDirectory()) walk(rel);
      else out.push(rel);
    }
  };
  walk('');
  return out.sort();
}

/** Whether rel, in dir, is a link that leads out of dir (or to nothing). */
function leadsOut(dir: string, rel: string): boolean {
  const path = join(dir, rel);
  if (!lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink()) return false;
  return !existsSync(path) || !realpathSync(path).startsWith(realpathSync(dir) + sep);
}

function refuse(problems: string[]): never {
  throw new Error(`the data set is not releasable:\n  ${problems.slice(0, 30).join('\n  ')}${problems.length > 30 ? `\n  … ${problems.length} in all` : ''}`);
}

export function releaseData(): void {
  const noIndex = INDEXES.filter((f) => !existsSync(join(DATA_DIR, f)));
  if (noIndex.length > 0) refuse(noIndex.map((f) => `${f} is missing`));

  // The credits as they will be: checked and measured with the rest, written last.
  const credits = Buffer.from(`${JSON.stringify(ATTRIBUTION, null, 2)}\n`);
  const creditsPath = join(DATA_DIR, CREDITS);
  const writeCredits = !existsSync(creditsPath) || !readFileSync(creditsPath).equals(credits);

  const problems: string[] = [];
  const referenced = referencedFiles(DATA_DIR);
  const known = new Set(referenced);
  const files = [...new Set([...filesIn(DATA_DIR).filter((f) => f !== NOTICE && !LEGACY.includes(f)), CREDITS])].sort();
  if (writeCredits && leadsOut(DATA_DIR, CREDITS)) problems.push(`${CREDITS} is a link out of the folder, to other credits or to nothing: release the set it leads to`);
  problems.push(...referenced.filter((f) => f !== CREDITS && !existsSync(join(DATA_DIR, f))).map((f) => `${f} is missing`),
    ...files.filter((f) => !known.has(f)).map((f) => `${f} belongs to nothing`));
  const textures = mapTexturesProblem(DATA_DIR);
  if (textures && !problems.includes(textures)) problems.push(textures);

  const sha256: Record<string, string> = {};
  const sizes = PARTS.map(({ what, maxBytes }) => ({ what, files: 0, bytes: 0, maxBytes }));
  for (const f of files) {
    if (f !== CREDITS && !existsSync(join(DATA_DIR, f))) continue;      // a link to nothing: said above
    const bytes = f === CREDITS ? credits : readFileSync(join(DATA_DIR, f));
    sha256[f] = createHash('sha256').update(bytes).digest('hex');
    const part = PARTS.findIndex((p) => p.is.test(f));
    if (part < 0) { problems.push(`${f} is in no part of the size table`); continue; }
    sizes[part].files++;
    sizes[part].bytes += bytes.length;
  }
  PARTS.forEach((p, i) => {
    const { files: n, bytes } = sizes[i];
    if (bytes > p.maxBytes || (p.exact && bytes !== p.maxBytes)) problems.push(`${p.what}: ${bytes} bytes, ${p.exact ? 'expected' : 'at most'} ${p.maxBytes}`);
    if (p.maxFiles !== undefined && n > p.maxFiles) problems.push(`${p.what}: ${n} files, at most ${p.maxFiles}`);
  });
  const totalBytes = sizes.reduce((s, r) => s + r.bytes, 0);
  if (totalBytes > MAX_TOTAL_BYTES) problems.push(`${totalBytes} bytes in all, at most ${MAX_TOTAL_BYTES}`);
  if (problems.length > 0) refuse(problems);

  if (writeCredits) writeFileSync(creditsPath, credits);
  for (const f of LEGACY) rmSync(join(DATA_DIR, f), { force: true });

  mkdirSync(TERRAIN_REPORTS_DIR, { recursive: true });
  const report = { format: 'garmisch-release-1', totalBytes, maxTotalBytes: MAX_TOTAL_BYTES, sizes, copernicusLicence: COPERNICUS_LICENCE, sha256 };
  writeFileSync(join(TERRAIN_REPORTS_DIR, 'release.json'), `${JSON.stringify(report, null, 1)}\n`);
  for (const r of sizes) console.log(`${r.what.padEnd(36)} ${String(r.files).padStart(5)} files ${String(r.bytes).padStart(12)} bytes`);
  console.log(`${'total'.padEnd(36)} ${String(files.length).padStart(5)} files ${String(totalBytes).padStart(12)} bytes (cap ${MAX_TOTAL_BYTES})`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    releaseData();
  } catch (err) {
    console.error((err as Error).message);
    process.exitCode = 1;
  }
}
