/**
 * The lifts as drawn: every lift's cables, pylons and moving carriers, the stations that have no building of their
 * own, and a chalet for each hut or restaurant without one. Five draw calls at most: the cables (one strip mesh, no
 * shadow), the static models (one BatchedMesh: pylons, stations, belts, chalets) and the carriers (one BatchedMesh),
 * each of the two with its shadow-caster pass (the carriers' only at medium and high quality).
 *
 * - Cables (liftMaterial.ts cableMaterial): both cables of each lift, round the bull wheels of circulating lifts, as
 *   screen-aligned antialiased ribbons at least MIN_CABLE_PX wide; each lift's fade out between CABLE_FADE's distances.
 * - Stations with a building of their own (BuildingIndex.matches, loaded here, and the matched buildings' shapes from
 *   their chunks), by one rule (stations.ts): where the station's terminal fits in its building (its drawn point moved
 *   into it where its last span turns little for it), its ropes run on along their own line into the building and end
 *   there, and its carriers are hidden while they overlap it; where the building stands beside the station, the
 *   station's bare terminal is drawn where it clears the building. No station model is drawn into its building.
 * - Static models: one instance each, its own geometry where its size is its own (models.ts). Stations and chalets are
 *   drawn only where the station or the hut has no building match, and chalets only where no building of the map
 *   stands within their radius and CROWD_M (the match missed it); a station so crowded is drawn bare. A funicular's
 *   track lies on the true ground, in pieces, and its cars stand on it. Each stands on
 *   the ground as drawn: the terrain drawn farther away is coarser, lower or higher than the true ground (groundY), so
 *   every frame each visible model's foot (its vertices flagged to sink) goes down to the lowest point of the drawn
 *   terrain under it (TerrainRenderer.heightAt) whenever that is below its true ground: nothing floats; where the drawn
 *   ground is higher, the foot is buried, which hides nothing but a little of its base.
 * - Carriers (carriers.ts): placed at the lifts' clock (liftClock: they move from 08:00 to 17:00 local time, and stand
 *   where 17:00 left them otherwise), from a pool of instances handed out each frame to the carriers worth drawing.
 *
 * Fades: everything fades out (its opacity, per instance) as it gets too small on screen to be worth drawing, and is
 * not drawn at all past that: carriers from FADE.carrier's pixels across down to its lower bound (in the overview none is
 * drawn), pylons and belts by their width, stations and chalets by their size. Distance alone decides, so the picture
 * changes smoothly with the camera, and a resting camera shows a resting picture.
 *
 * Render on demand: update() reports `pending` until the building matches and the buildings' shapes round the
 * stations and huts are in (the cables, stations, chalets and carriers wait for them), and `animating` while the lifts are moving (the clock runs, the lifts run at this hour) and at least one
 * carrier is drawn in the view: then the app keeps drawing frames (at most 30 a second for this alone).
 *
 * Per lift, station and hut the view keeps which instances are theirs (lifts, huts, carrierOwner), by id.
 */
import {
  BatchedMesh, BufferAttribute, BufferGeometry, Frustum, Group, Matrix4, Mesh, Sphere, Vector2, Vector3, Vector4,
  type Camera, type OrthographicCamera, type PerspectiveCamera,
} from 'three';
import { CHUNK_SIZE, type BuildingIndex, type Lift, type LiftType, type MapFeatures, type MapMeta, type Poi } from '../data/formats';
import { fetchBuildingChunk, loadBuildingIndex, type BuildingChunk } from '../data/load';
import type { Quality } from '../quality';
import { RAIL_M, supportAxis } from './cable';
import { forEachCarrier, funicularPath, HANGER, liftClock, liftsRunning, type CarrierKind } from './carriers';
import { BODY_COLOURS, createCableMaterial, createLiftCasterMaterial, createLiftMaterial, createLiftUniforms, type LiftUniforms } from './liftMaterial';
import {
  beltModel, CARRIER_VARIANTS, carrierModel, carrierVariant, chaletFootprint, chaletModel, modelBounds, pylonModel, pylonStyle,
  stationModel, trackModel, variantKind, type HutKind, type ModelData,
} from './models';
import {
  boxesOf, cableRuns, CROWD_M, crowded, hiddenBy, housesOf, neighboursOf, stationDrawn, type HouseShape, type StationFit,
} from './stations';
import { drawnLift, type CarrierShape } from './profile';

/**
 * On-screen sizes, device pixels, over which things fade out: fully drawn above the upper bound, not drawn below the
 * lower. Carriers by their size (a cabin under about 3 pixels is not drawn); pylons and belts by their width (thin
 * lines under a pixel would shimmer); stations and chalets by their size.
 */
