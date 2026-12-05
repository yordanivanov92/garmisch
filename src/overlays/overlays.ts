/**
 * The overlay layers behind the hooks in ./hooks.ts. In this stage each layer only validates what it is given and
 * stores it; nothing is drawn from it yet.
 *
 * - set copies what it stores (the live client reuses its objects every second) and either stores all of it or, when it
 *   throws, nothing: a non-finite number, an invalid Date or a value of the wrong kind is a TypeError.
 * - Fractions are clamped to [0, 1], rainfall and queues to ≥ 0. null in a weather cell means unknown and stays null;
 *   cloudBaseM is stored as null where cloudCover is 0.
 * - Squares outside the map, and ids the map's features do not have, are dropped, with one console.warn listing them
 *   (once per distinct list: the same drop every second is reported once). Without features (not loaded) the ids
 *   cannot be checked: everything given is stored and no id is dropped.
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

const fraction = (v: unknown, what: string): number => Math.min(1, Math.max(0, finite(v, what)));
const atLeastZero = (v: unknown, what: string): number => Math.max(0, finite(v, what));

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

  constructor(private readonly squares: Squares, private readonly warnings: DropWarnings) {}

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
      cells.push(Object.freeze({ eKm, nKm, precipMmH, snowFraction, cloudCover, cloudBaseM: cloudCover === 0 ? null : cloudBaseM }));
    }
    const clouds = s.clouds.map((v, i): CloudVolume => {
      const what = `weather.clouds[${i}]`;
      const c = object<CloudVolume>(v, what);
      return Object.freeze({
        x: finite(c.x, `${what}.x`), z: finite(c.z, `${what}.z`), baseY: finite(c.baseY, `${what}.baseY`),
        topY: finite(c.topY, `${what}.topY`), radiusM: finite(c.radiusM, `${what}.radiusM`),
        density: fraction(c.density, `${what}.density`),
      });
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
