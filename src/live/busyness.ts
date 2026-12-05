/**
 * How busy each area probably is: an ESTIMATE from the calendar, the time of day, the weather, the lifts and pistes
 * that are open and the car parks reported occupied. Nothing here counts people; the app has no such measurement it
 * may use. The UI shows the result as "Busyness: estimate, not a count", with its label and its reasons, never with a
 * number of people.
 *
 * `skiers` and `flows` are the model's internal scale for drawing small figures on the pistes and at the lift stations
 * (`skiersPerPiste`, `queueMinutes`). They are continuous so that figures fade in and out smoothly, and they must never
 * be shown as numbers.
 *
 * Every tunable number is in the frozen table `B`; the school-holiday dates are in `SCHOOL_HOLIDAYS`, which must be
 * extended each autumn. Public holidays follow rules (fixed dates and Easter) and need no upkeep.
 *
 * Inputs that are missing or absurd (NaN, negative amounts, more car parks full than exist, an unknown lift total)
 * are left out of the estimate rather than guessed, and named in `missing`, which means "less certain". Values just
 * outside their range (a cloud cover of 1.0000001) are clamped, not refused.
 *
 * Pure: no clock, no network. Local time is Europe/Berlin through `Intl.DateTimeFormat`, whatever the device's zone.
 */
import type { Area } from './resort';

type Points = readonly (readonly [number, number])[];
type LiftKind = 'pendelbahn' | 'zahnradbahn' | 'gondel' | 'chair' | 'drag' | 'carpet' | 'unknown';
type LiftRole = 'access' | 'area';

/** How one area is modelled. Times are local minutes since midnight. */
interface AreaModel {
  /** A ski area (pistes, skiers); false for an area whose cable car serves walkers and tobogganers only. */
  ski: boolean;
  /** People present at load 1 (skiers; visitors where `ski` is false). */
  fullDay: number;
  /** Share of the day's peak present, by local minute. Starts at opening and ends at closing. */
  profile: Points;
  /** Reason wording: "early" before this, "lunch time" in [lunchFromMin, lunchToMin), "late in the day" after. */
  earlyUntilMin: number;
  lunchFromMin: number;
  lunchToMin: number;
  /** Span of the morning wave of people coming up by the access lifts (their arrival curve rises over it). */
  upWave: readonly [number, number];
  /** Span of the afternoon wave going down by the access lifts. */
  downWave: readonly [number, number];
  /** Share of the people present who leave by lift rather than on skis. */
  rideDownShare: number;
  /** Sightseers on a full day (load 1), riding the access lifts up and down with the same waves and the same day and
   *  weather as the skiers. They count only in `flows` (the access-lift queues), never in `load`, `level` or `skiers`,
   *  and are never shown as a number. Absent: none. */
  sightseers?: number;
  /** Usual season, ["MM-DD", "MM-DD"] (may wrap the year), used only while the lift and piste status is missing;
   *  null: no season (the area is not a ski area). */
  season: readonly [string, string] | null;
}

function deepFreeze<T>(o: T): T {
  if (o && typeof o === 'object' && !Object.isFrozen(o)) {
    Object.freeze(o);
    for (const v of Object.values(o as object)) deepFreeze(v);
  }
  return o;
}

/** Share of the skiers present who are on a piste at any moment (the rest ride lifts, queue or sit in huts). Judgment. */
const ON_PISTE_SHARE = 0.45;
/** Minutes one run down takes. Judgment (a typical 2–3 km run with stops). */
const RUN_MIN = 12;

