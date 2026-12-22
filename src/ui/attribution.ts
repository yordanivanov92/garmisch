/**
 * The credit lines of the settings sheet: those of attribution.json, a built-in line for each required credit the
 * file does not give (or for all of them when it cannot be loaded), the tree models' credit, and the weather service's
 * credit, which the app owns and always shows last. A line with an address is shown as a link to its source.
 */
import type { Attribution } from '../data/formats';

/** A line as shown; url: where it leads, null for a line that is text only. */
export interface Credit { text: string; url: string | null }

/**
 * The file's DWD line is not shown. It credits the snow at the start; WEATHER_CREDIT names the same service, licence and
 * ways for that and for the live weather, and says that the snow cover is modelled, so the service stands there once.
 */
type CreditId = Exclude<Attribution['lines'][number]['id'], 'dwd'>;

/** The required credits, in the order shown. */
const REQUIRED: readonly CreditId[] = ['bvv', 'osm', 'copernicus'];

/**
 * Shown for a required credit that attribution.json does not give: the released file's own lines (tools/bake/release.ts;
 * tests/unit/attribution.test.ts holds the two equal). BVV's licence asks for changes to be named, the Copernicus DEM's
 * for this notice and the sentence on liability.
 */
export const BUILT_IN_CREDITS: Readonly<Record<CreditId, { text: string; url: string }>> = {
  bvv: { text: 'Terrain and 3D buildings: Bayerische Vermessungsverwaltung – www.geodaten.bayern.de, licence CC BY 4.0. '
    + 'Resampled, merged and simplified for this map.', url: 'https://www.geodaten.bayern.de' },
  osm: { text: 'Pistes, lifts, huts, forest, water and roads: © OpenStreetMap contributors, ODbL.', url: 'https://www.openstreetmap.org/copyright' },
  copernicus: { text: 'Terrain outside Bavaria produced using Copernicus WorldDEM-30 © DLR e.V. 2010-2014 and © Airbus Defence and Space '
    + 'GmbH 2014-2018 provided under COPERNICUS by the European Union and ESA; all rights reserved. The organisations in charge of '
    + 'the Copernicus programme by law or by delegation do not incur any liability for any use of the Copernicus WorldDEM-30.',
  url: 'https://spacedata.copernicus.eu' },
};

/** The tree models' credit (src/forest/trees/): not part of attribution.json, shown after the map-data lines. */
export const TREE_MODEL_CREDIT = 'Tree models: Quaternius (CC0)';

/** The weather service's credit, the app's own line: always shown last, for the live weather and the snow. */
export const WEATHER_CREDIT = 'Weather and snow measurements: Deutscher Wetterdienst (DWD), CC BY 4.0, via Bright Sky and opendata.dwd.de. '
  + 'Clouds, rain areas and snow cover are modelled from them.';
const WEATHER_URL = 'https://www.dwd.de';

/**
 * What to show for file, the parsed attribution.json (null or anything malformed when it could not be loaded).
 * builtIn names the required credits the file did not give, whose built-in lines are shown instead.
 */
export function credits(file: unknown): { shown: Credit[]; builtIn: CreditId[] } {
  const entries = file !== null && typeof file === 'object' && Array.isArray((file as Attribution).lines)
    ? (file as { lines: unknown[] }).lines : [];
  const given = new Map<string, { text: string; url: unknown }>();
  for (const e of entries) {
    if (e === null || typeof e !== 'object') continue;
    const { id, text, url } = e as { id?: unknown; text?: unknown; url?: unknown };
    if (typeof id === 'string' && typeof text === 'string' && text !== '' && !given.has(id)) given.set(id, { text, url });
  }
  const builtIn = REQUIRED.filter((id) => !given.has(id));
  const lines = REQUIRED.map((id): Credit => {
    const { text, url } = given.get(id) ?? BUILT_IN_CREDITS[id];
    return { text, url: typeof url === 'string' && url.startsWith('https://') ? url : BUILT_IN_CREDITS[id].url };
  });
  return { shown: [...lines, { text: TREE_MODEL_CREDIT, url: null }, { text: WEATHER_CREDIT, url: WEATHER_URL }], builtIn };
}

/** credits(), the texts alone. */
export function creditLines(file: unknown): { lines: string[]; builtIn: CreditId[] } {
  const { shown, builtIn } = credits(file);
  return { lines: shown.map((c) => c.text), builtIn };
}
