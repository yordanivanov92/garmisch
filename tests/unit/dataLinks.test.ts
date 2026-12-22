// tools/data-links.sh on scratch folders: a small made-up set, and git repositories of their own as the worktrees. The
// script reads the release.json of the checkout it lies in, so it is copied into a scratch one.
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, expect, test } from 'vitest';

const ROOT = join(import.meta.dirname, '../..');
const SET: Record<string, string> = {
  'attribution.json': '{"a":1}', 'map.json': '{}', 'mapTextures.zl': 'textures', 'terrain/index.json': '[]', 'terrain/logic.bin': 'logic',
  'terrain/0/0_0.bin': 'tile', 'terrain/0/0_0.mask.zl': 'mask', 'trees/index.json': '[]', 'trees/0_0.bin': 'trees',
  'snow/start.json': '{}', 'snow/start/snap-2-bb.zl': 'snap',
};
const ENTRIES = ['attribution.json', 'map.json', 'mapTextures.zl', 'snow', 'terrain', 'trees'];
let work: string;
let shared: string;
let tree: string;
let data: string;

const put = (path: string, text: string) => { mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, text); };
const git = (at: string, ...args: string[]) => execFileSync('git', ['-C', at, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...args], { stdio: 'pipe' });
const run = (...args: string[]) => runWith({}, ...args);
const runWith = (env: Record<string, string>, ...args: string[]) => {
  const r = spawnSync('bash', [join(work, 'tool/tools/data-links.sh'), ...args], { encoding: 'utf8', env: { ...process.env, ...env } });
  return { ok: r.status === 0, said: r.stdout + r.stderr };
};
/** Every path under dir, links not followed, with what it is. */
const state = (dir: string): string[] => readdirSync(dir).sort().flatMap((f) => {
  const p = join(dir, f);
  const s = lstatSync(p);
  return s.isSymbolicLink() ? [`${f} -> ${readlinkSync(p)}`] : s.isDirectory() ? [`${f}/`, ...state(p).map((x) => `${f}/${x}`)] : [`${f} = ${readFileSync(p, 'utf8')}`];
});
const linked = () => ['NOTICE.md = notice', ...ENTRIES.map((e) => `${e} -> ${join(shared, e)}`)].sort();

beforeEach(() => {
  mkdirSync(join(ROOT, '.cache'), { recursive: true });
  work = realpathSync(mkdtempSync(join(ROOT, '.cache/data-links-')));
  shared = join(work, 'shared');
  for (const [f, text] of Object.entries(SET)) put(join(shared, f), text);
  mkdirSync(join(work, 'tool/tools'), { recursive: true });
  if (existsSync(join(ROOT, 'tools/data-links.sh'))) cpSync(join(ROOT, 'tools/data-links.sh'), join(work, 'tool/tools/data-links.sh'));
  put(join(work, 'tool/tools/bake/reports/release.json'), JSON.stringify({ format: 'garmisch-release-1',
    sha256: Object.fromEntries(Object.entries(SET).map(([f, text]) => [f, createHash('sha256').update(text).digest('hex')])) }));
  tree = join(work, 'tree');
  data = join(tree, 'public/data');
  put(join(data, 'NOTICE.md'), 'notice');
  put(join(tree, '.gitignore'), 'public/data/*\n!public/data/NOTICE.md\n');
  git(work, 'init', '-q', tree);
  git(tree, 'add', '.gitignore', 'public/data/NOTICE.md');
  git(tree, 'commit', '-q', '-m', 'start');
});
afterEach(() => rmSync(work, { recursive: true, force: true }));

test('old links and old data make way for one link per entry; the tracked notice and what the links led to stay', () => {
  const other = join(work, 'other');
  put(join(other, 'terrain/index.json'), 'old');
  put(join(other, 'mapTextures.zl'), 'old');
  symlinkSync(join(other, 'terrain'), join(data, 'terrain'));
  symlinkSync(join(other, 'mapTextures.zl'), join(data, 'mapTextures.zl'));
  symlinkSync(join(other, 'gone'), join(data, 'snow'));                 // a link to nothing
  put(join(data, 'trees/0_0.bin'), 'old');
  put(join(data, 'height.bin'), 'old');
  put(join(data, 'meta.json'), 'old');
  const before = state(other);
  const r = run(tree, shared);
  expect(r.ok, r.said).toBe(true);
  expect(state(data)).toEqual(linked());
  expect(state(other)).toEqual(before);
  expect(execFileSync('git', ['-C', tree, 'status', '--porcelain'], { encoding: 'utf8' })).toBe('');
  // It says what it did: every entry removed and every one linked.
  for (const f of ['terrain', 'mapTextures.zl', 'snow', 'trees', 'height.bin', 'meta.json']) expect(r.said).toMatch(new RegExp(`removed.*${f}`));
  for (const f of ENTRIES) expect(r.said).toMatch(new RegExp(`linked.*${f}`));
  // And again: the same.
  expect(run(tree, shared).ok).toBe(true);
  expect(state(data)).toEqual(linked());
  expect(Object.entries(SET).map(([f]) => readFileSync(join(shared, f), 'utf8'))).toEqual(Object.values(SET));
});

test('--copy: real files, writable, in place of links; the set they came from stays', () => {
  symlinkSync(join(shared, 'terrain'), join(data, 'terrain'));
  execFileSync('chmod', ['-R', 'a-w', shared]);
  const before = state(shared);
  const r = run('--copy', tree, shared);
  execFileSync('chmod', ['-R', 'u+w', shared]);
  expect(r.ok, r.said).toBe(true);
  expect(state(data).sort()).toEqual(['NOTICE.md = notice', ...before].sort());
  expect(lstatSync(join(data, 'terrain/logic.bin')).mode & 0o200).toBe(0o200);
  expect(state(shared)).toEqual(before);
});