/** Every tunable number of the model. Nearly all are judgment, not fitted to any count; each line says which. */
export const B = deepFreeze({
  /** Share of a full day's crowd by kind of day. Judgment (the brief's values). */
  day: { weekday: 0.35, 'school-holiday-weekday': 0.6, saturday: 0.85, sunday: 0.8, holiday: 0.85, 'peak-holiday': 1.0 },
  /** The areas. All times rough: lifts run about 08:30–16:30 (Zugspitze skiing about 09:00–16:30); seasons are a
   *  stand-in for the status and are replaced by it whenever it is known. */
  areas: {
    'garmisch-classic': {
      ski: true,
      fullDay: 6500,                                                             // judgment (brief)
      profile: [[480, 0], [540, 0.5], [630, 1], [720, 1], [765, 0.9], [825, 0.9], [930, 0.5], [1005, 0]],  // closes 16:45
      earlyUntilMin: 630, lunchFromMin: 720, lunchToMin: 825,
      upWave: [495, 615], downWave: [870, 1005],                                 // 08:15-10:15; 14:30-16:45
      rideDownShare: 0.2,                                                        // judgment: most ski down to the valley
      season: ['12-12', '04-05'],                                                // rough
    },
    zugspitze: {
      ski: true,
      fullDay: 2500,                                                             // judgment (brief)
      profile: [[510, 0], [570, 0.5], [660, 1], [735, 1], [780, 0.9], [840, 0.9], [915, 0.5], [990, 0]],   // closes 16:30
      earlyUntilMin: 660, lunchFromMin: 735, lunchToMin: 840,
      upWave: [510, 630], downWave: [780, 990],                                  // 08:30-10:30; 13:00-16:30
      rideDownShare: 1,                                                          // no run to the valley
      sightseers: 1200,                                                          // judgment: summit visitors on a fine day
      season: ['11-15', '05-01'],                                                // rough
    },
    wank: {
      ski: false,                                                                // cable car for walkers and tobogganers
      fullDay: 300,                                                              // judgment (brief)
      profile: [[480, 0], [540, 0.5], [630, 1], [720, 1], [765, 0.9], [825, 0.9], [930, 0.5], [1005, 0]],
      earlyUntilMin: 630, lunchFromMin: 720, lunchToMin: 825,
      upWave: [495, 615], downWave: [870, 1005],
      rideDownShare: 0.5,                                                        // judgment: tobogganers go down on sledges
      // No sightseers beyond `fullDay`: the Wank's load already counts its visitors (walkers, tobogganers).
      season: null,
    },
  } as Readonly<Record<Area, AreaModel>>,
  /** Load of a non-ski area as a share of what the day and weather would bring to a ski area. Judgment. */
  nonSkiShare: 0.35,
  /** Weather appeal with an overcast sky and nothing else: below 1 so that grey weekends are not "very busy".
   *  Judgment (review calibration). */
  appealBase: 0.82,
  /** Appeal added by a clear sky (times the clear share): overcast 0.82, sunny 1.15. Judgment (review calibration). */
  sunAppeal: 0.33,
  /** Clear share from which "sunny" is given as a reason; matches the forecast's "cover < 0.3". */
  sunnyShare: 0.7,
  /** Weight of the forecast's sunny share against the sky now. Judgment: people pick their day by the forecast. */
  forecastWeight: 0.5,
  /** Hours before 16:00 over which the forecast's weight fades out to 0 (the afternoon's sun changes little). */
  forecastFadeH: 2,
  /** End of the forecast window, local minutes: 16:00, as `sunnyHoursAhead` is defined. */
  forecastUntilMin: 960,
  /** Fewest hourly forecast steps the sunny count is divided by (the window's last, partial hour is one step). */
  forecastMinSteps: 1,
  /** Appeal added by fresh snow in the last 24 h, by cm: +0.15 from 10 cm, +0.25 from 25 cm (brief), ramped. */
  freshSnowAppeal: [[5, 0], [10, 0.15], [20, 0.15], [25, 0.25]] as Points,
  /** Appeal lost to rain, by mm/h: -0.5 from 0.5 mm/h (brief), ramped in from drizzle. */
  rainAppeal: [[0.1, 0], [0.5, -0.5]] as Points,
  /** Appeal lost to heavy snowfall, by mm/h water: -0.15 from 2 mm/h (brief), ramped in from 1. */
  snowfallAppeal: [[1, 0], [2, -0.15]] as Points,
  /** Appeal lost to wind at the summit, by m/s: -0.3 from 15, -0.6 from 22 (brief), ramped in. */
  windAppeal: [[11, 0], [15, -0.3], [18, -0.3], [22, -0.6]] as Points,
  /** Appeal lost to cold, by °C. Judgment (review calibration): -0.2 at -15 °C, -0.4 at -22 °C. */
  coldAppeal: [[-22, -0.4], [-15, -0.2], [-10, 0]] as Points,
  /** Limits of the weather appeal. Judgment (brief). */
  appealMin: 0.2,
  appealMax: 1.5,
  /** Load factor with almost no lift open; it rises linearly to 1 with all open. Judgment (brief: 0.5 + 0.5 share). */
  openBase: 0.5,
  /** Open share below which "few lifts open" is given as a reason. Judgment. */
  fewLiftsShare: 0.5,
  /** Car parks reported occupied are evidence of a full day: the load is moved towards 0.75 (one occupied) or 0.9
   *  (all occupied; brief), geometrically, by parkingWeight once the day has started (profile 0.3 → 0.5). The
   *  weather keeps half its say: a storm with a full car park is not a busy day. Judgment (review calibration). */
  parkingOneFull: 0.75,
  parkingAllFull: 0.9,
  parkingWeight: 0.5,
  parkingProfileFrom: 0.3,
  parkingProfileFull: 0.5,
  /** Highest load (share of a full day). Judgment (brief). */
  loadMax: 1.3,
  /** Load from which a level starts: moderate, busy, very busy. Judgment (brief). */
  levels: [0.2, 0.45, 0.8] as readonly number[],
  /** Inputs this far outside their range are clamped, not refused: cover (0..1), amounts (≥ 0). */
  coverTolerance: 0.05,
  amountTolerance: 1e-6,
  /** Lift capacity, people per hour and direction, by kind. Typical values (brief), not this resort's figures. */
  liftCapacity: { pendelbahn: 580, zahnradbahn: 500, gondel: 2000, chair: 2000, drag: 900, carpet: 600, unknown: 1000 } as
    Readonly<Record<LiftKind, number>>,
  /** Chair lifts by seats per chair (brief). Other or unknown seat counts use `liftCapacity.chair`, a 4-seater. */
  chairBySeats: { 2: 1200, 4: 2000, 6: 2600, 8: 3200 } as Readonly<Record<number, number>>,
  /** Default role of a lift by kind: cable cars, gondolas and rack railways bring people up from the valley; chairs,
   *  drag lifts and conveyors serve the skiing. A lift whose kind misleads (an in-area cable car) is given a `role`. */
  liftRole: { pendelbahn: 'access', zahnradbahn: 'access', gondel: 'access', chair: 'area', drag: 'area', carpet: 'area',
    unknown: 'area' } as Readonly<Record<LiftKind, LiftRole>>,
  /** Lift length used when none is given, m, by kind. Judgment (typical lengths). */
  liftLengthM: { pendelbahn: 2000, zahnradbahn: 2500, gondel: 2000, chair: 1200, drag: 600, carpet: 80, unknown: 1000 } as
    Readonly<Record<LiftKind, number>>,
  /** Longest length counted in a lift's share of the demand, m: beyond it a longer lift draws no more people. Judgment. */
  liftLengthCapM: 2500,
  /** How the riders share out among open lifts of one role: weight = capacity^a × length^(1-a). With a = 1 every
   *  lift would queue at once; 0.5 says people go where the terrain is, not only where the lift is fast. Judgment. */
  demandCapacityExponent: 0.5,
  /** People spread out to avoid queues: this share of the riders of a role is shared by capacity (every lift equally
   *  used), the rest by the demand weight below. Linear in the riders, so a queue only grows with the load and the
   *  order in which lifts start to queue is kept. Judgment. */
  spreadShare: 0.7,
  /** Drag lifts draw this share of the riders a chair of the same size would. Judgment: most prefer to sit. */
  dragDemand: 0.6,
  /** A skier's hour: ON_PISTE_SHARE of the time on a piste and a run of RUN_MIN minutes give, by Little's law,
   *  ON_PISTE_SHARE × 60 / RUN_MIN = 2.25 runs (and so lift rides) per hour for each skier present. */
  onPisteShare: ON_PISTE_SHARE,
  runMin: RUN_MIN,
  ridesPerHour: (ON_PISTE_SHARE * 60) / RUN_MIN,
  /** Minutes of queue per hour of excess arrivals, as a share. Judgment (brief). */
  queueGain: 0.5,
  queueStepMin: 5,
  /** Display limit of a queue, minutes; not a typical value. */
  queueMaxMin: 30,
  /** How strongly a piste draws skiers, per metre, by difficulty. Judgment (brief); novice counts as easy. */
  difficultyWeight: { novice: 1.3, easy: 1.3, intermediate: 1.0, advanced: 0.6, other: 0.4 } as Readonly<Record<string, number>>,
  /** Day factor that counts as "no effect" when choosing reasons. Judgment: midway between a weekday and a peak day. */
  reasonDayRef: 0.6,
  /** Smallest effect (log of the factor, or the appeal term) worth giving as a reason. Judgment. */
  reasonMin: 0.1,
});

