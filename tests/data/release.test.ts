// The released data set (npm run bake:release): public/data (or GARMISCH_DATA_DIR's) as a whole, its credits, the size
// caps and tools/bake/reports/release.json. What belongs to the set is worked out here from the indexes, not by the
// release tool's own list.
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, symlinkSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test } from 'vitest';
import {
  tileKey, type Attribution, type BuildingIndex, type MapFeatures, type MapMeta, type TerrainIndex, type TreeIndex,
} from '../../src/data/formats';
import { checkSnowStartMeta } from '../../src/data/load';
import { creditLines } from '../../src/ui/attribution';
import { mapTexturesProblem } from '../../tools/android/checkMapTextures';
import { DATA_DIR, TERRAIN_REPORTS_DIR } from '../../tools/bake/lib/dataDir';

const read = <T>(rel: string): T => JSON.parse(readFileSync(join(DATA_DIR, rel), 'utf8')) as T;
interface Release {
  format: string; totalBytes: number; sizes: { what: string; files: number; bytes: number }[]; sha256: Record<string, string>;
}
const release = (): Release => {
  const path = join(TERRAIN_REPORTS_DIR, 'release.json');
  if (!existsSync(path)) throw new Error(`${path} is missing: run npm run bake:release first`);
  return JSON.parse(readFileSync(path, 'utf8')) as Release;
};
/** Every file of the set in dir, NOTICE.md (tracked in git) aside, with '/' between folders; a link is what it leads to. */
const files = (dir = DATA_DIR): string[] => {
  const under = (at: string): string[] => readdirSync(join(dir, at)).flatMap((name) => {
    const rel = at + name;
    return statSync(join(dir, rel)).isDirectory() ? under(`${rel}/`) : [rel];
  });
  return under('').filter((f) => f !== 'NOTICE.md').sort();
};

test('attribution lists every source used', () => {
  const a = read<Attribution>('attribution.json');
  expect(a.format).toBe('garmisch-attribution-1');
  expect(a.lines.map((l) => l.id)).toEqual(['bvv', 'osm', 'copernicus', 'dwd']);
  const text = Object.fromEntries(a.lines.map((l) => [l.id, l.text]));
  expect(text.bvv).toMatch(/Bayerische Vermessungsverwaltung – www\.geodaten\.bayern\.de.*CC BY 4\.0.*simplified/);
  expect(text.osm).toMatch(/© OpenStreetMap contributors, ODbL/);
  // The two notices of the Copernicus DEM's licence (INFO/eula_F.pdf, article 6 b and c).
  expect(text.copernicus).toContain('produced using Copernicus WorldDEM-30 © DLR e.V. 2010-2014 and © Airbus Defence and Space GmbH '
    + '2014-2018 provided under COPERNICUS by the European Union and ESA; all rights reserved.');
  expect(text.copernicus).toContain('The organisations in charge of the Copernicus programme by law or by delegation do not incur any '
    + 'liability for any use of the Copernicus WorldDEM-30.');
  expect(text.dwd).toMatch(/Deutscher Wetterdienst \(DWD\), CC BY 4\.0, via Bright Sky/);
  expect(a.lines.map((l) => new URL(l.url).protocol)).toEqual(a.lines.map(() => 'https:'));
  // Copernicus is a source: the terrain bake reports how many level-2 samples are its alone; the snow start is DWD's.
  const terrain = JSON.parse(readFileSync(join(TERRAIN_REPORTS_DIR, 'terrain.json'), 'utf8')) as { blend: { level2: { copernicus: number } } };
  expect(terrain.blend.level2.copernicus).toBeGreaterThan(0);
  expect(existsSync(join(DATA_DIR, 'snow/start.json'))).toBe(true);
  // The app shows them (and the weather credit once), and needs no built-in line.
  const shown = creditLines(a);
  expect(shown.builtIn).toEqual([]);
  expect(shown.lines.slice(0, 3)).toEqual([text.bvv, text.osm, text.copernicus]);
  expect(shown.lines.filter((l) => /Wetterdienst/.test(l))).toHaveLength(1);
});

test('every file is referenced and none is missing', () => {
  const terrain = read<TerrainIndex>('terrain/index.json');
  const buildings = read<BuildingIndex>('buildings/index.json');
  const trees = read<TreeIndex>('trees/index.json');
  const snow = checkSnowStartMeta('snow/start.json', read('snow/start.json'));
  const expected = [
    'map.json', 'attribution.json', 'features.json', 'landcover.zl', 'mapTextures.zl', 'terrain/index.json', 'terrain/logic.bin',
    ...terrain.tiles.flatMap(([level, tx, tz, , , mask]) => [`terrain/${level}/${tileKey(tx, tz)}.bin`,
      ...(mask ? [`terrain/${level}/${tileKey(tx, tz)}.mask.zl`] : [])]),
    'buildings/index.json', ...buildings.chunks.map((c) => `buildings/${c.key}.bin`),
    'trees/index.json', ...trees.chunks.map(([tx, tz]) => `trees/${tileKey(tx, tz)}.bin`),
    'snow/grid.zl', 'snow/start.json', 'snow/start/current.zl', 'snow/start/rows.json.gz', 'snow/start/frame.bin',
    ...snow.keep.map((k) => `snow/start/snap-${k.id}.zl`),
  ].sort();
  expect(files()).toEqual(expected);
});

