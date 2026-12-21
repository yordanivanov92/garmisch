// The contract between the data bake (Plan 2A) and the app (Plan 2B). Types and constants only.
// World: metres; x east, y up, z south; x = E − originE, z = originN − N (ETRS89 / UTM 32N). Binaries are little-endian.
// ".zl" files are zlib streams (RFC 1950): Node zlib.inflateSync, browser DecompressionStream('deflate').
export interface MapMeta {               // public/data/map.json
  format: 'garmisch-map-2';
  W: number; H: number; mPerPx: number;  // logic grid; real map 2048 x 2560 cells of 10 m
  originE: number; originN: number;      // UTM of world (0, 0), the map centre; real map 656240, 5259800
  utmZone: 32;
  minElev: number; maxElev: number;      // metres, over the core samples of all level-2 and level-3 tiles
  source: string;                        // one line naming the elevation sources
}
// terrain/logic.bin: W*H u16 decimetres, row-major from the north-west. Cell (i, j) covers
// x ∈ [i*mPerPx − W*mPerPx/2, +mPerPx), z likewise; value = mean height over the cell.
export const TILE_CELLS = 256;
export const TILE_SAMPLES = 259;          // 257 corner-inclusive samples + one apron sample each side
export const TERRAIN_LEVELS = 4;          // levels 0..3
export const ROOT_SPACING = 20;           // metres between samples at level 0
export const MASK_LEVELS = 3;             // masks exist for levels 0..2
export const MASK_SAMPLES = 258;          // 256 pixels + one apron pixel each side
export const SDF_UNIT = 0.25;             // metres per mask distance step
export const SDF_ZERO = 128;
export const CHUNK_SIZE = 1280;           // buildings and trees are chunked on the level-2 tile grid
export const levelSpacing = (level: number): number => ROOT_SPACING / 2 ** level;    // 20, 10, 5, 2.5
export const tileSize = (level: number): number => TILE_CELLS * levelSpacing(level);  // 5120, 2560, 1280, 640
export const tileKey = (tx: number, tz: number): string => `${tx}_${tz}`;
export interface TerrainIndex {          // public/data/terrain/index.json
  format: 'garmisch-terrain-1';
  grid: { level: number; cols: number; rows: number }[];   // tile grid covering the map, per level
  tiles: TerrainTileEntry[];                                // one entry per tile file, sorted by level, tz, tx
  detailAreas: DetailArea[];
}
/** [level, tx, tz, minDm, maxDm, hasMask]; min/max over the 257 x 257 core; hasMask is always 0 at level 3. */
export type TerrainTileEntry = [number, number, number, number, number, 0 | 1];
export type DetailAreaName = 'classic' | 'zugspitze' | 'farchant';
/** Level-3 tiles exist exactly as the children of these inclusive level-2 ranges [tx0, tz0, tx1, tz1]. */
export interface DetailArea { name: DetailAreaName; l2: [number, number, number, number] }
// terrain/{level}/{tx}_{tz}.bin: TILE_SAMPLES² u16 decimetres (rounded half up). Sample (c, r), c, r ∈ [−1, 257], is at
//   index (r+1)*TILE_SAMPLES + (c+1) and lies at x = −W*mPerPx/2 + tx*tileSize(level) + c*levelSpacing(level), z likewise.
//   Column 256 of tile tx is column 0 of tile tx+1 (rows likewise); apron column 257 equals the neighbour's column 1,
//   apron column −1 the neighbour's column 255; outside the map an apron repeats the nearest edge sample.
// terrain/{level}/{tx}_{tz}.mask.zl (levels 0..2, iff hasMask = 1): zlib of MASK_SAMPLES² x 4 bytes. Pixel (c, r),
//   c, r ∈ [−1, 256], at index (r+1)*MASK_SAMPLES + (c+1), is the square of side s = levelSpacing(level) centred at
//   x = x0 + (c + 0.5)*s, z likewise (x0, z0 = the tile's north-west corner). Bytes [b0, b1, sdfSnow, sdfInfra];
//   sdf = clamp(round(d / SDF_UNIT) + SDF_ZERO, 0, 255), d = signed distance in metres from the pixel centre to the edge of the
//   union of snow paint (kinds piste, nordic) resp. infrastructure paint (INFRA_KINDS), positive inside. Per level, car
//   parks first lose their parts narrower than 1.5 pixels (those farther than 0.75*s from every disc of radius 0.75*s
//   that fits inside), and what is left of one loses its pieces under 500 m². Then each channel's union is closed as
//   drawn: a gap between its shapes, each grown by −paintThresholdM(kind, s), narrower than 1.5 pixels of that level (a
//   disc of radius 0.75*s) is filled; a pixel there stores the distance to the edge of the closed union plus its code
//   kind's paintThresholdM, so the rule draws it. A shape alone keeps its exact distances; besides filled gaps, only
//   pixels inside overlapping shapes and near their concave corners may be raised by the closing, never lowered.
//   Each channel has its own code in b0, b1, assigned independently (snow never displaces an infrastructure code, nor the
//   reverse): snowId = maskSnowId(b0, b1), an index into MapFeatures.paint (0 = none), is the snow entry on top at the
//   pixel (pistes over nordic tracks, paint the rule draws at the pixel centre over paint that only reaches it, then the
//   deepest inside); infraKind = maskInfraKind(b1), an index into INFRA_KINDS (0 = none), is the infrastructure kind on
//   top likewise (railway, road_major, road_minor, parking, road_street, river, lake), except where no shape is drawn
//   at the pixel centre: there the shape whose drawn edge is nearest wins, but in a gap the closing filled, of the two
//   shapes nearest it as drawn (those beside the gap) a car park, lake or piste comes first, then a street, then a road,
//   then a railway, river or nordic track, and two of one class split the gap: a railway (the darkest, thinnest line)
//   and a river keep their own drawn width beside the gap, which the other kind takes. A gap inside the railways' own
//   closed footprint (their drawn union closed alone: between two tracks) is the railway's, whatever lies beside the
//   tracks, except a pixel another line is drawn at the centre of (a level crossing). A railway or river keeps every
//   pixel its centre line crosses, so its centre line is drawn throughout. A filled gap pixel whose code would leave an
//   undrawn speck against a line's pixel that the line's lower threshold draws takes that line. A street takes no pixel
//   of a road's closed footprint (the roads' drawn union closed alone: the median of a road mapped as two carriageways)
//   nor a pixel between two road pixels (in a row, column or diagonal) that a road reaches: the road takes it, drawn.
//   A railway's edge where the closing joins other paint to it is a kind boundary between pixels, so at level 2 a
//   single track there may be drawn up to a pixel's diagonal wider than its own width (6 m clear of other paint).
//   Streets (road_street) are painted at level 2 only (paintedAt, PAINT_MAX_PIXEL_M): the rule draws a
//   street at least 1.2 pixels wide, 12 m at level 1 and 24 m at level 0, and closes blocks under 1.5 pixels, so a
//   dense town centre would become a grey area with holes at level 1 and one grey area at level 0. Level-1 and level-0
//   masks hold no street code and their distances ignore streets; the app's blend of level 2 into level 1 narrows the
//   streets until they are gone. Each code is set on pixels up to max(0.75*s, s*√2/2 − paintThresholdM(kind, s))
//   outside the edge of a shape of its kind, and in a filled gap up to 1.5*s beyond its drawn edge (the shapes beside
//   it), so every fragment the rule draws finds a code at its nearest pixel. The rule: snow is drawn where the
//   bilinear sdfSnow exceeds paintThresholdM(paint[snowId].kind, s), coloured by paint[snowId];
//   infrastructure is drawn where the bilinear sdfInfra exceeds paintThresholdM(INFRA_KINDS[infraKind], s), coloured
//   by that kind; snow lies over infrastructure. The code is read at the fragment's nearest pixel. At level 0 roads and
//   railways sharing a 20 m pixel are not told apart (one kind per pixel). Where pistes of different difficulty meet,
//   blend the colours of the 4 nearest snow ids.
// landcover.zl: zlib of W*H*2 bytes on the logic grid: [forest 0..255, builtUp 0..255] per cell.
// mapTextures.zl: zlib of the whole-map textures the terrain draws with (terrainMaterial.ts buildMapTextures), baked from
//   the logic grid and landcover.zl (npm run bake:map-textures): a 24-byte header ('GMTX') and five planes of W*H bytes.
//   Layout, and when the app takes them: src/terrain/mapTextures.ts.
export type Difficulty = 'novice' | 'easy' | 'intermediate' | 'advanced' | 'expert' | 'freeride' | 'unknown';
export type LiftType = 'cable_car' | 'gondola' | 'mixed_lift' | 'chair_lift' | 'drag_lift' | 't-bar' | 'j-bar' | 'platter'
  | 'rope_tow' | 'magic_carpet' | 'funicular';
