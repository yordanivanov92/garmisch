/**
 * Every sentence the controls say about the live data, pure: the layers sheet's lines, the live chip, the live panel's
 * lines and lists, and a webcam's card. What is an estimate or a reconstruction is named so in the live core's own words
 * (busyWords.ts, layerWords.ts); the notices are the core's (LiveSnapshot.notices).
 */
import { GENERIC_NAMES } from '../labels/labelModel';
import { BUSYNESS_LABEL } from '../live/busyWords';
import type { LiveSnapshot, PartAge, SourceId } from '../live/engine';
import { CLOUDS_LABEL, NOTICES, WEBCAM_CREDIT } from '../live/layerWords';
import type { Area, StatusItem } from '../live/resort';
import { type LiveSettings } from '../live/settings';
import type { Webcam } from '../live/webcams';

const MIN = 60_000;

/** An age: "under 1 min", "4 min", "5 h", "3 days"; '' for one that is not known. */
export function ageText(ms: number): string {
  if (!Number.isFinite(ms)) return '';
  const min = Math.floor(ms / MIN);
  if (min < 1) return 'under 1 min';
  if (min < 60) return `${min} min`;
  const h = Math.floor(min / 60);
  if (h < 24) return `${h} h`;
  const days = Math.floor(h / 24);
  return days === 1 ? '1 day' : `${days} days`;
}

// ---------------------------------------------------------------- the switches

export type LayerKey = Exclude<keyof LiveSettings, 'keepAnimating'>;
/** The switches, in the order of the layers sheet. */
export const LAYER_KEYS: readonly LayerKey[] = ['clouds', 'precipitation', 'status', 'busyness', 'carParks', 'webcams'];

const LAYER_NOTES: Readonly<Record<LayerKey, string>> = {
  clouds: CLOUDS_LABEL,
  precipitation: 'Rain and snow: where the rain radar sees them',
  status: 'Lifts and pistes: read from zugspitze.de',
  busyness: BUSYNESS_LABEL,
  carParks: 'Car parks: read from zugspitze.de',
  webcams: 'Webcams: pictures from foto-webcam.eu',
};

/** What a layer is, "name: what it is". The car parks are read only while the lift status is (statusOn). */
export function layerNote(key: LayerKey, statusOn = true): string {
  return key === 'carParks' && !statusOn ? 'Car parks: need lifts and pistes switched on' : LAYER_NOTES[key];
}

// ---------------------------------------------------------------- the parts

type PartId = Exclude<SourceId, 'satellite'>;
const PART_NAMES: Readonly<Record<PartId, string>> = {
  radar: 'Rain radar', 'weather-valley': 'Weather report, Garmisch', 'weather-summit': 'Weather report, Zugspitze',
  'cloud-base': 'Cloud base', facilities: 'Lift status', parking: 'Parking status',
};

/** The parts the switched-on layers show (as client.ts neededSources asks for them), in the panel's order. */
export function shownParts(s: LiveSettings): PartId[] {
  const weather = s.clouds || s.precipitation || s.busyness;
  const needs: Record<PartId, boolean> = {
    radar: s.precipitation || s.busyness, 'weather-valley': weather, 'weather-summit': weather, 'cloud-base': s.clouds,
    facilities: s.status, parking: s.status && (s.carParks || s.busyness),
  };
  return (Object.keys(needs) as PartId[]).filter((id) => needs[id]);
}

/**
 * A part with its age and how it stands, by the core's own word for it (engine.ts PartNow): "Rain radar · 4 min", "Rain
 * radar · 30 min, old", "Lift status · unavailable". An old page's lifts and car parks are not shown as they were (the
 * core gives them as unknown), and its line says so; an age the device's clock puts in doubt is not given.
 */
export function partLine(id: PartId, age: PartAge): string {
  const name = PART_NAMES[id];
  switch (age.now) {
    case 'ok': return `${name} · ${ageText(age.ageMs)}`;
    case 'old': return `${name} · ${ageText(age.ageMs)}, ${id === 'facilities' || id === 'parking' ? 'too old to show' : 'old'}`;
    case 'refused': return `${name} · unavailable, the page could not be read`;
    case 'unavailable': return `${name} · unavailable`;
    case 'clock': return `${name} · age not known`;
    case 'waiting': return `${name} · no data yet`;
  }
}

export interface PanelLine { id: PartId; text: string; tone: 'ok' | 'warn' }

/** The live panel's line for each part shown. */
export function panelLines(snap: LiveSnapshot, s: LiveSettings): PanelLine[] {
  return shownParts(s).map((id) => ({ id, text: partLine(id, snap.ages[id]), tone: snap.ages[id].now === 'ok' ? 'ok' : 'warn' }));
}

// ---------------------------------------------------------------- the notices and the chip

const sentence = (note: string) => note[0].toUpperCase() + note.slice(1);