/** Refused with these words, and the worktree's data as it was. */
function refused(words: RegExp, ...args: string[]): void {
  put(join(data, 'height.bin'), 'old');
  if (!lstatSync(join(data, 'trees'), { throwIfNoEntry: false })) symlinkSync(join(work, 'elsewhere'), join(data, 'trees'));
  const before = state(data);
  const r = run(...(args.length > 0 ? args : [tree, shared]));
  expect(r.ok, r.said).toBe(false);
  expect(r.said).toMatch(words);
  expect(state(data)).toEqual(before);
}

test('refused: a data folder that is not the released set', () => {
  writeFileSync(join(shared, 'trees/0_0.bin'), 'other');
  refused(/trees\/0_0\.bin/);
  rmSync(join(shared, 'trees/0_0.bin'));
  refused(/trees\/0_0\.bin/);
  writeFileSync(join(shared, 'trees/0_0.bin'), SET['trees/0_0.bin']);
  writeFileSync(join(shared, 'trees/9_9.bin'), 'more');
  refused(/trees\/9_9\.bin/);
  rmSync(join(shared, 'trees/9_9.bin'));
  // Links in it: not the real folder.
  rmSync(join(shared, 'map.json'));
  writeFileSync(join(work, 'map.json'), SET['map.json']);
  symlinkSync(join(work, 'map.json'), join(shared, 'map.json'));
  refused(/link/);
});

test('refused: files in the way that are not data', () => {
  put(join(data, 'mine.txt'), 'mine');
  refused(/mine\.txt/);
  rmSync(join(data, 'mine.txt'));
  put(join(data, 'terrain/notes.txt'), 'mine');
  refused(/terrain\/notes\.txt/);
  rmSync(join(data, 'terrain'), { recursive: true });
  // A tracked file under an entry's name is never removed.
  put(join(data, 'map.json'), 'tracked');
  git(tree, 'add', '-f', 'public/data/map.json');
  refused(/tracked/);
});

test('refused: not a worktree, a linked public/data, the data folder inside it, wrong arguments', () => {
  refused(/worktree/, join(tree, 'public'), shared);
  refused(/worktree/, join(work, 'nowhere'), shared);
  refused(/no folder/, tree, join(work, 'nowhere'));
  refused(/inside/, tree, data);
  refused(/usage/i, tree);
  rmSync(data, { recursive: true });
  const real = join(work, 'real');
  put(join(real, 'height.bin'), 'old');
  symlinkSync(real, data);
  const r = run(tree, shared);
  expect(r.ok).toBe(false);
  expect(r.said).toMatch(/link/);
  expect(state(real)).toEqual(['height.bin = old']);
});

test.each([['linked', [] as string[]], ['copied', ['--copy']]])('nothing is written inside a linked folder still in the way when the entries are %s', (_how, mode) => {
  // As with a second run at the same time, which links the entry again after this one took it away: an rm that leaves it.
  symlinkSync(join(shared, 'terrain'), join(data, 'terrain'));
  const real = execFileSync('bash', ['-c', 'type -P rm'], { encoding: 'utf8' }).trim();
  put(join(work, 'bin/rm'), `#!/bin/sh\nfor a; do :; done\n[ "$a" = terrain ] || exec ${real} "$@"\n`);
  execFileSync('chmod', ['+x', join(work, 'bin/rm')]);
  const before = state(shared);
  const r = runWith({ PATH: `${join(work, 'bin')}:${process.env.PATH}` }, ...mode, tree, shared);
  expect(state(shared)).toEqual(before);
  expect(r.ok, r.said).toBe(false);
});

test('a tracked file is seen whatever git\'s variables say, and refused when git cannot tell', () => {
  put(join(data, 'map.json'), 'tracked');
  git(tree, 'add', '-f', 'public/data/map.json');
  git(work, 'init', '-q', join(work, 'other'));
  const before = state(data);
  const envs: Record<string, string>[] = [{ GIT_DIR: join(work, 'other/.git'), GIT_WORK_TREE: tree }, { GIT_INDEX_FILE: join(work, 'no-index') }];
  for (const env of envs) {
    const r = runWith(env, tree, shared);
    expect(r.ok, r.said).toBe(false);
    expect(r.said).toMatch(/holds tracked files/);
    expect(state(data)).toEqual(before);
  }
  writeFileSync(join(tree, '.git/index'), 'broken');
  const r = run(tree, shared);
  expect(r.ok, r.said).toBe(false);
  expect(r.said).toMatch(/git cannot say/);
  expect(state(data)).toEqual(before);
});

test('refused: the folder a killed --copy left in public, which a build would pack', () => {
  put(join(tree, 'public/.data-new.abc123/terrain/logic.bin'), 'half');
  refused(/\.data-new\.abc123/);
  refused(/\.data-new\.abc123/, '--copy', tree, shared);
  expect(existsSync(join(tree, 'public/.data-new.abc123/terrain/logic.bin'))).toBe(true);
});

test('a worktree without a public folder gets one', () => {
  rmSync(join(tree, 'public'), { recursive: true });
  const r = run(tree, shared);
  expect(r.ok, r.said).toBe(true);
  expect(state(data)).toEqual(linked().filter((l) => !l.startsWith('NOTICE.md')));
});