export type PaintKind = 'none' | 'piste' | 'nordic' | 'road_major' | 'road_minor' | 'railway' | 'lake' | 'river' | 'parking'
  | 'road_street';
/** Infrastructure kind by mask code (maskInfraKind); code 0 is none. New kinds are appended: a code never changes. */
export const INFRA_KINDS: readonly PaintKind[] = ['none', 'road_major', 'road_minor', 'railway', 'river', 'lake', 'parking', 'road_street'];
/** The snow paint id of a mask pixel from its bytes b0, b1: 0 = none, else an index into MapFeatures.paint (at most 4095). */
export const maskSnowId = (b0: number, b1: number): number => b0 | ((b1 & 0x0f) << 8);
/** The infrastructure kind code of a mask pixel from its byte b1: an index into INFRA_KINDS. */
export const maskInfraKind = (b1: number): number => b1 >> 4;
/** The narrowest painted width per paint kind, in metres: ribbons' widths (pistes: the smallest widthM the bake accepts;
 *  streets: the narrowest of their own widths, an access road's lane, the others 4 to 9 m by width tag or highway);
 *  kinds that are only ever outlines are Infinity. Per kind, so a wide piste's edge sits 9.5 / 3.5 / 0.5 m further out
 *  at levels 0 / 1 / 2. */
