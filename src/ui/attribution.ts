/**
 * The credit lines of the settings sheet: those of attribution.json, a built-in line for each required credit the
 * file does not give (or for all of them when it cannot be loaded), the tree models' credit, the live data's, and the
 * weather service's credit, which the app owns and always shows last.
 */
import type { Attribution } from '../data/formats';
import { CLOUD_BASE_CREDIT, STATUS_CREDIT } from '../live/layerWords';
import { WEBCAMS_CREDIT_LINE } from './liveText';

type CreditId = Attribution['lines'][number]['id'];

/** The required credits, in the order shown. */
const REQUIRED: readonly CreditId[] = ['bvv', 'osm', 'copernicus'];

/** Shown for a required credit that attribution.json does not give: the sources this map uses. */
export const BUILT_IN_CREDITS: Readonly<Record<CreditId, string>> = {
  bvv: 'Terrain and buildings: Bayerische Vermessungsverwaltung – www.geodaten.bayern.de (CC BY 4.0)',
  osm: 'Map data: © OpenStreetMap contributors (ODbL)',
  // The wording the Copernicus DEM licence requires (the same as the fixture map's attribution.json).
  copernicus: 'Terrain outside Bavaria produced using Copernicus WorldDEM-30 © DLR e.V. 2010-2014 and © Airbus Defence and Space '
    + 'GmbH 2014-2018 provided under COPERNICUS by the European Union and ESA; all rights reserved.',
};

/** The tree models' credit (src/forest/trees/): not part of attribution.json, shown after the map-data lines. */
export const TREE_MODEL_CREDIT = 'Tree models: Quaternius (CC0)';

/** The live data's credits (the live core's own lines, src/live/layerWords.ts), shown before the weather service's. */
export const LIVE_CREDITS: readonly string[] = [`Cloud base: ${CLOUD_BASE_CREDIT}`, STATUS_CREDIT, WEBCAMS_CREDIT_LINE];

/** The weather service's credit: the app's own line, always shown after the map-data lines (a line for it in attribution.json is not shown too). */
export const WEATHER_CREDIT = 'Weather and snow measurements: Deutscher Wetterdienst (CC BY 4.0), via Bright Sky';

/**
 * The lines to show for file, the parsed attribution.json (null or anything malformed when it could not be loaded).
 * builtIn names the required credits the file did not give, whose built-in lines are shown instead.
 */
export function creditLines(file: unknown): { lines: string[]; builtIn: CreditId[] } {
  const entries = file !== null && typeof file === 'object' && Array.isArray((file as Attribution).lines)
    ? (file as { lines: unknown[] }).lines : [];
  const given = new Map<string, string>();
  for (const e of entries) {
    if (e === null || typeof e !== 'object') continue;
    const { id, text } = e as { id?: unknown; text?: unknown };
    if (typeof id === 'string' && typeof text === 'string' && text !== '' && !given.has(id)) given.set(id, text);
  }
  const builtIn = REQUIRED.filter((id) => !given.has(id));
  const lines = REQUIRED.map((id) => given.get(id) ?? BUILT_IN_CREDITS[id]);
  return { lines: [...lines, TREE_MODEL_CREDIT, ...LIVE_CREDITS, WEATHER_CREDIT], builtIn };
}