// ---------------------------------------------------------------- the school-holiday table

/**
 * SCHOOL HOLIDAYS IN BAVARIA, BY SEASON. Extend this each autumn with the coming winter.
 *
 * The dates were written from memory and HAVE NOT BEEN CHECKED against the Bavarian Ministry of Education's published
 * holiday dates (Staatsministerium für Unterricht und Kultus, "Ferientermine"). Check every range before relying on it.
 *
 * `covers` is the span the season's list is complete for. Outside every covered span, `dayKind` knows only weekdays,
 * weekends and public holidays, and `estimate` lists "school holidays" under `missing`.
 * `peaks` are the busiest spans; `weekendsOnly` makes only the Saturdays and Sundays of a span peak days.
 */
export const SCHOOL_HOLIDAYS = deepFreeze([
  {
    covers: ['2026-10-01', '2027-05-16'],                                  // winter 2026/27, up to Whitsun
    ranges: [
      { from: '2026-11-02', to: '2026-11-06', name: 'school holidays' },     // Herbstferien
      { from: '2026-11-18', to: '2026-11-18', name: 'school holidays' },     // Buß- und Bettag (no school)
      { from: '2026-12-24', to: '2027-01-08', name: 'Christmas holidays' },  // Weihnachtsferien
      { from: '2027-02-08', to: '2027-02-12', name: 'school holidays' },     // Frühjahrsferien (carnival week)
      { from: '2027-03-22', to: '2027-04-02', name: 'school holidays' },     // Osterferien
    ],
    peaks: [
      { from: '2026-12-26', to: '2027-01-06', name: 'Christmas holidays', weekendsOnly: false },
      { from: '2027-02-06', to: '2027-02-14', name: 'school holidays', weekendsOnly: true },
    ],
  },
] as const);

