/**
 * Bakes the map's features (npm run bake:features): pistes, cross-country tracks, lifts with stations and supports,
 * points and labels, and the paint table, all with heights from the finest baked terrain (lib/sampler.ts).
 *
 * Reads the frozen OpenStreetMap extract (tools/bake/sources/osm/; lib/osm.ts extractChoice fails when it is missing or
 * incomplete), tools/bake/corrections.json (applied before everything else: `tags` sets tags per OSM id, a null value
 * removes one; `drop` removes elements), the terrain in public/data/terrain/ and the lake levels of
 * tools/bake/reports/terrain.json (missing ones fail the bake); for the report only, the DGM5/DGM1
 * tiles in .cache/ (features/bavaria.ts: which pistes outside the detail areas lie off Bavarian elevation data; when the
 * tiles are not on disk the report says "unknown" and features.json is unchanged). Writes public/data/features.json and
 * tools/bake/reports/features.json (or, with GARMISCH_DATA_DIR=<dir>, <dir> and <dir>/../reports).
 * A pure function of those inputs: re-running gives byte-identical files.
 */
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { MapFeatures } from '../../src/data/formats';
import { bavarianDataAt } from './features/bavaria';
import { cmpOsmId, distanceAlong, length2, newAccount, r1, xzOf, type Account, type Dropped } from './features/common';
import { CLEARANCE_TYPES, bakeLifts, worstClearance } from './features/lifts';
import { bakePaint } from './features/paint';
import { bakeNordic, bakePistes } from './features/pistes';
import { bakeCarParks, bakePeaks, bakePlaces, bakePois, bakeWaters, type Verdicts } from './features/points';
import { DATA_DIR, TERRAIN_REPORTS_DIR } from './lib/dataDir';
import { extractChoice, osmId, readExtract, type OsmElement, type OsmQueryName } from './lib/osm';
import { FinestTerrain } from './lib/sampler';
import { detailAreaAt } from './lib/world';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
export const CORRECTIONS = join(ROOT, 'tools/bake/corrections.json');
export const REPORTS_DIR = TERRAIN_REPORTS_DIR;
export { DATA_DIR };

/** Report categories and the queries they come from. */
export const CATEGORY_QUERIES: Record<string, OsmQueryName[]> = { pistes: ['pistes'], nordic: ['nordic'], aerialways: ['aerialways'],
  pylons: ['aerialwayNodes'], stations: ['aerialways', 'aerialwayNodes'], huts: ['huts'], peaks: ['peaks'], places: ['places'],
  parking: ['parking'], water: ['water'], waterways: ['waterways'], roads: ['roads'], railways: ['railways'], streets: ['streets'] };

interface Corrections { tags: Record<string, Record<string, string | null>>; drop: string[] }

/** OSM ele tags further than this from the terrain go into the report's data notes. */
const ELE_NOTE_M = 50;
/** Peaks whose |terrain - OSM ele| exceeds this are listed as outliers in the report's peakElevations. */
const PEAK_OUTLIER_M = 5;
const sha256 = (data: string): string => createHash('sha256').update(data).digest('hex');
function log(msg: string): void {
  const rss = process.memoryUsage().rss / 2 ** 20;
  process.stdout.write(`[${(performance.now() / 1000).toFixed(1).padStart(6)} s, ${rss.toFixed(0).padStart(5)} MB] ${msg}\n`);
}

/** The category an element of a query is accounted in. */
function categoryOf(query: OsmQueryName, e: OsmElement): string {
  if (query === 'aerialways') return e.tags.aerialway === 'station' ? 'stations' : 'aerialways';
  if (query === 'aerialwayNodes') return e.tags.aerialway === 'station' ? 'stations' : 'pylons';
  return query;
}

/** One category's account from the verdicts of the bakes that use it: kept when any uses it, else the first reason. */
function settle(elements: OsmElement[], ...verdicts: Verdicts[]): Account {
  const a = newAccount();
  const seen = new Set<string>();
  for (const e of [...elements].sort((x, y) => cmpOsmId(osmId(x), osmId(y)))) {
    const id = osmId(e);
    a.extracted++;
    if (seen.has(id)) { a.dropped.push({ id, reason: 'duplicate' }); continue; }
    seen.add(id);
    const vs = verdicts.map((v) => v.get(id)).filter((v) => v !== undefined);
    if (vs.some((v) => v === true)) { a.kept++; continue; }
    const first = vs[0];
    a.dropped.push(first && first !== true ? { id, ...first } : { id, reason: 'unsupported_type', note: 'no rule uses it' });
  }
  return a;
}

