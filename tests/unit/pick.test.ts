import { readFileSync } from 'node:fs';
import { inflateSync } from 'node:zlib';
import { PerspectiveCamera, Vector3 } from 'three';
import { describe, expect, test } from 'vitest';
import { placeCamera } from '../../src/app';
import type { CameraState } from '../../src/camera/mapCamera';
import {
  levelSpacing, MASK_LEVELS, tileSize, type MapFeatures, type MapMeta, type TerrainIndex,
} from '../../src/data/formats';
import { Heightfield } from '../../src/geo/heightfield';
import { cablePoints } from '../../src/lifts/cable';
import { cardFor, GROUND_SEARCH_M, groundHit, pickAt, PICK_RADIUS_PX, type PickContext } from '../../src/pick/pick';
import { drawnSnowId } from '../../src/terrain/paint';
import { FIXTURE_BASE } from '../fixtures/serve';

// Picking on the fixture map (tests/fixtures/makeFixtures.ts): its features, its logic grid and its level-2 masks.

const read = (rel: string) => readFileSync(FIXTURE_BASE + rel);
const features: MapFeatures = JSON.parse(read('features.json').toString());
const meta: MapMeta = JSON.parse(read('map.json').toString());
const logic = read('terrain/logic.bin');
const hf = new Heightfield(meta, new Uint16Array(logic.buffer.slice(logic.byteOffset, logic.byteOffset + logic.length)));
const index: TerrainIndex = JSON.parse(read('terrain/index.json').toString());

const DEG = Math.PI / 180;
const W = 412;
const H = 915;

/** The level-2 masks, all of them (the fixture's are few), by tile key. */
const L2 = MASK_LEVELS - 1;
const masks = new Map<string, Uint8Array>();
for (const [level, tx, tz, , , hasMask] of index.tiles) {
  if (level === L2 && hasMask) masks.set(`${tx}_${tz}`, new Uint8Array(inflateSync(read(`terrain/${L2}/${tx}_${tz}.mask.zl`))));
}

/** The snow paint drawn at (x, z) from the level-2 masks, as the terrain's paintIdAt reads it. */
function paintIdAt(x: number, z: number): number {
  const size = tileSize(L2);
  const x0 = -(meta.W * meta.mPerPx) / 2;
  const z0 = -(meta.H * meta.mPerPx) / 2;
  const tx = Math.floor((x - x0) / size);
  const tz = Math.floor((z - z0) / size);
  const bytes = masks.get(`${tx}_${tz}`);
  if (!bytes) return 0;
  return drawnSnowId(bytes, 0, levelSpacing(L2), x0 + tx * size, z0 + tz * size, x, z, (id) => features.paint[id]?.kind ?? 'none');
}

/** Every lift's cable: one side's line, as the lift view gives its drawn cables (runs split by NaN). */
const allCables = new Map(features.lifts.map((l) => [l.id, cablePoints(l, 1)]));

/** A context over a camera at state s in a W x H view. */
function contextFor(s: CameraState, over: Partial<PickContext> = {}): PickContext & { camera: PerspectiveCamera } {
  const camera = new PerspectiveCamera(32, W / H, 1, 100_000);
  placeCamera(camera, s, hf);
  const v = new Vector3();
  return {
    camera,
    project: (x, y, z) => {
      v.set(x, y, z).project(camera);
      const inFront = v.z >= -1 && v.z <= 1;
      return { x: ((v.x + 1) / 2) * W, y: ((1 - v.y) / 2) * H, visible: inFront && Math.abs(v.x) <= 1 && Math.abs(v.y) <= 1, inFront };
    },
    ray: (px, py) => {
      const p = new Vector3((px / W) * 2 - 1, 1 - (py / H) * 2, 0.5).unproject(camera);
      const d = p.sub(camera.position).normalize();
      return { origin: [camera.position.x, camera.position.y, camera.position.z], dir: [d.x, d.y, d.z] };
    },
    hf, paintIdAt, features, cables: allCables,
    ...over,
  };
}

const byId = <T extends { id: string }>(list: T[], id: string): T => list.find((x) => x.id === id)!;
const kandahar = byId(features.pistes, 'piste:fixture-kandahar');
const gondola = byId(features.lifts, 'lift:fixture-gondola');
const hut = byId(features.pois, 'poi:fixture-hut');

