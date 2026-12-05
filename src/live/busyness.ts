/**
 * How busy each ski area probably is: an ESTIMATE from the calendar, the time of day, the weather, the lifts that
 * are open and the car parks reported occupied. Nothing here counts people; the app has no such measurement it may
 * use. The UI shows the result as "Busyness: estimate, not a count", with its label and its reasons, never with a
 * number of people.
 *
 * `skiers` is the model's scale for drawing small figures on the pistes and at the lift stations (`skiersPerPiste`,
 * `queueMinutes`). It is rounded to 50 so that it cannot pass for a count, and it must never be shown as a number.
 *
 * Every tunable number is in the frozen table `B`; the school-holiday dates are in `SCHOOL_HOLIDAYS`, which must be
 * extended each autumn. Public holidays follow rules (fixed dates and Easter) and need no upkeep.
 *
 * Inputs that are missing or absurd (NaN, negative amounts, more car parks full than exist, an unknown lift total)
 * are left out of the estimate rather than guessed, and named in `missing`, which means "less certain".
 *
 * Pure: no clock, no network. Local time is Europe/Berlin through `Intl.DateTimeFormat`, whatever the device's zone.
 */
import type { Area } from './resort';

type Points = readonly (readonly [number, number])[];

function deepFreeze<T>(o: T): T {
  if (o && typeof o === 'object' && !Object.isFrozen(o)) {
    Object.freeze(o);
    for (const v of Object.values(o as object)) deepFreeze(v);
  }
  return o;
}

