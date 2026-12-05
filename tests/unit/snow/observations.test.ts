import { readFileSync } from 'node:fs';
import { expect, test } from 'vitest';
import { DataError } from '../../../src/data/load';
import {
  STATIONS, dailyUrl, mergeReadings, parseDailyRows, parseDailyZip, parsePoiCsv, poiUrl, type Reading,
} from '../../../src/snow/observations';

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const FIXTURES = new URL('../../fixtures/snow/', import.meta.url);
const rawZip = new Uint8Array(readFileSync(new URL('raw/tageswerte_RR_01550_akt.zip', FIXTURES)));
const rawCsv = readFileSync(new URL('raw/Z914_-BEOB.csv', FIXTURES), 'latin1');
const at = (iso: string) => Date.parse(iso);

// ---------------------------------------------------------------------------------------------- a minimal zip writer

function crc32(bytes: Uint8Array): number {
  let c = 0xffffffff;
  for (const b of bytes) {
    c ^= b;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  }
  return (c ^ 0xffffffff) >>> 0;
}

/** A zip of stored (uncompressed) entries; `count` overrides the entry count in the end record (0xffff: zip64). */
function storedZip(entries: { name: string; text: string; flags?: number }[], count?: number): Uint8Array {
  const parts: number[] = [];
  const central: number[] = [];
  const u16 = (a: number[], v: number) => a.push(v & 0xff, (v >>> 8) & 0xff);
  const u32 = (a: number[], v: number) => { u16(a, v & 0xffff); u16(a, v >>> 16); };
  for (const e of entries) {
    const name = new TextEncoder().encode(e.name);
    const data = new TextEncoder().encode(e.text);
    const offset = parts.length;
    const crc = crc32(data);
    u32(parts, 0x04034b50); u16(parts, 20); u16(parts, e.flags ?? 0); u16(parts, 0); u32(parts, 0); u32(parts, crc);
    u32(parts, data.length); u32(parts, data.length); u16(parts, name.length); u16(parts, 0);
    parts.push(...name, ...data);
    u32(central, 0x02014b50); u16(central, 20); u16(central, 20); u16(central, e.flags ?? 0); u16(central, 0); u32(central, 0);
    u32(central, crc); u32(central, data.length); u32(central, data.length); u16(central, name.length); u16(central, 0);
    u16(central, 0); u16(central, 0); u16(central, 0); u32(central, 0); u32(central, offset);
    central.push(...name);
  }
  const end: number[] = [];
  const n = count ?? entries.length;
  u32(end, 0x06054b50); u16(end, 0); u16(end, 0); u16(end, n); u16(end, n); u32(end, central.length); u32(end, parts.length);
  u16(end, 0);
  return new Uint8Array([...parts, ...central, ...end]);
}

const TABLE = 'STATIONS_ID;MESS_DATUM;QN_6;  RS; RSF;SH_TAG;NSH_TAG;eor\r\n' +
  '       1550;20261127;    3;  20.1;   7;  20;  19;eor\r\n' +
  '       1550;20261128;    3;   0.0;   0;-999;-999;eor\r\n';

// ---------------------------------------------------------------------------------------------- tests

test('station list and URLs', () => {
  expect(dailyUrl('01550')).toBe(
    'https://opendata.dwd.de/climate_environment/CDC/observations_germany/climate/daily/more_precip/recent/tageswerte_RR_01550_akt.zip');
  expect(poiUrl('Z914_')).toBe('https://opendata.dwd.de/weather/weather_reports/poi/Z914_-BEOB.csv');
  expect(STATIONS['01550']).toMatchObject({ elev: 719, kind: 'daily', use: 'correct' });
  expect(STATIONS['01734']).toMatchObject({ elev: 1008, kind: 'daily', use: 'check' });      // see STATIONS
  for (const id of ['02759', '03307', '03677']) expect(STATIONS[id]).toMatchObject({ kind: 'daily', use: 'check' });
  expect(STATIONS.Z917_).toMatchObject({ elev: 1800, kind: 'poi' });
  expect(STATIONS.Z914_).toMatchObject({ elev: 2420, kind: 'poi' });
});

