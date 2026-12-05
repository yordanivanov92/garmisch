/**
 * The overlay hooks: what the live-data layers (weather, busyness, car parks) hand to the map. Types only; the
 * layers that validate and store them are in ./overlays.ts. The shapes are a contract with the live client.
 */

/**
 * One UTM kilometre square of EPSG:25832, [eKm·1000, +1000) × [nKm·1000, +1000) in metres east and north.
 * null = unknown: never read as dry or clear. cloudBaseM is also null when cloudCover is 0 (no cloud, no base).
 * A square missing from WeatherState.cells is unknown in every part.
 */
export interface WeatherCell { eKm: number; nKm: number;   // the UTM kilometre square [eKm·1000, +1000) × [nKm·1000, +1000), EPSG:25832
  precipMmH: number | null; snowFraction: number | null; cloudCover: number | null; cloudBaseM: number | null }   // fractions 0..1; null = unknown (cloudBaseM is also null when cloudCover is 0: no cloud, no base) (never read as dry or clear); a square missing from `cells` is unknown in every part
export interface CloudVolume { x: number; z: number; baseY: number; topY: number; radiusM: number; density: number }   // world metres; density 0..1
export interface WeatherState { validAt: Date; cells: WeatherCell[]; clouds: CloudVolume[];
  haze: number;          // 0..1, scales the fog density from 1× to 4×
  sunScale: number;      // 0..1, multiplies the direct light
  approximate: boolean } // true: the UI must say the picture is approximate
export interface WeatherLayer { set(state: WeatherState | null): void; get(): WeatherState | null }
export interface Busyness { at: Date; estimate: boolean;
  pistes: Record<string, number>;   // Piste.id -> 0..1
  lifts: Record<string, number>;    // Lift.id -> 0..1
  queues: Record<string, number> }  // Lift.id -> people waiting, ≥ 0
export interface BusynessLayer { set(b: Busyness | null): void; get(): Busyness | null }
export type CarParkStatus = 'free' | 'occupied' | 'unknown';
export interface CarParkLayer { set(s: Record<string, CarParkStatus> | null): void; get(): Record<string, CarParkStatus> | null }   // CarPark.id keys
export interface Overlays { weather: WeatherLayer; busyness: BusynessLayer; carParks: CarParkLayer;
  weatherCells(): { eKm: number; nKm: number }[] }   // every kilometre square touching the map, west to east, then north to south
