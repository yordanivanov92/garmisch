/**
 * Measured snow depths: the DWD stations the model is corrected and checked against, parsers for their two file kinds
 * and the store of readings.
 *
 * - Daily: the "more_precip/recent" zip of a precipitation station holds produkt_nieder_tag_*.txt, one line per day,
 *   ';'-separated, with STATIONS_ID, MESS_DATUM (yyyymmdd) and SH_TAG, the snow depth (cm) read at the morning
 *   observation (06:00 UTC); −999 is missing. The zip is read here without any library: the entry is found in the zip's
 *   central directory and inflated with DecompressionStream('deflate-raw') (Node 22 and the phone's WebView).
 * - Hourly: the POI file of a weather report station holds the last 25 hours, newest first, ';'-separated with a
 *   decimal comma, '---' for missing, the snow depth (cm) in the column named total_snow_depth.
 */
import { DataError } from '../data/load';

/** One measured snow depth: station key (as STATIONS), its height (m), time (epoch ms, UTC) and depth (cm). */
export interface Reading { station: string; elev: number; at: number; depthCm: number }

/**
 * The stations, by key: DWD station id for the daily files, the POI id for the hourly ones. `correct`: used to
 * correct the model; `check`: only compared with it. Grainau-Eibsee is a check station: in the recorded season its snow
 * barely settled (28 cm for a week while every other station lost a quarter to a half), and used for correction it
 * spread that to its whole height band, making the other check stations worse (Task 4 report, fix round 1).
 */
export const STATIONS: Readonly<Record<string, { name: string; elev: number; kind: 'daily' | 'poi'; use: 'correct' | 'check' }>> =
  Object.freeze({
    '01550': { name: 'Garmisch-Partenkirchen', elev: 719, kind: 'daily', use: 'correct' },
    '01734': { name: 'Grainau-Eibsee', elev: 1008, kind: 'daily', use: 'check' },
    '02759': { name: 'Krün', elev: 873, kind: 'daily', use: 'check' },
    '03307': { name: 'Mittenwald-Buckelwiesen', elev: 983, kind: 'daily', use: 'check' },
    '03677': { name: 'Oberammergau', elev: 832, kind: 'daily', use: 'check' },
    '10963': { name: 'Garmisch-Partenkirchen (hourly)', elev: 719, kind: 'poi', use: 'correct' },
    Z917_: { name: 'Osterfelderkopf', elev: 1800, kind: 'poi', use: 'correct' },
    Z914_: { name: 'Zugspitzplatt', elev: 2420, kind: 'poi', use: 'correct' },
  });

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
/** How many days of readings the store keeps, counted back from its newest reading. */
const KEEP_DAYS = 400;

/** The daily precipitation-station file of DWD station `dwd` ("recent": about the last 500 days). */
export function dailyUrl(dwd: string): string {
  return `https://opendata.dwd.de/climate_environment/CDC/observations_germany/climate/daily/more_precip/recent/tageswerte_RR_${dwd}_akt.zip`;
}

/** The hourly weather report of POI station `id` (the last 25 hours). */
export function poiUrl(id: string): string {
  return `https://opendata.dwd.de/weather/weather_reports/poi/${id}-BEOB.csv`;
}

function stationElev(station: string): number {
  const s = STATIONS[station];
  if (!s) throw new RangeError(`unknown snow station "${station}"`);
  return s.elev;
}

// ---------------------------------------------------------------------------------------------- zip

const EOCD_SIG = 0x06054b50;
const ZIP64_LOCATOR_SIG = 0x07064b50;
const CENTRAL_SIG = 0x02014b50;
const LOCAL_SIG = 0x04034b50;

let crcTable: Uint32Array | null = null;