test('daily zip', async () => {
  const all = await parseDailyZip(rawZip, '01550');
  const season = all.filter((r) => r.at >= at('2026-10-01T00:00:00Z'));
  expect(season.length).toBeGreaterThanOrEqual(60);
  const on = (iso: string) => season.find((r) => r.at === at(iso))?.depthCm;
  expect(on('2026-11-27T06:00:00Z')).toBe(20);
  expect(on('2026-12-03T06:00:00Z')).toBe(5);
  for (const r of all) {
    expect(r.at % DAY).toBe(6 * HOUR);
    expect(r).toMatchObject({ station: '01550', elev: 719 });
    expect(r.depthCm).toBeGreaterThanOrEqual(0);
  }
  // The recorded fixture is this zip's season.
  const fixture = JSON.parse(readFileSync(new URL('daily-01550.json', FIXTURES), 'utf8')).readings as
    { at: string; depthCm: number | null; precipMm: number | null }[];
  expect(season.map((r) => [r.at, r.depthCm])).toEqual(fixture.filter((r) => r.depthCm !== null).map((r) => [at(r.at), r.depthCm]));

  // The whole day: precipitation (RS, the 24 h from 06 UTC), its form, new snow; −999 is null.
  const rows = (await parseDailyRows(rawZip, '01550')).filter((r) => r.at >= at('2026-10-01T00:00:00Z'));
  expect(rows.map((r) => [r.at, r.precipMm])).toEqual(fixture.map((r) => [at(r.at), r.precipMm]));
  expect(rows.find((r) => r.at === at('2026-11-26T06:00:00Z'))).toMatchObject({ precipMm: 23.1, precipForm: 4, depthCm: 1,
    newSnowCm: null });
  expect(rows.reduce((sum, r) => sum + (r.precipMm ?? 0), 0)).toBeCloseTo(199.5, 6);

  // A damaged zip: a byte of the compressed data changed, or the file cut short.
  const damaged = rawZip.slice();
  const local = Buffer.from(rawZip).indexOf('produkt_');       // the entry's name in its local header, then its data
  expect(local).toBeGreaterThan(0);
  damaged[local + 300] ^= 0x55;
  await expect(parseDailyZip(damaged, '01550')).rejects.toThrow(DataError);
  await expect(parseDailyZip(rawZip.subarray(0, rawZip.length - 10), '01550')).rejects.toThrow(DataError);
  await expect(parseDailyZip(new Uint8Array(100), '01550')).rejects.toThrow(DataError);
});

test('daily zip: stored entry, missing values, and what is refused', async () => {
  const zip = storedZip([{ name: 'Metadaten.txt', text: 'x' }, { name: 'produkt_nieder_tag_1.txt', text: TABLE }]);
  expect(await parseDailyZip(zip, '01550')).toEqual([{ station: '01550', elev: 719, at: at('2026-11-27T06:00:00Z'), depthCm: 20 }]);
  expect(await parseDailyRows(zip, '01550')).toEqual([
    { station: '01550', elev: 719, at: at('2026-11-27T06:00:00Z'), depthCm: 20, newSnowCm: 19, precipMm: 20.1, precipForm: 7 },
    { station: '01550', elev: 719, at: at('2026-11-28T06:00:00Z'), depthCm: null, newSnowCm: null, precipMm: 0, precipForm: 0 },
  ]);
  const refused = [
    storedZip([{ name: 'produkt_nieder_tag_1.txt', text: TABLE, flags: 1 }]),                         // encrypted
    storedZip([{ name: 'produkt_a.txt', text: TABLE }, { name: 'produkt_b.txt', text: TABLE }]),      // two matches
    storedZip([{ name: 'other.txt', text: TABLE }]),                                                   // none
    storedZip([{ name: 'produkt_nieder_tag_1.txt', text: TABLE }], 0xffff),                          // zip64
    storedZip([{ name: 'produkt_nieder_tag_1.txt', text: TABLE.replace(/ {7}1550/g, '       1734') }]),   // other station
    storedZip([{ name: 'produkt_nieder_tag_1.txt', text: TABLE.replace('SH_TAG', 'XX') }]),          // no SH_TAG
  ];
  for (const zip of refused) await expect(parseDailyZip(zip, '01550')).rejects.toThrow(DataError);
  await expect(parseDailyZip(rawZip, 'nowhere')).rejects.toThrow(RangeError);
});

test('poi csv', () => {
  const readings = parsePoiCsv(rawCsv, 'Z914_');
  expect(Math.abs(readings.length - 25)).toBeLessThanOrEqual(2);
  const fixture = JSON.parse(readFileSync(new URL('poi-Z914_.json', FIXTURES), 'utf8')).readings as { at: string; depthCm: number }[];
  const newest = readings[readings.length - 1];
  expect(newest.depthCm).toBe(fixture[fixture.length - 1].depthCm);
  expect(newest.at).toBe(at(fixture[fixture.length - 1].at));
  for (let k = 1; k < readings.length; k++) expect(readings[k].at - readings[k - 1].at).toBe(HOUR);   // oldest first, hourly
  expect(readings[0]).toMatchObject({ station: 'Z914_', elev: 2420 });

  // '---' is skipped, a decimal comma is read.
  const lines = rawCsv.split(/\r?\n/);
  const col = lines[0].split(';').indexOf('total_snow_depth');
  const edit = (k: number, v: string) => { const f = lines[k].split(';'); f[col] = v; lines[k] = f.join(';'); };
  edit(3, '---');
  edit(4, '12,5');
  const edited = parsePoiCsv(lines.join('\n'), 'Z914_');
  expect(edited.length).toBe(readings.length - 1);
  expect(edited[edited.length - 1].depthCm).toBe(12.5);
  expect(() => parsePoiCsv(rawCsv.replace(/\n(\d\d\.\d\d\.\d\d);[^;]*;/, '\n$1;xx;'), 'Z914_')).toThrow(DataError);
});