export const PAINT_MIN_WIDTH_M: Record<PaintKind, number> = { none: Infinity, piste: 5, nordic: 4, road_major: 9, road_minor: 6.5,
  railway: 4, river: 14, lake: Infinity, parking: Infinity, road_street: 3.5 };
/**
 * The coarsest mask pixel, in metres, at which a kind is painted; kinds not listed are painted at every level. Streets
 * (road_street) are painted at level 2 (5 m pixels) only, not at levels 1 and 0 (formats comment on the masks).
 */
export const PAINT_MAX_PIXEL_M: Partial<Record<PaintKind, number>> = { road_street: 5 };
/** Whether a kind is painted in the masks of pixel size pixelM (levelSpacing). */
export const paintedAt = (kind: PaintKind, pixelM: number): boolean => pixelM <= (PAINT_MAX_PIXEL_M[kind] ?? Infinity);
/**
 * The drawing rule: the app paints a kind where the bilinear sdf (metres) exceeds this. Distances are exact at pixel
 * centres, so between them the bilinear value on a line's centreline can read up to half a pixel low, and a line under
 * 1.2 pixels wide would break into dashes at threshold 0; it is 0 for anything wider, so wide paint keeps its true edge.
 * Most negative: 4 m lines at level 0 (20 m pixels), −10 m, well inside the stored range (down to −SDF_UNIT * SDF_ZERO = −32 m).
 */
export function paintThresholdM(kind: PaintKind, pixelM: number): number {
  return Math.min(0, PAINT_MIN_WIDTH_M[kind] / 2 - 0.6 * pixelM);   // = −max(0, 0.6 * pixelM − minWidth / 2), never −0
}
/** Mid-span cable sag as a share of the span. The bake checks clearance with it; the app draws with it. */
export const CABLE_SAG: Record<LiftType, number> = { cable_car: 0.03, gondola: 0.02, mixed_lift: 0.02, chair_lift: 0.02,
  drag_lift: 0.01, 't-bar': 0.01, 'j-bar': 0.01, platter: 0.01, rope_tow: 0, magic_carpet: 0, funicular: 0 };
export type Line3 = number[];            // flat [x, y, z, x, y, z, ...], 0.1 m precision
export interface MapFeatures {           // public/data/features.json
  format: 'garmisch-features-1';
  osmTimestamp: string;                  // timestamp_osm_base of the frozen extract
  pistes: Piste[]; segments: PisteSegment[]; nordic: NordicTrack[]; lifts: Lift[]; stations: Station[];
  pois: Poi[]; peaks: Peak[]; places: Place[]; carParks: CarPark[]; waters: WaterLabel[];
  paint: PaintEntry[];                   // index = mask snowId; paint[0] = { kind: 'none', ref: null }, then snow entries only
}
export interface Piste { id: string; name: string; ref: string | null; difficulty: Difficulty; segments: number[];
  lengthM: number; dropM: number; topY: number; bottomY: number; label: [number, number, number];
  groomed: boolean; snowmaking: boolean }
export interface PisteSegment { pisteId: string; osmId: string; difficulty: Difficulty; area: boolean; widthM: number;
  line: Line3;                           // downhill order; areas: highest outline point, centroid, lowest outline point
  outline: number[] | null;              // areas only: closed ring [x, z, ...], counter-clockwise seen from above
  paintId: number; grooming: string | null; snowmaking: boolean }
export interface NordicTrack { id: string; name: string | null; style: 'classic' | 'skating' | 'both' | 'unknown';
  lengthM: number; line: Line3; paintId: number }