/** What the chip and the panel are written from: the live client's snapshot, what the time shown lacks ("no radar for this
 *  time", or ''), and whether the live data could not be started at all (LiveClient.failed). */
export interface LiveNow { snap: LiveSnapshot | null; note: string; failed: boolean }

/** The note as a sentence, '' for none. */
export const noteText = (live: LiveNow): string => (live.note ? sentence(live.note) : '');

/** The panel's notices: the core's (only of what is shown: ShowOptions.uses), and the note unless there is no radar at all. */
export function panelNotices(live: LiveNow, s: LiveSettings): string[] {
  if (shownParts(s).length === 0) return [];
  if (live.failed) return [NOTICES.liveFailed];
  const out = live.snap?.notices ?? [];
  return live.note && live.snap?.ages.radar.now !== 'unavailable' ? [...out, noteText(live)] : [...out];
}

/** The live chip's words: null (no chip) while everything shown is fresh, else the panel's first notice. */
export const liveChip = (live: LiveNow, s: LiveSettings): string | null => panelNotices(live, s)[0] ?? null;

// ---------------------------------------------------------------- the panel's lists

const AREA_NAMES: Readonly<Record<Area, string>> = { zugspitze: 'Zugspitze', 'garmisch-classic': 'Garmisch-Classic', wank: 'Wank' };
/** A car park's state in its own words: the page's "belegt" is "full or not available". */
const PARKING_STATES: Readonly<Record<StatusItem['state'], string>> = {
  open: 'free', limited: 'free', closed: 'full or not available', unknown: 'unknown',
};

const MORE_OPEN: readonly StatusItem['state'][] = ['open', 'limited', 'closed', 'unknown'];

/** The resort's items that match nothing on the map: those with a name of their own, each name of an area once (open if
 *  one of them is). */
export function unmatchedLines(items: readonly StatusItem[]): { name: string; where: string; state: string }[] {
  const out = new Map<string, { name: string; where: string; parking: boolean; state: StatusItem['state'] }>();
  for (const it of items) {
    // ("Blue run" says nothing to look for, unless a number stands with it)
    if (!it.ref && (it.name.trim() === '' || GENERIC_NAMES.has(it.name.trim()))) continue;
    const name = it.ref ? `${it.name} (${it.ref})` : it.name, parking = it.group === 'parking';
    const key = `${it.area} ${parking} ${name.toLocaleLowerCase('de')}`;
    const had = out.get(key);
    if (!had) out.set(key, { name, where: AREA_NAMES[it.area], parking, state: it.state });
    else if (MORE_OPEN.indexOf(it.state) < MORE_OPEN.indexOf(had.state)) had.state = it.state;
  }
  return [...out.values()].map((l) => ({ name: l.name, where: l.where, state: l.parking ? PARKING_STATES[l.state] : l.state }));
}

/** The webcams' credit line. */
export const WEBCAMS_CREDIT_LINE = `Webcams: ${WEBCAM_CREDIT}`;

/** The credits of what is shown, each once. */
export function panelCredits(snap: LiveSnapshot | null, s: LiveSettings): string[] {
  const out = new Set<string>();
  for (const id of snap ? shownParts(s) : []) {
    const age = snap!.ages[id];
    if (age.state === 'fresh' || age.state === 'stale') out.add(age.credit);
  }
  if (s.webcams) out.add(WEBCAMS_CREDIT_LINE);
  return [...out];
}

// ---------------------------------------------------------------- a webcam's card

const WINDS = ['north', 'north-east', 'east', 'south-east', 'south', 'south-west', 'west', 'north-west'];

/** Where a camera stands and looks: what its card says under its name, after "Webcam". */
export function webcamSub(cam: Pick<Webcam, 'elevM' | 'viewDeg'>): string {
  return `${cam.elevM.toLocaleString('en-US')} m · looks ${WINDS[Math.round(cam.viewDeg / 45) % 8]}`;
}

const BERLIN_CLOCK = new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/Berlin', hour: '2-digit', minute: '2-digit' });
const BERLIN_DAY = new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/Berlin', day: 'numeric', month: 'short' });

/** What is known of a webcam picture's age: when it was loaded (Germany's clock, as every time here). When it was taken
 *  is not: the camera's page says it. `late`: a newer one was asked for since and did not come. In two parts: the first is
 *  enough where there is room for one line only. */
export function pictureLoaded(loadedMs: number, nowMs: number, late: boolean): [string, string] {
  const day = BERLIN_DAY.format(loadedMs), when = BERLIN_CLOCK.format(loadedMs);
  return [`Loaded ${day === BERLIN_DAY.format(nowMs) ? '' : `${day}, `}${when}`, `${late ? ', no newer one came' : ''} · time of the picture: see the camera's page`];
}

/** Which of a marker's cameras is shown (index from 0). */
export const webcamPosition = (index: number, count: number): string => `${index + 1} of ${count}`;