/** Fixed-date public holidays in Bavaria, [month, day]. 15 Aug holds where most people are Catholic, as here. */
const FIXED_HOLIDAYS: readonly (readonly [number, number])[] = [[1, 1], [1, 6], [5, 1], [8, 15], [10, 3], [11, 1], [12, 25], [12, 26]];
/** Movable public holidays in Bavaria, days from Easter Sunday: Good Friday, Easter Monday, Ascension, Whit Monday,
 *  Corpus Christi. */
const EASTER_HOLIDAYS: readonly number[] = [-2, 1, 39, 50, 60];

// ---------------------------------------------------------------- local time and calendar

const BERLIN = new Intl.DateTimeFormat('en-GB', {
  timeZone: 'Europe/Berlin', year: 'numeric', month: 'numeric', day: 'numeric',
  hour: 'numeric', minute: 'numeric', weekday: 'short', hourCycle: 'h23',
});
const WEEKDAYS: Readonly<Record<string, number>> = { Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6, Sun: 7 };

/** Largest time a Date can hold, ms. */
const MAX_TIME = 8.64e15;
const validTime = (tMs: number): boolean => Number.isFinite(tMs) && Math.abs(tMs) <= MAX_TIME;

/**
 * Local date and time in Germany (Europe/Berlin, summer time included) at a UTC time. Weekday 1 = Monday … 7 = Sunday;
 * minutes since local midnight. Throws a RangeError for a time that is not a valid date (NaN, infinite).
 */
export function berlinParts(tMs: number): { y: number; m: number; d: number; weekday: number; minutes: number } {
  if (!validTime(tMs)) throw new RangeError(`not a valid time: ${tMs}`);
  const p: Record<string, string> = {};
  for (const part of BERLIN.formatToParts(tMs)) p[part.type] = part.value;
  return {
    y: Number(p.year), m: Number(p.month), d: Number(p.day), weekday: WEEKDAYS[p.weekday],
    minutes: (Number(p.hour) % 24) * 60 + Number(p.minute),
  };
}

export type DayKind = 'weekday' | 'saturday' | 'sunday' | 'holiday' | 'school-holiday-weekday' | 'peak-holiday';

const key = (y: number, m: number, d: number): number => y * 10000 + m * 100 + d;
const keyOf = (iso: string): number => Number(iso.replace(/-/g, ''));

/** Easter Sunday of a Gregorian year (Meeus/Jones/Butcher). */
function easter(y: number): { m: number; d: number } {
  const a = y % 19, b = Math.floor(y / 100), c = y % 100, d = Math.floor(b / 4), e = b % 4;
  const f = Math.floor((b + 8) / 25), g = Math.floor((b - f + 1) / 3);
  const h = (19 * a + b - d - g + 15) % 30, i = Math.floor(c / 4), k = c % 4;
  const l = (32 + 2 * e + 2 * i - h - k) % 7, m = Math.floor((a + 11 * h + 22 * l) / 451);
  const n = h + l - 7 * m + 114;
  return { m: Math.floor(n / 31), d: (n % 31) + 1 };
}

function isPublicHoliday(y: number, m: number, d: number): boolean {
  if (FIXED_HOLIDAYS.some(([hm, hd]) => hm === m && hd === d)) return true;
  const e = easter(y);
  const days = Math.round((Date.UTC(y, m - 1, d) - Date.UTC(y, e.m - 1, e.d)) / 86_400_000);
  return EASTER_HOLIDAYS.includes(days);
}

type HolidayName = 'Christmas holidays' | 'school holidays';
interface CalendarDay { kind: DayKind; holiday: HolidayName | null; schoolKnown: boolean }

function calendarDay(p: { y: number; m: number; d: number; weekday: number }): CalendarDay {
  const k = key(p.y, p.m, p.d);
  const season = SCHOOL_HOLIDAYS.find((s) => keyOf(s.covers[0]) <= k && k <= keyOf(s.covers[1]));
  const weekend = p.weekday >= 6;
  const inSpan = (r: { from: string; to: string }): boolean => keyOf(r.from) <= k && k <= keyOf(r.to);
  const peak = season?.peaks.find((r) => inSpan(r) && (!r.weekendsOnly || weekend));
  if (peak) return { kind: 'peak-holiday', holiday: peak.name, schoolKnown: true };
  const schoolKnown = season !== undefined;
  if (isPublicHoliday(p.y, p.m, p.d)) return { kind: 'holiday', holiday: null, schoolKnown };
  if (p.weekday === 7) return { kind: 'sunday', holiday: null, schoolKnown };
  if (p.weekday === 6) return { kind: 'saturday', holiday: null, schoolKnown };
  const school = season?.ranges.find(inSpan);
  if (school) return { kind: 'school-holiday-weekday', holiday: school.name, schoolKnown };
  return { kind: 'weekday', holiday: null, schoolKnown };
}

/** Kind of day in Bavaria at a UTC time. Throws a RangeError for a time that is not a valid date. */
export function dayKind(tMs: number): DayKind {
  return calendarDay(berlinParts(tMs)).kind;
}