test('poi csv: another station, unit or layout is refused; a row cut off at the end is dropped', () => {
  const readings = parsePoiCsv(rawCsv, 'Z914_');
  const lines = rawCsv.split(/\r?\n/).filter((l) => l.trim() !== '');
  const col = lines[0].split(';').indexOf('total_snow_depth');
  const withLine = (k: number, edit: (f: string[]) => string[]) =>
    lines.map((l, i) => (i === k ? edit(l.split(';')).join(';') : l)).join('\n');
  const refused = [
    rawCsv.replace('total_snow_depth', 'something_else'),                                       // no such column
    withLine(1, (f) => { f[0] = 'Z917_'; return f; }),                                         // another station's file
    withLine(1, (f) => { f[col] = 'mm'; return f; }),                                          // another unit
    lines.map((l, i) => (i >= 3 ? l.replace(/^(\d\d)\.(\d\d)\.(\d\d);/, '20$3-$2-$1;') : l)).join('\n'),   // another date format
    withLine(5, (f) => f.slice(0, col + 1)),                                                    // a row cut short, not the last
    withLine(5, (f) => [...f, 'x']),                                                            // a row with a field too many
  ];
  for (const text of refused) expect(() => parsePoiCsv(text, 'Z914_')).toThrow(DataError);
  expect(() => parsePoiCsv(rawCsv, 'Z917_')).toThrow(DataError);
  // The last row cut off inside total_snow_depth ("39" read as "3"): dropped, the rows before it read as they are.
  const last = lines.length - 1;
  const cut = lines.slice(0, last).join('\n') + '\n' + lines[last].split(';').slice(0, col).join(';') + ';3';
  const read = parsePoiCsv(cut, 'Z914_');
  const lastAt = Date.UTC(2000 + +lines[last].slice(6, 8), +lines[last].slice(3, 5) - 1, +lines[last].slice(0, 2), +lines[last].slice(9, 11));
  expect(read).toEqual(readings.filter((r) => r.at !== lastAt));
  expect(read.length).toBe(readings.length - (readings.some((r) => r.at === lastAt) ? 1 : 0));
  // Trailing empty lines are fine.
  expect(parsePoiCsv(rawCsv + '\n\n', 'Z914_')).toEqual(readings);
});

test('merge keeps one per station and hour', () => {
  const r = (station: string, iso: string, depthCm: number): Reading => ({ station, elev: STATIONS[station].elev, at: at(iso), depthCm });
  const store = [r('01550', '2026-12-01T06:00:00Z', 6), r('Z914_', '2026-12-04T10:00:00Z', 34), r('01734', '2026-12-01T06:00:00Z', 28)];
  const add = [r('Z914_', '2026-12-04T10:00:00Z', 35), r('01550', '2026-12-01T06:00:00Z', 7), r('01550', '2026-12-02T06:00:00Z', 5)];
  const merged = mergeReadings(store, add);
  expect(merged.map((x) => [x.station, new Date(x.at).toISOString().slice(0, 13), x.depthCm])).toEqual([
    ['01550', '2026-12-01T06', 7], ['01734', '2026-12-01T06', 28], ['01550', '2026-12-02T06', 5], ['Z914_', '2026-12-04T10', 35],
  ]);
  // The store keeps the last 400 days before its newest reading.
  const old = [r('01550', '2025-10-01T06:00:00Z', 1), r('01550', '2025-11-01T06:00:00Z', 2)];
  const kept = mergeReadings(old, [r('01550', '2026-12-01T06:00:00Z', 3)]);
  expect(kept.map((x) => x.depthCm)).toEqual([2, 3]);
  expect(mergeReadings([], [])).toEqual([]);
  // Within one station-hour the newer reading wins, whatever the order; at the same time, the one added.
  const early = r('Z914_', '2026-12-04T10:00:00Z', 30);
  const late = { ...r('Z914_', '2026-12-04T10:00:00Z', 31), at: at('2026-12-04T10:50:00Z') };
  expect(mergeReadings([late], [early]).map((x) => x.depthCm)).toEqual([31]);
  expect(mergeReadings([early], [late]).map((x) => x.depthCm)).toEqual([31]);
  expect(mergeReadings([], [late, early]).map((x) => x.depthCm)).toEqual([31]);
  expect(mergeReadings([early], [{ ...early, depthCm: 32 }]).map((x) => x.depthCm)).toEqual([32]);
});
