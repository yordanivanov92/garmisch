/**
 * The public foto-webcam.eu cameras on the map: where they stand, which way they look, and links to their newest
 * picture and their page. Nothing is fetched here.
 *
 * Rules for showing them (Stage 4B), binding:
 *   1. The picture is shown unmodified: not cropped, re-coloured or drawn into.
 *   2. The credit (WEBCAM_CREDIT) is shown with it, as a link to the camera's page (webcamPageUrl).
 *   3. A tap on the picture opens the camera's page (webcamPageUrl), not a copy of the picture.
 * Source: the project's Stage 4A brief, 2026-12-05; not re-checked here against foto-webcam.eu's own terms.
 *
 * Meilerhütte Nord is offline and left out.
 */
import { lonLatToWorld } from './geo';

export { WEBCAM_CREDIT } from './layerWords';

export interface Webcam {
  id: string;
  name: string;
  /** World metres (x east, z south). */
  x: number;
  z: number;
  /** Height of the camera, metres above sea level. */
  elevM: number;
  /** Direction the camera looks, degrees clockwise from north. */
  viewDeg: number;
  /** Minutes between pictures. */
  intervalMin: number;
}

/** id, name, latitude, longitude, elevation m, view direction °, interval min. */
const TABLE: readonly (readonly [string, string, number, number, number, number, number])[] = [
  ['zugspitze-sued', 'Zugspitze Süd', 47.42082, 10.98472, 2970, 190, 30],
  ['bzb-gipfel', 'Zugspitze West', 47.421449, 10.984445, 2970, 90, 30],
  ['zugspitze-ost', 'Zugspitze Ost', 47.421501, 10.985628, 2962, 55, 30],
  ['zugspitze', 'Zugspitze Gipfel', 47.42083, 10.98473, 2962, 80, 30],
  ['zugspitze-nord', 'Zugspitze Nord', 47.421483, 10.985454, 2962, 355, 30],
  ['sonnalpin', 'Sonnalpin', 47.413465, 10.97971, 2576, 250, 30],
  ['meilerhuette', 'Meilerhütte West', 47.41246, 11.128825, 2366, 290, 30],
  ['meilerhuette-haus', 'Meilerhütte Haus', 47.412296, 11.1273695, 2366, 90, 30],
  ['wank', 'Wankhaus', 47.50833, 11.14322, 1780, 240, 30],
  ['kandahar-express', 'Kandahar-Express', 47.452552, 11.079449, 1700, 50, 30],
  ['kreuzeck', 'Kreuzeck', 47.452252, 11.074358, 1630, 250, 30],
  ['leutasch', 'Leutasch', 47.378603, 11.145101, 1523, 150, 60],
  ['eibsee-nord', 'Eibsee Nord', 47.4463836, 10.987823, 1360, 340, 30],
  ['hausberg', 'Hausberg', 47.463415, 11.094441, 1320, 240, 30],
  ['bzb-tal', 'Zugspitze Tal', 47.454979, 10.993231, 1130, 340, 30],
  ['eibsee-hotel', 'Eibsee-Hotel', 47.45824, 10.989387, 985, 205, 30],
  ['gsteig', 'Gsteig', 47.487315, 11.128385, 800, 210, 30],
];

export const WEBCAMS: readonly Webcam[] = Object.freeze(TABLE.map(([id, name, lat, lon, elevM, viewDeg, intervalMin]) => {
  const { x, z } = lonLatToWorld(lon, lat);
  return Object.freeze({ id, name, x, z, elevM, viewDeg, intervalMin });
}));

const BASE = 'https://www.foto-webcam.eu/webcam/';

function checkId(id: string): string {
  if (!/^[a-z0-9-]+$/.test(id)) throw new Error(`not a webcam id: ${JSON.stringify(id)}`);
  return id;
}

/** Which of the camera's intervals a time falls in: its pictures' addresses change with it. */
export const webcamStep = (cam: Pick<Webcam, 'intervalMin'>, tMs: number): number => Math.floor(tMs / (cam.intervalMin * 60_000));

/** The camera's newest picture, `width` pixels wide; with `step` (webcamStep) under an address of its own for that
 *  interval, so that no older copy of it is used (nothing but the time is in it). */
export function webcamImageUrl(id: string, width: 400 | 640 | 1200, step?: number): string {
  if (width !== 400 && width !== 640 && width !== 1200) throw new Error(`no picture ${width} pixels wide`);
  return `${BASE}${checkId(id)}/current/${width}.jpg${step === undefined ? '' : `?t=${step}`}`;
}

/** The camera's own page. */
export function webcamPageUrl(id: string): string {
  return `${BASE}${checkId(id)}/`;
}