describe('cards', () => {
  test('card texts', () => {
    expect(cardFor({ kind: 'piste', id: kandahar.id }, features)).toEqual({ title: 'Fixture Kandahar', sub: 'Black piste · groomed',
      facts: [`${(kandahar.lengthM / 1000).toFixed(1)} km`, `↓ ${Math.round(kandahar.dropM).toLocaleString('en-US')} m`] });
    const g = cardFor({ kind: 'lift', id: gondola.id }, features);
    expect(g.title).toBe('Fixture Gondola');
    expect(g.sub).toBe('Gondola');
    expect(g.facts).toEqual([`${(gondola.lengthM / 1000).toFixed(1)} km`, `↑ ${Math.round(gondola.riseM)} m`, '2,000 people/h', '8 min']);
    expect(cardFor({ kind: 'lift', id: 'lift:fixture-chair' }, features).sub).toBe('Chairlift · 4 seats');
    // Facts that are not known are left out.
    expect(cardFor({ kind: 'lift', id: 'lift:fixture-chair' }, features).facts).toHaveLength(2);
    expect(cardFor({ kind: 'poi', id: hut.id }, features)).toEqual({ title: 'Fixture Hut', sub: 'Mountain hut',
      facts: [`${Math.round(hut.y).toLocaleString('en-US')} m`] });
    expect(cardFor({ kind: 'poi', id: 'poi:fixture-restaurant' }, features).sub).toBe('Restaurant');
    expect(cardFor({ kind: 'station', id: 'station:fixture-gondola-bottom' }, features))
      .toEqual({ title: 'Fixture Gondola bottom station', sub: 'Lift station', facts: ['Fixture Gondola'] });
    const loipe = features.nordic[0];
    expect(cardFor({ kind: 'nordic', id: loipe.id }, features))
      .toEqual({ title: 'Fixture Loipe', sub: 'Cross-country track · classic', facts: [`${(loipe.lengthM / 1000).toFixed(1)} km`] });
  });

  test('card wording for every kind', () => {
    const f: MapFeatures = structuredClone(features);
    const piste = f.pistes[0];
    const sub = (d: typeof piste.difficulty, groomed: boolean) => {
      piste.difficulty = d;
      piste.groomed = groomed;
      return cardFor({ kind: 'piste', id: piste.id }, f).sub;
    };
    expect(sub('novice', true)).toBe('Blue piste · groomed');
    expect(sub('easy', false)).toBe('Blue piste · ungroomed');
    expect(sub('intermediate', true)).toBe('Red piste · groomed');
    expect(sub('expert', true)).toBe('Black piste · groomed');
    expect(sub('freeride', false)).toBe('Ski route · ungroomed');
    expect(sub('unknown', true)).toBe('Piste · groomed');
    const lift = f.lifts[0];
    const liftSub = (type: typeof lift.type, occupancy: number | null = null) => {
      lift.type = type;
      lift.occupancy = occupancy;
      return cardFor({ kind: 'lift', id: lift.id }, f).sub;
    };
    expect(['cable_car', 'gondola', 'mixed_lift', 'chair_lift', 'drag_lift', 't-bar', 'j-bar', 'platter', 'rope_tow', 'magic_carpet',
      'funicular'].map((t) => liftSub(t as typeof lift.type))).toEqual(['Cable car', 'Gondola', 'Combined lift', 'Chairlift', 'Drag lift',
      'T-bar', 'J-bar', 'Platter lift', 'Rope tow', 'Magic carpet', 'Funicular']);
    expect(liftSub('chair_lift', 6)).toBe('Chairlift · 6 seats');
    // Thousands separated with a comma; a length under a kilometre in metres; a duration to a tenth of a minute.
    lift.lengthM = 12_345;
    lift.riseM = 1234.4;
    lift.capacityPerHour = 1800;
    lift.durationMin = 8.3;
    expect(cardFor({ kind: 'lift', id: lift.id }, f).facts).toEqual(['12.3 km', '↑ 1,234 m', '1,800 people/h', '8.3 min']);
    lift.lengthM = 99.3;
    expect(cardFor({ kind: 'lift', id: lift.id }, f).facts[0]).toBe('100 m');
    const poi = f.pois[0];
    const poiSub = (kind: typeof poi.kind) => {
      poi.kind = kind;
      return cardFor({ kind: 'poi', id: poi.id }, f).sub;
    };
    expect(['alpine_hut', 'wilderness_hut', 'restaurant', 'cafe', 'bar', 'biergarten', 'fast_food'].map((k) => poiSub(k as typeof poi.kind)))
      .toEqual(['Mountain hut', 'Shelter', 'Restaurant', 'Café', 'Bar', 'Beer garden', 'Snack bar']);
    const track = f.nordic[0];
    const style = (s: typeof track.style) => {
      track.style = s;
      return cardFor({ kind: 'nordic', id: track.id }, f).sub;
    };
    expect([style('classic'), style('skating'), style('both'), style('unknown')]).toEqual(['Cross-country track · classic',
      'Cross-country track · skating', 'Cross-country track · classic and skating', 'Cross-country track']);
    track.name = null;
    expect(cardFor({ kind: 'nordic', id: track.id }, f).title).toBe('Cross-country track');
  });
});

