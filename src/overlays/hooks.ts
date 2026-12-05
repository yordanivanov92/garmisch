/**
 * The overlay hooks: what the live-data layers (weather, busyness, car parks) hand to the map. Types only; the
 * layers that validate and store them are in ./overlays.ts. The shapes are a contract with the live client.
 *
 * For every layer:
 * - A missing value must be passed as null (where the type allows it) and never as a marker number such as −1, −999
 *   or 0. A fraction more than 0.02 outside 0..1, or rainfall or a queue below −0.05, throws RangeError; smaller
 *   deviations are clamped. A non-finite number, an invalid Date or a value of the wrong kind throws TypeError.
 * - A set that throws stores nothing: the previous value stays. A caller that wants "unknown" after a failed update
 *   calls set(null).
 * - set copies what it is given. get returns frozen data (and a fresh Date): read it, do not change or sort it in place.
 */

/**
 * One UTM kilometre square of EPSG:25832, [eKm·1000, +1000) × [nKm·1000, +1000) in metres east and north.
 * null = unknown: never read as dry or clear. A missing value is passed as null, never as a marker number.
 * cloudBaseM is also null when cloudCover is 0 (no cloud, no base). A square missing from WeatherState.cells is
 * unknown in every part; where a square appears more than once in cells, the last entry wins.
 */
export interface WeatherCell { eKm: number; nKm: number;   // the UTM kilometre square [eKm·1000, +1000) × [nKm·1000, +1000), EPSG:25832
  precipMmH: number | null; snowFraction: number | null; cloudCover: number | null; cloudBaseM: number | null }   // fractions 0..1; null = unknown (cloudBaseM is also null when cloudCover is 0: no cloud, no base) (never read as dry or clear); a square missing from `cells` is unknown in every part
/** A cloud: topY must not be below baseY and radiusM must be above 0 (RangeError otherwise). */
export interface CloudVolume { x: number; z: number; baseY: number; topY: number; radiusM: number; density: number }   // world metres; density 0..1
export interface WeatherState { validAt: Date; cells: WeatherCell[]; clouds: CloudVolume[];
  haze: number;          // 0..1, scales the fog density from 1× to 4×
  sunScale: number;      // 0..1, multiplies the direct light
  approximate: boolean } // true: the UI must say the picture is approximate
/** set(null) clears to unknown; after a set that throws, the previous value stays. get returns frozen data. */
export interface WeatherLayer { set(state: WeatherState | null): void; get(): WeatherState | null }
export interface Busyness { at: Date; estimate: boolean;
  pistes: Record<string, number>;   // Piste.id -> 0..1
  lifts: Record<string, number>;    // Lift.id -> 0..1
  queues: Record<string, number> }  // Lift.id -> people waiting, ≥ 0
/** set(null) clears to unknown; after a set that throws, the previous value stays. get returns frozen data. */
export interface BusynessLayer { set(b: Busyness | null): void; get(): Busyness | null }
export type CarParkStatus = 'free' | 'occupied' | 'unknown';
/**
 * Car-park statuses carry no time: the caller is responsible for clearing stale values (set(null), or 'unknown' per car
 * park) when its source stops answering. After a set that throws, the previous value stays. get returns frozen data.
 */
export interface CarParkLayer { set(s: Record<string, CarParkStatus> | null): void; get(): Record<string, CarParkStatus> | null }   // CarPark.id keys
export interface Overlays { weather: WeatherLayer; busyness: BusynessLayer; carParks: CarParkLayer;
  weatherCells(): { eKm: number; nKm: number }[] }   // every kilometre square touching the map, west to east, then north to south
