/**
 * npm run bake:sources — downloads every source file the terrain and building bakes read into .cache/sources/:
 *   dgm1/        DGM1 Bayern GeoTIFF tiles        (sources/dgm1.json, sha-256 checked)
 *   dgm5/        DGM5 Bayern XYZ zips             (sources/dgm5.json, sha-256 checked)
 *   copernicus/  Copernicus GLO-30 COGs, Tyrol    (sources/copernicus.json, size checked and a 16 x 16 window decoded)
 *   lod2/        LoD2 Bayern CityGML tiles        (sources/lod2.json, sha-256 checked)
 * four transfers at a time. Files already on disk that pass their checks are kept, so the run can simply be repeated
 * after a failure. Writes reports/sources.json (counts, bytes, durations, retries, failures) and exits non-zero when
 * any file could not be fetched.
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { fromFile } from 'geotiff';
import { download, type DownloadSpec } from './lib/download';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const CACHE = join(ROOT, '.cache/sources');
const SOURCES = join(ROOT, 'tools/bake/sources');
const REPORT = join(ROOT, 'tools/bake/reports/sources.json');
const CONCURRENCY = 4;
const WINDOW = 16;

/** In download order: the elevation sources first, the large LoD2 tiles last. */
const KINDS = ['dgm1', 'dgm5', 'copernicus', 'lod2'] as const;
type Kind = (typeof KINDS)[number];

interface ManifestFile { name: string; url: string; size: number; sha256?: string }
interface Job { kind: Kind; name: string; spec: DownloadSpec }
interface Outcome {
  job: Job;
  result: 'downloaded' | 'cached' | 'failed';
  seconds: number;
  /** Failed attempts followed by another attempt. */
  retries: number;
  errors: string[];
}

const message = (err: unknown): string => (err instanceof Error ? err.message : String(err));

/** A Copernicus COG is accepted when a 16 x 16 window in its middle decodes to finite heights. */
async function decodesWindow(path: string): Promise<void> {
  const tiff = await fromFile(path);
  try {
    const image = await tiff.getImage(0);
    const x = (image.getWidth() - WINDOW) >> 1;
    const y = (image.getHeight() - WINDOW) >> 1;
    const window = await image.readRasters({ window: [x, y, x + WINDOW, y + WINDOW], interleave: true });
    if (!(window instanceof Float32Array) || window.length !== WINDOW * WINDOW) throw new Error('window is not 16 x 16 float32');
    const bad = window.find((v) => !Number.isFinite(v) || v < -500 || v > 9000);
    if (bad !== undefined) throw new Error(`window holds the height ${bad}`);
  } finally {
    await tiff.close();
  }
}

function jobs(): Job[] {
  return KINDS.flatMap((kind) => {
    const { files } = JSON.parse(readFileSync(join(SOURCES, `${kind}.json`), 'utf8')) as { files: ManifestFile[] };
    return files.map((f): Job => ({
      kind,
      name: f.name,
      spec: {
        url: f.url,
        dest: join(CACHE, kind, f.name),
        size: f.size,
        ...(f.sha256 !== undefined ? { sha256: f.sha256 } : { validate: decodesWindow }),
      },
    }));
  });
}

async function fetchOne(job: Job): Promise<Outcome> {
  const errors: string[] = [];
  let failedAttempts = 0;
  const onFailedAttempt = (attempt: number, err: unknown): void => {
    failedAttempts++;
    errors.push(`attempt ${attempt}: ${message(err)}`);
  };
  const start = performance.now();
  let result: Outcome['result'];
  try {
    result = await download(job.spec, { onFailedAttempt });
  } catch (err) {
    result = 'failed';
    errors.push(message(err));
  }
  const seconds = (performance.now() - start) / 1000;
  // Every failed attempt but a failed file's last one was followed by a retry.
  const retries = result === 'failed' ? Math.max(0, failedAttempts - 1) : failedAttempts;
  return { job, result, seconds, retries, errors };
}

