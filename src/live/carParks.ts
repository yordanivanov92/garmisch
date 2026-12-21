/**
 * The resort's car parks on the map. The page names five valley car parks after their stations ("Parkplatz Hausberg");
 * the map has the lots round each station one by one, mostly without a name, so no name matches (matchToMap). Each page
 * car park here stands for the lots the map puts at its station's lift (CarPark.nearLiftIds) that have no name of
 * their own (none, or only a lot number: "P1"): the ones the map labels after the lift. A page car park not listed here
 * (the railway station in Garmisch) stays unmatched. Checked against the bake of 31 May 2026's extract.
 *
 * Pure: no clock, no network.
 */
import type { MapFeatures } from '../data/formats';
import { normaliseName, type Area } from './resort';

/** Page name -> the lift whose station it lies at, and the area whose skiing it serves (the page lists the Kreuzeck's
 *  under the Zugspitze as well: its lots are full by Garmisch-Classic's lifts). */
const AT_STATIONS: readonly { page: string; lift: string; area: Area }[] = Object.freeze([
  { page: 'Parkplatz Eibsee', lift: 'Seilbahn Zugspitze', area: 'zugspitze' },
  { page: 'Parkplatz Kreuzeck', lift: 'Kreuzeckbahn', area: 'garmisch-classic' },
  { page: 'Parkplatz Hausberg', lift: 'Hausbergbahn', area: 'garmisch-classic' },
  { page: 'Parkplatz Wankbahn', lift: 'Wankbahn', area: 'wank' },
]);

const NO_NAME = /^\s*(?:(?:P|PP|Parkplatz)\s*\d+[a-z]?)?\s*$/i;

/** Page car park (normaliseName) -> the map's lots it stands for, and its area; those with none on the map left out. */
export function stationCarParks(features: MapFeatures): Record<string, { ids: string[]; area: Area }> {
  const out: Record<string, { ids: string[]; area: Area }> = {};
  for (const { page, lift, area } of AT_STATIONS) {
    const lifts = new Set(features.lifts.filter((l) => l.name === lift).map((l) => l.id));
    const ids = features.carParks.filter((c) => NO_NAME.test(c.name ?? '') && c.nearLiftIds.some((id) => lifts.has(id))).map((c) => c.id);
    if (ids.length > 0) out[normaliseName(page)] = { ids, area };
  }
  return out;
}