export const FADE = { carrier: [3, 5], thin: [0.5, 1.2], building: [1.5, 3] } as const;
/** Cables' diameter, m, and the distances, m, over which each lift's cable line fades out, by lift type. */
const CABLE: Record<LiftType, { d: number; fade: [number, number] }> = {
  cable_car: { d: 0.065, fade: [6000, 12000] }, funicular: { d: 0.05, fade: [3500, 7000] },
  gondola: { d: 0.052, fade: [3500, 7000] }, mixed_lift: { d: 0.052, fade: [3500, 7000] },
  chair_lift: { d: 0.045, fade: [2500, 5000] },
  drag_lift: { d: 0.025, fade: [1500, 3000] }, 't-bar': { d: 0.025, fade: [1500, 3000] }, 'j-bar': { d: 0.025, fade: [1500, 3000] },
  platter: { d: 0.025, fade: [1500, 3000] }, rope_tow: { d: 0.025, fade: [1500, 3000] }, magic_carpet: { d: 0, fade: [0, 1] },
};
/** A funicular's track: half its width, m, and the most points (2 m apart) in one piece of it. */
const TRACK_HALF_WIDTH = 0.8;
const TRACK_PIECE = 50;
/** Building chunks within this of a building's chunk may hold part of it, m (crowded: how far round to look). */
const CHUNK_REACH_M = 100;
/** Buildings this near a matched station's point (other than its own) are kept out of its terminal beside it, m. */
const NEIGHBOUR_M = 60;
/** Carrier instances the pool starts with (it doubles as needed). */
const POOL_START = 256;
/** A carrier this far outside the view's frustum may still cast its shadow into it: it is drawn (both passes). */
const CARRIER_SHADOW_REACH_M = 40;
/** A sink depth that changed less than this is not written again, m. */
const SINK_EPS_M = 0.02;
/** An opacity that changed less than this is not written again. */
const ALPHA_EPS = 0.01;

/** Where a model stands, and what it is. */
interface StaticItem {
  /** `pylon` / `station` / `belt` / `track`: the lift's id; `chalet`: the poi's id. */
  owner: string;
  role: 'pylon' | 'station' | 'belt' | 'track' | 'chalet';
  /** The station's id (role station). */
  stationId: string | null;
  x: number; z: number; groundY: number; yaw: number;
  /** World points (x, z) under its foot, where the drawn ground is read. */
  foot: number[];
  /** What its fade measures, m (FADE.thin: its width; FADE.building: its size), and which fade. */
  size: number; fade: 'thin' | 'building';
  sphere: Sphere;
  triangles: number;
  seed: number;
  instance: number;
  /** As last written: opacity, sink depth, drawn. */
  alpha: number; sink: number; shown: boolean;
}

export interface LiftRecord {
  lift: Lift;
  /** Static instances of its pylons, in support order. */
  pylons: number[];
  /** Static instances of its bottom and top stations; null where the station has a building (or none is drawn). */
  stations: [number | null, number | null];
  /** The magic carpet's belt instance. */
  belt: number | null;
  /** A funicular's track's instances. */
  track: number[];
}

export interface HutRecord { poi: Poi; /** Its chalet's static instance; null where the hut has a building. */ instance: number | null }

export interface LiftFrame {
  /** Triangles submitted this frame, both passes (cables, models, carriers). */
  triangles: number;
  /** The building matches are on their way: stations and chalets are not placed yet. */
  pending: boolean;
  /** The carriers move and at least one is drawn in the view: the next frame differs. */
  animating: boolean;
}

export interface LiftInput {
  /** The time of day, ms since the epoch. */
  timeMs: number;
  /** Whether the app's clock runs (time follows the clock, live frames): only then do the carriers move between frames. */
  clockRuns: boolean;
  /** Device pixels per radian of the view (vertically), and the drawing buffer's size in device pixels. */
  pxPerRad: number; width: number; height: number;
  /** How far night has come for lit windows (buildingView.ts windowLight). */
  windows: number;
  /** Height of the terrain as drawn at (x, z) (NaN where not known). */
  heightAt: (x: number, z: number) => number;
}

export interface LiftStats {
  /** Static models placed, drawn this frame; carriers drawn (in the view and just outside it, for their shadows). */
  models: number; modelsDrawn: number; carriers: number; carriersInView: number;
  /** Triangles: all, the cables', the shadow pass's. */
  triangles: number; cableTriangles: number; shadowTriangles: number;
  /** Ids of the huts that have a chalet and of the stations that have a station model. */
  chalets: string[]; stations: string[];
  /** Ids of the huts without a chalet and of the stations drawn bare because a building of the map stands close. */
  crowded: string[];
  /**
   * Per station with a building of its own: whether it is in it (or beside it), and where in it the drawn cable comes
   * in, over the building's top (m; negative: under it).
   */
  fits: { station: string; inside: boolean; beside: boolean; overTop: number }[];
  pending: boolean; animating: boolean;
  /** The lifts' clock at the frame's time, s. */
  clock: number;
}

export interface LiftViewOptions {
  /** Loads the building index for its matches; default from data/. */
  loadIndex?: () => Promise<BuildingIndex>;
  /** Loads a building chunk (for the matched buildings' shapes and the buildings round huts); default from data/. */
  loadChunk?: (key: string) => Promise<BuildingChunk>;
  /** The map's size, for where its building chunks lie (without it, chalets are not checked for crowding). */
  meta?: MapMeta;
  /** Height of the true ground (the logic grid) at (x, z), for belts and the chalets' orientation. */
  groundAt: (x: number, z: number) => number;
}

/** A 12-bit seed from an id. */
export function seedOf(id: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < id.length; i++) h = Math.imul(h ^ id.charCodeAt(i), 0x01000193);
  return (h >>> 0) % 4096;
}

const smooth = (a: number, b: number, x: number) => {
  const t = Math.min(1, Math.max(0, (x - a) / (b - a)));
  return t * t * (3 - 2 * t);
};

function geometryOf(m: ModelData): BufferGeometry {
  const g = new BufferGeometry();
  g.setAttribute('position', new BufferAttribute(m.position, 3));
  g.setAttribute('normal', new BufferAttribute(m.normal, 3));
  g.setAttribute('aInfo', new BufferAttribute(m.info, 4));
  g.setAttribute('aUv', new BufferAttribute(m.uv, 4));
  g.computeBoundingSphere();
  return g;
}

