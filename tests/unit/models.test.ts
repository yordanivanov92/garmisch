import { describe, expect, test } from 'vitest';
import type { LiftType } from '../../src/data/formats';
import { carrierKind } from '../../src/lifts/carriers';
import {
  CARRIER_VARIANTS, carrierModel, carrierVariant, chaletModel, MODEL_CAPS, planRadius, pylonModel, pylonStyle, stationModel,
  type HutKind,
} from '../../src/lifts/models';

const TYPES: LiftType[] = ['cable_car', 'gondola', 'mixed_lift', 'chair_lift', 'drag_lift', 't-bar', 'j-bar', 'platter',
  'rope_tow', 'magic_carpet', 'funicular'];
const HUTS: HutKind[] = ['alpine_hut', 'wilderness_hut', 'restaurant', 'cafe', 'bar', 'biergarten', 'fast_food'];

/** The model's vertices as [x, y, z]. */
function points(p: Float32Array): [number, number, number][] {
  const out: [number, number, number][] = [];
  for (let i = 0; i < p.length; i += 3) out.push([p[i], p[i + 1], p[i + 2]]);
  return out;
}

describe('lift models', () => {
  test('every model keeps within its triangle cap', () => {
    for (const type of TYPES) {
      if (pylonStyle(type)) for (const h of [1, 6, 18, 40, 127]) expect(pylonModel(type, h).triangles, `${type} pylon ${h} m`).toBeLessThanOrEqual(MODEL_CAPS.pylon);
      for (const h of [1, 3, 6, 8, 12]) {
        expect(stationModel(type, h).triangles, `${type} station`).toBeLessThanOrEqual(MODEL_CAPS.station);
        expect(stationModel(type, h, true).triangles, `${type} bare station`).toBeLessThanOrEqual(MODEL_CAPS.station);
      }
    }
    for (const kind of HUTS) expect(chaletModel(kind).triangles, kind).toBeLessThanOrEqual(MODEL_CAPS.chalet);
    for (const v of CARRIER_VARIANTS) {
      const cap = MODEL_CAPS[v.split('-')[0] as keyof typeof MODEL_CAPS];
      expect(cap, v).toBeGreaterThan(0);
      expect(carrierModel(v, 4).triangles, v).toBeLessThanOrEqual(cap);
    }
  });

  test('a funicular has no pylons, and its car stands on the rail rather than hanging from it', () => {
    expect(pylonStyle('funicular')).toBeNull();
    expect(carrierKind('funicular')).toBe('car');
    const car = carrierModel(carrierVariant('car', null, 'funicular'), 0);
    // The model's origin is on the rail: nothing of it below, the body above.
    const ys = points(car.position).map((p) => p[1]);
    expect(Math.min(...ys)).toBeGreaterThanOrEqual(0);
    expect(Math.max(...ys)).toBeGreaterThan(2.5);
  });

  test('platters and J-bars are one-person lifts: a disc on a pole, a hook to one side', () => {
    expect(carrierVariant('tbar', null, 't-bar')).toBe('tbar');
    expect(carrierVariant('tbar', null, 'drag_lift')).toBe('tbar');
    expect(carrierVariant('tbar', null, 'platter')).toBe('platter');
    expect(carrierVariant('tbar', null, 'j-bar')).toBe('jbar');
    const pole = (v: string) => {
      const p = points(carrierModel(v, 1.5).position);
      // The pole's line: where the hanger comes down (the top's x).
      const top = p.reduce((a, b) => (b[1] > a[1] ? b : a));
      return { p, x: top[0] };
    };
    // A T-bar's bar reaches both ways from its pole; a J-bar's only one way.
    const t = pole('tbar');
    expect(Math.min(...t.p.map((q) => q[0] - t.x))).toBeLessThan(-0.4);
    expect(Math.max(...t.p.map((q) => q[0] - t.x))).toBeGreaterThan(0.4);
    const j = pole('jbar');
    const jLeft = Math.min(...j.p.map((q) => q[0] - j.x));
    const jRight = Math.max(...j.p.map((q) => q[0] - j.x));
    expect(Math.max(-jLeft, jRight)).toBeGreaterThan(0.4);
    expect(Math.min(-jLeft, jRight)).toBeLessThan(0.1);
    // A platter is a disc at the pole's foot, no wider than a seat: nothing reaches 0.3 m from the pole.
    const pl = pole('platter');
    expect(Math.max(...pl.p.map((q) => Math.abs(q[0] - pl.x)))).toBeLessThan(0.3);
    const low = pl.p.filter((q) => q[1] < 0.3);
    expect(Math.max(...low.map((q) => q[1])) - Math.min(...low.map((q) => q[1]))).toBeGreaterThan(0.3);
  });

  test('a drag lift\'s hanger comes down from the rope: its top is on the cable, at (0, hanger, 0)', () => {
    for (const v of ['tbar', 'jbar', 'platter']) {
      const p = points(carrierModel(v, 1.5).position);
      const top = Math.max(...p.map((q) => q[1]));
      expect(top, v).toBeCloseTo(1.5, 5);
      for (const q of p.filter((q) => q[1] > top - 1e-6)) {
        expect(Math.abs(q[0]), `${v}: top at x ${q[0]}`).toBeLessThanOrEqual(0.05);
        expect(Math.abs(q[2]), v).toBeLessThanOrEqual(0.05);
      }
    }
  });

  test('a model\'s plan radius covers every vertex', () => {
    for (const v of CARRIER_VARIANTS) {
      const m = carrierModel(v, 4);
      const r = planRadius(m);
      for (const q of points(m.position)) expect(Math.hypot(q[0], q[2]), v).toBeLessThanOrEqual(r + 1e-6);
      expect(r, v).toBeLessThan(10);
    }
  });

  test('cross-arms and head frames are closed boxes: every edge is shared by two faces', () => {
    for (const type of ['cable_car', 'gondola', 'chair_lift', 't-bar'] as LiftType[]) {
      const m = pylonModel(type, 18);
      const p = points(m.position);
      // Edges of the dark/steel parts other than the lattice faces and the single-quad sheaves: counted both ways.
      const key = (a: number[]) => a.map((v) => v.toFixed(3)).join(',');
      const edges = new Map<string, number>();
      for (let t = 0; t < p.length; t += 3) {
        const info = m.info[t * 4];
        const pattern = m.info[t * 4 + 3];
        if (pattern !== 0 || info === 1) continue;
        for (const [a, b] of [[0, 1], [1, 2], [2, 0]]) {
          const ka = key(p[t + a]);
          const kb = key(p[t + b]);
          const k = ka < kb ? `${ka}|${kb}` : `${kb}|${ka}`;
          edges.set(k, (edges.get(k) ?? 0) + 1);
        }
      }
      // The steel parts (column, cross-arm, head frame) have no open edge but the column's foot, underground, and its top,
      // inside the cross-arm.
      const open = [...edges.entries()].filter(([, n]) => n === 1).map(([k]) => k.split('|').map((s) => s.split(',').map(Number)));
      const armBottom = Math.min(...open.flatMap((e) => e.map((q) => q[1])).filter((y) => y > 2));
      for (const e of open) for (const q of e) expect(q[1] < 0 || Math.abs(q[1] - armBottom) < 1e-3, `${type}: open edge at ${q}`).toBe(true);
    }
  });
});