describe('picking', () => {
  test('constants', () => {
    expect(PICK_RADIUS_PX).toEqual({ point: 28, lift: 20 });
    expect(GROUND_SEARCH_M).toBe(8);
  });

  test('the ground: a piste, a track, or nothing', () => {
    const s: CameraState = { tx: 300, tz: 200, distance: 1200, azimuth: 200 * DEG, tilt: 50 * DEG };
    const ctx = contextFor(s, { cables: new Map() });
    // The target (the view's centre) lies on the Kandahar's centreline.
    expect(pickAt(W / 2, H / 2, ctx)).toEqual({ kind: 'piste', id: kandahar.id });
    // A track's centreline.
    const t: CameraState = { tx: -800, tz: -2000, distance: 1200, azimuth: 0, tilt: 60 * DEG };
    expect(pickAt(W / 2, H / 2, contextFor(t, { cables: new Map() }))).toEqual({ kind: 'nordic', id: 'nordic:fixture-loipe' });
    // Open snow far from any piste.
    const empty: CameraState = { tx: -600, tz: -1200, distance: 1200, azimuth: 0, tilt: 60 * DEG };
    expect(pickAt(W / 2, H / 2, contextFor(empty))).toBeNull();
  });

  test('just beside a piste, within GROUND_SEARCH_M of its edge, still picks it', () => {
    // Off the drawn edge of the Kandahar's last leg ((0, 800) to (-250, 1300), 25 m wide): 12.5 + 5 m from its line.
    const dir = Math.hypot(-250, 500);
    const [nx, nz] = [500 / dir, 250 / dir];
    const at = (off: number): CameraState => ({ tx: -125 + nx * off, tz: 1050 + nz * off, distance: 800, azimuth: 0, tilt: 70 * DEG });
    expect(pickAt(W / 2, H / 2, contextFor(at(12.5 + 5), { cables: new Map() }))).toEqual({ kind: 'piste', id: kandahar.id });
    expect(pickAt(W / 2, H / 2, contextFor(at(12.5 + GROUND_SEARCH_M + 4), { cables: new Map() }))).toBeNull();
  });

  test('points beat lines, lines beat ground', () => {
    // The hut stands 94 m from the Kandahar's top: from 6 km some of the piste lies within the hut's radius on screen.
    const s: CameraState = { tx: 760, tz: -480, distance: 6000, azimuth: 210 * DEG, tilt: 45 * DEG };
    const ctx = contextFor(s);
    const p = ctx.project(hut.x, hut.y, hut.z);
    expect(p.visible).toBe(true);
    // Taps round the hut, on ground the Kandahar covers: the hut.
    const near: { x: number; y: number }[] = [];
    for (let dy = -24; dy <= 24; dy += 4) for (let dx = -24; dx <= 24; dx += 4) if (Math.hypot(dx, dy) <= 26) near.push({ x: p.x + dx, y: p.y + dy });
    const noPoints = { ...features, pois: [], stations: [] };
    const onPiste = near.filter((q) => pickAt(q.x, q.y, contextFor(s, { features: noPoints, cables: new Map() }))?.kind === 'piste');
    expect(onPiste.length).toBeGreaterThan(0);
    // (The gondola's top station stands 45 m from the hut: left out, so the hut is the only point.)
    for (const q of onPiste) expect(pickAt(q.x, q.y, { ...ctx, features: { ...features, stations: [] } })).toEqual({ kind: 'poi', id: hut.id });

    // The gondola's cable where it passes in front of the Kandahar on screen: the lift.
    const v: CameraState = { tx: 300, tz: 300, distance: 1500, azimuth: 200 * DEG, tilt: 35 * DEG };
    const view = contextFor(v);
    const bare = contextFor(v, { cables: new Map() });
    const cable = allCables.get(gondola.id)!;
    let found = 0;
    for (let k = 0; k < cable.length; k += 30) {
      const q = view.project(cable[k], cable[k + 1], cable[k + 2]);
      if (!q.visible) continue;
      if (pickAt(q.x, q.y, { ...bare, features: { ...features, pois: [], stations: [] } })?.kind !== 'piste') continue;
      found++;
      expect(pickAt(q.x, q.y, { ...view, features: { ...features, pois: [], stations: [] } })).toEqual({ kind: 'lift', id: gondola.id });
    }
    expect(found).toBeGreaterThan(0);
  });

  test('the nearest point wins; a lift not drawn is not picked, nor its stations', () => {
    const s: CameraState = { tx: 770, tz: -520, distance: 1500, azimuth: 210 * DEG, tilt: 45 * DEG };
    const ctx = contextFor(s);
    const top = byId(features.stations, 'station:fixture-gondola-top');
    const ps = ctx.project(top.x, top.y, top.z);
    expect(pickAt(ps.x, ps.y, ctx)).toEqual({ kind: 'station', id: top.id });
    const drawn = new Map([...allCables].filter(([id]) => id !== gondola.id));
    expect(pickAt(ps.x, ps.y, contextFor(s, { cables: drawn }))?.kind).not.toBe('station');
    const mid = allCables.get(gondola.id)!;
    const k = 3 * Math.floor(mid.length / 6);
    const pm = ctx.project(mid[k], mid[k + 1], mid[k + 2]);
    expect(pickAt(pm.x, pm.y, ctx)).toEqual({ kind: 'lift', id: gondola.id });
    expect(pickAt(pm.x, pm.y, contextFor(s, { cables: drawn }))?.kind).not.toBe('lift');
    // Outside the radius: not the point.
    expect(pickAt(ps.x + PICK_RADIUS_PX.point + 30, ps.y + 40, contextFor(s, { cables: new Map() }))?.kind).not.toBe('station');
  });

  test('ground ray stops at the first hit', () => {
    // From east of the fixture's ridge (x = −1200, 120 m high), looking west just over the valley floor: the ray meets
    // the ridge's east face, never the valley beyond it.
    const origin: [number, number, number] = [-900, hf.heightAt(-900, 0) + 50, 0];
    const dir = new Vector3(-1, -0.03, 0).normalize();
    const hit = groundHit(origin, [dir.x, dir.y, dir.z], hf)!;
    expect(hit).not.toBeNull();
    expect(hit.x).toBeGreaterThan(-1200);
    expect(hit.x).toBeLessThan(-1050);
    expect(Math.abs(hit.y - hf.heightAt(hit.x, hit.z))).toBeLessThan(0.1);
    // Paint only beyond the ridge: the tap hits the bare ridge, so nothing.
    const ctx: PickContext = { ...contextFor({ tx: 0, tz: 0, distance: 5000, azimuth: 0, tilt: 30 * DEG }),
      ray: () => ({ origin, dir: [dir.x, dir.y, dir.z] }), cables: new Map(),
      paintIdAt: (x) => (x < -1300 ? kandahar.segments.map((i) => features.segments[i].paintId)[0] : 0),
      features: { ...features, pois: [], stations: [], segments: [], nordic: [] } };
    expect(pickAt(-1000, -1000, ctx)).toBeNull();
    // Into the sky: nothing.
    expect(groundHit(origin, [0, 1, 0], hf)).toBeNull();
  });

  test('a tap on a label picks what it names', () => {
    const ctx = contextFor({ tx: -600, tz: -1200, distance: 1200, azimuth: 0, tilt: 60 * DEG });
    const labels = [
      { id: kandahar.id, kind: 'piste' as const, text: 'Fixture Kandahar', x: 100, y: 200, w: 110, h: 17 },
      { id: hut.id, kind: 'hut' as const, text: 'Fixture Hut', x: 100, y: 300, w: 70, h: 17 },
      { id: gondola.id, kind: 'lift' as const, text: 'Fixture Gondola', x: 100, y: 400, w: 100, h: 17 },
      { id: 'peak:fixture-peak', kind: 'peak' as const, text: 'Fixture Peak 1800 m', x: 100, y: 500, w: 120, h: 17 },
    ];
    expect(pickAt(150, 208, { ...ctx, labels })).toEqual({ kind: 'piste', id: kandahar.id });
    expect(pickAt(130, 308, { ...ctx, labels })).toEqual({ kind: 'poi', id: hut.id });
    expect(pickAt(130, 408, { ...ctx, labels })).toEqual({ kind: 'lift', id: gondola.id });
    // A lift's label once the lift is not drawn, and a peak's: the ground under it.
    expect(pickAt(130, 408, { ...ctx, labels, cables: new Map() })).toBeNull();
    expect(pickAt(130, 508, { ...ctx, labels })).toBeNull();
  });
});