const _view = new Frustum();
const _shadow = new Frustum();
const _m = new Matrix4();
const _eye = new Vector3();
const _c = new Vector4();
const _s = new Sphere();

function frustumOf(camera: Camera, out: Frustum): Frustum {
  return out.setFromProjectionMatrix(_m.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse));
}

export class LiftView {
  readonly object = new Group();
  /** Per lift: its instances (see LiftRecord). */
  readonly lifts = new Map<string, LiftRecord>();
  /** Per hut or restaurant: its chalet instance, if any. */
  readonly huts = new Map<string, HutRecord>();
  private readonly features: MapFeatures | null;
  private readonly groundAt: (x: number, z: number) => number;
  private readonly uniforms: LiftUniforms = createLiftUniforms();
  private readonly staticMaterial = createLiftMaterial('static', this.uniforms);
  private readonly carrierMaterial = createLiftMaterial('carriers', this.uniforms);
  private readonly casterMaterial = createLiftCasterMaterial();
  private readonly cableMaterial = createCableMaterial();
  private cables: Mesh | null = null;
  private cableTriangles = 0;
  private statics: BatchedMesh | null = null;
  private items: StaticItem[] = [];
  private readonly carriers: BatchedMesh;
  /** Carrier variant name → its geometry id and triangles, its model's size across (m) and its bounds (modelBounds). */
  private readonly variants = new Map<string, { id: number; triangles: number; size: number; box: Float32Array }>();
  /** Per pool instance: which lift's carrier it shows this frame (index into the lift's carriers), or null. */
  private owners: ({ liftId: string; index: number } | null)[] = [];
  /** Per pool instance: its geometry id (to skip unchanged ones) and whether it is shown. */
  private poolGeometry: number[] = [];
  private poolShown: boolean[] = [];
  /**
   * Per lift with carriers: the lift as drawn (profile.ts drawnLift), its stations' fits, its bounds (centre and
   * radius, m), its carriers' variants and body colour.
   */
  private readonly reach: { lift: Lift; fits: StationFit[]; cx: number; cy: number; cz: number; r: number; body: number; seed: number;
    variant: Partial<Record<CarrierKind, string>> }[] = [];
  private indexState: 'loading' | 'ready' | 'failed' = 'loading';
  /** What the stats list, made once the statics are built. */
  private lists: Pick<LiftStats, 'chalets' | 'stations' | 'crowded' | 'fits'> = { chalets: [], stations: [], crowded: [], fits: [] };
  private readonly frame: LiftFrame = { triangles: 0, pending: true, animating: false };
  private readonly last: LiftStats = { models: 0, modelsDrawn: 0, carriers: 0, carriersInView: 0, triangles: 0, cableTriangles: 0,
    shadowTriangles: 0, chalets: [], stations: [], crowded: [], fits: [], pending: true, animating: false, clock: 0 };

  constructor(features: MapFeatures | null, quality: Quality, opts: LiftViewOptions) {
    this.features = features;
    this.groundAt = opts.groundAt;
    this.object.name = 'lifts';
    this.object.matrixAutoUpdate = false;

    // Carriers: every variant's geometry, a pool of instances.
    const models = CARRIER_VARIANTS.map((v) => ({ v, m: carrierModel(v, HANGER[variantKind(v)]) }));
    const vertices = models.reduce((n, { m }) => n + m.position.length / 3, 0);
    this.carriers = new BatchedMesh(POOL_START, vertices, 0, this.carrierMaterial);
    this.carriers.name = 'lift-carriers';
    this.carriers.matrixAutoUpdate = false;
    this.carriers.frustumCulled = false;
    this.carriers.receiveShadow = true;
    this.carriers.castShadow = quality !== 'low';
    this.carriers.customDepthMaterial = this.casterMaterial;
    for (const { v, m } of models) {
      const g = geometryOf(m);
      this.variants.set(v, { id: this.carriers.addGeometry(g), triangles: m.triangles, size: 2 * m.width, box: modelBounds(m) });
      g.dispose();
    }
    this.object.add(this.carriers);

    if (!features) {
      this.indexState = 'failed';
      return;
    }
    for (const lift of features.lifts) {
      this.lifts.set(lift.id, { lift, pylons: [], stations: [null, null], belt: null, track: [] });
      const kinds = new Set<CarrierKind>();
      forEachCarrier(lift, 0, (_i, _x, _y, _z, _yaw, k) => kinds.add(k));
      if (kinds.size === 0) continue;
      let x0 = Infinity, x1 = -Infinity, y0 = Infinity, y1 = -Infinity, z0 = Infinity, z1 = -Infinity;
      for (const s of lift.supports) {
        x0 = Math.min(x0, s.x); x1 = Math.max(x1, s.x); z0 = Math.min(z0, s.z); z1 = Math.max(z1, s.z);
        y0 = Math.min(y0, s.groundY); y1 = Math.max(y1, s.topY);
      }
      const variant: Partial<Record<CarrierKind, string>> = {};
      for (const k of kinds) variant[k] = carrierVariant(k, lift.occupancy, lift.type);
      const seed = seedOf(lift.id);
      this.reach.push({ lift, fits: [], cx: (x0 + x1) / 2, cy: (y0 + y1) / 2, cz: (z0 + z1) / 2,
        r: Math.hypot(x1 - x0, y1 - y0, z1 - z0) / 2 + 10, body: seed % BODY_COLOURS.length, seed, variant });
    }
    for (const poi of features.pois) this.huts.set(poi.id, { poi, instance: null });
    (opts.loadIndex ?? (() => loadBuildingIndex()))().then(async (index) => {
      const { houses, neighbours, boxes } = await this.survey(index, opts);
      this.build(new Set(Object.keys(index.matches)), houses, neighbours, boxes);
      this.indexState = 'ready';
    }, (e: unknown) => {
      console.warn(`Lift stations and huts are drawn without their buildings' matches: ${(e as Error).message}`);
      this.build(new Set(), new Map(), new Map(), null);
      this.indexState = 'failed';
    });
  }

