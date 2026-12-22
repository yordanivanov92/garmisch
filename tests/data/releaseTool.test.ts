// npm run bake:release (tools/bake/release.ts) as a command, on scratch folders made of links into the baked set: the
// shape public/data has in a worktree that shares one set (tools/data-links.sh). What it must find, and that it neither
// writes nor deletes anything before everything has been checked, nor writes through a link out of its folder.
import { spawnSync } from 'node:child_process';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, test } from 'vitest';
import { DATA_DIR, TERRAIN_REPORTS_DIR } from '../../tools/bake/lib/dataDir';

const ROOT = join(import.meta.dirname, '../..');
let work: string;
let dir: string;

/** Links to everything in from but `except`, in to. */
function linkAll(from: string, to: string, except: string[] = []): void {
  mkdirSync(to, { recursive: true });
  for (const f of readdirSync(from)) if (!except.includes(f)) symlinkSync(realpathSync(join(from, f)), join(to, f));
}
/** Replaces the link to a folder by a real folder of links to all it holds but `except`. */
function open(name: string, except: string[]): void {
  unlinkSync(join(dir, name));
  linkAll(join(DATA_DIR, name), join(dir, name), except);
}
const release = () => {
  const r = spawnSync(join(ROOT, 'node_modules/.bin/tsx'), [join(ROOT, 'tools/bake/release.ts')],
    { cwd: ROOT, env: { ...process.env, GARMISCH_DATA_DIR: dir }, encoding: 'utf8' });
  return { ok: r.status === 0, said: r.stdout + r.stderr };
};
const report = () => join(work, 'reports/release.json');

beforeEach(() => {
  mkdirSync(join(ROOT, '.cache'), { recursive: true });
  work = mkdtempSync(join(ROOT, '.cache/release-test-'));
  dir = join(work, 'data');
  linkAll(DATA_DIR, dir, ['NOTICE.md']);
});
afterEach(() => rmSync(work, { recursive: true, force: true }));

test('a folder of links to the set is the same set', () => {
  const r = release();
  expect(r.said).not.toMatch(/EISDIR/);
  expect(r.ok, r.said).toBe(true);
  expect(readFileSync(report(), 'utf8')).toBe(readFileSync(join(TERRAIN_REPORTS_DIR, 'release.json'), 'utf8'));
  // The credits were there already: the link stays a link.
  expect(lstatSync(join(dir, 'attribution.json')).isSymbolicLink()).toBe(true);
});

test('the credits are written and the first map\'s files deleted once the rest is found whole', () => {
  unlinkSync(join(dir, 'attribution.json'));
  writeFileSync(join(dir, 'height.bin'), 'old');
  // A legacy file that is a link: the link goes, what it leads to stays.
  writeFileSync(join(work, 'kept.json'), 'old');
  symlinkSync(join(work, 'kept.json'), join(dir, 'meta.json'));
  const r = release();
  expect(r.ok, r.said).toBe(true);
  expect(readFileSync(join(dir, 'attribution.json'), 'utf8')).toBe(readFileSync(join(DATA_DIR, 'attribution.json'), 'utf8'));
  expect(readdirSync(dir).filter((f) => ['height.bin', 'meta.json'].includes(f))).toEqual([]);
  expect(readFileSync(join(work, 'kept.json'), 'utf8')).toBe('old');
  expect(readFileSync(report(), 'utf8')).toBe(readFileSync(join(TERRAIN_REPORTS_DIR, 'release.json'), 'utf8'));
});

test.each([['terrain', 'index.json'], ['buildings', 'index.json'], ['trees', 'index.json'], ['snow', 'start.json']])(
  'without %s/%s: said to be missing, and nothing written or deleted', (folder, index) => {
    open(folder, [index]);
    unlinkSync(join(dir, 'attribution.json'));
    writeFileSync(join(dir, 'height.bin'), 'old');
    const r = release();
    expect(r.ok).toBe(false);
    expect(r.said).toContain(`${folder}/${index} is missing`);
    expect(existsSync(join(dir, 'attribution.json'))).toBe(false);
    expect(readFileSync(join(dir, 'height.bin'), 'utf8')).toBe('old');
    expect(existsSync(report())).toBe(false);
  });

test('a tile missing or too many: nothing written or deleted', () => {
  const tile = readdirSync(join(DATA_DIR, 'trees')).find((f) => f.endsWith('.bin'))!;
  open('trees', [tile]);
  writeFileSync(join(dir, 'trees/stray.bin'), 'x');
  unlinkSync(join(dir, 'attribution.json'));
  writeFileSync(join(dir, 'height.bin'), 'old');
  const r = release();
  expect(r.ok).toBe(false);
  expect(r.said).toContain(`trees/${tile} is missing`);
  expect(r.said).toContain('trees/stray.bin belongs to nothing');
  expect(existsSync(join(dir, 'attribution.json'))).toBe(false);
  expect(existsSync(join(dir, 'height.bin'))).toBe(true);
  expect(existsSync(report())).toBe(false);
});

test('it does not write through a link out of its folder: other credits there, or a link to nothing', () => {
  const there = join(work, 'shared-attribution.json');
  for (const before of ['{"lines":[]}\n', null]) {
    unlinkSync(join(dir, 'attribution.json'));
    if (before === null) rmSync(there, { force: true });
    else writeFileSync(there, before);
    symlinkSync(there, join(dir, 'attribution.json'));
    const r = release();
    expect(r.ok, `${before}`).toBe(false);
    expect(r.said).toMatch(/attribution\.json is a link out of the folder/);
    expect(existsSync(there) ? readFileSync(there, 'utf8') : null).toBe(before);
    expect(existsSync(report())).toBe(false);
  }
});
