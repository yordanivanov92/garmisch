/**
 * npm run bake:osm-provisional — freezes whatever Overpass answers the download cache (.cache/sources/osm/) holds into
 * tools/bake/sources/osm-provisional/{name}.json.gz plus manifest.json, while the real freeze (npm run bake:probe, all
 * or nothing, tools/bake/sources/osm/) has not completed. The manifest has the real one's shape plus
 * `"provisional": true` and the names of the queries still missing. The freezing itself is probe.ts's: the same cache
 * file names, answer checks, sorted keys and gzip, so the same cache gives the same bytes.
 *
 * A query whose cached answer is gone or unusable keeps its provisional file when one matches the manifest and the
 * query text (the mirror may not answer again); a usable cached answer always replaces it. Nothing is fetched.
 * Freezing keeps only the tag keys the bake reads (lib/osm.ts OSM_TAG_KEYS).
 *
 * With --retrim, the cache is not read: every provisional file is frozen again from itself (the same answers, now
 * trimmed to OSM_TAG_KEYS) and the manifest's sizes and sha-256 are updated.
 */
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { fileURLToPath } from 'node:url';
import { checkOverpassAnswer, OSM_DIR, OSM_PROVISIONAL_DIR, type OsmQueryName } from './lib/osm';
import { QUERIES, QUERY_NAMES } from './osmQueries';
import { CACHE, frozenAnswer, OVERPASS, osmCachePath, writeJson, type Manifest, type ManifestEntry } from './probe';

export interface ProvisionalManifest extends Manifest { provisional: true; missing: OsmQueryName[] }

export interface ProvisionalOptions { cacheDir?: string; outDir?: string }

const sha256 = (data: Buffer): string => createHash('sha256').update(data).digest('hex');

export function freezeProvisional(opts: ProvisionalOptions = {}): ProvisionalManifest {
  const cacheDir = opts.cacheDir ?? join(CACHE, 'osm');
  const outDir = resolve(opts.outDir ?? OSM_PROVISIONAL_DIR);
  if (outDir === resolve(OSM_DIR)) throw new Error('osm provisional: refusing to write into the real extract folder');
  const manifestPath = join(outDir, 'manifest.json');
  const old = existsSync(manifestPath) ? (JSON.parse(readFileSync(manifestPath, 'utf8')) as ProvisionalManifest) : null;
  const queries: Partial<Record<OsmQueryName, ManifestEntry>> = {};
  const fresh = new Map<OsmQueryName, Buffer>();
  const missing: OsmQueryName[] = [];

  for (const name of QUERY_NAMES) {
    const raw = osmCachePath(cacheDir, name, QUERIES[name]);
    let reason = 'not in the cache';
    if (existsSync(raw)) {
      try {
        const { gz, entry } = frozenAnswer(name, checkOverpassAnswer(readFileSync(raw, 'utf8')), QUERIES[name]);
        fresh.set(name, gz);
        queries[name] = entry;
        console.log(`osm ${name}: from the cache, data of ${entry.timestamp}`);
        continue;
      } catch (err) {
        reason = err instanceof Error ? err.message : String(err);
      }
    }
    const kept = old?.queries[name];
    const frozen = join(outDir, `${name}.json.gz`);
    if (kept && kept.query === QUERIES[name] && existsSync(frozen) && sha256(readFileSync(frozen)) === kept.sha256) {
      queries[name] = kept;
      console.log(`osm ${name}: ${reason}; provisional file of ${kept.timestamp} kept`);
      continue;
    }
    missing.push(name);
    console.log(`osm ${name}: missing (${reason})`);
  }

  mkdirSync(outDir, { recursive: true });
  for (const name of missing) rmSync(join(outDir, `${name}.json.gz`), { force: true });
  for (const [name, gz] of fresh) {
    const path = join(outDir, `${name}.json.gz`);
    writeFileSync(`${path}.part`, gz);
    renameSync(`${path}.part`, path);
  }
  const manifest: ProvisionalManifest = { server: OVERPASS, bbox: /\[bbox:([^\]]+)\]/.exec(QUERIES.pistes)?.[1] ?? '',
    provisional: true, missing, queries: queries as Record<string, ManifestEntry> };
  writeJson(manifestPath, manifest);
  return manifest;
}

/** Freezes every provisional file again from its own content (no cache): the same answers through frozenAnswer. */
export function retrimProvisional(opts: { outDir?: string } = {}): ProvisionalManifest {
  const outDir = resolve(opts.outDir ?? OSM_PROVISIONAL_DIR);
  if (outDir === resolve(OSM_DIR)) throw new Error('osm provisional: refusing to write into the real extract folder');
  const manifestPath = join(outDir, 'manifest.json');
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as ProvisionalManifest;
  for (const name of QUERY_NAMES) {
    const kept = manifest.queries[name];
    if (!kept) continue;
    const path = join(outDir, kept.file);
    if (sha256(readFileSync(path)) !== kept.sha256) throw new Error(`osm ${name}: provisional file does not match the manifest`);
    const data = checkOverpassAnswer(gunzipSync(readFileSync(path)).toString('utf8'));
    const { gz, entry } = frozenAnswer(name, data, kept.query);
    if (entry.timestamp !== kept.timestamp) throw new Error(`osm ${name}: timestamp changed`);
    writeFileSync(`${path}.part`, gz);
    renameSync(`${path}.part`, path);
    manifest.queries[name] = entry;
    console.log(`osm ${name}: ${kept.bytes} -> ${entry.bytes} bytes`);
  }
  writeJson(manifestPath, manifest);
  return manifest;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const m = process.argv.includes('--retrim') ? retrimProvisional() : freezeProvisional();
    console.log(`provisional extract: ${Object.keys(m.queries).length} answers, missing ${m.missing.join(', ') || 'none'}`);
  } catch (err) {
    console.error(err instanceof Error ? err.message : err);
    process.exitCode = 1;
  }
}