  setQuality(q: Quality): void {
    this.carriers.castShadow = q !== 'low';
  }

  stats(): LiftStats {
    return this.last;
  }

  /** Which lift's carrier a carrier instance showed in the last frame, or null. */
  carrierOwner(instance: number): { liftId: string; index: number } | null {
    return this.owners[instance] ?? null;
  }

  // ------------------------------------------------------------------ building

  /**
   * The buildings the lifts need from the chunks: the matched stations' shapes (by station id), and the footprints of
   * every building near a station or hut without a match (null without the map's size). A chunk that fails to load
   * leaves its buildings out.
   */
  private async survey(index: BuildingIndex, opts: LiftViewOptions): Promise<{ houses: Map<string, HouseShape>;
    neighbours: Map<string, HouseShape[]>; boxes: Float32Array[] | null }> {
    const features = this.features!;
    const want = new Map<string, Map<number, string[]>>();
    for (const lift of features.lifts) {
      for (const id of lift.stationIds) {
        const m = index.matches[id];
        if (!m) continue;
        let byBuilding = want.get(m.chunk);
        if (!byBuilding) want.set(m.chunk, (byBuilding = new Map()));
        byBuilding.set(m.index, [...(byBuilding.get(m.index) ?? []), id]);
      }
    }
    const keys = new Set(want.keys());
    const near = new Set<string>();
    if (opts.meta) {
      const have = new Set(index.chunks.map((c) => c.key));
      const cx = -(opts.meta.W * opts.meta.mPerPx) / 2;
      const cz = -(opts.meta.H * opts.meta.mPerPx) / 2;
      const around = (x: number, z: number) => {
        const r = CROWD_M.chalet + 20 + CHUNK_REACH_M;
        for (let tx = Math.floor((x - r - cx) / CHUNK_SIZE); tx <= Math.floor((x + r - cx) / CHUNK_SIZE); tx++) {
          for (let tz = Math.floor((z - r - cz) / CHUNK_SIZE); tz <= Math.floor((z + r - cz) / CHUNK_SIZE); tz++) {
            const key = `${tx}_${tz}`;
            if (have.has(key)) near.add(key);
          }
        }
      };
      for (const lift of features.lifts) {
        lift.stationIds.forEach((id, end) => {
          const s = lift.supports[end === 0 ? 0 : lift.supports.length - 1];
          if (!index.matches[id]) around(s.x, s.z);
        });
      }
      for (const poi of features.pois) if (!index.matches[poi.id]) around(poi.x, poi.z);
    }
    for (const k of near) keys.add(k);
    const load = opts.loadChunk ?? ((key: string) => fetchBuildingChunk(key));
    const chunks = await Promise.all([...keys].map((key) => load(key).catch((e: unknown) => {
      console.warn(`Lifts: building chunk ${key} not loaded: ${(e as Error).message}`);
      return null;
    })));
    const houses = new Map<string, HouseShape>();
    const neighbours = new Map<string, HouseShape[]>();
    const points = new Map<string, { x: number; z: number }>();
    for (const lift of features.lifts) lift.stationIds.forEach((id, end) => points.set(id, lift.supports[end === 0 ? 0 : lift.supports.length - 1]));
    const boxes: Float32Array[] = [];
    [...keys].forEach((key, k) => {
      const chunk = chunks[k];
      if (!chunk) return;
      const byBuilding = want.get(key);
      if (byBuilding) {
        for (const [b, shape] of housesOf(chunk.near, byBuilding.keys())) {
          for (const id of byBuilding.get(b)!) {
            houses.set(id, shape);
            const p = points.get(id)!;
            neighbours.set(id, neighboursOf(chunk.near, b, p.x, p.z, NEIGHBOUR_M));
          }
        }
      }
      if (near.has(key)) boxes.push(boxesOf(chunk.near));
    });
    return { houses, neighbours, boxes: opts.meta ? boxes : null };
  }