/** Whether a local date lies in a ["MM-DD", "MM-DD"] window, which may wrap the turn of the year. */
function inWindow(m: number, d: number, w: readonly [string, string]): boolean {
  const md = m * 100 + d;
  const from = Number(w[0].replace('-', '')), to = Number(w[1].replace('-', ''));
  return from <= to ? from <= md && md <= to : md >= from || md <= to;
}

// ---------------------------------------------------------------- the estimate

export interface BusyInputs {
  tMs: number;
  area: Area;
  liftsOpen: number; liftsTotal: number;          // from the resort status; total 0 = unknown
  /** Pistes open and in total, from the resort status; total 0 or absent = unknown. */
  pistesOpen?: number; pistesTotal?: number;
  parkingFull: number; parkingTotal: number;       // car parks of this area reported occupied
  cloud: number; rainMmH: number; snowMmH: number; windSummitMs: number; tempC: number;  // at the area's mid height, now
  freshSnowCm: number;                              // last 24 h at the area's mid height, from the snow model; 0 if unknown
  /** Hourly forecast steps from now (now, now + 1 h, …) before 16:00 local whose cover is < 0.3. There are
   *  ceil(hours to 16:00) such steps; the count is taken as a share of them. */
  sunnyHoursAhead: number;
}

/** Something the estimate had to do without. */
export type Missing = 'time' | 'school holidays' | 'lift status' | 'car parks' | 'weather' | 'fresh snow';

export type BusyReason = 'Christmas holidays' | 'school holidays' | 'weekend' | 'weekday' | 'public holiday' | 'sunny'
  | 'fresh snow' | 'rain' | 'strong wind at the top' | 'very cold' | 'few lifts open' | 'car parks full' | 'early'
  | 'late in the day' | 'lunch time' | 'lifts closed' | 'no pistes open' | 'outside the usual season';

export interface BusyEstimate {
  /** The area this estimate is for. */
  area: Area;
  level: 0 | 1 | 2 | 3 | 4;
  label: 'closed' | 'quiet' | 'moderate' | 'busy' | 'very busy';
  /** 0..1.3, share of a full day. */
  load: number;
  /** Continuous density driver for drawing figures on the pistes; 0 where the area has no skiing. Never shown as a
   *  number: it is not a count. */
  skiers: number;
  basis: 'estimate';
  /** Up to three short phrases, largest effect first. */
  reasons: BusyReason[];
  /** What the estimate had to do without; present only when something was missing. Any entry means less certain. */
  missing?: Missing[];
  /** People per hour coming up into the area by its access lifts and going down by them, on the scale of `skiers`:
   *  drives `queueMinutes` at access lifts. Never shown. Absent: no queue at access lifts. */
  flows?: { upPerHour: number; downPerHour: number };
}

/** The label of each level (index): the one mapping, for the estimate and for whatever shows a level. */
export const LEVEL_LABELS = Object.freeze(['closed', 'quiet', 'moderate', 'busy', 'very busy'] as const);
const clamp = (x: number, lo: number, hi: number): number => Math.min(hi, Math.max(lo, x));

/** Piecewise-linear lookup, constant beyond the ends. Points are sorted by x. */
function ramp(pts: Points, x: number): number {
  if (x <= pts[0][0]) return pts[0][1];
  for (let i = 1; i < pts.length; i++) {
    const [x1, y1] = pts[i];
    if (x <= x1) {
      const [x0, y0] = pts[i - 1];
      return y0 + ((y1 - y0) * (x - x0)) / (x1 - x0);
    }
  }
  return pts[pts.length - 1][1];
}

/** People per hour passing, as a share of all who pass over the wave: the derivative of a smoothstep over [from, to]. */
function waveRate(w: readonly [number, number], minutes: number): number {
  const span = w[1] - w[0];
  const x = (minutes - w[0]) / span;
  return x <= 0 || x >= 1 ? 0 : (6 * x * (1 - x) * 60) / span;
}

/** A number usable as an amount: finite and not below 0 (within B.amountTolerance, then clamped). NaN otherwise. */
const amountOf = (x: number | undefined): number =>
  typeof x === 'number' && Number.isFinite(x) && x >= -B.amountTolerance ? Math.max(0, x) : NaN;
const amount = (x: number): boolean => Number.isFinite(x) && x >= 0;
/** A cover usable as such: within 0..1 (within B.coverTolerance, then clamped). NaN otherwise. */
const coverOf = (x: number): number =>
  Number.isFinite(x) && x >= -B.coverTolerance && x <= 1 + B.coverTolerance ? clamp(x, 0, 1) : NaN;
const hasOwn = (o: object, k: string): boolean => Object.prototype.hasOwnProperty.call(o, k);

function result(area: Area, level: BusyEstimate['level'], load: number, skiers: number, reasons: BusyReason[],
  missing: Set<Missing>, flows?: BusyEstimate['flows']): BusyEstimate {
  const est: BusyEstimate = { area, level, label: LEVEL_LABELS[level], load, skiers, basis: 'estimate', reasons };
  if (missing.size > 0) est.missing = [...missing];
  if (flows) est.flows = flows;
  return est;
}

