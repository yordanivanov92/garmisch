import { readFileSync } from 'node:fs';
import { describe, expect, test } from 'vitest';
import {
  INFRA_KINDS, MASK_LEVELS, PAINT_MIN_WIDTH_M, SDF_UNIT, SDF_ZERO, levelSpacing, maskInfraKind, maskSnowId, paintThresholdM,
  type Difficulty, type MapFeatures, type PaintKind,
} from '../../src/data/formats';
import {
  DIFFICULTY_CODE, EDGE_BAND_M, KIND_CODE, MASK_CODE_GLSL, PAINT_COLOURS, PAINT_FLAG, PAINT_FRAGMENT, PAINT_G, decodeMaskCodes,
  decodeSdf, halfWidthCode, maskBlend, paintInfo, thresholdLikeShader,
} from '../../src/terrain/paint';
import { BORN_MISSING, maskSlotsFor } from '../../src/terrain/terrainRenderer';
import { BORN_SETTLED, FADE_SECONDS, type NodeSel, type TileRef } from '../../src/terrain/cdlod';
import { isGroomed } from '../../tools/bake/features/pistes';
import { FIXTURE_BASE } from '../fixtures/serve';

const features = JSON.parse(readFileSync(`${FIXTURE_BASE}features.json`, 'utf8')) as MapFeatures;

/** WCAG relative luminance of a #rrggbb colour. */
function luminance(hex: string): number {
  const c = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255).map((v) => (v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4));
  return 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2];
}
const contrast = (a: string, b: string) => {
  const [hi, lo] = [luminance(a), luminance(b)].sort((p, q) => q - p);
  return (hi + 0.05) / (lo + 0.05);
};

/** A paint id's entry in the paint-info table: kind, difficulty, flags, highlight, and half the ribbon's width (m). */
function entry(info: ReturnType<typeof paintInfo>, id: number): [number, number, number, number, number] {
  const o = id * 4;
  const g = info.data[o + 1];
  return [info.data[o], g & PAINT_G.difficultyMask, info.data[o + 2], info.data[o + 3], g >> PAINT_G.halfWidthShift];
}

test('paint info encodes the fixture table', () => {
  const info = paintInfo(features);
  expect(info.width).toBe(1024);
  expect(info.height).toBe(Math.ceil(features.paint.length / 1024));
  expect(info.data.length).toBe(info.width * info.height * 4);
  expect(entry(info, 0)).toEqual([KIND_CODE.none, 0, 0, 0, 0]);

  const kandahar = features.pistes.find((p) => p.name === 'Fixture Kandahar')!;
  expect(kandahar.segments.length).toBe(3);
  for (const s of kandahar.segments) {
    const seg = features.segments[s];
    const [kind, difficulty, flags, highlight, half] = entry(info, seg.paintId);
    expect(kind).toBe(KIND_CODE.piste);
    expect(difficulty).toBe(DIFFICULTY_CODE.advanced);
    expect(half).toBe(Math.round(seg.widthM / 2));
    expect(flags & PAINT_FLAG.groomed).toBe(PAINT_FLAG.groomed);
    expect(flags & PAINT_FLAG.area).toBe(0);
    expect(highlight).toBe(0);
  }
  const red = features.pistes.find((p) => p.name === 'Fixture Red Area')!;
  const [kind, difficulty, flags, , half] = entry(info, features.segments[red.segments[0]].paintId);
  expect(kind).toBe(KIND_CODE.piste);
  expect(difficulty).toBe(DIFFICULTY_CODE.intermediate);
  expect(flags & PAINT_FLAG.area).toBe(PAINT_FLAG.area);
  expect(half, 'an area: as wide as the field holds').toBe(PAINT_G.halfWidthMax);

  const loipe = features.nordic[0];
  const [nk, nd, nflags, , nhalf] = entry(info, loipe.paintId);
  expect(nk).toBe(KIND_CODE.nordic);
  expect(nd).toBe(0);
  expect(nhalf).toBe(PAINT_MIN_WIDTH_M.nordic / 2);
  expect(nflags & PAINT_FLAG.classic).toBe(PAINT_FLAG.classic);
  expect(nflags & PAINT_FLAG.skating).toBe(0);
});