  /**
   * Everything placed once the matches are in: each lift fitted to its stations' buildings (houses, by station id), its
   * cables, and the static models (matched: the ids with a building; boxes: the buildings round the unmatched ones).
   */
  private build(matched: Set<string>, houses: Map<string, HouseShape>, neighbours: Map<string, HouseShape[]>,
    boxes: Float32Array[] | null): void {
    const fitsOf = new Map<string, StationFit[]>();
    const drawn: Lift[] = [];
    const fitList: LiftStats['fits'] = [];
    for (const lift of this.features!.lifts) {
      // Its carriers' shapes; its stations fitted to their buildings and its default heights corrected (profile.ts).
      const shapes: CarrierShape[] = [];
      for (const r of this.reach) {
        if (r.lift !== lift) continue;
        for (const [k, v] of Object.entries(r.variant)) shapes.push({ kind: k as CarrierKind, hanger: HANGER[k as CarrierKind], box: this.variants.get(v!)!.box });
      }
      const own = lift.stationIds.map((id) => (matched.has(id) ? houses.get(id) ?? null : null));
      const near = lift.stationIds.map((id) => neighbours.get(id) ?? []);
      const { lift: shown, fits } = drawnLift(lift, own, this.groundAt, shapes, near);
      // (A matched station whose building's shape is not known, its chunk not loaded, is drawn as one without.)
      fits.forEach((f, end) => {
        if (matched.has(lift.stationIds[end])) {
          fitList.push({ station: lift.stationIds[end], inside: f.inside, beside: f.beside, overTop: f.entryY - f.houseTopY });
        }
      });
      fitsOf.set(lift.id, fits);
      drawn.push(shown);
    }
    for (const r of this.reach) {
      const i = this.features!.lifts.indexOf(r.lift);
      r.fits = fitsOf.get(r.lift.id)!;
      r.lift = drawn[i];
      // Its bounds, round its stations as drawn.
      let x0 = Infinity, x1 = -Infinity, y0 = Infinity, y1 = -Infinity, z0 = Infinity, z1 = -Infinity;
      for (const s of r.lift.supports) {
        x0 = Math.min(x0, s.x); x1 = Math.max(x1, s.x); z0 = Math.min(z0, s.z); z1 = Math.max(z1, s.z);
        y0 = Math.min(y0, s.groundY); y1 = Math.max(y1, s.topY);
      }
      r.cx = (x0 + x1) / 2; r.cy = (y0 + y1) / 2; r.cz = (z0 + z1) / 2;
      r.r = Math.hypot(x1 - x0, y1 - y0, z1 - z0) / 2 + 10;
    }
    this.buildCables(drawn, fitsOf);
    this.buildStatics(drawn, matched, fitsOf, boxes);
    this.lists.fits = fitList;
  }

  /** The cables of every lift as drawn as one strip mesh. */
  private buildCables(lifts: Lift[], fitsOf: Map<string, StationFit[]>): void {
    const pos: number[] = [];
    const prev: number[] = [];
    const next: number[] = [];
    const side: number[] = [];
    const cable: number[] = [];
    const index: number[] = [];
    const line = (pts: number[], closed: boolean, type: LiftType) => {
      const n = pts.length / 3;
      if (n < 2) return;
      const base = pos.length / 3;
      const c = CABLE[type];
      for (let i = 0; i < n; i++) {
        const p = i > 0 ? i - 1 : closed ? n - 2 : 0;
        const q = i < n - 1 ? i + 1 : closed ? 1 : n - 1;
        for (const s of [-1, 1]) {
          pos.push(pts[3 * i], pts[3 * i + 1], pts[3 * i + 2]);
          prev.push(pts[3 * p], pts[3 * p + 1], pts[3 * p + 2]);
          next.push(pts[3 * q], pts[3 * q + 1], pts[3 * q + 2]);
          side.push(s);
          cable.push(c.d, c.fade[0], c.fade[1]);
        }
      }
      for (let i = 0; i + 1 < n; i++) {
        const a = base + 2 * i;
        index.push(a, a + 1, a + 3, a, a + 3, a + 2);
      }
    };
    for (const lift of lifts) for (const run of cableRuns(lift, fitsOf.get(lift.id)!)) line(run.points, run.closed, lift.type);
    if (index.length === 0) return;
    const geometry = new BufferGeometry();
    geometry.setAttribute('position', new BufferAttribute(new Float32Array(pos), 3));
    geometry.setAttribute('aPrev', new BufferAttribute(new Float32Array(prev), 3));
    geometry.setAttribute('aNext', new BufferAttribute(new Float32Array(next), 3));
    geometry.setAttribute('aSide', new BufferAttribute(new Float32Array(side), 1));
    geometry.setAttribute('aCable', new BufferAttribute(new Float32Array(cable), 3));
    geometry.setIndex(pos.length / 3 > 65535 ? new BufferAttribute(new Uint32Array(index), 1) : new BufferAttribute(new Uint16Array(index), 1));
    const mesh = new Mesh(geometry, this.cableMaterial);
    mesh.name = 'lift-cables';
    mesh.frustumCulled = false;
    mesh.matrixAutoUpdate = false;
    mesh.castShadow = false;
    mesh.receiveShadow = false;
    // After the models and carriers: blended over them.
    mesh.renderOrder = 1;
    this.cables = mesh;
    this.cableTriangles = index.length / 3;
    this.object.add(mesh);
  }