export function bakeFeatures(): void {
  const choice = extractChoice();
  const dir = relative(ROOT, choice.dir);
  log(`extract: ${choice.kind} (${dir})`);

  // Corrections, applied before everything else.
  const corrections = JSON.parse(readFileSync(CORRECTIONS, 'utf8')) as Corrections;
  const dropIds = new Set(corrections.drop);
  const found = new Set<string>();
  const correctionDrops: Record<string, Dropped[]> = {};
  const answers = new Map<OsmQueryName, OsmElement[]>();
  for (const q of new Set(Object.values(CATEGORY_QUERIES).flat())) {
    const kept: OsmElement[] = [];
    for (const e of readExtract(q, choice.dir).elements) {
      const id = osmId(e);
      const set = corrections.tags[id];
      if (set) {
        found.add(id);
        for (const [k, v] of Object.entries(set)) { if (v === null) delete e.tags[k]; else e.tags[k] = v; }
      }
      if (dropIds.has(id)) {
        found.add(id);
        (correctionDrops[categoryOf(q, e)] ??= []).push({ id, reason: 'correction' });
        continue;
      }
      kept.push(e);
    }
    answers.set(q, kept);
  }
  const get = (q: OsmQueryName): OsmElement[] => answers.get(q)!;

  const terrain = FinestTerrain.load(DATA_DIR);
  const bavariaAt = bavarianDataAt(ROOT);
  if (!bavariaAt) log('DGM5/DGM1 tiles not on disk: the side of pistes outside the detail areas is reported as unknown');
  const pistes = bakePistes(get('pistes'), terrain, undefined, bavariaAt);
  log(`pistes: ${pistes.segments.length} segments in ${pistes.pistes.length} pistes`);
  const nordic = bakeNordic(get('nordic'), terrain);
  log(`nordic: ${nordic.tracks.length} tracks`);
  const lifts = bakeLifts(get('aerialways'), get('aerialwayNodes'), get('railways'), terrain);
  log(`lifts: ${lifts.lifts.length} lifts, ${lifts.stations.length} stations, ${lifts.lifts.reduce((s, l) => s + l.supports.length, 0)} supports`);
  const pois = bakePois(get('huts'), pistes.segments, lifts.stations, terrain);
  const peaks = bakePeaks(get('peaks'), terrain);
  const places = bakePlaces(get('places'), terrain);
  const carParks = bakeCarParks(get('parking'), lifts.stations, terrain);
  const terrainReport = join(TERRAIN_REPORTS_DIR, 'terrain.json');
  const levels = lakeLevels(terrainReport);
  const waters = bakeWaters(get('water'), get('waterways'), levels, terrain);
  const paint = bakePaint(pistes.segments.length, nordic.tracks.map((t) => t.id),
    { roads: get('roads'), railways: get('railways'), water: get('water'), waterways: get('waterways'), parking: get('parking'),
      streets: get('streets') });
  pistes.segments.forEach((s, i) => { s.paintId = paint.segmentBase + i; });
  nordic.tracks.forEach((t, k) => { t.paintId = paint.nordicBase + k; });
  log(`points: ${pois.pois.length} pois, ${peaks.peaks.length} peaks, ${places.places.length} places, ${carParks.carParks.length} car parks, `
    + `${waters.waters.length} water labels; paint: ${paint.paint.length} entries`);

  const funiculars: Verdicts = new Map(lifts.funiculars.map((id) => [id, true]));
  const accounts: Record<string, Account> = {
    pistes: pistes.account, nordic: nordic.account, aerialways: lifts.accounts.aerialways, pylons: lifts.accounts.pylons,
    stations: lifts.accounts.stations, huts: settle(get('huts'), pois.verdicts), peaks: settle(get('peaks'), peaks.verdicts),
    places: settle(get('places'), places.verdicts), parking: settle(get('parking'), carParks.verdicts, paint.verdicts.parking),
    water: settle(get('water'), waters.waterVerdicts, paint.verdicts.water),
    waterways: settle(get('waterways'), waters.waterwayVerdicts, paint.verdicts.waterways),
    roads: settle(get('roads'), paint.verdicts.roads), railways: settle(get('railways'), funiculars, paint.verdicts.railways),
    streets: settle(get('streets'), paint.verdicts.streets),
  };
  for (const [category, drops] of Object.entries(correctionDrops)) {
    accounts[category].extracted += drops.length;
    accounts[category].dropped.push(...drops);
  }
  const categories = Object.fromEntries(Object.keys(CATEGORY_QUERIES).map((c) => [c,
    { ...accounts[c], dropped: [...accounts[c].dropped].sort((a, b) => cmpOsmId(a.id, b.id)) }]));

  const timestamps = Object.values(choice.timestamps).sort();
  const features: MapFeatures = {
    format: 'garmisch-features-1',
    osmTimestamp: timestamps[0] ?? '',
    pistes: pistes.pistes, segments: pistes.segments, nordic: nordic.tracks, lifts: lifts.lifts, stations: lifts.stations,
    pois: pois.pois, peaks: peaks.peaks, places: places.places, carParks: carParks.carParks, waters: waters.waters, paint: paint.paint,
  };
  const text = JSON.stringify(features);
  mkdirSync(DATA_DIR, { recursive: true });
  writeFileSync(join(DATA_DIR, 'features.json'), text);

  const stationById = new Map(lifts.stations.map((s) => [s.id, s]));
  const pisteTable = pistes.pistes.map((p, k) => ({ id: p.id, name: p.name, ref: p.ref, difficulty: p.difficulty, lengthM: p.lengthM,
    runM: pistes.notes[k].runM, dropM: p.dropM, detail: pistes.notes[k].detail, groomed: p.groomed, unnamed: pistes.notes[k].unnamed,
    segments: p.segments.length,
    osmIds: p.segments.map((i) => pistes.segments[i].osmId) }));
  // lengthM sums every segment (variants included); runM is one way down. Pistes where they differ by more than 20 %:
  const runDiffers = pisteTable.filter((p) => Math.abs(p.lengthM - p.runM) > 0.2 * p.lengthM).map((p) => p.id);
  const outsideSide = (o: { lengthM: number; offBavarianDataM: number | null }): 'bavaria' | 'tyrol' | 'both' | 'unknown' =>
    o.offBavarianDataM === null ? 'unknown' : o.offBavarianDataM === 0 ? 'bavaria' : o.offBavarianDataM >= o.lengthM ? 'tyrol' : 'both';
  // Lowest rope or cable clearance per lift type, as the bake checks it (worstClearance).
  const clearanceByType: Record<string, { minM: number; liftId: string }> = {};
  for (const l of lifts.lifts) {
    if (!CLEARANCE_TYPES.includes(l.type)) continue;
    const plan = xzOf(l.path);
    const sups = l.supports.map((sp, i) => ({ ...sp, s: i === 0 ? 0 : i === l.supports.length - 1 ? length2(plan) : distanceAlong(plan, sp) }));
    const w = worstClearance(plan, sups, l.type, terrain);
    if (w && (!clearanceByType[l.type] || w.clearance < clearanceByType[l.type].minM)) clearanceByType[l.type] = { minM: r1(w.clearance), liftId: l.id };
  }
  // Data notes: OSM ele tags that disagree with the terrain by more than 50 m (heights come from the terrain anyway).
  const eleTags = new Map<string, number>();
  for (const e of [...get('aerialways'), ...get('aerialwayNodes')]) {
    if (e.tags.aerialway === 'station' && e.tags.ele !== undefined && Number.isFinite(Number(e.tags.ele))) eleTags.set(`station:${osmId(e)}`, Number(e.tags.ele));
  }
  const eleNotes = [
    ...lifts.stations.filter((s) => eleTags.has(s.id)).map((s) => ({ id: s.id, name: s.name, ele: eleTags.get(s.id)!, y: s.y })),
    ...pois.pois.filter((p) => p.ele !== null).map((p) => ({ id: p.id, name: p.name, ele: p.ele!, y: p.y })),
    ...peaks.peaks.filter((p) => p.ele !== null).map((p) => ({ id: p.id, name: p.name, ele: p.ele!, y: p.y })),
  ].filter((n) => Math.abs(n.y - n.ele) > ELE_NOTE_M).sort((a, b) => cmpOsmId(a.id.split(':')[1], b.id.split(':')[1]) || (a.id < b.id ? -1 : 1))
    .map((n) => ({ ...n, y: r1(n.y), note: `OSM ele ${n.ele} m, terrain ${r1(n.y)} m (${r1(n.ele - n.y)} m); the terrain height is used` }));
  // Peaks with ele in the detail areas: terrain minus OSM ele, and whether the peak sits on Bavarian data (DGM5/DGM1;
  // null when those tiles are not in .cache). The data test takes the median over the Bavarian ones.
  const peakRows = peaks.peaks.filter((p) => p.ele !== null && detailAreaAt(p.x, p.z) !== null)
    .map((p) => ({ id: p.id, name: p.name, ele: p.ele!, y: r1(p.y), diffM: r1(p.y - p.ele!), area: detailAreaAt(p.x, p.z),
      bavarian: bavariaAt ? bavariaAt(p.x, p.z) : null }))
    .sort((a, b) => cmpOsmId(a.id.split(':')[1], b.id.split(':')[1]) || (a.id < b.id ? -1 : 1));
  const onBavarian = peakRows.filter((p) => p.bavarian === true).map((p) => Math.abs(p.diffM)).sort((a, b) => a - b);
  const peakElevations = {
    bavarianData: bavariaAt ? 'measured' : 'unknown',
    medianBavarianM: onBavarian.length ? Math.round(100 * (onBavarian.length % 2 ? onBavarian[(onBavarian.length - 1) / 2]
      : (onBavarian[onBavarian.length / 2 - 1] + onBavarian[onBavarian.length / 2]) / 2)) / 100 : null,
    outliers: peakRows.filter((p) => Math.abs(p.diffM) > PEAK_OUTLIER_M)
      .map((p) => `${p.id} ${p.name || '(unnamed)'}: OSM ele ${p.ele} m, terrain ${p.y} m (${p.diffM} m)${p.bavarian === false ? ', off Bavarian data' : ''}`),
    peaks: peakRows,
  };
  const liftTable = lifts.lifts.map((l) => {
    const [b, t] = l.stationIds.map((id) => stationById.get(id)!);
    return { id: l.id, name: l.name, ref: l.ref, type: l.type, lengthM: l.lengthM, riseM: l.riseM,
      bottom: { id: b.id, name: b.name, y: b.y }, top: { id: t.id, name: t.name, y: t.y },
      supports: l.supports.length, osmPylons: l.supports.filter((s) => s.kind === 'pylon' && s.osmId).length,
      standIns: l.supports.filter((s) => s.kind === 'pylon' && !s.osmId).length };
  });
  const report = {
    format: 'garmisch-features-report-1',
    extract: choice.kind,
    dir,
    timestamps: choice.timestamps,
    osmTimestamp: features.osmTimestamp,
    counts: { pistes: features.pistes.length, segments: features.segments.length, nordic: features.nordic.length, lifts: features.lifts.length,
      stations: features.stations.length, supports: features.lifts.reduce((s, l) => s + l.supports.length, 0),
      standIns: lifts.standIns.reduce((s, x) => s + x.count, 0), pois: features.pois.length, peaks: features.peaks.length,
      places: features.places.length, carParks: features.carParks.length, waters: features.waters.length, paint: features.paint.length },
    categories,
    corrections: {
      tags: Object.entries(corrections.tags).map(([id, tags]) => ({ id, tags, found: found.has(id) })),
      drop: corrections.drop.map((id) => ({ id, found: found.has(id) })),
    },
    standIns: lifts.standIns,
    stationOffsets: lifts.stationOffsets,
    splitStationEnds: lifts.splitEnds,
    unresolvedClearance: lifts.unresolvedClearance,
    clearanceByType,
    pistesOutsideDetailSide: bavariaAt ? 'from the DGM5/DGM1 tiles in .cache (a report-only input; without them the side reads unknown)'
      : 'unknown: the DGM5/DGM1 tiles are not in .cache',
    pistesOutsideDetail: pistes.outsideDetail.map((o) => ({ ...o, side: outsideSide(o) })),
    pisteRuns: { differBy20Percent: runDiffers.length, pistes: runDiffers },
    shortPistes: { under200m: pisteTable.filter((p) => p.lengthM < 200).length,
      unnamedUnder300m: pisteTable.filter((p) => p.unnamed && p.lengthM < 300).map((p) => p.id) },
    dataNotes: eleNotes,
    peakElevations,
    segmentFlags: pistes.flags,
    snapshotMismatches: lifts.mismatches,
    clipped: { pistes: pistes.clipped, nordic: nordic.clipped, lifts: lifts.clipped },
    longestPistes: [...pisteTable].sort((a, b) => b.lengthM - a.lengthM || (a.id < b.id ? -1 : 1)).slice(0, 10)
      .map(({ osmIds: _o, ...p }) => p),
    pistes: pisteTable,
    lifts: liftTable,
    sha256: { 'features.json': sha256(text) },
  };
  mkdirSync(REPORTS_DIR, { recursive: true });
  writeFileSync(join(REPORTS_DIR, 'features.json'), `${JSON.stringify(report, null, 2)}\n`);
  log(`done: features.json ${text.length} bytes, sha-256 ${report.sha256['features.json'].slice(0, 16)}`);
}

/** The terrain bake's lake levels by lake id; throws when its report is missing or holds none, rather than label lakes without a level. */
export function lakeLevels(terrainReport: string): Map<string, number> {
  if (!existsSync(terrainReport)) throw new Error(`${terrainReport} is missing: run npm run bake:terrain first`);
  const lakes = (JSON.parse(readFileSync(terrainReport, 'utf8')) as { lakes?: unknown }).lakes;
  if (!Array.isArray(lakes)) throw new Error(`${terrainReport} has no lake levels (lakes: ${JSON.stringify(lakes)}): re-bake the terrain with the water extract`);
  return new Map((lakes as { id: string; level: number }[]).map((l) => [l.id, l.level]));
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    bakeFeatures();
  } catch (err) {
    console.error(err);
    process.exitCode = 1;
  }
}
