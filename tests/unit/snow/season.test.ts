/**
 * The recorded season against the measured snow depths: flat, open points at the station heights, driven by the
 * recorded weather from 1 October (tools/snow/validate.ts prints the same comparison in full).
 */
import { expect, test } from 'vitest';
import { seasonComparison } from '../../../tools/snow/validate';

const rows = new Map(seasonComparison().map((r) => [r.station, r]));
const row = (station: string) => {
  const r = rows.get(station);
  if (!r) throw new Error(`no comparison for ${station}`);
  return r;
};

test('the recorded season is compared', () => {
  for (const id of ['01550', '01734', '02759', '03307', '03677']) expect(row(id).readings.length, id).toBeGreaterThanOrEqual(60);
  for (const id of ['Z917_', 'Z914_', '10963']) expect(row(id).readings.length, id).toBeGreaterThanOrEqual(23);
  for (const r of rows.values()) for (const v of [...r.free, ...r.corrected]) expect(Number.isFinite(v) && v >= 0).toBe(true);
});

test('Garmisch 719 m', () => {
  const s = row('01550').freeStats;
  expect(s.rmse).toBeLessThanOrEqual(6);
  expect(s.agree).toBeGreaterThanOrEqual(0.85);
});

test('Grainau-Eibsee 1008 m', () => {
  expect(row('01734').freeStats.rmse).toBeLessThanOrEqual(10);
});

test('regional checks', () => {
  for (const id of ['02759', '03307', '03677']) expect(row(id).freeStats.rmse, id).toBeLessThanOrEqual(12);
});

test('high stations at the recording time', () => {
  for (const id of ['Z917_', 'Z914_']) {
    const r = row(id);
    const last = r.readings.length - 1;
    const ratio = r.free[last] / r.readings[last].depthCm;
    expect(ratio, id).toBeGreaterThanOrEqual(0.5);
    expect(ratio, id).toBeLessThanOrEqual(2);
  }
});

test('corrected run matches the correcting stations', () => {
  // Daily correction: each morning's depth before that morning's correction, against the reading.
  for (const id of ['01550', '01734']) expect(row(id).correctedStats.rmse, id).toBeLessThanOrEqual(3);
});
