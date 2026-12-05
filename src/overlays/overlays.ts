/**
 * The overlay layers behind the hooks in ./hooks.ts. In this stage each layer only validates what it is given and
 * stores it; nothing is drawn from it yet.
 *
 * - set copies what it stores (the live client reuses its objects every second) and either stores all of it or, when it
 *   throws, nothing (the previous value stays): a non-finite number, an invalid Date or a value of the wrong kind is a
 *   TypeError; a value out of range, or a degenerate cloud, is a RangeError.
 * - Fractions within FRACTION_SLACK of [0, 1] are clamped into it, rainfall and queues down to −NEGATIVE_SLACK are
 *   clamped to 0; anything further out throws, so a "missing" marker such as −1 or −999 never reads as dry or clear.
 *   null in a weather cell means unknown and stays null; cloudBaseM is stored as null where cloudCover is 0.
 * - Where a square appears more than once in cells, the last entry wins (in the place of the first).
 * - Squares outside the map, and ids the map's features do not have, are dropped, with one console.warn listing them
 *   (once per distinct list: the same drop every second is reported once; the memory of lists already reported is
 *   cleared at WARNED_LISTS, so it stays small). Without features (not loaded) the ids cannot be checked: everything
 *   given is stored and no id is dropped.
 * - get hands out frozen data and a fresh Date, so nothing it returns can change what is stored.
 */
import type { MapFeatures, MapMeta } from '../data/formats';
import type {
  Busyness, BusynessLayer, CarParkLayer, CarParkStatus, CloudVolume, Overlays, WeatherCell, WeatherLayer, WeatherState,
} from './hooks';

/** The features whose ids the busyness and car-park layers accept. */
export type OverlayFeatures = Pick<MapFeatures, 'pistes' | 'lifts' | 'carParks'>;

/** The kilometre squares touching the map: eKm in [e0, e1], nKm in [n0, n1]. */
interface Squares { e0: number; e1: number; n0: number; n1: number }

const STATUSES: ReadonlySet<string> = new Set<CarParkStatus>(['free', 'occupied', 'unknown']);
/** How far outside [0, 1] a fraction may be and still be clamped (rounding in the source), rather than rejected. */
const FRACTION_SLACK = 0.02;
/** How far below 0 rainfall and queues may be and still be clamped to 0, rather than rejected. */
const NEGATIVE_SLACK = 0.05;
/** The distinct lists of drops remembered as already reported; the memory is cleared when it is full. */
const WARNED_LISTS = 100;

function squaresOf(meta: MapMeta): Squares {
  const halfE = (meta.W * meta.mPerPx) / 2;
  const halfN = (meta.H * meta.mPerPx) / 2;
  // The map spans E [originE − halfE, originE + halfE), N likewise; a square touches it if they share some area.
  return {
    e0: Math.floor((meta.originE - halfE) / 1000), e1: Math.ceil((meta.originE + halfE) / 1000) - 1,
    n0: Math.floor((meta.originN - halfN) / 1000), n1: Math.ceil((meta.originN + halfN) / 1000) - 1,
  };
}

function finite(v: unknown, what: string): number {
  if (typeof v !== 'number' || !Number.isFinite(v)) throw new TypeError(`${what} is not a finite number: ${String(v)}`);
  return v;
}

function fraction(v: unknown, what: string): number {
  const f = finite(v, what);
  if (f < -FRACTION_SLACK || f > 1 + FRACTION_SLACK) throw new RangeError(`${what} is not a fraction 0..1: ${f}`);
  return Math.min(1, Math.max(0, f));
}

function atLeastZero(v: unknown, what: string): number {
  const f = finite(v, what);
  if (f < -NEGATIVE_SLACK) throw new RangeError(`${what} is below 0: ${f}`);
  return Math.max(0, f);
}

function orNull(v: unknown, what: string, check: (v: unknown, what: string) => number): number | null {
  return v === null ? null : check(v, what);
}

/** The time of a valid Date. */
function timeOf(v: unknown, what: string): number {
  if (!(v instanceof Date) || Number.isNaN(v.getTime())) throw new TypeError(`${what} is not a valid Date`);
  return v.getTime();
}

function bool(v: unknown, what: string): boolean {
  if (typeof v !== 'boolean') throw new TypeError(`${what} is not a boolean: ${String(v)}`);
  return v;
}

