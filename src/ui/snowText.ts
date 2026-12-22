/**
 * Every sentence the app says about the snow: the status chip, the snow card and the snow line on the other cards, the
 * stations and "About the snow". Pure: the view, the sample and the clock are given.
 *
 * What may be claimed is fixed (ABOUT_SNOW): a depth on a card is the model's, "about", and MODELLED stands under it; only
 * a station's own reading is called measured, with that reading's own age. A SnowView's times are true ones, nowMs is the
 * phone's clock: every age here is taken on the phone's clock put right by the view's clockOffsetMs.
 */
import type { FrameSample } from '../snow/frames';
import { STATIONS } from '../snow/observations';
import { P } from '../snow/params';
import type { SnowView } from '../snow/service';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
/** From this age on the chip warns. */
const OLD_MS = DAY;
/** A snow state older than this is not the snow of now: its "last 48 h" are not the last, and the chip says its age. */
const STALE_MS = 6 * HOUR;
/** A snow state this far ahead of the phone's clock means the clock is wrong (the snow service's own tolerance). */
const CLOCK_TOLERANCE_MS = 6 * HOUR;

/** Under every modelled depth, in small type. */
export const MODELLED = 'Modelled, not measured';

/** The stations the snow's status has (SnowStatus.stations), by key (snow/observations.ts STATIONS), as the app names them. */
const STATION_NAMES: Readonly<Record<string, string>> = {
  '01550': 'Garmisch', '01734': 'Grainau-Eibsee', Z917_: 'Osterfelderkopf', Z914_: 'Zugspitzplatt',
};

/** Whether the model follows a station's readings; it is only compared with the others (STATIONS use). */
const follows = (station: string): boolean => STATIONS[station]?.use === 'correct';

/** "a, b and c". */
const listed = (names: string[]): string => (names.length > 1 ? `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}` : names.join(''));

/** What "About the snow" claims, and nothing more. */
export const ABOUT_SNOW: readonly string[] = [
  `At ${listed(Object.keys(STATION_NAMES).filter(follows).map((id) => STATION_NAMES[id]))} the depth follows the readings`,
  'Between stations it is modelled; typically ±5–10 cm in the valley, more in places',
  'Above 1800 m it rests on two sensors',
  'Sun and shade are modelled, not measured',
];

/** What a place's snow line is made from: the sample at the time shown, and whether that time is a forecast. */
export interface PlaceSnow { sample: FrameSample; onPiste: boolean; forecast: boolean }

/** An age as "25 min", "5 h" (up to two days), "3 days"; whole units gone by, at least 1 min. */
export function ageText(ms: number): string {
  if (ms < HOUR) return `${Math.max(1, Math.floor(ms / MINUTE))} min`;
  return ms < 2 * DAY ? `${Math.floor(ms / HOUR)} h` : `${Math.floor(ms / DAY)} days`;
}

/** How long before the present (by the true time) the snow state was computed, ms; negative: it lies ahead. */
export const stateAge = (v: SnowView, nowMs: number): number => nowMs + v.clockOffsetMs - v.computedUntil;

/** The status chip over the map: null when the snow is up to date or off. */
export function statusChip(v: SnowView | null, nowMs: number): { text: string; tone: 'ok' | 'info' | 'warn' } | null {
  if (v === null || v.phase === 'current') return null;
  const age = stateAge(v, nowMs);
  const old = age >= OLD_MS ? 'warn' : 'info';
  if (v.phase === 'updating' || v.phase === 'waiting') {
    const what = v.phase === 'updating' ? 'Updating snow…' : 'Waiting for weather data';
    return age > STALE_MS ? { text: `${what} · snow as of ${ageText(age)} ago`, tone: old } : { text: what, tone: 'info' };
  }
  const clock = ' · check the phone\'s clock';
  if (age < -CLOCK_TOLERANCE_MS) return { text: `Waiting for weather data${clock}`, tone: 'warn' };
  return { text: `Snow as of ${ageText(age)} ago${v.clockDiffers ? clock : ''}`, tone: v.clockDiffers ? 'warn' : old };
}

/** A height, with its thousands separated by a comma (as the other cards have it). */
const metres = (m: number): string => `${Math.round(m).toLocaleString('en-US')} m`;

/** A modelled depth: to 1 cm below 20 cm, to 5 cm above; `more` follows a number. */
function depthText(cm: number, more = ''): string {
  if (!(cm > 0)) return 'no snow';
  if (cm < 1) return 'a dusting';
  return `about ${cm < 20 ? Math.round(cm) : Math.round(cm / 5) * 5} cm${more}`;
}

/** Depth of a groomed piste's snow, cm: its water content at the density grooming packs it to (P.pisteRho, kg/m³). */
const pisteCm = (s: FrameSample): number => (s.pisteSweMm / P.pisteRho) * 100;

/** The one snow line on the card of something else: the piste's own snow on a groomed piste, else the snow there. */
export function placeLine({ sample, onPiste, forecast }: PlaceSnow): string {
  const depth = onPiste ? depthText(pisteCm(sample), ', packed') : depthText(sample.depthMm / 10);
  return `${forecast ? 'Forecast' : onPiste ? 'On the piste' : 'Snow here'}: ${depth}`;
}

/**
 * The snow card's lines: the depth first, MODELLED last. stateAgeMs: stateAge of the snow shown; the new snow of a state
 * gone stale is left out, but not at a forecast time (that snow is of the time shown).
 */
export function cardLines(s: { sample: FrameSample; elev: number; forecast: boolean; stateAgeMs: number }): string[] {
  const lines = [placeLine({ sample: s.sample, onPiste: false, forecast: s.forecast })];
  if (s.sample.freshMm >= 10 && (s.forecast || s.stateAgeMs <= STALE_MS)) lines.push(`New snow, last 48 h: ${Math.round(s.sample.freshMm / 10)} cm`);
  lines.push(metres(s.elev), MODELLED);
  return lines;
}

/**
 * One line a station: its newest reading and that reading's age, and the model's depth there at the computed hour; a
 * station the model does not follow is marked.
 */
export function stationLines(v: SnowView, nowMs: number): string[] {
  const now = nowMs + v.clockOffsetMs;
  return v.stations.map((s) => {
    const measured = s.measuredCm === null || s.measuredAt === null ? 'no reading yet'
      : `${Math.round(s.measuredCm)} cm measured ${ageText(now - s.measuredAt)} ago`;
    return `${STATION_NAMES[s.station] ?? s.station} ${metres(s.elev)}: ${measured} · model ${Math.round(s.modelCm)} cm${follows(s.station) ? '' : ' · for comparison only, not used by the model'}`;
  });
}

/** What the baked start had to do without; null when nothing. */
export function provisionalLine(v: SnowView | null): string | null {
  return v && v.provisional.length > 0 ? `Provisional in this version: ${v.provisional.join('; ')}` : null;
}
