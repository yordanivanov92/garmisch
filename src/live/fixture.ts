/**
 * `live=fixture`: every source answered inside the page, at a fixed clock, with no network (for pictures and end-to-end
 * tests; loaded only in that mode). The radar, both stations and the cloud base are the recorded answers in
 * tests/fixtures/live (DWD data via Bright Sky and opendata.dwd.de, CC BY 4.0; see its README), read by parseAnswer as
 * real answers are. The resort's pages are never recorded (all rights reserved), so the lift, piste and car-park status
 * is made up from the map's own names: every named lift and piste of an area open in the day's hours (a few lifts
 * closed), a few car parks alternately full and free.
 *
 * At FIXTURE_NOW the recordings are hours old, and shown as such: the radar (01:15 UTC) is gone, so precipitation is
 * unknown everywhere; the stations (observed until 02:00 UTC) are stale, and the sky comes from their forecast rows.
 */
import cloudBaseCsv from '../../tests/fixtures/live/cloudbase-20261205T0140.csv?raw';
import radarJson from '../../tests/fixtures/live/radar-20261205T0120.json?raw';
import weatherJson from '../../tests/fixtures/live/weather-20261205T0140.json?raw';
import { parseAnswer, type ParsedAnswer, type SourceId } from './engine';
import type { MapNames } from './names';
import { AREAS, type StatusItem } from './resort';
import type { SkyRow } from './sky';
import type { LiveResult } from './worker';

/** The fixed clock of fixture mode: Saturday 5 December 2026, 11:00 in Germany. */
export const FIXTURE_NOW = Date.UTC(2026, 11, 5, 10, 0);

interface WeatherFixture { recordedMs: number; observedUntilMs: number; valley: SkyRow[]; summit: SkyRow[] }

/** A Bright Sky /weather answer of the recorded rows: observed before `observedUntilMs`, forecast from it. */
function weatherBody(rows: SkyRow[], observedUntilMs: number): unknown {
  return {
    weather: rows.map((r) => ({ ...r, source_id: Date.parse(r.timestamp) < observedUntilMs ? 1 : 2 })),
    sources: [{ id: 1, observation_type: 'historical' }, { id: 2, observation_type: 'forecast' }],
  };
}

/** Car parks in fixture mode: the first this many of the map with a name no other car park has. */
const FIXTURE_CAR_PARKS = 6;

/**
 * The made-up status of the map's named lifts and pistes in an area ('facilities'), or of some of its car parks
 * ('parking'): the map's car parks mostly lie in no area (the valley), so the first FIXTURE_CAR_PARKS with a name of
 * their own are given to the areas in turn, alternately full and free.
 */
function statusItems(names: MapNames, id: 'facilities' | 'parking'): StatusItem[] {
  const out: StatusItem[] = [];
  if (id === 'parking') {
    const parks = names.names.filter((n) => n.kind === 'parking' && n.name);
    const count = new Map<string, number>();
    for (const n of parks) count.set(n.name, (count.get(n.name) ?? 0) + 1);
    for (const n of parks.filter((q) => count.get(q.name) === 1).slice(0, FIXTURE_CAR_PARKS)) {
      const k = out.length;
      out.push({ area: n.area || AREAS[k % AREAS.length], group: 'parking', name: n.name, type: '', note: '', ref: '',
        state: k % 2 === 0 ? 'closed' : 'open', hours: '' });
    }
    return out;
  }
  let i = 0;
  for (const n of names.names) {
    if (!n.area || !n.name || n.kind === 'parking') continue;
    const k = i++;
    const base = { area: n.area, name: n.name, type: '', note: '', ref: n.ref };
    if (n.kind === 'lift') out.push({ ...base, group: 'lifts', state: k % 7 === 6 ? 'closed' : 'open', hours: k % 7 === 6 ? '' : '08:30–16:30' });
    else out.push({ ...base, group: 'slopes', state: 'open', hours: '08:30–16:00' });
  }
  return out;
}

/** LiveDeps.fetchParsed of fixture mode: the same answer for a source whatever its address, read at FIXTURE_NOW. */
export function fixtureFetchParsed(names: MapNames): (id: SourceId, url: string) => Promise<LiveResult> {
  const weather = JSON.parse(weatherJson) as WeatherFixture;
  return async (id) => {
    let parsed: ParsedAnswer;
    switch (id) {
      case 'radar': parsed = await parseAnswer(id, JSON.parse(radarJson), FIXTURE_NOW); break;
      case 'weather-valley': parsed = await parseAnswer(id, weatherBody(weather.valley, weather.observedUntilMs), FIXTURE_NOW); break;
      case 'weather-summit': parsed = await parseAnswer(id, weatherBody(weather.summit, weather.observedUntilMs), FIXTURE_NOW); break;
      case 'cloud-base': parsed = await parseAnswer(id, cloudBaseCsv, FIXTURE_NOW); break;
      case 'facilities': case 'parking': {
        const items = statusItems(names, id);
        parsed = { id, ok: true, dataMs: FIXTURE_NOW, received: true, items, summary: `fixture: ${items.length} items, made up` };
        break;
      }
      case 'satellite': return { error: 'not in fixture mode', kind: 'status', retryAtMs: 0 };
    }
    return { parsed };
  };
}