function levelOf(load: number): BusyEstimate['level'] {
  const [q, m, b] = B.levels;
  return load < q ? 1 : load < m ? 2 : load < b ? 3 : 4;
}

/** How busy an area probably is now. Never throws; never NaN. */
export function estimate(inp: BusyInputs): BusyEstimate {
  const missing = new Set<Missing>();
  const area = inp.area;
  const model: AreaModel | undefined = hasOwn(B.areas, area) ? B.areas[area] : undefined;
  if (!validTime(inp.tMs)) missing.add('time');

  // Status: an unknown total, or an open count that does not fit it, is "unknown", not "closed".
  const liftsTotal = amountOf(inp.liftsTotal), liftsOpen = amountOf(inp.liftsOpen);
  const liftsKnown = liftsTotal > 0 && liftsOpen <= liftsTotal;
  if (!liftsKnown) missing.add('lift status');
  const pistesTotal = amountOf(inp.pistesTotal), pistesOpen = amountOf(inp.pistesOpen);
  const pistesKnown = pistesTotal > 0 && pistesOpen <= pistesTotal;
  const parkingTotal = amountOf(inp.parkingTotal), parkingFull = amountOf(inp.parkingFull);
  const parkingKnown = parkingTotal > 0 && parkingFull <= parkingTotal;
  if (!parkingKnown) missing.add('car parks');

  // Weather: each unknown or absurd value contributes nothing and is reported.
  const cloud = coverOf(inp.cloud);
  const sunnyHours = amountOf(inp.sunnyHoursAhead);
  const weatherTerm = (x: number, pts: Points): number => {
    if (!Number.isNaN(x)) return ramp(pts, x);
    missing.add('weather');
    return 0;
  };
  const rain = weatherTerm(amountOf(inp.rainMmH), B.rainAppeal);
  const snowfall = weatherTerm(amountOf(inp.snowMmH), B.snowfallAppeal);
  const wind = weatherTerm(amountOf(inp.windSummitMs), B.windAppeal);
  const cold = weatherTerm(Number.isFinite(inp.tempC) ? inp.tempC : NaN, B.coldAppeal);
  if (Number.isNaN(cloud) || Number.isNaN(sunnyHours)) missing.add('weather');
  const freshCm = amountOf(inp.freshSnowCm);
  const fresh = Number.isNaN(freshCm) ? (missing.add('fresh snow'), 0) : ramp(B.freshSnowAppeal, freshCm);

  // Without a valid time (or a known area) nothing can be said: an empty estimate.
  if (missing.has('time') || !model) return result(area, 0, 0, 0, [], missing);
  const parts = berlinParts(inp.tMs);
  const cal = calendarDay(parts);
  if (!cal.schoolKnown) missing.add('school holidays');
  const closed = (why: BusyReason): BusyEstimate => result(area, 0, 0, 0, [why], missing);

  // Closed when the status says so; outside the usual season when there is no status at all.
  if (model.ski && pistesKnown && pistesOpen === 0) return closed('no pistes open');
  if (liftsKnown && liftsOpen === 0) return closed('lifts closed');
  const statusKnown = liftsKnown || (model.ski && pistesKnown);
  if (!statusKnown && model.season && !inWindow(parts.m, parts.d, model.season)) return closed('outside the usual season');

  const minutes = parts.minutes;
  const profile = ramp(model.profile, minutes);
  if (profile <= 0) {
    // Outside the usual hours. With the status saying lifts are open, the clock alone does not claim "closed".
    if (!statusKnown) return closed('lifts closed');
    return result(area, 1, 0, 0, [minutes < model.earlyUntilMin ? 'early' : 'late in the day'], missing);
  }

  // Sun: the sky now, blended with the forecast's sunny share of the hourly steps left before 16:00. The forecast's
  // weight fades out over the last hours so that its window closing makes no jump.
  const hoursLeft = (B.forecastUntilMin - minutes) / 60;
  const forecastKnown = !Number.isNaN(sunnyHours);
  const wF = forecastKnown ? B.forecastWeight * clamp(hoursLeft / B.forecastFadeH, 0, 1) : 0;
  const forecastShare = forecastKnown ? clamp(sunnyHours / Math.max(B.forecastMinSteps, Math.ceil(hoursLeft)), 0, 1) : 0;
  const sunShare = (Number.isNaN(cloud) ? 0 : (1 - wF) * (1 - cloud)) + wF * forecastShare;
  const sun = B.sunAppeal * sunShare;
  const appeal = clamp(B.appealBase + sun + fresh + rain + snowfall + wind + cold, B.appealMin, B.appealMax);

  const openShare = liftsKnown ? liftsOpen / liftsTotal : 1;
  const openFactor = B.openBase + (1 - B.openBase) * openShare;
  const dayFactor = B.day[cal.kind];
  const modelled = Math.min(dayFactor * profile * appeal * openFactor, B.loadMax);

  // Car parks reported occupied: evidence that moves the load towards a full day, once the day has started.
  let skiLoad = modelled;
  if (parkingKnown && parkingFull >= 1) {
    const floor = parkingFull >= parkingTotal ? B.parkingAllFull : B.parkingOneFull;
    const started = clamp((profile - B.parkingProfileFrom) / (B.parkingProfileFull - B.parkingProfileFrom), 0, 1);
    const w = B.parkingWeight * started;
    if (floor > modelled && w > 0) skiLoad = modelled ** (1 - w) * floor ** w;
  }
  const load = clamp(model.ski ? skiLoad : skiLoad * B.nonSkiShare, 0, B.loadMax);

  // Reasons: the largest effects, each measured as the log of its factor or as its appeal term.
  const effects: [BusyReason, number][] = [];
  const dayReason: BusyReason = cal.holiday ?? (cal.kind === 'holiday' ? 'public holiday'
    : cal.kind === 'weekday' ? 'weekday' : 'weekend');
  effects.push([dayReason, Math.max(Math.abs(Math.log(dayFactor / B.reasonDayRef)), B.reasonMin)]);
  if (profile < 1) {
    const when: BusyReason = minutes < model.earlyUntilMin ? 'early'
      : minutes >= model.lunchFromMin && minutes < model.lunchToMin ? 'lunch time' : 'late in the day';
    effects.push([when, -Math.log(profile)]);
  }
  if (sunShare >= B.sunnyShare) effects.push(['sunny', sun]);
  effects.push(['fresh snow', fresh], ['rain', -rain], ['strong wind at the top', -wind], ['very cold', -cold]);
  if (openShare < B.fewLiftsShare) effects.push(['few lifts open', -Math.log(openFactor)]);
  if (skiLoad > modelled) effects.push(['car parks full', Math.log(skiLoad / modelled)]);
  const reasons = effects
    .map(([r, size], i) => ({ r, size, i }))
    .filter((e) => e.size >= B.reasonMin)
    .sort((a, b) => b.size - a.size || a.i - b.i)
    .slice(0, 3)
    .map((e) => e.r);

  // Figures: skiers present, and the people riding the access lifts up in the morning and down in the afternoon
  // (skiers, and sightseers where the area has them).
  const peakPeople = Math.min(B.loadMax, load / profile) * (model.fullDay + (model.sightseers ?? 0));
  const flows = {
    upPerHour: peakPeople * waveRate(model.upWave, minutes),
    downPerHour: peakPeople * model.rideDownShare * waveRate(model.downWave, minutes),
  };
  return result(area, levelOf(load), load, model.ski ? load * model.fullDay : 0, reasons, missing, flows);
}