function object<T>(v: unknown, what: string): T {
  if (v === null || typeof v !== 'object') throw new TypeError(`${what} is not an object`);
  return v as T;
}

/** Warns about dropped entries, once per distinct list. */
class DropWarnings {
  private readonly seen = new Set<string>();

  report(dropped: string[]): void {
    if (dropped.length === 0) return;
    const message = `Overlays: dropped (outside the map or unknown id): ${dropped.join(', ')}`;
    if (this.seen.has(message)) return;
    if (this.seen.size >= WARNED_LISTS) this.seen.clear();
    this.seen.add(message);
    console.warn(message);
  }
}

/**
 * Copies a map of ids to numbers, checking each number and keeping the known ids (every id when known is null).
 * The ids dropped are added to dropped.
 */
function idMap(v: unknown, what: string, known: ReadonlySet<string> | null, check: (v: unknown, what: string) => number,
  dropped: string[]): Record<string, number> {
  const src = object<Record<string, unknown>>(v, what);
  const kept: [string, number][] = [];
  for (const id of Object.keys(src)) {
    const value = check(src[id], `${what}[${JSON.stringify(id)}]`);
    if (known && !known.has(id)) dropped.push(`${what} ${id}`);
    else kept.push([id, value]);
  }
  return Object.freeze(Object.fromEntries(kept));
}

class WeatherStore implements WeatherLayer {
  private validAt = 0;
  private state: Omit<WeatherState, 'validAt'> | null = null;
  /** Per square of the map: the set call (generation) that last placed it, and where in that call's cells it went. */
  private readonly placedIn: Uint32Array;
  private readonly placedAt: Uint32Array;
  private generation = 0;

  constructor(private readonly squares: Squares, private readonly warnings: DropWarnings) {
    const count = (squares.e1 - squares.e0 + 1) * (squares.n1 - squares.n0 + 1);
    this.placedIn = new Uint32Array(count);
    this.placedAt = new Uint32Array(count);
  }

  set(state: WeatherState | null): void {
    if (state === null) {
      this.state = null;
      return;
    }
    const s = object<WeatherState>(state, 'weather');
    const validAt = timeOf(s.validAt, 'weather.validAt');
    if (!Array.isArray(s.cells)) throw new TypeError('weather.cells is not an array');
    if (!Array.isArray(s.clouds)) throw new TypeError('weather.clouds is not an array');
    const { e0, e1, n0, n1 } = this.squares;
    const generation = this.generation = (this.generation + 1) >>> 0 || 1;
    const dropped: string[] = [];
    const cells: WeatherCell[] = [];
    for (let i = 0; i < s.cells.length; i++) {
      const what = `weather.cells[${i}]`;
      const c = object<WeatherCell>(s.cells[i], what);
      const eKm = finite(c.eKm, `${what}.eKm`);
      const nKm = finite(c.nKm, `${what}.nKm`);
      const precipMmH = orNull(c.precipMmH, `${what}.precipMmH`, atLeastZero);
      const snowFraction = orNull(c.snowFraction, `${what}.snowFraction`, fraction);
      const cloudCover = orNull(c.cloudCover, `${what}.cloudCover`, fraction);
      const cloudBaseM = orNull(c.cloudBaseM, `${what}.cloudBaseM`, finite);
      if (!Number.isInteger(eKm) || !Number.isInteger(nKm) || eKm < e0 || eKm > e1 || nKm < n0 || nKm > n1) {
        dropped.push(`cell ${eKm}/${nKm}`);
        continue;
      }
      // No cloud, no base.
      const stored = Object.freeze({ eKm, nKm, precipMmH, snowFraction, cloudCover, cloudBaseM: cloudCover === 0 ? null : cloudBaseM });
      const square = (n1 - nKm) * (e1 - e0 + 1) + (eKm - e0);
      if (this.placedIn[square] === generation) {
        cells[this.placedAt[square]] = stored; // a repeated square: the last entry wins
      } else {
        this.placedIn[square] = generation;
        this.placedAt[square] = cells.length;
        cells.push(stored);
      }
    }
    const clouds = s.clouds.map((v, i): CloudVolume => {
      const what = `weather.clouds[${i}]`;
      const c = object<CloudVolume>(v, what);
      const cloud = Object.freeze({
        x: finite(c.x, `${what}.x`), z: finite(c.z, `${what}.z`), baseY: finite(c.baseY, `${what}.baseY`),
        topY: finite(c.topY, `${what}.topY`), radiusM: finite(c.radiusM, `${what}.radiusM`),
        density: fraction(c.density, `${what}.density`),
      });
      if (cloud.topY < cloud.baseY) throw new RangeError(`${what}: top ${cloud.topY} is below base ${cloud.baseY}`);
      if (cloud.radiusM <= 0) throw new RangeError(`${what}: radius ${cloud.radiusM} is not above 0`);
      return cloud;
    });
    const next = Object.freeze({
      cells: Object.freeze(cells) as WeatherCell[], clouds: Object.freeze(clouds) as CloudVolume[],
      haze: fraction(s.haze, 'weather.haze'), sunScale: fraction(s.sunScale, 'weather.sunScale'),
      approximate: bool(s.approximate, 'weather.approximate'),
    });
    this.warnings.report(dropped);
    this.validAt = validAt;
    this.state = next;
  }

