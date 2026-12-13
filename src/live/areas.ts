/**
 * The resort's areas as boxes in world metres (x east, z south; the world origin is UTM 32N E 656240, N 5259800, so x =
 * E − 656240 and z = 5259800 − N), drawn round where the baked features of each area lie (features.json of the bake of
 * 31 May 2026's extract). In a module of its own, with nothing else, so that the map's area labels can use them without
 * the live core in the main bundle (src/live/late.ts); names.ts gives them with the map's name table.
 */
import type { Area } from './resort';

type Box = { x0: number; z0: number; x1: number; z1: number };

/**
 * The areas as boxes in world metres, from the baked lifts and pistes (see the module header for the axes).
 * - zugspitze: the Zugspitzplatt and the glacier, from the summit stations (Seilbahn Zugspitze, Tiroler Zugspitzbahn,
 *   Gletscherbahn, z ≈ 5900) over the Platt's lifts and runs (Sonnenkar, Wetterwandeck, Weisses Tal, Brunntal; x −7320
 *   to −4940, z 6650 to 8280, 2030 m to 2650 m) to the Brunntal lift's lower station; and the Riffelriß run (piste 30,
 *   which the resort lists under the Zugspitze), without the Eibsee station below it.
 * - garmisch-classic: Hausberg, Kreuzeck, Alpspitze and Osterfelder: the lifts and runs from the Hausberg and
 *   Kochelberg runs in the east (x 2500) to the Osterfelderkopf in the south-west (x −1680, z 4410); north to z −400,
 *   so that the lower ends of the valley runs are in and the Hausberg's practice lift by the valley station is not.
 * - wank: the Wank's top, round the Wankbahn's upper station (its middle station, at x 4070, is outside).
 */
export const AREA_BOXES: Readonly<Record<Area, readonly Readonly<Box>[]>> = Object.freeze({
  zugspitze: Object.freeze([
    Object.freeze({ x0: -7400, z0: 5800, x1: -4800, z1: 8400 }),
    Object.freeze({ x0: -7300, z0: 2400, x1: -6500, z1: 4800 }),
  ]),
  'garmisch-classic': Object.freeze([Object.freeze({ x0: -1800, z0: -400, x1: 2700, z1: 4500 })]),
  wank: Object.freeze([Object.freeze({ x0: 4400, z0: -4800, x1: 6200, z1: -3000 })]),
});