// ---------------------------------------------------------------- lifts and pistes

export interface LiftInfo {
  id: string; type: string;
  /** Length along the line, m; absent or not positive: a typical length for its kind. */
  lengthM?: number;
  area: Area; open: boolean;
  /** 'access' brings people up from the valley (and down again), 'area' serves the skiing; absent: by its kind
   *  (`B.liftRole`). The caller must set 'area' for a lift that starts inside the area although its kind would make it
   *  'access': a cable car between two parts of the skiing, such as the Hochalmbahn or the Gletscherbahn. */
  role?: LiftRole;
}

/** Lower case, umlauts spelt out, letters and digits only: "6er-Sesselbahn" and "6er Sesselbahn" read the same. */
const squash = (s: string): string => String(s).toLowerCase().replace(/ä/g, 'ae').replace(/ö/g, 'oe').replace(/ü/g, 'ue')
  .replace(/ß/g, 'ss').replace(/[^a-z0-9]/g, '');

/** The kind of lift, from its type as the resort words it or as the map stores it, and its seats per chair if given. */
function liftKind(type: string): { kind: LiftKind; seats: number } {
  const t = squash(type);
  const has = (...words: string[]): boolean => words.some((w) => t.includes(w));
  if (has('zauberteppich', 'foerderband', 'magiccarpet')) return { kind: 'carpet', seats: 0 };
  if (has('zweiseilumlauf', 'einseilumlauf', 'gondel', 'gondola', 'kabinenbahn', 'kombibahn', 'mixedlift')) return { kind: 'gondel', seats: 0 };
  if (has('pendelbahn', 'cablecar')) return { kind: 'pendelbahn', seats: 0 };
  if (has('zahnradbahn', 'standseilbahn', 'funicular')) return { kind: 'zahnradbahn', seats: 0 };
  if (has('sessel', 'chair')) {
    const m = /(\d+)ersessel/.exec(t);
    return { kind: 'chair', seats: m ? Number(m[1]) : 0 };
  }
  if (has('lift', 'schlepp', 'tbar', 'jbar', 'platter', 'ropetow')) return { kind: 'drag', seats: 0 };
  return { kind: 'unknown', seats: 0 };
}

/**
 * People per hour a lift of this kind carries, from its type as the resort words it ("6er Sesselbahn",
 * "Einseil-Umlauf-Bahn", "Förderband") or as the map stores it ("chair_lift", "t-bar"). Typical values, not this
 * resort's figures.
 */
export function liftCapacityPerHour(type: string): number {
  const { kind, seats } = liftKind(type);
  if (kind === 'chair' && hasOwn(B.chairBySeats, String(seats))) return B.chairBySeats[seats];
  return B.liftCapacity[kind];
}

