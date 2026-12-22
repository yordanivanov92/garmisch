/**
 * Every sentence the controls say about the live data, pure: the layers sheet's lines, the live chip, the live panel's
 * lines and lists, and a webcam's card. What is an estimate or a reconstruction is named so in the live core's own words
 * (busyWords.ts, layerWords.ts); the notices are the core's (LiveSnapshot.notices).
 */
import { BUSYNESS_LABEL } from '../live/busyWords';
import type { LiveSnapshot, PartAge, SourceId } from '../live/engine';
import { CLOUDS_LABEL, NOTICES, WEBCAM_CREDIT } from '../live/layerWords';
import type { Area, StatusItem } from '../live/resort';
import { LIVE_DEFAULTS, type LiveSettings } from '../live/settings';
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
 * A part with its age and state: "Rain radar · 4 min", "Rain radar · 30 min, old", "Lift status · unavailable". An old
 * page's lifts and car parks are not shown as they were (the core gives them as unknown), and its line says so.
 */
export function partLine(id: PartId, age: PartAge): string {
  const name = PART_NAMES[id];
  switch (age.state) {
    case 'fresh': return `${name} · ${ageText(age.ageMs)}`;
    case 'stale': return `${name} · ${ageText(age.ageMs)}, ${id === 'facilities' || id === 'parking' ? 'too old to show' : 'old'}`;
    case 'gone': return `${name} · unavailable`;
    case 'never': return `${name} · no data yet`;
  }
}

/** The notice that says a part is unavailable whatever its age (never arrived, or a page that could not be read). */
const UNAVAILABLE: Readonly<Partial<Record<PartId, string>>> = {
  radar: NOTICES.radarUnavailable, facilities: NOTICES.liftsUnavailable, parking: NOTICES.parkingUnavailable,
};

export interface PanelLine { id: PartId; text: string; tone: 'ok' | 'warn' }

/** The live panel's line for each part shown. An age that the device's clock puts in doubt is not given. */
export function panelLines(snap: LiveSnapshot, s: LiveSettings): PanelLine[] {
  const doubt = snap.notices.includes(NOTICES.clockDiffers);
  return shownParts(s).map((id) => {
    const age = snap.ages[id];
    const none = UNAVAILABLE[id];
    const text = none && snap.notices.includes(none) ? `${PART_NAMES[id]} · unavailable`
      : doubt && age.state === 'stale' ? `${PART_NAMES[id]} · age not known` : partLine(id, age);
    return { id, text, tone: age.state === 'fresh' && !(none && snap.notices.includes(none)) ? 'ok' : 'warn' };
  });
}

// ---------------------------------------------------------------- the notices and the chip

/** What each notice starts with (engine.ts), and the parts it is about; any other (the clock) is about them all. */
const ABOUT: readonly [string, PartId[]][] = [
  ['Rain radar', ['radar']], ['Weather report', ['weather-valley', 'weather-summit']], ['Lift status', ['facilities']],
  ['Parking status', ['parking']],
];

/** The core's notices that are about something shown. */
export function shownNotices(snap: LiveSnapshot, s: LiveSettings): string[] {
  const parts = shownParts(s);
  return snap.notices.filter((n) => {
    const about = ABOUT.find(([start]) => n.startsWith(start));
    return parts.length > 0 && (!about || about[1].some((id) => parts.includes(id)));
  });
}

const sentence = (note: string) => note[0].toUpperCase() + note.slice(1);

/** The panel's notices: the core's, and `note` (as for the chip) unless there is no radar at all. */
export function panelNotices(snap: LiveSnapshot | null, s: LiveSettings, note: string): string[] {
  const out = snap ? shownNotices(snap, s) : [];
  return note && !out.includes(NOTICES.radarUnavailable) ? [...out, sentence(note)] : out;
}

/**
 * The live chip's words: null (no chip) while everything shown is fresh, else the first notice; without one, `note`
 * (what the time shown lacks: "no radar for this time").
 */
export function liveChip(snap: LiveSnapshot | null, s: LiveSettings = LIVE_DEFAULTS, note = ''): string | null {
  if (!snap) return null;
  return shownNotices(snap, s)[0] ?? (note ? sentence(note) : null);
}

// ---------------------------------------------------------------- the panel's lists

const AREA_NAMES: Readonly<Record<Area, string>> = { zugspitze: 'Zugspitze', 'garmisch-classic': 'Garmisch-Classic', wank: 'Wank' };
/** A car park's state in its own words: the page's "belegt" is "full or not available". */
const PARKING_STATES: Readonly<Record<StatusItem['state'], string>> = {
  open: 'free', limited: 'free', closed: 'full or not available', unknown: 'unknown',
};

/** The resort's items that match nothing on the map. */
export function unmatchedLines(items: readonly StatusItem[]): { name: string; where: string; state: string }[] {
  return items.map((it) => ({ name: it.ref ? `${it.name} (${it.ref})` : it.name, where: AREA_NAMES[it.area],
    state: it.group === 'parking' ? PARKING_STATES[it.state] : it.state }));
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

/** Which of a marker's cameras is shown (index from 0). */
export const webcamPosition = (index: number, count: number): string => `${index + 1} of ${count}`;