  /**
   * Pylons, the stations and chalets without a building (matched: the ids that have one; a station beside its building
   * bare, where that clears it; one crowded by one bare; a chalet crowded by one not at all), belts and tracks: one
   * mesh. lifts: as drawn (fittedLift).
   */
  private buildStatics(lifts: Lift[], matched: Set<string>, fitsOf: Map<string, StationFit[]>, boxes: Float32Array[] | null): void {
    const features = this.features!;
    const crowdedAt = (x: number, z: number, r: number, margin: number) => boxes !== null && boxes.some((b) => crowded(x, z, r, b, margin));
    const crowdedIds: string[] = [];
    const shapes = new Map<string, ModelData>();
    const shape = (key: string, make: () => ModelData) => {
      let m = shapes.get(key);
      if (!m) shapes.set(key, (m = make()));
      return { key, m };
    };
    const items: (Omit<StaticItem, 'instance' | 'sphere' | 'triangles' | 'alpha' | 'sink' | 'shown'> & { key: string; m: ModelData })[] = [];
    const yawOf = (dx: number, dz: number) => Math.atan2(dx, dz);
    for (const lift of lifts) {
      const s = lift.supports;
      const last = s.length - 1;
      for (let i = 0; i <= last; i++) {
        const p = s[i];
        const h = Math.max(1, p.topY - p.groundY);
        const { dx, dz } = supportAxis(lift, i);
        if (p.kind === 'pylon' || (i > 0 && i < last)) {
          if (!pylonStyle(lift.type)) continue;
          const { key, m } = shape(`pylon:${lift.type}:${h.toFixed(1)}`, () => pylonModel(lift.type, h));
          items.push({ key, m, owner: lift.id, role: 'pylon', stationId: null, x: p.x, z: p.z, groundY: p.groundY,
            yaw: yawOf(dx, dz), foot: [p.x, p.z], size: 2 * m.width, fade: 'thin', seed: 0 });
          continue;
        }
        const stationId = lift.stationIds[i === 0 ? 0 : 1];
        const end = i === 0 ? 0 : 1;
        const fit = fitsOf.get(lift.id)![end];
        const own = matched.has(stationId) && fit.house !== null;
        const crowdedHere = !own && crowdedAt(p.x, p.z, stationModel(lift.type, h).width, CROWD_M.station);
        const drawn = stationDrawn(lift, end, fit, own, crowdedHere);
        if (!drawn) continue;
        const bare = drawn === 'bare';
        if (!own && bare) crowdedIds.push(stationId);
        // +z into the line: uphill at the bottom station, downhill at the top one.
        const into = i === 0 ? 1 : -1;
        const { key, m } = shape(`station:${lift.type}:${h.toFixed(1)}:${bare ? 'bare' : 'full'}`, () => stationModel(lift.type, h, bare));
        const r = m.width;
        const foot = [p.x, p.z];
        for (const [u, v] of [[-1, -1], [1, -1], [1, 1], [-1, 1]]) foot.push(p.x + u * r * 0.8 * dz + v * r * 0.8 * dx, p.z - u * r * 0.8 * dx + v * r * 0.8 * dz);
        items.push({ key, m, owner: lift.id, role: 'station', stationId, x: p.x, z: p.z, groundY: p.groundY,
          yaw: yawOf(into * dx, into * dz), foot, size: 2 * m.width, fade: 'building', seed: seedOf(stationId) });
      }
      if (lift.type === 'magic_carpet') {
        const a = s[0];
        const b = s[last];
        const len = Math.hypot(b.x - a.x, b.z - a.z);
        const n = Math.max(1, Math.ceil(len / 4));
        const heights: number[] = [];
        for (let k = 0; k <= n; k++) {
          const t = k / n;
          const g = this.groundAt(a.x + t * (b.x - a.x), a.z + t * (b.z - a.z));
          heights.push((Number.isFinite(g) ? g : a.groundY + t * (b.groundY - a.groundY)) - a.groundY);
        }
        const m = beltModel(heights, len / n);
        const key = `belt:${lift.id}`;
        shapes.set(key, m);
        items.push({ key, m, owner: lift.id, role: 'belt', stationId: null, x: a.x, z: a.z, groundY: a.groundY,
          yaw: yawOf(b.x - a.x, b.z - a.z), foot: [a.x, a.z, b.x, b.z], size: 2 * m.width, fade: 'thin', seed: 0 });
      }
      if (lift.type === 'funicular') {
        // The track on the true ground, in pieces: the line of the cars on side +1, and the other car's side of the
        // passing loop where it leaves that line.
        const one = funicularPath(lift, 1);
        const other = funicularPath(lift, -1);
        const apart = (k: number) => Math.hypot(one[k] - other[k], one[k + 2] - other[k + 2]) > 0.05;
        let first = -1;
        let last = -1;
        for (let k = 0; k < other.length; k += 3) {
          if (!apart(k)) continue;
          if (first < 0) first = k;
          last = k;
        }
        const pieces: number[][] = [one];
        if (first >= 0) pieces.push(other.slice(Math.max(first - 3, 0), Math.min(last + 6, other.length)));
        for (const path of pieces) {
          for (let k0 = 0; k0 + 3 < path.length; k0 += 3 * (TRACK_PIECE - 1)) {
            const k1 = Math.min(path.length, k0 + 3 * TRACK_PIECE);
            const ox = path[k0];
            const oz = path[k0 + 2];
            const g0 = this.groundAt(ox, oz);
            const oy = Number.isFinite(g0) ? g0 : path[k0 + 1] - RAIL_M;
            const pts: number[] = [];
            for (let k = k0; k < k1; k += 3) {
              const g = this.groundAt(path[k], path[k + 2]);
              pts.push(path[k] - ox, (Number.isFinite(g) ? g : path[k + 1] - RAIL_M) - oy, path[k + 2] - oz);
            }
            const m = trackModel(pts, TRACK_HALF_WIDTH, RAIL_M);
            const key = `track:${lift.id}:${items.length}`;
            shapes.set(key, m);
            items.push({ key, m, owner: lift.id, role: 'track', stationId: null, x: ox, z: oz, groundY: oy, yaw: 0,
              foot: [ox, oz, path[k1 - 3], path[k1 - 1]], size: 2 * m.width, fade: 'thin', seed: 0 });
          }
        }
      }
    }
    for (const poi of features.pois) {
      if (matched.has(poi.id)) continue;
      const kind = poi.kind as HutKind;
      const { hx: fx, hz: fz } = chaletFootprint(kind);
      if (crowdedAt(poi.x, poi.z, Math.hypot(fx, fz), CROWD_M.chalet)) {
        crowdedIds.push(poi.id);
        continue;
      }
      const { key, m } = shape(`chalet:${kind}`, () => chaletModel(kind));
      // Gable downhill: +z down the fall line of the true ground.
      const e = 8;
      const gx = this.groundAt(poi.x + e, poi.z) - this.groundAt(poi.x - e, poi.z);
      const gz = this.groundAt(poi.x, poi.z + e) - this.groundAt(poi.x, poi.z - e);
      const seed = seedOf(poi.id);
      const yaw = Number.isFinite(gx) && Number.isFinite(gz) && Math.hypot(gx, gz) > 0.05 ? yawOf(-gx, -gz) : (seed / 4096) * 2 * Math.PI;
      const { hx, hz } = chaletFootprint(kind);
      const c = Math.cos(yaw);
      const sn = Math.sin(yaw);
      const foot = [poi.x, poi.z];
      for (const [u, v] of [[-1, -1], [1, -1], [1, 1], [-1, 1]]) foot.push(poi.x + u * hx * c + v * hz * sn, poi.z - u * hx * sn + v * hz * c);
      items.push({ key, m, owner: poi.id, role: 'chalet', stationId: null, x: poi.x, z: poi.z, groundY: poi.y, yaw, foot,
        size: 2 * Math.max(hx, hz), fade: 'building', seed });
    }
    this.lists = {
      chalets: items.filter((i) => i.role === 'chalet').map((i) => i.owner),
      stations: items.filter((i) => i.role === 'station').map((i) => i.stationId!),
      crowded: crowdedIds, fits: this.lists.fits,
    };
    if (items.length === 0) return;

    let vertices = 0;
    for (const m of shapes.values()) vertices += m.position.length / 3;
    const mesh = new BatchedMesh(items.length, vertices, 0, this.staticMaterial);
    mesh.name = 'lift-models';
    mesh.matrixAutoUpdate = false;
    mesh.frustumCulled = false;
    mesh.receiveShadow = true;
    mesh.castShadow = true;
    mesh.customDepthMaterial = this.casterMaterial;
    const ids = new Map<string, number>();
    for (const [key, m] of shapes) {
      const g = geometryOf(m);
      // Room in its bounds for the foot sinking to the drawn ground.
      g.boundingSphere!.radius += 30;
      ids.set(key, mesh.addGeometry(g));
      g.dispose();
    }
    this.items = items.map((it) => {
      const instance = mesh.addInstance(ids.get(it.key)!);
      _m.makeRotationY(it.yaw).setPosition(it.x, it.groundY, it.z);
      mesh.setMatrixAt(instance, _m);
      mesh.setColorAt(instance, _c.set(0, 0, it.seed, it.seed % BODY_COLOURS.length));
      mesh.setVisibleAt(instance, false);
      const sphere = mesh.getBoundingSphereAt(ids.get(it.key)!, new Sphere())!.applyMatrix4(_m);
      const { key: _k, m, ...rest } = it;
      const item: StaticItem = { ...rest, instance, sphere, triangles: m.triangles, alpha: 0, sink: 0, shown: false };
      const rec = this.lifts.get(it.owner);
      if (rec && it.role === 'pylon') rec.pylons.push(instance);
      if (rec && it.role === 'belt') rec.belt = instance;
      if (rec && it.role === 'track') rec.track.push(instance);
      if (rec && it.role === 'station') rec.stations[it.stationId === rec.lift.stationIds[0] ? 0 : 1] = instance;
      const hut = this.huts.get(it.owner);
      if (hut && it.role === 'chalet') hut.instance = instance;
      return item;
    });
    this.statics = mesh;
    this.object.add(mesh);
  }

