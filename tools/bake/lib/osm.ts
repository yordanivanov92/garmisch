/**
 * The frozen OpenStreetMap extract (tools/bake/sources/osm/{name}.json.gz, written by probe.ts) and the geometry
 * helpers that turn its elements into world metres.
 *
 * Ring orientation: "counter-clockwise seen from above" is counter-clockwise on a north-up map, i.e. positive area in
 * east / north terms. In world coordinates (z points south) that is a negative x-z shoelace sum.
 */
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gunzipSync } from 'node:zlib';
import { QUERY_NAMES } from '../osmQueries';
import { latLonToWorld } from './world';

export type OsmQueryName = 'pistes' | 'nordic' | 'aerialways' | 'aerialwayNodes' | 'railways' | 'roads' | 'huts'
  | 'forest' | 'water' | 'waterways' | 'parking' | 'peaks' | 'places' | 'buildingCount';

export interface LatLon { lat: number; lon: number }
export interface OsmElement {
  type: 'node' | 'way' | 'relation';
  id: number;
  tags: Record<string, string>;
  lat?: number;
  lon?: number;
  center?: LatLon;
  nodes?: number[];
  geometry?: (LatLon | null)[];
  members?: { type: string; ref: number; role: string; geometry?: (LatLon | null)[] }[];
}
export interface XZ { x: number; z: number }

/** Where probe.ts freezes the extract. */
export const OSM_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '../sources/osm');
/**
 * Where osmProvisional.ts froze the answers the download cache held while the real freeze was incomplete. No bake reads
 * it any more (extractChoice refuses an incomplete real extract); it stays for its own tool and test.
 */
export const OSM_PROVISIONAL_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '../sources/osm-provisional');

/** The extract a bake reads: always the real frozen one (kind 'frozen', nothing missing). */
export interface ExtractChoice {
  kind: 'frozen' | 'provisional';
  dir: string;
  /** Queries without an answer: always empty, since an incomplete extract is refused. */
  missing: OsmQueryName[];
  /** OpenStreetMap data timestamp of each answer present. */
  timestamps: Partial<Record<OsmQueryName, string>>;
}

/**
 * The real frozen extract, whose manifest must list every query. Throws when it is missing or incomplete: a bake
 * never falls back to the provisional extract (a release must not be built from it).
 */
export function extractChoice(frozenDir = OSM_DIR): ExtractChoice {
  const path = join(frozenDir, 'manifest.json');
  if (!existsSync(path)) {
    throw new Error(`no frozen OpenStreetMap extract: ${path} is missing; run npm run bake:probe (the provisional extract is not read by any bake)`);
  }
  const frozen = JSON.parse(readFileSync(path, 'utf8')) as { queries: Record<string, { timestamp: string }> };
  const missing = QUERY_NAMES.filter((n) => !frozen.queries[n]);
  if (missing.length > 0) {
    throw new Error(`the frozen OpenStreetMap extract is incomplete (missing ${missing.join(', ')}); run npm run bake:probe `
      + '(the provisional extract is not read by any bake)');
  }
  const timestamps = Object.fromEntries(QUERY_NAMES.map((n) => [n, frozen.queries[n].timestamp])) as Partial<Record<OsmQueryName, string>>;
  return { kind: 'frozen', dir: frozenDir, missing: [], timestamps };
}

/** An Overpass JSON answer. */
export interface OverpassAnswer { osm3s: { timestamp_osm_base: string }; elements: OsmElement[]; remark?: string }

/**
 * Parses an Overpass answer, or throws with the reason it is unusable: not JSON (Overpass reports some failures as an
 * HTML or XML page, even with status 200), no elements array, an error remark (e.g. a timeout) or no data timestamp.
 */