test('paint info marks groomed pistes as the snow bake does', () => {
  // Every grooming value and difficulty the bake knows: groomed is isGroomed or snowmaking (tools/bake/snow.ts).
  const difficulties = Object.keys(DIFFICULTY_CODE) as Difficulty[];
  const f: MapFeatures = { ...features, paint: [{ kind: 'none', ref: null }], segments: [] };
  for (const difficulty of difficulties) {
    for (const grooming of [null, 'classic', 'backcountry', 'no', 'mogul']) {
      for (const snowmaking of [false, true]) {
        f.paint.push({ kind: 'piste', ref: `seg:${f.segments.length}` });
        f.segments.push({ ...features.segments[0], difficulty, grooming, snowmaking, paintId: f.paint.length - 1 });
      }
    }
  }
  const info = paintInfo(f);
  f.segments.forEach((s) => {
    const flags = entry(info, s.paintId)[2];
    expect(Boolean(flags & PAINT_FLAG.groomed), `${s.difficulty} ${s.grooming} ${s.snowmaking}`).toBe(isGroomed(s.difficulty, s.grooming) || s.snowmaking);
    expect(Boolean(flags & PAINT_FLAG.snowmaking)).toBe(s.snowmaking);
    expect(entry(info, s.paintId)[1]).toBe(DIFFICULTY_CODE[s.difficulty]);
  });
});

test('paint info holds half a ribbon width in whole metres, up to the largest the field holds', () => {
  expect(PAINT_G.difficultyMask).toBeGreaterThanOrEqual(Math.max(...Object.values(DIFFICULTY_CODE)));
  expect((PAINT_G.halfWidthMax << PAINT_G.halfWidthShift) | PAINT_G.difficultyMask).toBeLessThanOrEqual(255);
  expect([5, 15, 25, 30, 35, 61, 62, 63, 200].map(halfWidthCode)).toEqual([3, 8, 13, 15, 18, 31, 31, 31, 31]);
  for (const widthM of [5, 15, 25, 30, 35]) {
    const f: MapFeatures = { ...features, paint: [{ kind: 'none', ref: null }, { kind: 'piste', ref: 'seg:0' }],
      segments: [{ ...features.segments[0], difficulty: 'freeride', area: false, widthM, paintId: 1 }] };
    const [, difficulty, , , half] = entry(paintInfo(f), 1);
    expect(difficulty).toBe(DIFFICULTY_CODE.freeride);
    expect(half).toBe(halfWidthCode(widthM));
  }
});

test('paint info refuses entries it cannot place', () => {
  expect(() => paintInfo({ ...features, paint: [...features.paint, { kind: 'piste', ref: 'seg:9999' }] })).toThrow(/seg:9999/);
  expect(() => paintInfo({ ...features, paint: [...features.paint, { kind: 'road_major', ref: null }] })).toThrow(/snow entries only/);
});

test('edges stand out from snow', () => {
  for (const [difficulty, colour] of Object.entries(PAINT_COLOURS.edge)) {
    expect(contrast(colour, PAINT_COLOURS.groomed), difficulty).toBeGreaterThanOrEqual(difficulty === 'freeride' ? 2 : 3);
  }
  expect(EDGE_BAND_M).toBe(1.6);
});

describe('the shader reads masks as formats.ts says', () => {
  test('codes: snow id and infrastructure kind, for every pair of bytes', () => {
    for (let b0 = 0; b0 < 256; b0++) {
      for (let b1 = 0; b1 < 256; b1++) {
        const [snow, infra] = decodeMaskCodes(b0, b1);
        if (snow !== maskSnowId(b0, b1) || infra !== maskInfraKind(b1)) throw new Error(`bytes ${b0}, ${b1}: ${snow}, ${infra}`);
      }
    }
    // The shader's GLSL is generated from the same constants decodeMaskCodes uses.
    expect(PAINT_FRAGMENT).toContain(MASK_CODE_GLSL);
  });

  test('distances: byte to metres', () => {
    for (let b = 0; b < 256; b++) expect(decodeSdf(b)).toBeCloseTo((b - SDF_ZERO) * SDF_UNIT, 9);
  });

  test('drawing threshold: paintThresholdM of every kind at every mask level', () => {
    for (const kind of Object.keys(PAINT_MIN_WIDTH_M) as PaintKind[]) {
      for (let level = 0; level < MASK_LEVELS; level++) {
        const s = levelSpacing(level);
        expect(thresholdLikeShader(KIND_CODE[kind], s), `${kind} ${s}`).toBeCloseTo(paintThresholdM(kind, s), 6);
      }
    }
  });

  test('infrastructure is coloured by its mask code: kind codes are INFRA_KINDS indices', () => {
    INFRA_KINDS.forEach((kind, i) => expect(KIND_CODE[kind]).toBe(i));
    const codes = Object.values(KIND_CODE);
    expect(new Set(codes).size).toBe(codes.length);
    expect(Math.max(...codes)).toBeLessThan(16);
  });
});