  get(): WeatherState | null {
    return this.state && Object.freeze({ validAt: new Date(this.validAt), ...this.state });
  }
}

class BusynessStore implements BusynessLayer {
  private at = 0;
  private state: Omit<Busyness, 'at'> | null = null;

  constructor(private readonly pistes: ReadonlySet<string> | null, private readonly lifts: ReadonlySet<string> | null,
    private readonly warnings: DropWarnings) {}

  set(b: Busyness | null): void {
    if (b === null) {
      this.state = null;
      return;
    }
    const s = object<Busyness>(b, 'busyness');
    const at = timeOf(s.at, 'busyness.at');
    const dropped: string[] = [];
    const next = Object.freeze({
      estimate: bool(s.estimate, 'busyness.estimate'),
      pistes: idMap(s.pistes, 'pistes', this.pistes, fraction, dropped),
      lifts: idMap(s.lifts, 'lifts', this.lifts, fraction, dropped),
      queues: idMap(s.queues, 'queues', this.lifts, atLeastZero, dropped),
    });
    this.warnings.report(dropped);
    this.at = at;
    this.state = next;
  }

  get(): Busyness | null {
    return this.state && Object.freeze({ at: new Date(this.at), ...this.state });
  }
}

class CarParkStore implements CarParkLayer {
  private state: Record<string, CarParkStatus> | null = null;

  constructor(private readonly ids: ReadonlySet<string> | null, private readonly warnings: DropWarnings) {}

  set(s: Record<string, CarParkStatus> | null): void {
    if (s === null) {
      this.state = null;
      return;
    }
    const src = object<Record<string, unknown>>(s, 'carParks');
    const dropped: string[] = [];
    const kept: [string, CarParkStatus][] = [];
    for (const id of Object.keys(src)) {
      const status = src[id];
      if (typeof status !== 'string' || !STATUSES.has(status)) {
        throw new TypeError(`carParks[${JSON.stringify(id)}] is not a car-park status: ${String(status)}`);
      }
      if (this.ids && !this.ids.has(id)) dropped.push(`carParks ${id}`);
      else kept.push([id, status as CarParkStatus]);
    }
    this.warnings.report(dropped);
    this.state = Object.freeze(Object.fromEntries(kept));
  }

  get(): Record<string, CarParkStatus> | null {
    return this.state;
  }
}

/**
 * The overlay layers of a map. features gives the piste, lift and car-park ids the layers accept; null (features not
 * loaded) accepts every id.
 */
export function createOverlays(meta: MapMeta, features: OverlayFeatures | null = null): Overlays {
  const squares = squaresOf(meta);
  const warnings = new DropWarnings();
  const ids = (list: { id: string }[] | undefined) => (list ? new Set(list.map((f) => f.id)) : null);
  return {
    weather: new WeatherStore(squares, warnings),
    busyness: new BusynessStore(ids(features?.pistes), ids(features?.lifts), warnings),
    carParks: new CarParkStore(ids(features?.carParks), warnings),
    weatherCells: () => {
      const cells: { eKm: number; nKm: number }[] = [];
      for (let nKm = squares.n1; nKm >= squares.n0; nKm--) {
        for (let eKm = squares.e0; eKm <= squares.e1; eKm++) cells.push({ eKm, nKm });
      }
      return cells;
    },
  };
}