export function checkOverpassAnswer(text: string): OverpassAnswer {
  if (!text.trimStart().startsWith('{')) {
    const said = /<strong[^>]*>\s*Error\s*<\/strong>\s*:?\s*([^<]*)/i.exec(text)?.[1].trim();
    const reason = said || text.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 160) || 'empty answer';
    throw new Error(`overpass: not a JSON answer: ${reason}`);
  }
  let data: Partial<OverpassAnswer>;
  try {
    data = JSON.parse(text) as Partial<OverpassAnswer>;
  } catch (err) {
    throw new Error(`overpass: answer is not complete JSON (${err instanceof Error ? err.message : String(err)})`);
  }
  if (!Array.isArray(data.elements)) throw new Error('overpass: answer has no elements array');
  if (typeof data.remark === 'string' && /error/i.test(data.remark)) throw new Error(`overpass: ${data.remark}`);
  if (!data.osm3s?.timestamp_osm_base) throw new Error('overpass: answer has no data timestamp');
  return data as OverpassAnswer;
}

/**
 * The tag keys a frozen answer keeps: every key the bakes and reports read (features/, masks.ts via features/paint.ts,
 * pyramid.ts lakesFromWater, probe.ts's report), plus the keys the queries in osmQueries.ts select on, so each element
 * still says why it is in its answer (landuse=forest for the landcover task). Everything else, contact details,
 * addresses and names of people among it, is dropped when an answer is frozen (freezeTags). Sorted.
 */
export const OSM_TAG_KEYS: readonly string[] = [
  'abandoned', 'access', 'aerialway', 'aerialway:capacity', 'aerialway:duration', 'aerialway:occupancy', 'amenity', 'area',
  'capacity', 'covered', 'disused', 'ele', 'height', 'highway', 'landuse', 'name', 'natural',
  'nodes',   // with 'ways' and 'relations': the counts of an `out count` answer (buildingCount), read by probe.ts's report
  'piste:difficulty', 'piste:grooming', 'piste:name', 'piste:ref', 'piste:snowmaking', 'piste:type', 'place',
  'railway', 'ref', 'relations', 'snowmaking', 'tourism', 'tunnel', 'type', 'water', 'waterway', 'ways', 'width',
];
const KEEP = new Set(OSM_TAG_KEYS);

/** A copy of an Overpass answer whose elements keep only the tag keys in OSM_TAG_KEYS (everything else as it is). */
export function freezeTags<T extends { elements: { tags?: Record<string, string> }[] }>(answer: T): T {
  return {
    ...answer,
    elements: answer.elements.map((e) => (e.tags === undefined ? e
      : { ...e, tags: Object.fromEntries(Object.entries(e.tags).filter(([k]) => KEEP.has(k))) })),
  };
}

/** The elements of one query and the OpenStreetMap data timestamp of the extract. */
export function readExtract(name: OsmQueryName, dir = OSM_DIR): { timestamp: string; elements: OsmElement[] } {
  const raw = JSON.parse(gunzipSync(readFileSync(join(dir, `${name}.json.gz`))).toString('utf8')) as {
    osm3s?: { timestamp_osm_base?: string };
    elements?: OsmElement[];
  };
  const timestamp = raw.osm3s?.timestamp_osm_base;
  if (!timestamp || !Array.isArray(raw.elements)) throw new Error(`osm extract ${name}: no timestamp or no elements`);
  for (const e of raw.elements) e.tags ??= {};
  return { timestamp, elements: raw.elements };
}

export function osmId(e: { type: string; id: number }): string {
  return `${e.type[0]}${e.id}`;
}

/** A point Overpass could place: some answers carry null in a geometry array or lack coordinates altogether. */
const placed = (p: LatLon | null | undefined): p is LatLon =>
  p !== null && p !== undefined && Number.isFinite(p.lat) && Number.isFinite(p.lon);
const toWorld = (points: LatLon[]): XZ[] => points.map((p) => latLonToWorld(p.lat, p.lon));
const samePoint = (a: LatLon, b: LatLon): boolean => a.lat === b.lat && a.lon === b.lon;
const isClosed = (points: LatLon[]): boolean => points.length >= 4 && samePoint(points[0], points[points.length - 1]);

/** A geometry array cut at its unplaced points, keeping the pieces of two points or more. */
function placedPieces(points: (LatLon | null)[] | undefined): LatLon[][] {
  const pieces: LatLon[][] = [];
  let piece: LatLon[] = [];
  for (const p of points ?? []) {
    if (placed(p)) { piece.push(p); continue; }
    if (piece.length >= 2) pieces.push(piece);
    piece = [];
  }
  if (piece.length >= 2) pieces.push(piece);
  return pieces;
}