/** Every tunable number of the model. Nearly all are judgment, not fitted to any count; each line says which. */
export const B = deepFreeze({
  /** Share of a full day's crowd by kind of day. Judgment (the brief's values). */
  day: { weekday: 0.35, 'school-holiday-weekday': 0.6, saturday: 0.85, sunday: 0.8, holiday: 0.85, 'peak-holiday': 1.0 },
  /** Share of the day's peak present, by local minutes since midnight. Judgment: lifts run about 08:30-16:30. */
  profile: [[480, 0], [540, 0.5], [630, 1], [720, 1], [765, 0.85], [825, 0.95], [930, 0.5], [1005, 0]] as Points,
  /** Minutes by which an area's day runs later. Judgment: the Zugspitze is reached by a long train or cable-car ride. */
  profileShiftMin: { zugspitze: 30, 'garmisch-classic': 0, wank: 0 } as Readonly<Record<Area, number>>,
  /** Reason wording: before this the profile is still rising ("early"); judgment, from the profile above. */
  peakFromMin: 630,
  /** Reason wording: the lunch dip of the profile ("lunch time"), from the profile above. */
  lunchFromMin: 720,
  lunchToMin: 825,
  /** Appeal added by a clear sky (times the clear share). Judgment (the brief's value). */
  sunAppeal: 0.25,
  /** Clear share from which "sunny" is given as a reason; matches the forecast's "cover < 0.3". */
  sunnyShare: 0.7,
  /** Weight of the forecast sunny hours against the sky now. Judgment: people pick their day by the forecast. */
  forecastWeight: 0.5,
  /** Hours before 16:00 over which the forecast's weight fades out (no jump when the forecast window closes). */
  forecastFadeH: 2,
  /** End of the forecast window, local minutes: 16:00, as `sunnyHoursAhead` is defined. */
  forecastUntilMin: 960,
  /** Appeal added by fresh snow in the last 24 h, by cm: +0.15 from 10 cm, +0.25 from 25 cm (brief), with short
   *  ramps below each step so that the estimate does not jump as the snow model's total grows. */
  freshSnowAppeal: [[5, 0], [10, 0.15], [20, 0.15], [25, 0.25]] as Points,
  /** Appeal lost to rain, by mm/h: -0.5 from 0.5 mm/h (brief), ramped in from drizzle. */
  rainAppeal: [[0.1, 0], [0.5, -0.5]] as Points,
  /** Appeal lost to heavy snowfall, by mm/h water: -0.15 from 2 mm/h (brief), ramped in from 1. */
  snowfallAppeal: [[1, 0], [2, -0.15]] as Points,
  /** Appeal lost to wind at the summit, by m/s: -0.3 from 15, -0.6 from 22 (brief), ramped in. */
  windAppeal: [[11, 0], [15, -0.3], [18, -0.3], [22, -0.6]] as Points,
  /** Appeal lost to cold, by °C: -0.15 from -15 °C (brief), ramped in from -11. */
  coldAppeal: [[-15, -0.15], [-11, 0]] as Points,
  /** Limits of the weather appeal. Judgment (brief). */
  appealMin: 0.2,
  appealMax: 1.5,
  /** Load factor with almost no lift open; it rises linearly to 1 with all open. Judgment (brief: 0.5 + 0.5 share). */
  openBase: 0.5,
  /** Open share below which "few lifts open" is given as a reason. Judgment. */
  fewLiftsShare: 0.5,
  /** Car parks reported occupied: lowest load with at least one / with all of the area's car parks occupied (brief),
   *  applied once the day's profile is past `parkingProfileFrom`, fully from `parkingProfileFull` (ramp: judgment). */
  parkingOneFull: 0.75,
  parkingAllFull: 0.9,
  parkingProfileFrom: 0.3,
  parkingProfileFull: 0.5,
  /** Highest load (share of a full day). Judgment (brief). */
  loadMax: 1.3,
  /** Load from which a level starts: moderate, busy, very busy. Judgment (brief). */
  levels: [0.2, 0.45, 0.8] as readonly number[],
  /** Skiers on a full day (load 1). Judgment (brief); no published counts were used. */
  fullDaySkiers: { 'garmisch-classic': 6500, zugspitze: 2500, wank: 300 } as Readonly<Record<Area, number>>,
  /** `skiers` is rounded to this, so that it does not read as a count. */
  skiersStep: 50,
  /** Lift capacity, people per hour, by kind. Typical values for each kind (brief), not this resort's figures. */
  liftCapacity: {
    pendelbahn: 580, zahnradbahn: 500, gondel: 2000, chair: 2000, drag: 900, carpet: 600, unknown: 1000,
  },
  /** Chair lifts by seats per chair (brief). Other or unknown seat counts use `liftCapacity.chair`, a 4-seater. */
  chairBySeats: { 2: 1200, 4: 2000, 6: 2600, 8: 3200 } as Readonly<Record<number, number>>,
  /** Lift rides per skier per hour. Judgment (brief). */
  ridesPerHour: 3,
  /** Minutes of queue per hour of excess arrivals, as a share. Judgment (brief). */
  queueGain: 0.5,
  queueStepMin: 5,
  queueMaxMin: 30,
  /** How the arrivals share out among open lifts: weight = capacity^a × length^(1-a). With a = 1 every lift would
   *  queue at once; 0.5 says people go where the terrain is, not only where the lift is fast. Judgment. */
  demandCapacityExponent: 0.5,
  /** Lift length used when the map has none, m. Judgment. */
  liftLengthDefaultM: 1000,
  /** Share of the skiers on the pistes at any moment (the rest are on lifts, in queues, in huts). Judgment (brief). */
  onPisteShare: 0.45,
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

// ---------------------------------------------------------------- the estimate

export interface BusyInputs {
  tMs: number;
  area: Area;
  liftsOpen: number; liftsTotal: number;          // from the resort status; total 0 = unknown
  parkingFull: number; parkingTotal: number;       // car parks of this area reported occupied
  cloud: number; rainMmH: number; snowMmH: number; windSummitMs: number; tempC: number;  // at the area's mid height, now
  freshSnowCm: number;                              // last 24 h at the area's mid height, from the snow model; 0 if unknown
  sunnyHoursAhead: number;                          // forecast hours with cover < 0.3 between now and 16:00 local
}

/** Something the estimate had to do without. */
export type Missing = 'time' | 'school holidays' | 'lift status' | 'car parks' | 'weather' | 'fresh snow';

export type BusyReason = 'Christmas holidays' | 'school holidays' | 'weekend' | 'weekday' | 'public holiday' | 'sunny'
  | 'fresh snow' | 'rain' | 'strong wind at the top' | 'very cold' | 'few lifts open' | 'car parks full' | 'early'
  | 'late in the day' | 'lunch time' | 'lifts closed';

export interface BusyEstimate {
  /** The area this estimate is for. */
  area: Area;
  level: 0 | 1 | 2 | 3 | 4;
  label: 'closed' | 'quiet' | 'moderate' | 'busy' | 'very busy';
  /** 0..1.3, share of a full day. */
  load: number;
  /** Scale for drawing figures, rounded to 50. Never shown as a number: it is not a count. */
  skiers: number;
  basis: 'estimate';
  /** Up to three short phrases, largest effect first. */
  reasons: BusyReason[];
  /** What the estimate had to do without; present only when something was missing. Any entry means less certain. */
  missing?: Missing[];
}

const LABELS = ['closed', 'quiet', 'moderate', 'busy', 'very busy'] as const;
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

/** A number that can be used as an amount (finite, not negative). */
const amount = (x: number): boolean => Number.isFinite(x) && x >= 0;

function result(area: Area, load: number, reasons: BusyReason[], missing: Set<Missing>): BusyEstimate {
  const [q, m, b] = B.levels;
  const level = load <= 0 ? 0 : load < q ? 1 : load < m ? 2 : load < b ? 3 : 4;
  const est: BusyEstimate = {
    area, level, label: LABELS[level], load,
    skiers: Math.round((load * B.fullDaySkiers[area]) / B.skiersStep) * B.skiersStep,
    basis: 'estimate', reasons,
  };
  if (missing.size > 0) est.missing = [...missing];
  return est;
}

/** How busy an area probably is now. Never throws; never NaN. */
export function estimate(inp: BusyInputs): BusyEstimate {
  const missing = new Set<Missing>();
  const area = inp.area;
  if (!validTime(inp.tMs)) missing.add('time');

  // Lifts: an unknown total, or an open count that does not fit it, is "unknown", not "closed".
  const liftsKnown = Number.isFinite(inp.liftsTotal) && inp.liftsTotal > 0 && amount(inp.liftsOpen)
    && inp.liftsOpen <= inp.liftsTotal;
  if (!liftsKnown) missing.add('lift status');
  const parkingKnown = Number.isFinite(inp.parkingTotal) && inp.parkingTotal > 0 && amount(inp.parkingFull)
    && inp.parkingFull <= inp.parkingTotal;
  if (!parkingKnown) missing.add('car parks');

  // Weather: each unknown or absurd value contributes nothing and is reported.
  const cloudKnown = Number.isFinite(inp.cloud) && inp.cloud >= 0 && inp.cloud <= 1;
  const forecastKnown = amount(inp.sunnyHoursAhead);
  const weatherTerm = (x: number, ok: boolean, pts: Points): number => {
    if (ok) return ramp(pts, x);
    missing.add('weather');
    return 0;
  };
  const rain = weatherTerm(inp.rainMmH, amount(inp.rainMmH), B.rainAppeal);
  const snowfall = weatherTerm(inp.snowMmH, amount(inp.snowMmH), B.snowfallAppeal);
  const wind = weatherTerm(inp.windSummitMs, amount(inp.windSummitMs), B.windAppeal);
  const cold = weatherTerm(inp.tempC, Number.isFinite(inp.tempC), B.coldAppeal);
  if (!cloudKnown || !forecastKnown) missing.add('weather');
  const fresh = amount(inp.freshSnowCm) ? ramp(B.freshSnowAppeal, inp.freshSnowCm) : (missing.add('fresh snow'), 0);

  // Without a valid time nothing can be said: an empty estimate that names the time as missing.
  if (missing.has('time')) return result(area, 0, [], missing);
  const parts = berlinParts(inp.tMs);
  const cal = calendarDay(parts);
  if (!cal.schoolKnown) missing.add('school holidays');

  const minutes = parts.minutes - B.profileShiftMin[area];
  const profile = ramp(B.profile, minutes);
  if (profile <= 0 || (liftsKnown && inp.liftsOpen === 0)) return result(area, 0, ['lifts closed'], missing);

  // Sun: the sky now, blended with the forecast's sunny share of the hours left before 16:00, which fades out
  // over the last hours so that its window closing makes no jump.
  const hoursLeft = (B.forecastUntilMin - parts.minutes) / 60;
  const wF = forecastKnown ? B.forecastWeight * clamp(hoursLeft / B.forecastFadeH, 0, 1) : 0;
  const forecastShare = forecastKnown ? clamp(inp.sunnyHoursAhead / Math.max(hoursLeft, 1), 0, 1) : 0;
  const sunShare = cloudKnown ? (1 - wF) * (1 - inp.cloud) + wF * forecastShare : 0;
  const sun = B.sunAppeal * sunShare;
  const appeal = clamp(1 + sun + fresh + rain + snowfall + wind + cold, B.appealMin, B.appealMax);

  const openShare = liftsKnown ? inp.liftsOpen / inp.liftsTotal : 1;
  const openFactor = B.openBase + (1 - B.openBase) * openShare;
  const dayFactor = B.day[cal.kind];
  const modelled = Math.min(dayFactor * profile * appeal * openFactor, B.loadMax);

  // Car parks reported occupied are evidence of a full day, once the day has started.
  let load = modelled;
  if (parkingKnown && inp.parkingFull >= 1) {
    const floor = inp.parkingFull >= inp.parkingTotal ? B.parkingAllFull : B.parkingOneFull;
    const started = clamp((profile - B.parkingProfileFrom) / (B.parkingProfileFull - B.parkingProfileFrom), 0, 1);
    load = Math.max(load, floor * started);
  }

  // Reasons: the largest effects, each measured as the log of its factor or as its appeal term.
  const effects: [BusyReason, number][] = [];
  const dayReason: BusyReason = cal.holiday ?? (cal.kind === 'holiday' ? 'public holiday'
    : cal.kind === 'weekday' ? 'weekday' : 'weekend');
  effects.push([dayReason, Math.max(Math.abs(Math.log(dayFactor / B.reasonDayRef)), B.reasonMin)]);
  if (profile < 1) {
    const when: BusyReason = minutes < B.peakFromMin ? 'early'
      : minutes >= B.lunchFromMin && minutes < B.lunchToMin ? 'lunch time' : 'late in the day';
    effects.push([when, -Math.log(profile)]);
  }
  if (sunShare >= B.sunnyShare) effects.push(['sunny', sun]);
  effects.push(['fresh snow', fresh], ['rain', -rain], ['strong wind at the top', -wind], ['very cold', -cold]);
  if (openShare < B.fewLiftsShare) effects.push(['few lifts open', -Math.log(openFactor)]);
  if (load > modelled) effects.push(['car parks full', Math.log(load / modelled)]);
  const reasons = effects
    .map(([r, size], i) => ({ r, size, i }))
    .filter((e) => e.size >= B.reasonMin)
    .sort((a, b) => b.size - a.size || a.i - b.i)
    .slice(0, 3)
    .map((e) => e.r);

  return result(area, clamp(load, 0, B.loadMax), reasons, missing);
}

// ---------------------------------------------------------------- lifts and pistes

export interface LiftInfo { id: string; type: string; lengthM: number; area: Area; open: boolean }

/** Lower case, umlauts spelt out, letters and digits only: "6er-Sesselbahn" and "6er Sesselbahn" read the same. */
const squash = (s: string): string => s.toLowerCase().replace(/ä/g, 'ae').replace(/ö/g, 'oe').replace(/ü/g, 'ue')
  .replace(/ß/g, 'ss').replace(/[^a-z0-9]/g, '');

/**
 * People per hour a lift of this kind carries, from its type as the resort words it ("6er Sesselbahn",
 * "Einseil-Umlauf-Bahn", "Förderband") or as the map stores it ("chair_lift", "t-bar"). Typical values, not this
 * resort's figures.
 */
export function liftCapacityPerHour(type: string): number {
  const t = squash(type);
  const c = B.liftCapacity;
  const has = (...words: string[]): boolean => words.some((w) => t.includes(w));
  if (has('zauberteppich', 'foerderband', 'magiccarpet')) return c.carpet;
  if (has('zweiseilumlauf', 'einseilumlauf', 'gondel', 'gondola', 'kabinenbahn', 'kombibahn', 'mixedlift')) return c.gondel;
  if (has('pendelbahn', 'cablecar')) return c.pendelbahn;
  if (has('zahnradbahn', 'standseilbahn', 'funicular')) return c.zahnradbahn;
  if (has('sessel', 'chair')) {
    const seats = /(\d+)er(?:sessel)/.exec(t);
    return (seats && B.chairBySeats[Number(seats[1])]) || c.chair;
  }
  if (has('lift', 'schlepp', 'tbar', 'jbar', 'platter', 'ropetow')) return c.drag;
  return c.unknown;
}

/**
 * Probable wait at each lift of the estimate's area, in minutes: 0 to 30 in steps of 5; 0 at a closed lift. Lifts of
 * other areas are left out of the map. Arrivals share out over the open lifts by capacity^a × length^(1-a) (see
 * `B.demandCapacityExponent`), so a slow lift serving a long run queues before a fast one.
 */
export function queueMinutes(lifts: LiftInfo[], est: BusyEstimate): Map<string, number> {
  const out = new Map<string, number>();
  const mine = lifts.filter((l) => l.area === est.area);
  const a = B.demandCapacityExponent;
  const weight = (l: LiftInfo): number => {
    const len = Number.isFinite(l.lengthM) && l.lengthM > 0 ? l.lengthM : B.liftLengthDefaultM;
    return liftCapacityPerHour(l.type) ** a * len ** (1 - a);
  };
  const total = mine.reduce((s, l) => s + (l.open ? weight(l) : 0), 0);
  const skiers = amount(est.skiers) && est.level > 0 ? est.skiers : 0;
  for (const l of mine) {
    if (!l.open || total <= 0 || skiers === 0) {
      out.set(l.id, 0);
      continue;
    }
    const cap = liftCapacityPerHour(l.type);
    const arrivals = (skiers * B.ridesPerHour * weight(l)) / total;
    const wait = (Math.max(0, arrivals - cap) / cap) * 60 * B.queueGain;
    out.set(l.id, Math.min(B.queueMaxMin, Math.round(wait / B.queueStepMin) * B.queueStepMin));
  }
  return out;
}

/**
 * Figures to draw on each piste: `skiers × B.onPisteShare` spread over the open pistes by length × difficulty
 * weight, as whole numbers that add up to that total (largest remainders). Closed pistes get none. The caller passes
 * the pistes of the estimate's area.
 */
export function skiersPerPiste(
  pistes: { id: string; lengthM: number; difficulty: string; open: boolean }[], est: BusyEstimate,
): Map<string, number> {
  const out = new Map<string, number>();
  const skiers = amount(est.skiers) && est.level > 0 ? est.skiers : 0;
  const target = Math.round(skiers * B.onPisteShare);
  const w = pistes.map((p) => (p.open && amount(p.lengthM)
    ? p.lengthM * (B.difficultyWeight[p.difficulty] ?? B.difficultyWeight.other) : 0));
  const sum = w.reduce((s, x) => s + x, 0);
  if (sum <= 0 || target === 0) {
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