/**
 * Probable wait at each lift of the estimate's area, in minutes: 0 to 30 in steps of 5; 0 at a closed lift. Lifts of
 * other areas are left out of the map.
 *
 * Area lifts share the rides of the skiers present (`skiers × B.ridesPerHour`); access lifts share the people coming
 * up in the morning and going down in the afternoon (`flows`), and their wait is that of the busier direction. Within
 * a role, riders share out by capacity^a × length^(1-a) (drag lifts × B.dragDemand), so a slow lift serving a long
 * run queues before a fast one; B.spreadShare of them spread out by capacity instead (people avoid queues). A wait is
 * the excess of arrivals over capacity, as minutes per hour × B.queueGain.
 */
export function queueMinutes(lifts: LiftInfo[], est: BusyEstimate): Map<string, number> {
  const out = new Map<string, number>();
  const model: AreaModel | undefined = hasOwn(B.areas, est.area) ? B.areas[est.area] : undefined;
  const running = est.level > 0 && model !== undefined;
  const rides = running && model.ski && amount(est.skiers) ? est.skiers * B.ridesPerHour : 0;
  const up = running && est.flows && amount(est.flows.upPerHour) ? est.flows.upPerHour : 0;
  const down = running && est.flows && amount(est.flows.downPerHour) ? est.flows.downPerHour : 0;

  const a = B.demandCapacityExponent;
  const mine = lifts.filter((l) => l.area === est.area).map((l) => {
    const { kind } = liftKind(l.type);
    const cap = liftCapacityPerHour(l.type);
    const role: LiftRole = l.role === 'access' || l.role === 'area' ? l.role : B.liftRole[kind];
    const len = typeof l.lengthM === 'number' && Number.isFinite(l.lengthM) && l.lengthM > 0 ? l.lengthM : B.liftLengthM[kind];
    const weight = cap ** a * Math.min(len, B.liftLengthCapM) ** (1 - a) * (kind === 'drag' ? B.dragDemand : 1);
    return { l, cap, role, weight };
  });
  const sum = (role: LiftRole, f: (x: (typeof mine)[number]) => number): number =>
    mine.reduce((s, x) => s + (x.l.open && x.role === role ? f(x) : 0), 0);
  const weights: Record<LiftRole, number> = { access: sum('access', (x) => x.weight), area: sum('area', (x) => x.weight) };
  const caps: Record<LiftRole, number> = { access: sum('access', (x) => x.cap), area: sum('area', (x) => x.cap) };
  const wait = (arrivals: number, cap: number): number => (Math.max(0, arrivals - cap) / cap) * 60 * B.queueGain;

  for (const { l, cap, role, weight } of mine) {
    if (!l.open || !(weights[role] > 0) || !(caps[role] > 0)) {
      out.set(l.id, 0);
      continue;
    }
    const share = (1 - B.spreadShare) * (weight / weights[role]) + B.spreadShare * (cap / caps[role]);
    const minutes = role === 'area' ? wait(rides * share, cap) : Math.max(wait(up * share, cap), wait(down * share, cap));
    out.set(l.id, Math.min(B.queueMaxMin, Math.round(minutes / B.queueStepMin) * B.queueStepMin));
  }
  return out;
}

/**
 * Figures to draw on each piste: `skiers × B.onPisteShare`, rounded, spread over the open pistes by length ×
 * difficulty weight, as whole numbers that add up to that total (largest remainders). Closed pistes get none. The
 * caller passes the pistes of the estimate's area.
 */
export function skiersPerPiste(
  pistes: { id: string; lengthM: number; difficulty: string; open: boolean }[], est: BusyEstimate,
): Map<string, number> {
  const out = new Map<string, number>();
  const skiers = amount(est.skiers) && est.level > 0 ? est.skiers : 0;
  const target = Math.round(skiers * B.onPisteShare);
  const weightOf = (difficulty: string): number =>
    hasOwn(B.difficultyWeight, difficulty) ? B.difficultyWeight[difficulty] : B.difficultyWeight.other;
  const w = pistes.map((p) => (p.open && amount(p.lengthM) ? p.lengthM * weightOf(p.difficulty) : 0));
  const sum = w.reduce((s, x) => s + x, 0);
  if (!(sum > 0) || !Number.isFinite(sum) || target === 0 || !Number.isFinite(target)) {
    for (const p of pistes) out.set(p.id, 0);
    return out;
  }
  const exact = w.map((x) => (target * x) / sum);
  const whole = exact.map(Math.floor);
  let left = target - whole.reduce((s, x) => s + x, 0);
  const order = exact.map((x, i) => ({ frac: x - whole[i], i })).sort((p, q) => q.frac - p.frac || p.i - q.i);
  for (const { i } of order) {
    if (left <= 0) break;
    whole[i]++;
    left--;
  }
  pistes.forEach((p, i) => out.set(p.id, (out.get(p.id) ?? 0) + whole[i]));
  return out;
}