describe('mask tiles fade in, never pop', () => {
  const ref = (level: number, tx: number, tz: number): TileRef => ({ level, tx, tz });
  const node = (mask: TileRef | null, parentMask: TileRef | null) => ({ mask, parentMask }) as Pick<NodeSel, 'mask' | 'parentMask'>;
  const key = (r: TileRef) => `${r.level}/${r.tx}/${r.tz}`;
  function lookup(resident: Record<string, { slot: number; born: number }>, withMask: string[]) {
    return {
      slot: (r: TileRef) => resident[key(r)] ?? null,
      hasMask: (r: TileRef) => withMask.includes(key(r)) || key(r) in resident,
    };
  }

  test('blend: the parent mask where the morph says, fading tiles in over what is there', () => {
    expect(maskBlend(1, 1, 0.3)).toEqual({ presence: 1, toCoarse: expect.closeTo(0.3, 9) });
    expect(maskBlend(0, 1, 0.3)).toEqual({ presence: 1, toCoarse: 1 });
    expect(maskBlend(1, 0, 0.3)).toEqual({ presence: 1, toCoarse: 0 });
    expect(maskBlend(0, 0, 0.3).presence).toBe(0);
    // Continuous in both fades.
    for (const m of [0, 0.4, 1]) {
      for (let p = 0; p <= 1; p += 0.125) {
        const a = maskBlend(p, 1, m);
        const b = maskBlend(p + 1e-6, 1, m);
        expect(Math.abs(a.toCoarse - b.toCoarse)).toBeLessThan(1e-4);
      }
    }
  });

  test('a node whose fine and parent mask are one tile: settled, it samples it once; fading, it fades in over its ancestor', () => {
    const t2 = ref(2, 5, 6);
    const t1 = ref(1, 2, 3);
    const settled = maskSlotsFor(node(t2, t2), lookup({ '2/5/6': { slot: 7, born: BORN_SETTLED } }, []), 10);
    expect(settled.fine).toEqual({ ref: t2, layer: 7, born: BORN_SETTLED });
    expect(settled.coarse).toEqual(settled.fine);
    expect(settled.morph).toBe(false);

    const both = lookup({ '2/5/6': { slot: 7, born: 9.8 }, '1/2/3': { slot: 3, born: BORN_SETTLED } }, []);
    const fading = maskSlotsFor(node(t2, t2), both, 10);
    expect(fading.fine.layer).toBe(7);
    expect(fading.coarse).toEqual({ ref: t1, layer: 3, born: BORN_SETTLED });
    expect(fading.morph).toBe(false);
    // At the end of the fade the stand-in weighs nothing: switching to the tile itself changes nothing.
    expect(maskBlend(1, 1, 0).toCoarse).toBe(0);
    expect(maskSlotsFor(node(t2, t2), both, 9.8 + FADE_SECONDS).coarse.layer).toBe(7);

    const missing = maskSlotsFor(node(t2, t2), lookup({ '1/2/3': { slot: 3, born: BORN_SETTLED } }, ['2/5/6']), 10);
    expect(missing.fine).toEqual({ ref: t2, layer: -1, born: BORN_MISSING });
    expect(missing.coarse.layer).toBe(3);
  });

  test('a stand-in skips levels without paint and stops at the first level with none', () => {
    const t2 = ref(2, 5, 6);
    // Level 1 holds no paint here: the stand-in is "no paint", settled (the tile at hand will fade in over nothing).
    const none = maskSlotsFor(node(t2, t2), lookup({}, ['2/5/6', '0/0/0']), 10);
    expect(none.coarse).toEqual({ ref: null, layer: -1, born: BORN_SETTLED });
    // Level 1 has paint but is not loaded: level 0.
    const deep = maskSlotsFor(node(t2, t2), lookup({ '0/1/1': { slot: 2, born: BORN_SETTLED } }, ['2/5/6', '1/2/3']), 10);
    expect(deep.coarse.layer).toBe(2);
  });

  test('a node between two mask levels blends them with the morph; a level without paint is no paint, not missing', () => {
    const f = ref(2, 5, 6);
    const c = ref(1, 2, 3);
    const s = maskSlotsFor(node(f, c), lookup({ '2/5/6': { slot: 1, born: BORN_SETTLED }, '1/2/3': { slot: 2, born: 4 } }, []), 10);
    expect([s.fine.layer, s.coarse.layer, s.morph]).toEqual([1, 2, true]);
    expect(s.coarse.born).toBe(4);
    const noFine = maskSlotsFor(node(null, c), lookup({ '1/2/3': { slot: 2, born: BORN_SETTLED } }, []), 10);
    expect(noFine.fine).toEqual({ ref: null, layer: -1, born: BORN_SETTLED });
    const neither = maskSlotsFor(node(null, null), lookup({}, []), 10);
    expect([neither.fine.layer, neither.coarse.layer]).toEqual([-1, -1]);
  });
});
