/**
 * The Overpass queries whose answers make up the frozen OpenStreetMap extract (tools/bake/sources/osm/).
 * `out body geom` gives tags, node ids and coordinates; `out body center` gives one point per hut or restaurant.
 */
import type { OsmQueryName } from './lib/osm';
import { OVERPASS_BBOX } from './lib/world';

const HEADER = `[out:json][timeout:300][bbox:${OVERPASS_BBOX}];`;

const BODIES: Record<OsmQueryName, string> = {
  pistes: '(way["piste:type"="downhill"];relation["piste:type"="downhill"];);out body geom;',
  nordic: '(way["piste:type"="nordic"];relation["piste:type"="nordic"];);out body geom;',
  aerialways: 'way["aerialway"];out body geom;',
  aerialwayNodes: 'node["aerialway"];out body;',
  railways: 'way["railway"~"^(rail|narrow_gauge|funicular|light_rail)$"];out body geom;',
  roads: 'way["highway"~"^(motorway|trunk|primary|secondary|tertiary)(_link)?$"];out body geom;',
  // Town streets and access roads (features/paint.ts selectInfrastructure decides which service roads are painted).
  streets: 'way["highway"~"^(residential|living_street|unclassified|pedestrian|service)$"];out body geom;',
  huts: 'nwr["tourism"~"^(alpine_hut|wilderness_hut)$"];out body center;nwr["amenity"~"^(restaurant|cafe|bar|biergarten|fast_food)$"];out body center;',
  forest: '(way["landuse"="forest"];relation["landuse"="forest"];way["natural"="wood"];relation["natural"="wood"];);out body geom;',
  water: '(way["natural"="water"];relation["natural"="water"];way["waterway"="riverbank"];relation["waterway"="riverbank"];);out body geom;',
  waterways: 'way["waterway"~"^(river|stream|canal)$"];out body geom;',
  parking: 'nwr["amenity"="parking"];out body geom;',
  peaks: 'node["natural"="peak"]["name"];out body;',
  places: 'node["place"~"^(town|village|hamlet)$"]["name"];out body;',
  buildingCount: 'way["building"];out count;',   // report only: compared with the LoD2 buildings in Task 8
};

export const QUERY_NAMES = Object.keys(BODIES) as OsmQueryName[];

export const QUERIES = Object.fromEntries(QUERY_NAMES.map((name) => [name, HEADER + BODIES[name]])) as Record<OsmQueryName, string>;