/** CRC-32 (IEEE 802.3), as stored in a zip entry. */
function crc32(bytes: Uint8Array): number {
  if (!crcTable) {
    crcTable = new Uint32Array(256);
    for (let n = 0; n < 256; n++) {
      let c = n;
      for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      crcTable[n] = c >>> 0;
    }
  }
  let c = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) c = crcTable[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

async function inflateRaw(data: Uint8Array): Promise<Uint8Array> {
  const stream = new Blob([new Uint8Array(data)]).stream().pipeThrough(new DecompressionStream('deflate-raw'));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

/**
 * The one entry of zip `bytes` whose name matches `pattern`, uncompressed and checked against its CRC. Throws DataError
 * (naming `file`) on anything it does not read with certainty: no or several matching entries, an encrypted entry, a
 * zip64 or split archive, a method other than stored or deflate, or a size or CRC that does not match.
 */
async function zipEntry(bytes: Uint8Array, pattern: RegExp, file: string): Promise<{ name: string; data: Uint8Array }> {
  const fail = (why: string): never => { throw new DataError(`${file}: ${why}`); };
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const u16 = (at: number) => view.getUint16(at, true);
  const u32 = (at: number) => view.getUint32(at, true);

  // The end-of-central-directory record: 22 bytes plus a comment of up to 65535 bytes, at the very end.
  let eocd = -1;
  for (let at = bytes.length - 22; at >= Math.max(0, bytes.length - 22 - 0xffff); at--) {
    if (u32(at) === EOCD_SIG && at + 22 + u16(at + 20) === bytes.length) { eocd = at; break; }
  }
  if (eocd < 0) fail('not a zip file (no end of central directory)');
  if (eocd >= 20 && u32(eocd - 20) === ZIP64_LOCATOR_SIG) fail('zip64 archives are not read');
  if (u16(eocd + 4) !== 0 || u16(eocd + 6) !== 0) fail('split (multi-disk) archives are not read');
  const count = u16(eocd + 10);
  const dirSize = u32(eocd + 12);
  const dirAt = u32(eocd + 16);
  if (count === 0xffff || dirSize === 0xffffffff || dirAt === 0xffffffff) fail('zip64 archives are not read');
  if (u16(eocd + 8) !== count) fail('split (multi-disk) archives are not read');
  if (dirAt + dirSize > eocd) fail('central directory lies outside the file');

  const matches: { name: string; flags: number; method: number; crc: number; size: number; rawSize: number; local: number }[] = [];
  let at = dirAt;
  for (let k = 0; k < count; k++) {
    if (at + 46 > eocd || u32(at) !== CENTRAL_SIG) fail(`central directory entry ${k} is damaged`);
    const nameLen = u16(at + 28);
    const name = new TextDecoder('latin1').decode(bytes.subarray(at + 46, at + 46 + nameLen));
    if (pattern.test(name)) {
      matches.push({ name, flags: u16(at + 8), method: u16(at + 10), crc: u32(at + 16), size: u32(at + 20),
        rawSize: u32(at + 24), local: u32(at + 42) });
    }
    at += 46 + nameLen + u16(at + 30) + u16(at + 32);
  }
  if (matches.length === 0) fail(`no entry matches ${pattern}`);
  if (matches.length > 1) fail(`${matches.length} entries match ${pattern}: ${matches.map((m) => m.name).join(', ')}`);
  const e = matches[0];
  if (e.flags & 0x41) fail(`${e.name} is encrypted`);
  if (e.size === 0xffffffff || e.rawSize === 0xffffffff || e.local === 0xffffffff) fail('zip64 archives are not read');
  if (e.local + 30 > bytes.length || u32(e.local) !== LOCAL_SIG) fail(`${e.name}: local header is damaged`);
  const start = e.local + 30 + u16(e.local + 26) + u16(e.local + 28);
  if (start + e.size > bytes.length) fail(`${e.name}: data runs past the end of the file`);
  const packed = bytes.subarray(start, start + e.size);

  let data: Uint8Array;
  if (e.method === 0) {
    data = packed;
  } else if (e.method === 8) {
    try {
      data = await inflateRaw(packed);
    } catch (err) {
      return fail(`${e.name}: deflate data is damaged (${(err as Error)?.message || String(err)})`);
    }
  } else {
    return fail(`${e.name}: compression method ${e.method} is not read`);
  }
  if (data.length !== e.rawSize) fail(`${e.name}: ${data.length} bytes uncompressed, the directory says ${e.rawSize}`);
  if (crc32(data) !== e.crc) fail(`${e.name}: CRC does not match`);
  return { name: e.name, data };
}

// ---------------------------------------------------------------------------------------------- parsers

/**
 * One day of a DWD daily precipitation station, at 06:00 UTC of MESS_DATUM (`at`): the snow depth (SH_TAG, cm) and the
 * new snow of the last 24 hours (NSH_TAG, cm) read then, and the precipitation (RS, mm) of the 24 hours that START
 * then (DWD: "06:00 – 06 FT. UTC", 05:51 to 05:50 UTC of the next day) with its form (RSF: 0 none, 6 rain, 7 snow,
 * 8 rain and snow, 4 not known). null where the file has −999.
 */
export interface DailyRow {
  station: string; elev: number; at: number;
  depthCm: number | null; newSnowCm: number | null; precipMm: number | null; precipForm: number | null;
}

/**
 * Every day of a DWD daily precipitation-station zip (see dailyUrl) for `station` (a key of STATIONS). Throws DataError
 * when the zip or the table is not as described, or belongs to another station.
 */
export async function parseDailyRows(bytes: Uint8Array, station: string): Promise<DailyRow[]> {
  const elev = stationElev(station);
  const file = `daily zip of ${station}`;
  const entry = await zipEntry(bytes, /^produkt_[^/]*\.txt$/, file);
  const where = `${file}, ${entry.name}`;
  const lines = new TextDecoder('latin1').decode(entry.data).split(/\r?\n/).filter((l) => l.trim() !== '');
  if (lines.length === 0) throw new DataError(`${where}: empty`);
  const head = lines[0].split(';').map((s) => s.trim());
  const col = (name: string): number => {
    const i = head.indexOf(name);
    if (i < 0) throw new DataError(`${where}: no column ${name}`);
    return i;
  };
  const cId = col('STATIONS_ID');
  const cDate = col('MESS_DATUM');
  const cols = { depthCm: col('SH_TAG'), newSnowCm: col('NSH_TAG'), precipMm: col('RS'), precipForm: col('RSF') };
  const out: DailyRow[] = [];
  for (let k = 1; k < lines.length; k++) {
    const f = lines[k].split(';').map((s) => s.trim());
    if (Number(f[cId]) !== Number(station)) throw new DataError(`${where}: line ${k + 1} is station ${f[cId]}`);
    const date = /^(\d{4})(\d{2})(\d{2})$/.exec(f[cDate] ?? '');
    if (!date) throw new DataError(`${where}: line ${k + 1} cannot be read`);
    const row: DailyRow = { station, elev, at: Date.UTC(+date[1], +date[2] - 1, +date[3], 6), depthCm: null, newSnowCm: null,
      precipMm: null, precipForm: null };
    for (const [key, c] of Object.entries(cols) as [keyof typeof cols, number][]) {
      const v = Number(f[c]);
      if (f[c] === undefined || f[c] === '' || !Number.isFinite(v)) throw new DataError(`${where}: line ${k + 1} cannot be read`);
      if (v === -999) continue;
      if (v < 0) throw new DataError(`${where}: line ${k + 1} has ${key} ${v}`);
      row[key] = v;
    }
    out.push(row);
  }
  return out;
}

/**
 * The snow depths of a DWD daily precipitation-station zip (see dailyUrl) for `station` (a key of STATIONS): one
 * reading per day with SH_TAG, at 06:00 UTC of MESS_DATUM; −999 (missing) is skipped. Throws DataError as
 * parseDailyRows.
 */
export async function parseDailyZip(bytes: Uint8Array, station: string): Promise<Reading[]> {
  return (await parseDailyRows(bytes, station)).flatMap((r) =>
    r.depthCm === null ? [] : [{ station, elev: r.elev, at: r.at, depthCm: r.depthCm }]);
}

/**
 * The snow depths of a DWD POI weather report (see poiUrl) for `station` (a key of STATIONS), oldest first. The file:
 * a header line of field names (one of them total_snow_depth), a units line that starts with the station key and
 * "Unit" and gives that column in cm, a line of German names, then rows dated dd.mm.yy hh:mm (UTC) with as many fields
 * as the header; '---' (no value) is skipped. A last row with fewer fields (a file cut off in transfer) is dropped.
 * Throws DataError when the file is of another station or in another layout (no such column, another unit, a row
 * that is not dated as above, a row cut short before the last), or a depth is not a number ≥ 0.
 */
export function parsePoiCsv(text: string, station: string): Reading[] {
  const elev = stationElev(station);
  const where = `POI file of ${station}`;
  const lines = text.split(/\r?\n/);
  while (lines.length > 0 && lines[lines.length - 1].trim() === '') lines.pop();
  const header = (lines[0] ?? '').split(';').map((x) => x.trim());
  const col = header.indexOf('total_snow_depth');
  if (col < 0) throw new DataError(`${where}: no column total_snow_depth`);
  const units = (lines[1] ?? '').split(';').map((x) => x.trim());
  if (units[0] !== station || units[1] !== 'Unit') throw new DataError(`${where}: the units line is "${units.slice(0, 2).join(';')}"`);
  if (units[col] !== 'cm') throw new DataError(`${where}: total_snow_depth is in "${units[col] ?? ''}", not cm`);
  const out: Reading[] = [];
  for (let k = 3; k < lines.length; k++) {
    const f = lines[k].split(';');
    if (f.length !== header.length) {
      if (k === lines.length - 1 && f.length < header.length) break;       // cut off in transfer
      throw new DataError(`${where}: line ${k + 1} has ${f.length} fields, the header ${header.length}`);
    }
    const date = /^(\d{2})\.(\d{2})\.(\d{2})$/.exec(f[0].trim());
    const time = /^(\d{2}):(\d{2})$/.exec(f[1].trim());
    if (!date || !time) throw new DataError(`${where}: line ${k + 1} is not dated dd.mm.yy hh:mm`);
    const v = f[col].trim();
    if (v === '---' || v === '') continue;
    const depth = Number(v.replace(',', '.'));
    if (!Number.isFinite(depth) || depth < 0) throw new DataError(`${where}: line ${k + 1} has snow depth "${v}"`);
    out.push({ station, elev, at: Date.UTC(2000 + +date[3], +date[2] - 1, +date[1], +time[1], +time[2]), depthCm: depth });
  }
  return out.sort((a, b) => a.at - b.at);
}

// ---------------------------------------------------------------------------------------------- store

/**
 * `store` with `add` merged in: one reading per station and hour, the newest of that hour (at the same time, the one of
 * `add`, then the later in its list), sorted by time and then station, and only the last 400 days before the newest
 * reading kept.
 */
export function mergeReadings(store: Reading[], add: Reading[]): Reading[] {
  const byKey = new Map<string, Reading>();
  for (const r of [...store, ...add]) {
    const key = `${r.station}@${Math.floor(r.at / HOUR)}`;
    const had = byKey.get(key);
    if (!had || r.at >= had.at) byKey.set(key, r);
  }
  const all = [...byKey.values()];
  const newest = all.reduce((m, r) => Math.max(m, r.at), -Infinity);
  return all
    .filter((r) => r.at > newest - KEEP_DAYS * DAY)
    .sort((a, b) => a.at - b.at || (a.station < b.station ? -1 : a.station > b.station ? 1 : 0));
}