/** Runs every job, at most `concurrency` at a time; a failure does not stop the others. Results keep the job order. */
async function fetchAll(all: Job[], concurrency: number): Promise<Outcome[]> {
  const outcomes: Outcome[] = new Array(all.length);
  let next = 0;
  let done = 0;
  const worker = async (): Promise<void> => {
    while (next < all.length) {
      const i = next++;
      const outcome = await fetchOne(all[i]);
      outcomes[i] = outcome;
      done++;
      if (outcome.result === 'failed') console.error(`FAILED ${outcome.job.kind}/${outcome.job.name}: ${outcome.errors.at(-1)}`);
      if (done % 50 === 0 || done === all.length) console.log(`${done}/${all.length} files`);
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, all.length) }, worker));
  return outcomes;
}

const round = (x: number, digits: number): number => Number(x.toFixed(digits));

interface Counts { files: number; downloaded: number; cached: number; failed: number; bytes: number; downloadedBytes: number; retries: number }
const COUNT_KEYS = ['files', 'downloaded', 'cached', 'failed', 'bytes', 'downloadedBytes', 'retries'] as const;

function summarise(outcomes: Outcome[], seconds: number): { total: Counts } & Record<string, unknown> {
  const bytes = (list: Outcome[]): number => list.reduce((sum, o) => sum + (o.job.spec.size ?? 0), 0);
  const byKind = Object.fromEntries(KINDS.map((kind) => {
    const mine = outcomes.filter((o) => o.job.kind === kind);
    const fetched = mine.filter((o) => o.result === 'downloaded');
    const counts: Counts = {
      files: mine.length,
      downloaded: fetched.length,
      cached: mine.filter((o) => o.result === 'cached').length,
      failed: mine.filter((o) => o.result === 'failed').length,
      bytes: bytes(mine),
      downloadedBytes: bytes(fetched),
      retries: mine.reduce((sum, o) => sum + o.retries, 0),
    };
    // Sum of the per-file times: transfers overlap, so this exceeds the kind's share of the wall time.
    return [kind, { ...counts, fileSeconds: round(mine.reduce((sum, o) => sum + o.seconds, 0), 1) }];
  })) as Record<Kind, Counts & { fileSeconds: number }>;
  const total = Object.fromEntries(COUNT_KEYS.map((key) => [key, KINDS.reduce((sum, kind) => sum + byKind[kind][key], 0)])) as unknown as Counts;
  return {
    finished: new Date().toISOString(),
    concurrency: CONCURRENCY,
    seconds: round(seconds, 1),
    total,
    kinds: byKind,
    retried: outcomes.filter((o) => o.result !== 'failed' && o.retries > 0)
      .map((o) => ({ file: `${o.job.kind}/${o.job.name}`, retries: o.retries, errors: o.errors })),
    failures: outcomes.filter((o) => o.result === 'failed')
      .map((o) => ({ file: `${o.job.kind}/${o.job.name}`, url: o.job.spec.url, errors: o.errors })),
  };
}

async function main(): Promise<void> {
  const all = jobs();
  const bytes = all.reduce((sum, j) => sum + (j.spec.size ?? 0), 0);
  console.log(`${all.length} files, ${(bytes / 1e6).toFixed(0)} MB, into ${CACHE}`);
  const start = performance.now();
  const outcomes = await fetchAll(all, CONCURRENCY);
  const report = summarise(outcomes, (performance.now() - start) / 1000);
  mkdirSync(dirname(REPORT), { recursive: true });
  writeFileSync(REPORT, `${JSON.stringify(report, null, 2)}\n`);
  const t = report.total;
  console.log(`downloaded ${t.downloaded} (${(t.downloadedBytes / 1e6).toFixed(0)} MB), cached ${t.cached}, failed ${t.failed}, retries ${t.retries}; report ${REPORT}`);
  if (t.failed > 0) process.exitCode = 1;
}

main().catch((err: unknown) => {
  console.error(err);
  process.exitCode = 1;
});