/** Twice the signed area in east / north terms: positive for a ring that runs counter-clockwise seen from above. */
function areaEastNorth(ring: XZ[]): number {
  let sum = 0;
  for (let i = 0; i + 1 < ring.length; i++) sum += ring[i + 1].x * ring[i].z - ring[i].x * ring[i + 1].z;
  return sum;
}

function oriented(ring: XZ[], counterClockwise: boolean): XZ[] {
  return areaEastNorth(ring) > 0 === counterClockwise ? ring : ring.reverse();
}

/** Joins way pieces end to end (reversing pieces as needed) into closed rings; pieces that never close are dropped. */
function stitch(pieces: LatLon[][]): LatLon[][] {
  const pending = pieces.filter((p) => p.length >= 2);
  const rings: LatLon[][] = [];
  while (pending.length > 0) {
    const ring = [...pending.shift()!];
    while (!isClosed(ring)) {
      const end = ring[ring.length - 1];
      const i = pending.findIndex((p) => samePoint(p[0], end) || samePoint(p[p.length - 1], end));
      if (i < 0) break;
      const [piece] = pending.splice(i, 1);
      const next = samePoint(piece[0], end) ? piece : [...piece].reverse();
      for (let k = 1; k < next.length; k++) ring.push(next[k]);
    }
    if (isClosed(ring)) rings.push(ring);
  }
  return rings;
}

/**
 * The area rings of a closed way or a multipolygon relation, in world metres, each closed (first point == last).
 * Outer rings run counter-clockwise seen from above, inner rings clockwise. Members with role "outer" or no role
 * are outer. Open ways, other relations and member rings that cannot be closed give no rings.
 */
export function ringsOf(e: OsmElement): { outer: XZ[][]; inner: XZ[][] } {
  if (e.type === 'way') {
    const g = e.geometry ?? [];
    return g.every(placed) && isClosed(g) ? { outer: [oriented(toWorld(g), true)], inner: [] } : { outer: [], inner: [] };
  }
  if (e.type !== 'relation' || e.tags.type !== 'multipolygon') return { outer: [], inner: [] };
  const pieces = (role: (r: string) => boolean): LatLon[][] =>
    (e.members ?? []).filter((m) => m.type === 'way' && role(m.role)).flatMap((m) => placedPieces(m.geometry));
  return {
    outer: stitch(pieces((r) => r === 'outer' || r === '')).map((r) => oriented(toWorld(r), true)),
    inner: stitch(pieces((r) => r === 'inner')).map((r) => oriented(toWorld(r), false)),
  };
}

/** The line of a way in world metres, in OpenStreetMap node order. Throws when a point is missing (see linesOf). */
export function lineOf(e: OsmElement): XZ[] {
  if (e.type !== 'way' || !e.geometry) throw new Error(`lineOf: ${osmId(e)} is not a way with geometry`);
  if (!e.geometry.every(placed)) throw new Error(`lineOf: ${osmId(e)} has a null point`);
  return toWorld(e.geometry);
}

/**
 * The lines of a way, or of a relation's way members, in world metres and node order. A geometry is cut where a point
 * is missing (null); pieces of fewer than two points, members without geometry and non-way members are left out.
 */
export function linesOf(e: OsmElement): XZ[][] {
  if (e.type === 'way') return placedPieces(e.geometry).map(toWorld);
  return memberLines(e).flatMap((m) => m.lines);
}

/** The way members of a relation that have a usable line, in member order, with their pieces (see linesOf). */
export function memberLines(e: OsmElement): { ref: number; role: string; lines: XZ[][] }[] {
  return (e.members ?? [])
    .filter((m) => m.type === 'way')
    .map((m) => ({ ref: m.ref, role: m.role, lines: placedPieces(m.geometry).map(toWorld) }))
    .filter((m) => m.lines.length > 0);
}

/** The point of a node, or the centre Overpass gives for a way or relation (`out center`), in world metres; null without one. */
export function pointOf(e: OsmElement): XZ | null {
  if (e.type === 'node') return placed(e as LatLon) ? latLonToWorld(e.lat!, e.lon!) : null;
  return placed(e.center) ? latLonToWorld(e.center.lat, e.center.lon) : null;
}