test('what the files refer to is there: lifts, stations, buildings; the baked textures apply', () => {
  const f = read<MapFeatures>('features.json');
  const { matches, chunks } = read<BuildingIndex>('buildings/index.json');
  const ids = new Set([...f.stations, ...f.pois].map((p) => p.id));
  const count = new Map(chunks.map((c) => [c.key, c.buildings]));
  expect(Object.keys(matches).filter((id) => !ids.has(id))).toEqual([]);
  expect(Object.entries(matches).filter(([, m]) => !(m.index < (count.get(m.chunk) ?? 0)))).toEqual([]);
  expect(mapTexturesProblem(DATA_DIR)).toBeNull();
});

test('size', () => {
  const size = (which: (f: string) => boolean) => {
    const of = files().filter(which);
    return { files: of.length, bytes: of.reduce((s, f) => s + statSync(join(DATA_DIR, f)).size, 0) };
  };
  expect(size(() => true).bytes).toBeLessThanOrEqual(250_000_000);
  expect(size((f) => /^terrain\/\d\/\d+_\d+\.bin$/.test(f))).toEqual({ files: 696, bytes: 93_376_752 });
  expect(size((f) => f === 'terrain/logic.bin').bytes).toBe(10_485_760);
  const CAPS: [string, (f: string) => boolean, number][] = [
    ['masks', (f) => f.endsWith('.mask.zl'), 20e6], ['land cover', (f) => f === 'landcover.zl', 4e6],
    ['map textures', (f) => f === 'mapTextures.zl', 8e6], ['features', (f) => f === 'features.json', 6e6],
    ['buildings', (f) => /^buildings\/.*\.bin$/.test(f), 60e6], ['trees', (f) => /^trees\/.*\.bin$/.test(f), 40e6],
    ['snow', (f) => f.startsWith('snow/'), 40e6],
    ['indexes', (f) => /^(map|attribution|(terrain|buildings|trees)\/index)\.json$/.test(f), 0.5e6],
  ];
  for (const [what, which, cap] of CAPS) {
    expect(size(which).bytes, what).toBeGreaterThan(0);
    expect(size(which).bytes, what).toBeLessThanOrEqual(cap);
  }
  // The report's table is the whole set.
  const r = release();
  expect(r.totalBytes).toBe(size(() => true).bytes);
  expect(r.sizes.reduce((s, x) => s + x.bytes, 0)).toBe(r.totalBytes);
  expect(r.sizes.reduce((s, x) => s + x.files, 0)).toBe(files().length);
});

test('formats', () => {
  const FORMATS: Record<string, string> = {
    'map.json': 'garmisch-map-2', 'attribution.json': 'garmisch-attribution-1', 'features.json': 'garmisch-features-1',
    'terrain/index.json': 'garmisch-terrain-1', 'buildings/index.json': 'garmisch-buildings-1', 'trees/index.json': 'garmisch-trees-1',
  };
  for (const [f, format] of Object.entries(FORMATS)) expect(read<{ format: string }>(f).format, f).toBe(format);
  const m = read<MapMeta>('map.json');
  expect(m).toMatchObject({ W: 2048, H: 2560, mPerPx: 10, originE: 656240, originN: 5259800, utmZone: 32 });
  expect(m.maxElev).toBeGreaterThan(2950);
  expect(m.minElev).toBeLessThan(700);
  expect(checkSnowStartMeta('snow/start.json', read('snow/start.json')).provisional).toEqual([]);
});

// Every bake is a pure function of its sources, so the same sources and tools give these bytes again: npm run bake:all.
test('the set is the released one: every file has the sha-256 release.json gives', () => {
  const r = release();
  expect(r.format).toBe('garmisch-release-1');
  const now = Object.fromEntries(files().map((f) => [f, createHash('sha256').update(readFileSync(join(DATA_DIR, f))).digest('hex')]));
  const differ = [...new Set([...Object.keys(r.sha256), ...Object.keys(now)])].filter((f) => r.sha256[f] !== now[f]).sort();
  expect(differ).toEqual([]);
});

test('release.json names no place of the machine that baked it', () => {
  expect(readFileSync(join(TERRAIN_REPORTS_DIR, 'release.json'), 'utf8')).not.toMatch(/\/(home|Users|tmp|root)\//);
});

// public/data may hold links into a set shared by several worktrees (tools/data-links.sh): folders among them.
test('a linked folder is a folder: the files are those in it', () => {
  const root = join(import.meta.dirname, '../../.cache');
  mkdirSync(root, { recursive: true });
  const dir = mkdtempSync(join(root, 'release-links-'));
  try {
    for (const f of readdirSync(DATA_DIR)) symlinkSync(realpathSync(join(DATA_DIR, f)), join(dir, f));
    expect(files(dir)).toEqual(files());
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
