/**
 * Serves the fixture map (tests/fixtures/makeFixtures.ts): to the loaders in unit tests through a file Fetcher, and to
 * the app in e2e tests by routing its data requests.
 */
import { readFile } from 'node:fs/promises';
import { extname, resolve, sep } from 'node:path';
import type { Page } from '@playwright/test';
import type { Fetcher } from '../../src/data/load';
import { FIXTURE, ROOT } from './makeFixtures';

export const FIXTURE_DIR = resolve(ROOT, FIXTURE.dir);
/** Base path to pass to the loaders together with readFileFetcher. */
export const FIXTURE_BASE = `${FIXTURE_DIR}/`;

/** A Fetcher over the file system: the path is a file path; a missing file answers 404. */
export const readFileFetcher: Fetcher = async (path) => {
  try {
    return new Response(new Uint8Array(await readFile(path)));
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return new Response('not found', { status: 404 });
    throw e;
  }
};

const CONTENT_TYPES: Record<string, string> = { '.json': 'application/json' };

/** Answers the page's requests for data/** from the fixture map (404 for files it does not hold). */
export async function serveFixture(page: Page, dir = FIXTURE_DIR): Promise<void> {
  await page.route('**/data/**', async (route) => {
    const { pathname } = new URL(route.request().url());
    const rel = decodeURIComponent(pathname.slice(pathname.indexOf('/data/') + '/data/'.length));
    const file = resolve(dir, rel);
    let body: Buffer | null = null;
    if (file.startsWith(dir + sep)) body = await readFile(file).catch(() => null);
    if (!body) return route.fulfill({ status: 404, contentType: 'text/plain', body: 'not found' });
    return route.fulfill({ status: 200, contentType: CONTENT_TYPES[extname(file)] ?? 'application/octet-stream', body });
  });
}