export interface Lift { id: string; name: string; ref: string | null; type: LiftType; occupancy: number | null;
  capacityPerHour: number | null; durationMin: number | null;
  path: Line3;                           // ground under the OSM line, bottom to top
  supports: Support[];                   // bottom station, pylons, top station, in order
  lengthM: number; riseM: number; stationIds: [string, string] }   // [bottom, top]
export interface Support { x: number; z: number; groundY: number; topY: number; kind: 'station' | 'pylon';
  osmId: string | null }                 // null: stand-in pylon placed by the bake
export interface Station { id: string; name: string; x: number; y: number; z: number; liftIds: string[] }
export interface Poi { id: string; name: string; x: number; y: number; z: number; ele: number | null;
  kind: 'alpine_hut' | 'wilderness_hut' | 'restaurant' | 'cafe' | 'bar' | 'biergarten' | 'fast_food' }
export interface Peak { id: string; name: string; x: number; y: number; z: number; ele: number | null; rank: number }  // rank 1 = highest
export interface Place { id: string; name: string; kind: 'town' | 'village' | 'hamlet'; x: number; y: number; z: number }
export interface CarPark { id: string; name: string | null; x: number; y: number; z: number; capacity: number | null; nearLiftIds: string[] }
export interface WaterLabel { id: string; name: string; kind: 'lake' | 'river'; x: number; y: number; z: number; level: number | null }
export interface PaintEntry { kind: PaintKind; ref: string | null }   // kind piste: "seg:{index}"; kind nordic: a NordicTrack id
export interface BuildingIndex {         // public/data/buildings/index.json
  format: 'garmisch-buildings-1'; count: number;
  chunks: { key: string; tx: number; tz: number; buildings: number; nearTriangles: number; farTriangles: number; minY: number; maxY: number }[];
  matches: Record<string, { chunk: string; index: number }>;   // Station.id or Poi.id -> its building
}
// buildings/{tx}_{tz}.bin: header 36 bytes: 'GBLD', u16 version = 1, u16 buildingCount, f32 x0, f32 z0, f32 y0,
//   u32 nearVertices, u32 nearIndices, u32 farVertices, u32 farIndices; then near vertices, near indices (u32), far vertices,
//   far indices (u32), then buildingCount x 8 bytes: u16 flags (bit 0 highlighted, bit 1 flat roof, bit 2 bridge = BUILDING_FLAG_BRIDGE;
//   other bits 0 and ignored by readers), u16 0, u32 CRC-32 of gml:id.
//   Vertex, 12 bytes: u16 qx, qy, qz (x = x0 − 384 + qx/32, y = y0 + qy/32, z = z0 − 384 + qz/32), i8 nx, ny, nz (unit normal
//   x 127), u8 part (0 wall, 1 roof), u16 building. x0, z0: chunk north-west corner; y0: lowest vertex y in the chunk.
//   Triangles are counter-clockwise seen from outside; vertices are not shared between faces of different normal.
/** Building flags bit 2: a bridge (LoD2 function code 53001_1800). Its deck and sides are drawn in a neutral concrete
 *  grey rather than the roof and wall colours; it stands as modelled, open underneath. */
export const BUILDING_FLAG_BRIDGE = 1 << 2;
export interface TreeIndex { format: 'garmisch-trees-1'; total: number; chunks: [number, number, number][] }   // [tx, tz, count]
// trees/{tx}_{tz}.bin: header 24 bytes: 'GTRE', u16 version = 1, u16 0, u32 count, f32 x0, f32 z0, f32 y0; then count x 8 bytes:
//   u16 qx, qz (x = x0 + qx/50, z = z0 + qz/50), u16 qy (trunk base y = y0 + qy/20), u8 h (height = 10 + h/10 m),
//   u8 yaw (yaw/256 of a turn). x0, z0: the chunk's north-west corner (every tree lies in [x0, x0 + CHUNK_SIZE) and
//   [z0, z0 + CHUNK_SIZE)); y0: at or below the chunk's lowest trunk base. The stored trunk base is the finest baked
//   terrain (level 3 bilinear inside a detail area, level 2 elsewhere) minus 0.5 m: where the app draws a coarser
//   surface it must seat each tree on the surface it draws, or trees float or sink. Crowns the app draws must not exceed
//   3 m in radius: trunks keep 4 m from level-2 snow paint on that assumption. Order: any prefix of a chunk (its first N
//   trees, for any N) is an even thinning of the whole chunk: it keeps about the same share of every part of it, closed
//   and thin forest alike, evenly spread within each.
export interface Attribution { format: 'garmisch-attribution-1';
  lines: { id: 'bvv' | 'osm' | 'copernicus' | 'dwd'; text: string; url: string }[] }