  // ------------------------------------------------------------------ frames

  /**
   * Places everything for this frame. camera: the view, matrices up to date; shadowCamera: the sun's, or null.
   */
  update(camera: PerspectiveCamera, shadowCamera: OrthographicCamera | null, input: LiftInput): LiftFrame {
    this.uniforms.uWindows.value = input.windows;
    (this.cableMaterial.uniforms.uResolution.value as Vector2).set(input.width, input.height);
    const eye = camera.getWorldPosition(_eye);
    const view = frustumOf(camera, _view);
    const shadow = shadowCamera ? frustumOf(shadowCamera, _shadow) : null;
    const shadowCarriers = shadow !== null && this.carriers.castShadow;
    let triangles = this.cables ? this.cableTriangles : 0;
    let shadowTriangles = 0;

    // Static models: fade, sink to the drawn ground.
    let modelsDrawn = 0;
    const mesh = this.statics;
    if (mesh) {
      for (const it of this.items) {
        const d = Math.max(1, eye.distanceTo(_s.center.set(it.x, it.groundY, it.z)));
        const px = (it.size / d) * input.pxPerRad;
        const [lo, hi] = FADE[it.fade];
        const alpha = smooth(lo, hi, px);
        const shown = alpha > 0;
        if (shown !== it.shown) {
          mesh.setVisibleAt(it.instance, shown);
          it.shown = shown;
        }
        if (!shown) continue;
        let low = Infinity;
        for (let k = 0; k < it.foot.length; k += 2) low = Math.min(low, input.heightAt(it.foot[k], it.foot[k + 1]));
        const sink = Number.isFinite(low) ? Math.max(0, it.groundY - low) : 0;
        if (Math.abs(sink - it.sink) > SINK_EPS_M || Math.abs(alpha - it.alpha) > ALPHA_EPS || (alpha === 1) !== (it.alpha === 1)) {
          it.sink = sink;
          it.alpha = alpha;
          mesh.setColorAt(it.instance, _c.set(alpha, sink, it.seed, it.seed % BODY_COLOURS.length));
        }
        modelsDrawn++;
        if (view.intersectsSphere(it.sphere)) triangles += it.triangles;
        if (shadow?.intersectsSphere(it.sphere)) {
          triangles += it.triangles;
          shadowTriangles += it.triangles;
        }
      }
    }

    // Carriers: at the lifts' clock, those big enough on screen, in or near the view.
    const clock = liftClock(input.timeMs);
    const moving = input.clockRuns && liftsRunning(input.timeMs);
    let used = 0;
    let inViewCount = 0;
    const pool = this.carriers;
    // Not before the lifts are fitted to their stations' buildings.
    for (const r of this.indexState === 'loading' ? [] : this.reach) {
      // The farthest any of its carriers is drawn: where its biggest is FADE.carrier[0] pixels across.
      let biggest = 0;
      for (const v of Object.values(r.variant)) biggest = Math.max(biggest, this.variants.get(v!)!.size);
      const farthest = (biggest / FADE.carrier[0]) * input.pxPerRad;
      const dc = Math.hypot(eye.x - r.cx, eye.y - r.cy, eye.z - r.cz);
      if (dc - r.r > farthest) continue;
      _s.center.set(r.cx, r.cy, r.cz);
      _s.radius = r.r + CARRIER_SHADOW_REACH_M;
      if (!view.intersectsSphere(_s)) continue;
      forEachCarrier(r.lift, clock, (index, x, y, z, yaw, kind) => {
        const variant = this.variants.get(r.variant[kind]!)!;
        // While it overlaps a station's building: not drawn.
        if (hiddenBy(r.fits, x, y, z, yaw, variant.box)) return;
        // A funicular's car on its track, on the true ground.
        if (kind === 'car') {
          const g = this.groundAt(x, z);
          if (Number.isFinite(g)) y = g + RAIL_M;
        }
        const d = Math.max(1, Math.hypot(eye.x - x, eye.y - y, eye.z - z));
        const alpha = smooth(FADE.carrier[0], FADE.carrier[1], (variant.size / d) * input.pxPerRad);
        if (alpha <= 0) return;
        _s.center.set(x, y, z);
        _s.radius = variant.size + HANGER[kind] + CARRIER_SHADOW_REACH_M;
        if (!view.intersectsSphere(_s)) return;
        _s.radius = variant.size + HANGER[kind];
        const inView = view.intersectsSphere(_s);
        if (inView) {
          inViewCount++;
          triangles += variant.triangles;
        }
        if (shadowCarriers && shadow!.intersectsSphere(_s)) {
          triangles += variant.triangles;
          shadowTriangles += variant.triangles;
        }
        const i = this.carrierInstance(used++, variant.id);
        pool.setMatrixAt(i, _m.makeRotationY(yaw).setPosition(x, y, z));
        pool.setColorAt(i, _c.set(alpha, 0, (r.seed + index * 7) % 4096, r.body));
        this.owners[i] = { liftId: r.lift.id, index };
      });
    }
    for (let i = used; i < this.poolShown.length; i++) {
      if (this.poolShown[i]) {
        pool.setVisibleAt(i, false);
        this.poolShown[i] = false;
      }
      this.owners[i] = null;
    }

    const pending = this.indexState === 'loading';
    const animating = moving && inViewCount > 0;
    // Written in place: nothing is allocated per frame.
    const st = this.last;
    st.models = this.items.length;
    st.modelsDrawn = modelsDrawn;
    st.carriers = used;
    st.carriersInView = inViewCount;
    st.triangles = triangles;
    st.cableTriangles = this.cables ? this.cableTriangles : 0;
    st.shadowTriangles = shadowTriangles;
    st.chalets = this.lists.chalets;
    st.stations = this.lists.stations;
    st.crowded = this.lists.crowded;
    st.fits = this.lists.fits;
    st.pending = pending;
    st.animating = animating;
    st.clock = clock;
    const frame = this.frame;
    frame.triangles = this.object.visible ? triangles : 0;
    frame.pending = pending;
    frame.animating = this.object.visible && animating;
    return frame;
  }

  /** The pool's k-th instance, showing the given geometry; the pool grows (doubling) as needed. */
  private carrierInstance(k: number, geometryId: number): number {
    const pool = this.carriers;
    if (k >= this.poolGeometry.length) {
      if (pool.instanceCount >= pool.maxInstanceCount) pool.setInstanceCount(pool.maxInstanceCount * 2);
      const id = pool.addInstance(geometryId);
      this.poolGeometry[id] = geometryId;
      this.poolShown[id] = true;
      return id;
    }
    if (this.poolGeometry[k] !== geometryId) {
      pool.setGeometryIdAt(k, geometryId);
      this.poolGeometry[k] = geometryId;
    }
    if (!this.poolShown[k]) {
      pool.setVisibleAt(k, true);
      this.poolShown[k] = true;
    }
    return k;
  }
}
