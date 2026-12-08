import { readFileSync } from 'node:fs';
import { describe, expect, test } from 'vitest';
import {
  INFRA_KINDS, MASK_LEVELS, PAINT_MIN_WIDTH_M, SDF_UNIT, SDF_ZERO, levelSpacing, maskInfraKind, maskSnowId, paintThresholdM,
  type Difficulty, type MapFeatures, type PaintKind,
} from '../../src/data/formats';
import {
  DIFFICULTY_CODE, EDGE_BAND_M, KIND_CODE, MASK_CODE_GLSL, PAINT_COLOURS, PAINT_FLAG, PAINT_FRAGMENT, PAINT_G, decodeMaskCodes,
  FILL_FULL_PX, FILL_NONE_PX, FREERIDE_MAX_SEGMENTS, decodeSdf, freerideDashLines, halfWidthCode, infraKindAt, maskBlend, paintInfo, pixelPull,
  pisteAmount, thresholdLikeShader,
} from '../../src/terrain/paint';
import { BORN_MISSING, maskSlotsFor } from '../../src/terrain/terrainRenderer';
import {
  NIGHT_TONES, RAIL_YARD_FROM_M, RAIL_YARD_TO_M, TRACK_COLOUR, TRACK_EDGE_PEAK, TRACK_FAR_FULL_PX, TRACK_FAR_NONE_PX, TRACK_LINE_HALF,
  TRACK_MIN_PX, knownInfraKind, paintNightShare, railYard, trackAmount, trackHalfWidth, trackInside, trackReach,
  RAIL_LINE_FROM_M, RAIL_YARD_BED, railOwnShare, STREET_SNOW_FROM_M, STREET_SNOW_TO_M, STREET_TIE, kindShare, railEdge, RAIL_SNOW_MARGIN, RAIL_LINE_REACH, streetReach, streetSurface,
  STREET_GIVES_WAY, STREET_MIN_PX, kindDepth, railShare, yardDepth, streetFade, streetHandOver, streetLook, yardAmount,
} from '../../src/terrain/paint';
import { glslFunctions } from './glsl';
import { createTerrainMaterial, type CdlodUniforms, type PaintUniforms } from '../../src/terrain/terrainMaterial';
import { Heightfield } from '../../src/geo/heightfield';
import { DataArrayTexture, DataTexture, MeshStandardMaterial, ShaderLib, Vector2, Vector3, Vector4, type WebGLProgramParametersWithUniforms } from 'three';
import { colourDistance, litColour, oklab } from './litColour';
import { WALL_COLOURS } from '../../src/buildings/buildingMaterial';
import { BORN_SETTLED, FADE_SECONDS, lodRanges, morphStart, type NodeSel, type TileRef } from '../../src/terrain/cdlod';
import { isGroomed } from '../../tools/bake/features/pistes';
import { FIXTURE_BASE } from '../fixtures/serve';
import { QUALITY, type Quality } from '../../src/quality';
import { FADE_FROM, farOpacity } from '../../src/buildings/lod';

const features = JSON.parse(readFileSync(`${FIXTURE_BASE}features.json`, 'utf8')) as MapFeatures;

/** OKLab chroma of a #rrggbb colour. */
function chroma(hex: string): number {
  const [, a, b] = oklab([1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16)));
  return Math.hypot(a, b);
}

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

describe('a piste\'s difficulty colour', () => {
  // Half widths of real pistes (15 to 35 m wide), every mask pixel size, screen pixels from 5 cm to 40 m.
  const halves = [7, 10, 17];
  const pixels = [0.05, 0.2, 0.6, 1.5, 3, 5, 8, 12, 20, 40];
  const levels = Array.from({ length: MASK_LEVELS }, (_, level) => levelSpacing(level));   // mask pixels: 20, 10, 5 m

  test('over the ribbon\'s middle, where d dips between mask pixels, it is one even value: no beads, no holes', () => {
    for (const halfW of halves) for (const s of levels) for (const pxm of pixels) {
      const fw = pxm;
      // The middle: from half a pixel below the dips (halfW - s/2) to the ridge.
      const lo = halfW - 0.5 * s - 0.5 * pxm + 0.5 * fw + 1e-6;
      const values = [0, 0.25, 0.5, 0.75, 1].map((f) => pisteAmount(halfW, lo + f * (halfW - lo), fw, pxm, s));
      for (const v of values) expect(v, `half ${halfW} m, pixel ${s} m, ${pxm} m a screen pixel`).toBeCloseTo(values[0], 6);
    }
  });

  test('the fill is absent on a ribbon over FILL_NONE_PX pixels wide, and an even tint of the whole ribbon under FILL_FULL_PX', () => {
    for (const halfW of halves) for (const s of levels) for (const pxm of pixels) {
      const thr = thresholdLikeShader(KIND_CODE.piste, s);
      const px = (2 * (halfW - thr)) / pxm;
      const across = Array.from({ length: 21 }, (_, i) => thr + (i / 20) * (halfW - thr)).map((d) => pisteAmount(halfW, d, pxm, pxm, s));
      const middle = pisteAmount(halfW, halfW, pxm, pxm, s);
      if (px >= FILL_NONE_PX && halfW - 0.5 * s - 0.5 * pxm > thr + 2 * pxm) expect(middle, `${px} px`).toBe(0);
      if (px <= FILL_FULL_PX) for (const v of across) expect(v, `${px} px`).toBeCloseTo(middle, 6);
    }
  });

  test('each piste\'s amount comes from its own width, weighted; widths are never blended', () => {
    expect(PAINT_FRAGMENT).toMatch(/float a = paintPisteAmount\(halfW, d, fw, pxm, s\);\s[^]*?L\.amount \+= w \* a;/);
    expect(PAINT_FRAGMENT).not.toMatch(/L\.halfW/);
  });

  test('close up the band is soft and 1.6 m wide as drawn; far away a band of at least 1.25 pixels', () => {
    const s = 5;
    const thr = thresholdLikeShader(KIND_CODE.piste, s);
    // Close up: 0 at the drawn edge, at most 0.8, gone 1.6 m inside it.
    expect(pisteAmount(15, thr, 0.05, 0.05, s)).toBeCloseTo(0, 6);
    expect(pisteAmount(15, thr + 0.8, 0.05, 0.05, s)).toBeCloseTo(0.8, 6);
    expect(pisteAmount(15, thr + 1.6, 0.05, 0.05, s)).toBeCloseTo(0, 6);
    // At 2 m a pixel: from the true edge, 2.5 m wide, solid.
    expect(pisteAmount(15, 1, 2, 2, s)).toBeGreaterThan(0.6);
    expect(pisteAmount(15, 4, 2, 2, s)).toBe(0);
  });
});

describe('the band keeps its strength on ground falling away from the camera', () => {
  test('how strongly it lies depends on the screen pixel (pxm), not on how fast d changes across it (fw)', () => {
    // fw over pxm is how much the ground is foreshortened across the edge: 1 seen square on, 4 falling away.
    const s = 5;
    const halfW = 17;
    const thr = thresholdLikeShader(KIND_CODE.piste, s);
    const peak = (fw: number, pxm: number) => {
      let m = 0;
      for (let d = thr - 2; d <= halfW; d += 0.01) m = Math.max(m, pisteAmount(halfW, d, fw, pxm, s));
      return m;
    };
    for (const pxm of [0.4, 0.8, 1.2, 2, 3]) {
      const square = peak(pxm, pxm);
      for (const k of [1.5, 2, 4]) expect(peak(k * pxm, pxm), `${pxm} m a pixel, ${k} x foreshortened`).toBeCloseTo(square, 3);
    }
    expect(PAINT_FRAGMENT).toContain('float strength = mix(PAINT_FAR_BAND, 1.0, PAINT_EDGE_BAND / max(PAINT_EDGE_BAND, 1.25 * pxm));');
  });

  test('a slope turned towards the camera does not make it soft: at 800 m it is solid on every slope', () => {
    // viewPx: the metres a screen pixel spans at that distance, square on (0.19 m at 800 m on the phone: a 32° field of
    // view over 2402 pixels). On level ground at the presets' tilt the pixel's footprint on the map, pxm, is about 1.7
    // times that; on a slope turned towards the camera it is smaller.
    const s = 5;
    const halfW = 6;
    const thr = thresholdLikeShader(KIND_CODE.piste, s);
    const peak = (pxm: number, viewPx: number) => {
      let m = 0;
      for (let d = thr - 2; d <= halfW; d += 0.005) m = Math.max(m, pisteAmount(halfW, d, pxm, pxm, s, viewPx));
      return m;
    };
    for (const pxm of [0.32, 0.25, 0.17]) expect(peak(pxm, 0.19), `${pxm} m on the map, 0.19 m square on`).toBeCloseTo(1, 3);
    // Close up (250 m: 0.058 m a pixel) it is soft, at most 0.8, however the ground lies.
    for (const pxm of [0.1, 0.06, 0.04]) expect(peak(pxm, 0.058)).toBeCloseTo(0.8, 2);
    // Where the ground falls away, the map's pixel is the larger one, and decides: the band is never softer than its
    // width on screen says.
    expect(peak(0.4, 0.058)).toBeCloseTo(1, 3);
  });
});

describe('where two infrastructure kinds meet', () => {
  const [A, B] = [KIND_CODE.railway, KIND_CODE.parking];
  // The pixels' kinds, by column and row (pixel (c, r) centred at (c, r); the point lies in 0..1).
  const block = (kind: (c: number, r: number) => number) => kind;
  test('the kind at a point between pixels follows the weights: a smooth line, not the pixel grid', () => {
    // A straight boundary between two columns runs through the middle of the cell.
    const columns = block((c) => (c <= 0 ? A : B));
    for (const tz of [0, 0.3, 0.7, 1]) {
      expect(infraKindAt(columns, [0.45, tz]).top).toBe(A);
      expect(infraKindAt(columns, [0.55, tz]).top).toBe(B);
      expect(infraKindAt(columns, [0.5, tz]).share).toBeCloseTo(0.5, 9);
    }
    // A staircase at 45 degrees (B where c > r): the line where the kinds meet is the straight line half a pixel off
    // the diagonal, c - r = 1/2, between pixels as well as through them: it does not step along the pixel grid.
    const stairs = block((c, r) => (c > r ? B : A));
    for (const x of [0.3, 0.4, 0.5, 0.6, 0.7]) {
      expect(infraKindAt(stairs, [x + 0.3, x - 0.3]).top).toBe(B);
      expect(infraKindAt(stairs, [x + 0.2, x - 0.2]).top).toBe(A);
      expect(infraKindAt(stairs, [x + 0.25, x - 0.25]).share).toBeCloseTo(0.5, 1);
    }
    // Pixels without a kind do not count; a kind alone has all of the share.
    expect(infraKindAt(block((c, r) => (c === 1 && r === 1 ? 0 : A)), [0.9, 0.9])).toEqual({ top: A, second: A, share: 1 });
  });
  test('along a pixel staircase (a railway beside a street, one pixel over every two rows) the kinds meet on a straight line', () => {
    const [rail, street] = [KIND_CODE.railway, KIND_CODE.road_street];
    for (const run of [1, 2]) {
      // Railway where c >= r / run: the straight line through the middle of the steps is c = r / run + (run - 1) / (2 run) - 1/2.
      const stairs = (c: number, r: number) => (c >= r / run ? rail : street);
      let [least, most] = [Infinity, -Infinity];
      for (let z = 0; z <= 2 * run; z += 0.125) {
        let [lo, hi] = [z / run - 3, z / run + 2];
        for (let i = 0; i < 50; i++) {
          const m = 0.5 * (lo + hi);
          const shifted = (c: number, r: number) => stairs(c + Math.floor(m), r + Math.floor(z));
          const k = infraKindAt(shifted, [m - Math.floor(m), z - Math.floor(z)]);
          const railShareHere = k.top === rail ? k.share : 1 - k.share;
          if (railShareHere < 0.5) lo = m;
          else hi = m;
        }
        const off = lo - (z / run + (run - 1) / (2 * run) - 0.5);
        [least, most] = [Math.min(least, off), Math.max(most, off)];
      }
      // It waves by a tenth of a pixel (50 cm at level 2) about a straight line at most; the cubic B-spline of the 4 x 4
      // nearest waved by a quarter (a step of one pixel over two rows).
      expect(most - least, `one pixel over every ${run} rows`).toBeLessThan(run === 1 ? 0.02 : 0.1);
      expect(Math.abs(0.5 * (most + least)), `one pixel over every ${run} rows`).toBeLessThan(0.03);
    }
  });
  test('a railway much narrower than a coarse pixel keeps its line beside a road', () => {
    const [rail, road] = [KIND_CODE.railway, KIND_CODE.road_minor];
    // The railway on a diagonal of 20 m pixels, the road all round: the railway runs on unbroken along the diagonal.
    const diagonal = block((c, r) => (c === r ? rail : road));
    for (const x of [0, 0.25, 0.5, 0.75, 1]) expect(infraKindAt(diagonal, [x, x], 20).top).toBe(rail);
    expect(pixelPull(rail, 20)).toBeGreaterThan(pixelPull(road, 20));
    // At the finest level every kind counts as it is, so where kinds meet is where the weights say.
    for (const k of [rail, road, KIND_CODE.road_major, KIND_CODE.parking]) expect(pixelPull(k, 5)).toBe(1);
    expect(PAINT_FRAGMENT).toContain('kw[kind] += p * w;');
  });
  test('the shader decides the same way, blending only the two kinds\' colours where they meet', () => {
    expect(PAINT_FRAGMENT).toMatch(/L\.infraBase = mix\(PAINT_INFRA\[ks\], PAINT_INFRA\[kt\], blend\)/);
    expect(PAINT_FRAGMENT).toContain('PaintShare S = paintKindShare(b, R, t, m.w, dpx, dpy);');
  });
  test('the share reads sixteen more pixels: the 3 x 3 nearest, read once for the cell\'s other paths, are not fetched again', () => {
    const body = PAINT_FRAGMENT.slice(PAINT_FRAGMENT.indexOf('PaintShare paintKindShare('), PAINT_FRAGMENT.indexOf('PaintLevel paintLevel('));
    expect(body).toMatch(/int kind = inner \? R\.k\[rc\.y \* 3 \+ rc\.x\]/);
    expect(body).toMatch(/for \(int j = 0; j < 5; j\+\+\)/);
    expect(body.match(/paintTexel\(/g)).toHaveLength(1);
    // paintNearMixed and paintLineAround read none of their own: the ring (paintRing) holds the 3 x 3, read once.
    const fn = (name: string) => PAINT_FRAGMENT.slice(PAINT_FRAGMENT.indexOf(name), PAINT_FRAGMENT.indexOf('\n}\n', PAINT_FRAGMENT.indexOf(name)));
    expect(fn('float paintNearMixed(')).not.toContain('paintTexel(');
    expect(fn('float paintLineAround(').match(/paintTexel\(/g)).toBeNull();
    expect(fn('PaintRing paintRing(').match(/paintTexel\(/g)).toHaveLength(1);
    expect(PAINT_FRAGMENT.match(/= paintRing\(/g)).toHaveLength(2);
  });
});

describe('freeride dashes are measured along the edge', () => {
  test('the length along each edge runs on round a bend, mitred: shorter inside, longer outside', () => {
    const seg = { ...features.segments[0], difficulty: 'freeride' as const, area: false, widthM: 20.0,
      line: [0, 0, 0, 100, 0, 0, 100, 0, 100] };   // east 100 m, then south 100 m: a turn towards +z, the left side as defined
    const { count, data } = freerideDashLines({ ...features, segments: [seg] });
    expect(count).toBe(2);
    expect(Array.from(data.slice(0, 4))).toEqual([0, 0, 100, 0]);
    const h = 10 - EDGE_BAND_M / 2;
    // The inner (left) edge is 2h shorter round the corner than the outer one is longer; on the second segment u starts
    // where its projection would put the corner's perpendicular: the edge's length to the corner, less (inside) or plus h.
    expect(data[12]).toBeCloseTo(100 - 2 * h, 4);
    expect(data[13]).toBeCloseTo(100 + 2 * h, 4);
    expect(FREERIDE_MAX_SEGMENTS).toBeGreaterThanOrEqual(64);
  });
  test('past the segment cap there are no dashes at all, and the band is an even 60 % everywhere', () => {
    const piste = (n: number) => ({ ...features.segments[0], difficulty: 'freeride' as const, area: false, widthM: 20.0,
      line: Array.from({ length: n + 1 }, (_, i) => [10 * i, 0, 0]).flat() });
    const atCap = freerideDashLines({ ...features, segments: [piste(FREERIDE_MAX_SEGMENTS)] });
    expect([atCap.count, atCap.overCap]).toEqual([FREERIDE_MAX_SEGMENTS, false]);
    const over = freerideDashLines({ ...features, segments: [piste(FREERIDE_MAX_SEGMENTS - 10), piste(11)] });
    expect([over.count, over.overCap]).toEqual([0, true]);
    // The shader finds no segment then, and draws the even band.
    expect(PAINT_FRAGMENT).toMatch(/if \(bi < 0 \|\| best > 60\.0\) return 0\.6;/);
  });
});

describe('paint on steep ground', () => {
  const cos = (deg: number) => Math.cos((deg * Math.PI) / 180);
  const f5 = (v: number) => (+v.toFixed(5)).toString();
  test('infrastructure fades from 50 to 65 degrees; snow paint ends inside 65 to 75 (at 68), by the steepest slope within 10 m', () => {
    expect(PAINT_FRAGMENT).toContain(`float steep = smoothstep(${f5(cos(65))}, ${f5(cos(50))}, slopeN.y);`);
    // By the slope within 10 m (snowSlopeDeg, terrainMaterial.ts snowPaintSlope): gone at 68 degrees (the grid reads the
    // Osterfelder cliff's face at 69 to 71), softened over 4 pixels but at most 1.5 degrees (about a metre at a lip), or a
    // pixel, and never from below 65.
    expect(PAINT_FRAGMENT).toContain('vec3 terrainPaint(vec3 albedo, vec3 slopeN, float snowSlopeDeg) {');
    expect(PAINT_FRAGMENT).toMatch(/float cutSoft = clamp\(max\(min\(4\.0 \* slopeAa, 1\.5\), slopeAa\), 1e-3,\s+3\.0\);/);
    expect(PAINT_FRAGMENT).toMatch(/float strengthSnow = presence\s+\* \(1\.0 - smoothstep\(68\.0 - cutSoft, 68\.0, snowSlopeDeg\)\);/);
  });
  test('the slope rule makes no texture fetch of its own: the slope within 10 m comes with the slope here', () => {
    expect(PAINT_FRAGMENT).not.toMatch(/terrainSlopeYAround|uMapNormal/);
  });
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
    // Streets are code 7, and the shader's colour tables hold one entry per INFRA_KINDS code, streets' included.
    expect(KIND_CODE.road_street).toBe(7);
    expect(INFRA_KINDS[7]).toBe('road_street');
    expect(PAINT_FRAGMENT).toContain(`const int PAINT_INFRA_KINDS = ${INFRA_KINDS.length};`);
    expect(PAINT_FRAGMENT).toContain('const int PAINT_KIND_ROAD_STREET = 7;');
    for (const table of ['PAINT_INFRA_DAY', 'PAINT_INFRA_NIGHT', 'PAINT_MAX_PIXEL']) {
      const m = PAINT_FRAGMENT.match(new RegExp(`const (?:vec3|float) ${table}\\[(\\d+)\\] = (?:vec3|float)\\[\\]\\((.*)\\);`));
      expect(m, table).not.toBeNull();
      expect(Number(m![1]), table).toBe(INFRA_KINDS.length);
    }
    const day = PAINT_FRAGMENT.match(/const vec3 PAINT_INFRA_DAY\[\d+\] = vec3\[\]\((.*)\);/)![1].split('), ').length;
    expect(day).toBe(INFRA_KINDS.length);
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

describe('cross-country tracks', () => {
  // q: the metres across a track one screen pixel spans; from 5 cm (250 m away on a phone) to 40 m (the far valley).
  const qs = [0.05, 0.1, 0.25, 0.5, 1, 2, 4, 8, 15, 25, 40];
  // The shader's own functions, run in JavaScript: the model below is held to them, not to their text.
  const glsl = glslFunctions(PAINT_FRAGMENT,
    ['paintTrackHalf', 'paintTrackInside', 'paintTrackPeak', 'paintTrackRoom', 'paintTrackAmount', 'paintTrackReach'],
    ['PAINT_TRACK_LINE_HALF']);
  // The two models of a track's colour: the JavaScript one and the shader's.
  const models = {
    js: { amount: trackAmount, inside: trackInside, half: trackHalfWidth },
    shader: {
      amount: (e: number, half: number, q: number, linePx = (2 * half) / q, keep = 1) => glsl.paintTrackAmount(e, half, q, linePx, keep),
      inside: (linePx: number) => glsl.paintTrackInside(linePx),
      half: (q: number) => glsl.paintTrackHalf(q),
    },
  };

  test('the shader draws a track as the JavaScript model says', () => {
    for (const q of [0.03, 0.05, 0.1, 0.2, 0.3, 0.45, 0.6, 0.8, 1, 2, 5, 40]) {
      const half = trackHalfWidth(q);
      expect(glsl.paintTrackHalf(q)).toBeCloseTo(half, 9);
      for (const linePx of [1.6, 5, 10, 12, 15, 17, 20, 24, 30, (2 * half) / q]) {
        expect(glsl.paintTrackInside(linePx), `${linePx} px`).toBeCloseTo(trackInside(linePx), 9);
        for (const keep of [0, 0.5, 1]) {
          for (let e = -0.5; e <= half + 0.5; e += half / 23) {
            expect(glsl.paintTrackAmount(e, half, q, linePx, keep), `${q} m, ${linePx} px, ${e} m in`).toBeCloseTo(trackAmount(e, half, q, linePx, keep), 9);
          }
        }
      }
    }
  });

  test('far away a track is a line of one colour, no thinner than TRACK_MIN_PX pixels, the same from every mask level', () => {
    // The width drawn: the finest level's (4 m, drawn 6 m wide there), the same from every level: it takes no level.
    expect(TRACK_LINE_HALF).toBeCloseTo(PAINT_MIN_WIDTH_M.nordic / 2 - paintThresholdM('nordic', levelSpacing(MASK_LEVELS - 1)), 9);
    for (const [name, m] of Object.entries(models)) {
      for (const q of qs) {
        const half = m.half(q);
        expect(half).toBeGreaterThanOrEqual(TRACK_LINE_HALF);
        expect((2 * half) / q, `${name}: ${q} m a pixel`).toBeGreaterThanOrEqual(TRACK_MIN_PX - 1e-9);
        // Under TRACK_FAR_FULL_PX pixels wide, the whole of it is the track's colour, evenly: no beads, no band; drawn
        // from the distances (its fill, however wide a coarser level draws it, at a bend or a junction) the same.
        if ((2 * half) / q <= TRACK_FAR_FULL_PX) {
          for (let e = 0; e <= half; e += half / 16) expect(m.amount(e, half, q), `${name}: ${q} m a pixel, ${e} m in`).toBe(1);
          expect(m.inside((2 * half) / q)).toBe(1);
        }
      }
    }
    // The shader: the line's half width from the finest level's (no level in it) and the screen pixel.
    expect(PAINT_FRAGMENT).toContain(`const float PAINT_TRACK_LINE_HALF = ${TRACK_LINE_HALF.toFixed(1)};`);
  });

  test('close up a groomed surface with a quiet, soft edge: no line, nothing in its middle', () => {
    for (const [name, m] of Object.entries(models)) {
      for (const q of [0.05, 0.1, 0.2]) {
        const half = m.half(q);
        expect((2 * half) / q).toBeGreaterThanOrEqual(TRACK_FAR_NONE_PX);
        let peak = 0;
        for (let e = 0; e <= half; e += 0.01) peak = Math.max(peak, m.amount(e, half, q));
        expect(peak, `${name}: ${q} m a pixel`).toBeGreaterThan(0.3);
        expect(peak).toBeLessThanOrEqual(TRACK_EDGE_PEAK + 1e-9);
        // Soft: nothing at the drawn edge, rising over a few pixels; nothing in the middle.
        expect(m.amount(0, half, q)).toBe(0);
        expect(m.amount(half, half, q)).toBe(0);
      }
    }
    expect(trackInside(TRACK_FAR_NONE_PX)).toBe(0);
  });

  // A track's look from the far line (left) to the close look (right) as one track comes nearer: its strongest colour
  // and its colour on average across it, by the line's width on screen, every quarter pixel from 1.6 to 60 pixels.
  function handOver(m: (typeof models)['js']) {
    const rows: { linePx: number; peak: number; middle: number; mean: number; fill: number }[] = [];
    for (let linePx = TRACK_MIN_PX; linePx <= 60; linePx += 0.25) {
      const q = (2 * TRACK_LINE_HALF) / linePx;
      const half = m.half(q);
      let peak = 0;
      let sum = 0;
      const n = 600;
      for (let i = 0; i < n; i++) {
        const a = m.amount(((i + 0.5) / n) * half, half, q);
        peak = Math.max(peak, a);
        sum += a;
      }
      rows.push({ linePx: (2 * half) / q, peak, middle: m.amount(half, half, q), mean: sum / n, fill: m.inside((2 * half) / q) });
    }
    return rows;
  }

  test('from the far line to the close look a track never grows paler as it comes nearer, and changes without a step', () => {
    for (const [name, m] of Object.entries(models)) {
      const rows = handOver(m);
      const close = rows[rows.length - 1];
      expect(close.linePx).toBeGreaterThan(TRACK_FAR_NONE_PX);
      expect(rows[0].mean).toBe(1);
      for (let i = 0; i < rows.length; i++) {
        const r = rows[i];
        const at = `${name}: ${r.linePx.toFixed(2)} px`;
        // Never below the close look's strength: its strongest colour at least the close look's edge, and as much
        // colour across it as the close look holds.
        // (The strongest colour as sampled: 600 points across.)
        expect(r.peak, at).toBeGreaterThanOrEqual(TRACK_EDGE_PEAK - 1e-4);
        expect(r.mean, at).toBeGreaterThanOrEqual(close.mean - 1e-9);
        // The same thing throughout: a solid line, or edges that stand out from its middle at least as much as the
        // close look's do. Never a pale wash between the two (the far line's colour spread thin over a wide track).
        if (r.middle <= 0.5) expect(r.peak - r.middle, at).toBeGreaterThanOrEqual(TRACK_EDGE_PEAK - 1e-4);
        // Drawn from the distances (its fill only): the line's middle, never stronger than the line.
        expect(r.fill, at).toBeCloseTo(r.middle, 9);
        if (i === 0) continue;
        const p = rows[i - 1];
        // Nearer (wider on screen) never stronger: no zone paler than both ends.
        expect(r.peak, at).toBeLessThanOrEqual(p.peak + 1e-6);
        expect(r.mean, at).toBeLessThanOrEqual(p.mean + 1e-6);
        expect(r.fill, at).toBeLessThanOrEqual(p.fill + 1e-9);
        // No step: a quarter pixel wider changes it by little (the hand-over spans 20 pixels of the line's width, which
        // along a track in one view is hundreds of screen pixels).
        expect(p.peak - r.peak, at).toBeLessThan(0.04);
        expect(p.mean - r.mean, at).toBeLessThan(0.04);
      }
    }
  });

  test('where the line\'s edge band cannot be trusted it is left out, and the rest of the look stays', () => {
    for (const [name, m] of Object.entries(models)) {
      for (const linePx of [5, 12, 16, 20, 30]) {
        const q = (2 * TRACK_LINE_HALF) / linePx;
        const half = m.half(q);
        for (let e = 0; e <= half; e += half / 16) {
          // Without the band: the even inside only; with half of it, between.
          expect(m.amount(e, half, q, linePx, 0), `${name}: ${linePx} px, ${e} m in`).toBeCloseTo(trackInside(linePx), 9);
          // Its middle half is its fill alone, band or no band: where the band fades out the middle stays as it was.
          if (e >= half / 2) expect(m.amount(e, half, q, linePx, 1), `${name}: ${linePx} px, ${e} m in`).toBeCloseTo(trackInside(linePx), 9);
          const mid = m.amount(e, half, q, linePx, 0.5);
          expect(mid).toBeGreaterThanOrEqual(trackInside(linePx) - 1e-9);
          expect(mid).toBeLessThanOrEqual(m.amount(e, half, q, linePx, 1) + 1e-9);
        }
      }
    }
  });

  test('the early-out leaves room for a track drawn wide on screen, but never past the distances\' stored range', () => {
    const stored = -SDF_UNIT * SDF_ZERO;
    const hN = PAINT_MIN_WIDTH_M.nordic / 2;
    for (let px = 0.01; px < 1e4; px *= 1.1) {
      const r = trackReach(px);
      expect(glsl.paintTrackReach(px), `${px} m a pixel`).toBeCloseTo(r, 9);
      // Down to where the widest line drawn ends, as far as the stored range goes ...
      const edge = hN - trackHalfWidth(px);
      if (edge >= stored + 2) expect(r).toBeCloseTo(edge, 9);
      // ... but above the stored range's end, so where a pixel spans tens of metres the early-out still fires far from
      // any paint (the distances read there at their stored end).
      expect(r).toBeGreaterThanOrEqual(stored + 2 - 1e-9);
      // A pixel of a few metres or less: no lower than the line's own edge (the finest level's reach).
      if (px <= 2) expect(r).toBeCloseTo(hN - TRACK_LINE_HALF, 9);
    }
    expect(decodeSdf(0)).toBe(stored);
    // The early-out takes it.
    expect(PAINT_FRAGMENT).toMatch(/float reachS = min\(min\(paintReachSnow\(vMaskF\.w\), paintReachSnow\(vMaskC\.w\)\),\s+paintTrackReach\(/);
  });

  test('its colour, as the map draws it, is no piste\'s, no road\'s, railway\'s, river\'s or car park\'s, by day and at a low sun', () => {
    const others = { ...PAINT_COLOURS.edge, road: PAINT_COLOURS.road, railway: PAINT_COLOURS.railway, river: PAINT_COLOURS.river,
      parking: PAINT_COLOURS.parking };
    for (const elevation of [19, 3]) {
      const track = litColour(TRACK_COLOUR, elevation);
      for (const [name, hex] of Object.entries(others)) {
        expect(colourDistance(track, litColour(hex, elevation)), `${name} at ${elevation}°`).toBeGreaterThan(0.15);
      }
      expect(colourDistance(track, litColour(PAINT_COLOURS.groomed, elevation))).toBeGreaterThan(0.3);
    }
    // At night it still stands out from the snow, and is no brighter than the snow: unlit ground does not glow.
    const night = litColour(TRACK_COLOUR, -10);
    const snow = litColour(PAINT_COLOURS.groomed, -10);
    expect(colourDistance(night, snow)).toBeGreaterThan(0.15);
    expect(Math.max(...night)).toBeLessThanOrEqual(Math.max(...snow));
  });
});

describe('roads, the railway and car parks after sunset', () => {
  const NIGHT = -10;   // degrees: the moonlit night look (complete from -6°)
  const kinds = { road: PAINT_COLOURS.road, railway: PAINT_COLOURS.railway, parking: PAINT_COLOURS.parking, street: PAINT_COLOURS.street } as const;
  // How far each stands from night snow, as the map draws them (OKLab): at least this, where the day tones manage 0.17
  // (roads), 0.29 (railway) and 0.13 (car parks), and the car parks' night tone as far as the roads' day tone does;
  // streets nearly as far as car parks, so a town's grid still reads at night, a step lighter than the roads.
  const AT_LEAST = { road: 0.22, railway: 0.29, parking: 0.18, street: 0.17 };

  test('keep a stated contrast against night snow, in their order, and are never lighter than by day', () => {
    const snow = litColour(PAINT_COLOURS.groomed, NIGHT);
    const far = (hex: string) => colourDistance(litColour(hex, NIGHT), snow);
    for (const kind of Object.keys(kinds) as (keyof typeof kinds)[]) {
      expect(far(NIGHT_TONES[kind]), kind).toBeGreaterThanOrEqual(AT_LEAST[kind]);
      expect(far(NIGHT_TONES[kind]), `${kind}: more than its day tone at night`).toBeGreaterThan(far(kinds[kind]) + 0.01);
      // Unlit ground: darker than by day, never lighter, so nothing glows.
      const [day, night] = [litColour(kinds[kind], NIGHT), litColour(NIGHT_TONES[kind], NIGHT)];
      for (let i = 0; i < 3; i++) expect(night[i]).toBeLessThanOrEqual(day[i]);
    }
    expect(far(NIGHT_TONES.railway)).toBeGreaterThan(far(NIGHT_TONES.road));
    expect(far(NIGHT_TONES.road)).toBeGreaterThan(far(NIGHT_TONES.parking));
    // Streets are a step lighter than the roads at night too: the main roads still read as main roads (the warm grey
    // before stood 0.017 from them, the same navy).
    expect(far(NIGHT_TONES.road)).toBeGreaterThan(far(NIGHT_TONES.street) + 0.04);
    expect(colourDistance(litColour(NIGHT_TONES.street, NIGHT), litColour(NIGHT_TONES.road, NIGHT))).toBeGreaterThan(0.05);
  });

  test('streets are lighter and quieter than roads by day and at a low sun, and stand apart from car parks', () => {
    expect(luminance(PAINT_COLOURS.street)).toBeGreaterThan(luminance(PAINT_COLOURS.road) * 1.3);
    for (const elevation of [19, 3]) {
      const snow = litColour(PAINT_COLOURS.groomed, elevation);
      const far = (hex: string) => colourDistance(litColour(hex, elevation), snow);
      expect(far(PAINT_COLOURS.street), `${elevation}°`).toBeLessThan(far(PAINT_COLOURS.road) - 0.05);
      // Still a surface on the snow, not lost in it.
      expect(far(PAINT_COLOURS.street), `${elevation}°`).toBeGreaterThan(0.12);
      expect(colourDistance(litColour(PAINT_COLOURS.street, elevation), litColour(PAINT_COLOURS.parking, elevation))).toBeGreaterThan(0.035);
      // Not the houses' plaster (the tan before stood 0.028 from the strongest at a low sun) nor a snowed-in yard.
      for (const wall of WALL_COLOURS.slice(1)) {
        expect(colourDistance(litColour(PAINT_COLOURS.street, elevation), litColour(wall, elevation)), wall).toBeGreaterThan(0.04);
      }
      expect(colourDistance(litColour(PAINT_COLOURS.street, elevation), litColour(RAIL_YARD_BED, elevation))).toBeGreaterThan(0.04);
      // A grey of little colour (OKLab chroma), as the roads and car parks.
      expect(chroma(PAINT_COLOURS.street)).toBeLessThan(0.012);
    }
  });

  test('take over as the sun sets: none by day and at sunset, all of it 6° below the horizon', () => {
    const at = (deg: number) => paintNightShare((deg * Math.PI) / 180);
    expect([at(30), at(3), at(0), at(-3), at(-6), at(-20)]).toEqual([0, 0, 0, 0.5, 1, 1]);
    expect(PAINT_FRAGMENT).toContain('PAINT_INFRA[i] = mix(PAINT_INFRA_DAY[i], PAINT_INFRA_NIGHT[i], uPaintNight);');
    // Mixed only for fragments that draw paint: after the early-out, not for every terrain fragment.
    const out = PAINT_FRAGMENT.indexOf('(d.x <= reachS && dI <= reachI)) return albedo;');
    expect(out).toBeGreaterThan(0);
    expect(PAINT_FRAGMENT.indexOf('PAINT_INFRA[i] = mix(')).toBeGreaterThan(out);
  });
});

describe('a railway wider than a couple of tracks is a snowed-in yard', () => {
  test('a wide surface takes the yard look inside a dark rim; a single line or two side by side never do', () => {
    // A single 4 m line: d at most 2 m; two lines side by side (4.5 m apart): at most about 4.3 m; anywhere outside.
    for (let d = -10; d <= 4.5; d += 0.05) expect(railYard(d), `${d} m`).toBe(0);
    // A station yard: from RAIL_YARD_TO_M in from its edge all yard, in between a soft change.
    for (const d of [RAIL_YARD_TO_M, 12, 20, 32]) expect(railYard(d)).toBe(1);
    expect(railYard((RAIL_YARD_FROM_M + RAIL_YARD_TO_M) / 2)).toBeCloseTo(0.5, 9);
    expect(PAINT_FRAGMENT).toContain(`float yard = smoothstep(${RAIL_YARD_FROM_M.toFixed(1)}, ${RAIL_YARD_TO_M.toFixed(1)}, d);`);
  });

  // Pixels' kinds by column, columns -1..2 as given (the point between columns 0 and 1), each row the same; the outer
  // columns run on.
  const columns = (cols: number[]) => (c: number) => cols[Math.min(3, Math.max(0, c + 1))];
  const [RAIL, STREET, PARK] = [KIND_CODE.railway, KIND_CODE.road_street, KIND_CODE.parking];

  test('the depth inside a kind, from its share among the 5 x 5 nearest, is the distance from where the kinds meet', () => {
    // A straight edge between two kinds across columns (railway from column `edge` on): the share x pixels from it, and back.
    for (const edge of [-1, 0, 1, 2]) {
      for (let t = 0; t <= 1; t += 0.125) {
        const share = railShare((c) => (c >= edge ? RAIL : STREET), [t, 0.5]);
        const x = t - (edge - 0.5);
        if (x > 0 && x < 1.9) expect(kindDepth(share), `edge ${edge} t ${t}`).toBeCloseTo(x, 3);
      }
    }
    expect(kindDepth(0.5)).toBe(0);
    expect(kindDepth(1)).toBeCloseTo(2, 3);
    for (let s = 0.5; s < 1; s += 0.01) expect(kindDepth(s + 0.01)).toBeGreaterThan(kindDepth(s));
    // The shader's own expression.
    const glsl = glslFunctions(PAINT_FRAGMENT, ['paintKindWeight', 'paintEdgeShare', 'paintKindDepth']);
    const yard = glslFunctions(PAINT_FRAGMENT, ['paintKindWeight', 'paintEdgeShare', 'paintKindDepth', 'paintYardDepth']);
    for (let s = 0.4; s <= 1; s += 0.02) {
      expect(glsl.paintKindDepth(s)).toBeCloseTo(kindDepth(s), 6);
      for (const d of [-2, 3, 7, 20]) expect(yard.paintYardDepth(d, s, 5)).toBeCloseTo(yardDepth(d, s, 5), 6);
    }
  });

  test('a single line, or two, with streets or a car park beside it is never a yard, however deep the union of them is', () => {
    const s = 5;
    for (const [name, cols] of [['one line between streets', [STREET, RAIL, STREET, STREET]], ['two lines between streets', [STREET, RAIL, RAIL, STREET]],
      ['one line beside a car park', [PARK, RAIL, PARK, PARK]], ['two lines beside a car park', [PARK, RAIL, RAIL, PARK]]] as const) {
      for (let t = 0; t <= 1; t += 0.05) {
        const kinds = columns([...cols]);
        // Deep inside the union of the line and what lies beside it.
        for (const d of [6, 10, 20]) expect(yardAmount(d, kinds, [t, 0.5], s), `${name} t ${t} d ${d}`).toBe(0);
      }
    }
  });

  test('a yard with streets or a car park beside it keeps its bed, inside a dark rim along them too', () => {
    const s = 5;
    // All railway around: the union's depth decides, as for a yard alone.
    expect(yardAmount(20, columns([RAIL, RAIL, RAIL, RAIL]), [0.5, 0.5], s)).toBe(1);
    expect(railShare(columns([RAIL, RAIL, RAIL, RAIL]), [0.5, 0.5], s)).toBe(1);
    // The car park's (or street's) pixels end at column -1: a rim towards them, the bed further in.
    for (const other of [STREET, PARK]) {
      const kinds = columns([other, RAIL, RAIL, RAIL]);
      expect(yardAmount(20, kinds, [0, 0.5], s), 'half a pixel from the edge').toBe(0);
      expect(yardAmount(20, (c) => (c < -1 ? other : RAIL), [1, 0.5], s), 'two pixels and a half in').toBe(1);
      let last = -1;
      for (let t = 0; t <= 1; t += 0.05) {
        const y = yardAmount(20, kinds, [t, 0.5], s);
        expect(y).toBeGreaterThanOrEqual(last);
        last = y;
      }
    }
  });
});

describe('town streets', () => {
  test('are painted at the finest mask level only: a street code at level 1 or 0 reads as none', () => {
    const [l0, l1, l2] = [levelSpacing(0), levelSpacing(1), levelSpacing(2)];
    expect(knownInfraKind(KIND_CODE.road_street, l2)).toBe(KIND_CODE.road_street);
    expect(knownInfraKind(KIND_CODE.road_street, l1)).toBe(0);
    expect(knownInfraKind(KIND_CODE.road_street, l0)).toBe(0);
    for (const kind of INFRA_KINDS.filter((k) => k !== 'road_street')) expect(knownInfraKind(KIND_CODE[kind], l0)).toBe(KIND_CODE[kind]);
    // So in a level-1 sample a street covers nothing: its kind is none, and none is not drawn.
    expect(infraKindAt(() => KIND_CODE.road_street, [0.5, 0.5], l1).top).toBe(0);
    // The shader decides by the pixel size too, at every place it reads a kind.
    expect(PAINT_FRAGMENT).toContain('int paintKnownKind(int k, float s) { return k < PAINT_INFRA_KINDS && s <= PAINT_MAX_PIXEL[k] ? k : 0; }');
  });

  test('the hand-over from level 2 to level 1 fades streets out smoothly and monotonically, and ends on level 1 alone', () => {
    const glsl = glslFunctions(PAINT_FRAGMENT, ['paintStreetFade']);
    expect(streetFade(0)).toBe(1);
    expect(streetFade(1)).toBe(0);
    let last = 2;
    for (let t = 0; t <= 1.0001; t += 0.01) {
      const f = streetFade(Math.min(t, 1));
      expect(glsl.paintStreetFade(Math.min(t, 1))).toBeCloseTo(f, 9);
      expect(f).toBeLessThanOrEqual(last);
      // No step anywhere: at most a few times the even rate.
      if (last <= 1) expect(last - f).toBeLessThan(0.016);
      last = f;
    }
    // A street over snow (level 1 draws nothing there): its cover falls with the blend, never rises, and is gone at 1.
    let prev = 2;
    for (let t = 0; t <= 1.0001; t += 0.01) {
      const c = streetHandOver(1, 0, Math.min(t, 1));
      expect(c).toBeLessThanOrEqual(prev);
      prev = c;
    }
    expect(streetHandOver(1, 0, 0)).toBe(1);
    expect(streetHandOver(1, 0, 1)).toBe(0);
    // Where level 1 draws something (a main road it shows wider), that takes over, and at 1 it is level 1's alone.
    expect(streetHandOver(0.7, 0.4, 1)).toBe(0.4);
    expect(streetHandOver(0.7, 0.4, 0)).toBe(0.7);
  });

  test('far away a street is drawn no thinner than STREET_MIN_PX pixels, fainter by as much, never wider than its codes reach', () => {
    const s = levelSpacing(2);
    const drawn = PAINT_MIN_WIDTH_M.road_street / 2 - paintThresholdM('road_street', s);
    // Close up: as level 2 draws it, at full strength.
    for (const span of [0.1, 1, 3]) expect(streetLook(span)).toEqual([drawn, 1]);
    let last = 1;
    for (let span = 3; span <= 40; span += 0.5) {
      const [half, strength] = streetLook(span);
      expect(half).toBeGreaterThanOrEqual(drawn);
      if (half < 5.25 - 1e-9) expect(2 * half / span).toBeCloseTo(Math.max(STREET_MIN_PX, 2 * drawn / span), 6);
      // No wider than the street codes reach (0.75 pixel beyond its edge), less a margin.
      expect(half).toBeLessThanOrEqual(PAINT_MIN_WIDTH_M.road_street / 2 + 0.7 * s + 1e-9);
      expect(strength).toBeLessThanOrEqual(last + 1e-12);
      last = strength;
    }
    // The shader's own expressions.
    const glsl = glslFunctions(PAINT_FRAGMENT, ['paintThresholdAt', 'paintStreetHalf', 'paintStreetInk'], ['PAINT_FINEST_PIXEL']);
    for (let span = 0.1; span <= 40; span *= 1.3) {
      expect(glsl.paintStreetHalf(span)).toBeCloseTo(streetLook(span)[0], 6);
      expect(glsl.paintStreetInk(span)).toBeCloseTo(streetLook(span)[1], 6);
    }
  });
  test('give way to a road or a car park where they meet: no tan blob in a junction, no bridge lost over a river', () => {
    const [road, street, park, river] = [KIND_CODE.road_major, KIND_CODE.road_street, KIND_CODE.parking, KIND_CODE.river];
    const over = (kindAt: (c: number, r: number) => number, p: [number, number]) => {
      const k = infraKindAt(kindAt, p);
      return k.top === street ? k.share : k.second === street ? 1 - k.share : 0;
    };
    // A car park's way in: a pixel-wide street, three pixels long, between the car park (west) and a main road (east), as
    // the bake codes them by the Kurpark (2290, -2480). It is the road's or the car park's colour throughout.
    const stub = (c: number, r: number) => (c < 0 ? park : c > 0 ? road : Math.abs(r) <= 1 ? street : 0);
    for (let x = -0.5; x <= 0.5; x += 0.1) for (let z = -0.5; z <= 0.5; z += 0.1) {
      const [c, r] = [Math.floor(x), Math.floor(z)];
      expect(over((cc, rr) => stub(cc + c, rr + r), [x - c, z - r]), `${x}, ${z}`).toBeLessThan(0.5);
    }
    // A street two pixels wide whose last row lies in the road's edge row (the road: rows -3 to 0, its edge at 0.5):
    // the street's colour reaches less than 0.6 pixel into the road along its middle.
    const end = (c: number, r: number) => (r >= 0 && c >= 0 && c <= 1 ? street : r <= 0 && r >= -3 ? road : 0);
    expect(over((c, r) => end(c, r - 1), [0.5, 0.9])).toBeLessThan(0.5);
    // A street over a river keeps its bridge: rivers are not given way to.
    const bridge = (c: number) => (c >= 0 && c <= 1 ? street : river);
    expect(over(bridge, [0.5, 0.5])).toBeGreaterThan(0.7);
    // The shader weighs a street's pixels by as much where it meets those kinds, in the share alone.
    expect(STREET_GIVES_WAY).toBeGreaterThan(0.3);
    expect(STREET_GIVES_WAY).toBeLessThanOrEqual(0.6);
    expect(PAINT_FRAGMENT).toContain('kw[PAINT_KIND_ROAD_STREET] *= give;');
    // And lies under every other kind: it shows only where it outweighs them all together.
    expect(PAINT_FRAGMENT).toContain('kw[PAINT_KIND_ROAD_STREET] -= restW - maxW;');
  });
  test('give way only to what they meet: a road beyond a railway beside a street does not push the railway over it', () => {
    const [road, rail, street] = [KIND_CODE.road_minor, KIND_CODE.railway, KIND_CODE.road_street];
    // A road (columns up to -2), a railway a pixel wide (-1) and a street (0 on), as south of Farchant (3077, -7327):
    // 0.3 pixel from the street's pixel towards the railway's, nearer the street's, the street. Given way to wherever
    // the road weighed in the window at all, the railway took it, and specks of it showed inside the street.
    const band = (c: number) => (c <= -2 ? road : c === -1 ? rail : street);
    expect(kindShare(band, [-0.3, 0]).top).toBe(street);
    // Where the road meets the street, the street still gives way.
    const meets = (c: number) => (c <= -1 ? road : street);
    expect(kindShare(meets, [-0.3, 0]).top).toBe(road);
    // Smoothly as the road comes and goes in the window: the street's share never steps by more than the weights do.
    let prev = kindShare(band, [-0.6, 0]).share;
    for (let x = -0.59; x <= 0.6; x += 0.01) {
      const S = kindShare(band, [x, 0]);
      expect(Math.abs(S.share - prev), `${x}`).toBeLessThan(0.05);
      prev = S.share;
    }
    expect(PAINT_FRAGMENT).toContain('float give = mix(1.0, ');
    expect(PAINT_FRAGMENT).toContain('kt[kind] += paintPull(kind, s) * wxs[i] * wys[j] * near;');
  });
});

describe('a railway\'s lines end where its pixels end', () => {
  const [rail, street] = [KIND_CODE.railway, KIND_CODE.road_street];
  test('its edges\' lines run no further than its pixels: no dash across what lies beyond its end', () => {
    // A railway a pixel wide (column 0) up to row 0, streets either side all along.
    const end = (c: number, r: number) => (c === 0 ? (r <= 0 ? rail : 0) : Math.abs(c) <= 2 ? street : 0);
    const S = kindShare(end, [0.2, -4]);
    expect(Math.min(...S.sideTrust)).toBeGreaterThan(0.9);
    expect(Math.min(...S.sideContact)).toBe(1);
    expect(Math.max(...kindShare(end, [0.2, 2]).sideTrust)).toBe(0);
    // Fading out continuously, not at a step: nowhere faster than 0.2 per hundredth of a pixel (over a quarter metre).
    let prev = kindShare(end, [0.2, -3]).sideTrust;
    for (let z = -2.99; z <= 2; z += 0.01) {
      const t = kindShare(end, [0.2, z]).sideTrust;
      for (const i of [0, 1]) expect(Math.abs(t[i] - prev[i]), `${z}`).toBeLessThan(0.2);
      prev = t;
    }
  });
  test('its edge beside another kind runs no further than the steps it is taken from', () => {
    // A yard (columns up to 0) with a street beside it (columns 1 on) that ends at row 0: past the street's end, no
    // edge towards it (its edge there is the yard's own).
    const yard = (c: number, r: number) => (c <= 0 ? rail : r <= 0 && c <= 3 ? street : 0);
    expect(kindShare(yard, [0.5, -4]).edgeFit).toBeGreaterThan(0.9);
    expect(kindShare(yard, [0.5, 3]).edgeFit).toBe(0);
    expect(PAINT_FRAGMENT).toMatch(/smoothstep\(vec2\([^)]*\), vec2\([^)]*\), ends\)/);
  });
});

describe('a railway beside other kinds is drawn on its line', () => {
  const [rail, road, street] = [KIND_CODE.railway, KIND_CODE.road_minor, KIND_CODE.road_street];
  const s = levelSpacing(2);
  // Where the kinds change along a row r, from column c0 rightwards: the first c (bisected to 0.002 px) where top
  // differs from what it is at c0.
  const edgeAlong = (kindAt: (c: number, r: number) => number, z: number, c0: number, c1: number,
      depth: number, depthAt?: (c: number, r: number) => number) => {
    const at = (x: number) => {
      const [c, r] = [Math.floor(x), Math.floor(z)];
      return infraKindAt((cc, rr) => kindAt(cc + c, rr + r), [x - c, z - r], s, depth,
        depthAt ? (cc, rr) => depthAt(cc + c, rr + r) : undefined).top;
    };
    const k0 = at(c0);
    let [lo, hi] = [c0, c1];
    for (let i = 0; i < 40; i++) { const m = 0.5 * (lo + hi); if (at(m) === k0) lo = m; else hi = m; }
    return 0.5 * (lo + hi);
  };
  const range = (v: number[]) => Math.max(...v) - Math.min(...v);

  test('in a cell of three kinds: a railway a pixel wide between a road and a street, its edges straight where the pixels meet', () => {
    // As at (3069, -7320): road | railway | street, the railway one pixel over every two rows (c = floor(r / 2)), and
    // every three. Its edges, found from the road and from the street along a whole period of steps, measured across the
    // line through the steps (c = r / q - (q - 1) / 2q): straight within 0.02 and 0.1 pixel (0.1 and 0.5 m; a step every
    // three rows is nearly as long as the window), half a pixel either side.
    for (const [q, tol] of [[2, 0.02], [3, 0.1]]) {
      const kinds = (c: number, r: number) => { const o = c - Math.floor(r / q); return o < 0 ? road : o === 0 ? rail : street; };
      const cos = q / Math.hypot(1, q);
      const left: number[] = [];
      const right: number[] = [];
      for (let z = 0; z < 2 * q; z += 0.125) {
        const mid = z / q - (q - 1) / (2 * q);
        left.push((edgeAlong(kinds, z, mid - 2, mid, 0) - mid) * cos);
        right.push((edgeAlong(kinds, z, mid + 2, mid, 0) - mid) * cos);
      }
      expect(range(left), `left, one pixel over every ${q} rows`).toBeLessThan(tol);
      expect(range(right), `right, one pixel over every ${q} rows`).toBeLessThan(tol);
      // Where the kinds' pixels meet: half a pixel either side of the steps' line, across the cell.
      const mean = (v: number[]) => v.reduce((a, b) => a + b) / v.length;
      expect(mean(right) - mean(left)).toBeCloseTo(cos, 1);
    }
    // And the shader takes the window wherever a railway is among the four with another kind, whichever weighs most.
    expect(PAINT_FRAGMENT).toContain('bool railHere = any(equal(k, ivec4(PAINT_KIND_RAILWAY)));');
  });

  test('one pixel out of line makes no tab, no jog and no lens: a road\'s pixel in the railway\'s place', () => {
    // Road (columns up to -1) | railway a pixel wide (column 0) | street (1 on), as at the B 23 tooth (-9252, -587): a
    // road pixel takes the railway's place at row 1. Its line through the steps leaves that step out: the railway's edges
    // there lie where they lie without it, within 0.08 pixel (0.4 m; before, the window's pixels drew a lens there, then
    // a dent of 1.2 m), and the railway lies over the road's pixel.
    const band = (c: number) => (c < 0 ? road : c === 0 ? rail : street);
    const tooth = (c: number, r: number) => (c === 0 && r === 1 ? road : band(c));
    const railEdgeAlong = (kindAt: (c: number, r: number) => number, z: number, c0: number, c1: number) => {
      const isRail = (x: number) => {
        const [c, r] = [Math.floor(x), Math.floor(z)];
        return infraKindAt((cc, rr) => kindAt(cc + c, rr + r), [x - c, z - r], s, 0).top === rail;
      };
      let [lo, hi] = [c0, c1];
      for (let i = 0; i < 40; i++) { const m = 0.5 * (lo + hi); if (!isRail(m)) lo = m; else hi = m; }
      return 0.5 * (lo + hi);
    };
    for (let z = -1; z <= 3; z += 0.25) {
      for (const [c0, c1] of [[-1.5, 0.5], [1.5, 0.5]]) {
        const plain = railEdgeAlong((c) => band(c), z, c0, c1);
        expect(Math.abs(railEdgeAlong(tooth, z, c0, c1) - plain), `z ${z}, from ${c0}`).toBeLessThan(0.08);
      }
    }
  });

  test('where the railway\'s line hands a point to the kind beside it, that kind is drawn by its own share, not the railway\'s', () => {
    // Road | railway one pixel wide | street, as above: off the railway's line the point is the street's or the road's,
    // and its look (a street's edge and surface: paintYardDepth) goes by that kind's share among the pixels. The
    // railway's own share there drew light, cell-shaped patches along the line south of Farchant (p2f1-c-rail-south-
    // farchant, where the railway outweighs the others around the point).
    const kinds = (c: number, r: number) => { const o = c - Math.floor(r / 2); return o < 0 ? road : o === 0 ? rail : street; };
    let seen = 0;
    for (let z = 0; z < 4; z += 0.25) for (let x = -2; x <= 3; x += 0.25) {
      const [c, r] = [Math.floor(x), Math.floor(z)];
      const at = (cc: number, rr: number) => kinds(cc + c, rr + r);
      const p: [number, number] = [x - c, z - r];
      const S = kindShare(at, p, s);
      if (S.other === 0) continue;
      expect(S.otherOwn).toBeGreaterThanOrEqual(0);
      expect(S.otherOwn).toBeLessThanOrEqual(1);
      if (S.top === S.other) expect(S.otherOwn).toBeCloseTo(S.own, 9);
      if (S.top === rail) seen++;
    }
    expect(seen).toBeGreaterThan(0);
    // The shader: the railway's share where the railway is drawn, the other kind's where it is.
    expect(PAINT_FRAGMENT).toContain('L.ownShare = S.otherOwn;');
    expect(PAINT_FRAGMENT).toContain('S.otherOwn = S.other == PAINT_KIND_ROAD_STREET ? ownStreet : kw[S.other] / all;');
  });

  test('its edge is one statement: each side\'s line bounds the shares\' edge, never mixing the two kinds\' colours', () => {
    const u = 20;
    // A side that is a line towards another kind: the edge is on it, whatever the shares say, but takes the railway away
    // no further than RAIL_LINE_REACH inside their edge.
    const reach = RAIL_LINE_REACH * u;
    for (const share of [-64, -3, 0, 5, 64]) {
      expect(railEdge(share, [0.3 * u, 1e3], 2 * u, [1, 0], [1, 0], u))
        .toBeCloseTo(Math.min(64, Math.max(share - reach, 0.3 * u)), 9);
    }
    // No line at all: the shares' edge.
    expect(railEdge(7, [-3 * u, 1e3], 2 * u, [0, 0], [1, 0], u)).toBeCloseTo(7, 9);
    // Towards snow, no further out than RAIL_SNOW_MARGIN as the shares say.
    expect(railEdge(10, [-u, 1e3], 2 * u, [1, 0], [0, 0], u)).toBeCloseTo(-u + RAIL_SNOW_MARGIN * u, 9);
    // Across the edge, x mask pixels: the shares' edge waving about the line (its own pixels' staircase, 0.8 pixel) and
    // the line at 0. Held as a whole line, the edge changes sign once, on the line, and the blend (|e| < 1) is no wider
    // than a blend: no piece of either kind lies apart, no pale fringe. Loosened as the line weighs less, the edge lies
    // within (1 - trust) / trust pixel of the line, wherever the shares' waves put it.
    for (const trust of [0.8, 0.9, 1]) for (const phase of [0, 0.7, 1.9]) {
      let signs = 0;
      let blend = 0;
      let prev = NaN;
      for (let x = -3; x <= 3; x += 0.005) {
        const share = u * (0.8 * Math.sin(3 * x + phase) - x);
        const e = railEdge(share, [-x * u, 1e3], 2 * u, [trust, 0], [1, 0], u);
        if (!Number.isNaN(prev) && Math.sign(e) !== Math.sign(prev) && e !== 0) {
          signs++;
          expect(Math.abs(x), `trust ${trust}`).toBeLessThanOrEqual((1 - trust) / trust + 0.06);
        }
        if (Math.abs(e) < 1) blend += 0.005;
        prev = e;
      }
      if (trust === 1) {
        expect(signs).toBe(1);
        expect(blend).toBeLessThan(0.15);
      }
    }
    expect(PAINT_FRAGMENT).toContain('float railE = paintRailEdge(');
  });

  test('in a cell of the railway\'s pixels alone: a band two pixels wide beside a street keeps one width', () => {
    // Snow | railway two pixels wide, stepping one pixel every two rows | street. The cells between its two columns of
    // pixels hold the railway alone; there the band swelled and shrank with the steps.
    const kinds = (c: number, r: number) => { const o = c - Math.floor(r / 2); return o < 0 ? 0 : o <= 1 ? rail : street; };
    const depthAt = (c: number, r: number) => (c - Math.floor(r / 2) + 1) * s - 2.5;
    const edges: number[] = [];
    for (let z = 0; z < 4; z += 0.125) {
      const mid = z / 2 - 0.25 + 0.5;
      edges.push(edgeAlong(kinds, z, mid, mid + 2.5, RAIL_LINE_FROM_M + 4, depthAt) - mid);
    }
    expect(range(edges)).toBeLessThan(0.03);
    // On the line through the steps where the railway's pixels meet the street's: about 0.8 pixel across the row from the
    // band's middle.
    for (const e of edges) expect(e).toBeGreaterThan(0.75);
  });

  test('a railway pixel or two at the window\'s edge make no line: none is drawn across the street to them', () => {
    // A street, and one railway pixel (0, 2), or two side by side ((0, 2), (1, 2)), a row or two from the point. One
    // pixel has no principal axis (the shader took (0, 1) and drew the railway across the street to the point, in specks
    // on Farchant's station forecourt); two have a short one, which does not reach the point.
    for (const rails of [[[0, 2]], [[0, 2], [1, 2]]]) {
      const kinds = (c: number, r: number) => (rails.some(([a, b]) => a === c && b === r) ? rail : street);
      for (const p of [[0.2, 0.5], [0.5, 0.6], [0.8, 0.4], [0.3, 0.1]] as [number, number][]) {
        expect(infraKindAt(kinds, p, s, 0).top).toBe(street);
        if (rails.length === 1) expect(Math.max(...kindShare(kinds, p, s).sideTrust)).toBeLessThan(0.01);
      }
    }
  });

  test('a yard\'s edge is not a band: its own pixels draw it, beside a car park too', () => {
    // A railway surface many pixels wide (c <= 0) beside a car park: where they meet is where the weights say.
    const yard = (c: number) => (c <= 0 ? rail : KIND_CODE.parking);
    for (const z of [0, 0.5]) expect(edgeAlong((c) => yard(c), z, -1.5, 1.5, RAIL_LINE_FROM_M + 10)).toBeCloseTo(0.5, 2);
  });

  test('a yard\'s edge along a staircase beside a car park is drawn straight, and its dark rim at one width', () => {
    // A yard (railway, c <= floor(r / q)) beside a car park, the edge one pixel over every q rows, as the bake draws a
    // straight edge (p2-yard-600m, the rack fork's bottom rim).
    // Straight within 0.03, 0.1 and 0.4 pixel (by the kinds' shares: 0.09, 0.26 and 0.48); a step every five rows is
    // longer than the window, which sees one step at a time.
    for (const [q, tol] of [[2, 0.03], [3, 0.1], [5, 0.4]]) {
      const yard = (c: number, r: number) => (c <= Math.floor(r / q) ? rail : KIND_CODE.parking);
      const cos = q / Math.hypot(1, q);
      const edges: number[] = [];
      const rims: number[] = [];
      for (let z = 0; z < 2 * q; z += 0.125) {
        // The line through the steps' middles: c = r / q - (q - 1) / 2q + 1/2.
        const mid = z / q - (q - 1) / (2 * q) + 0.5;
        edges.push((edgeAlong(yard, z, mid - 2, mid + 2, RAIL_LINE_FROM_M + 10) - mid) * cos);
        // The yard's depth inside its own pixels a pixel in from that line, as its dark rim is drawn (paintYardDepth),
        // from its own share there (railOwnShare: a straight edge's on that line).
        const x = mid - 1 / cos;
        const [c, r] = [Math.floor(x), Math.floor(z)];
        const S = kindShare((cc, rr) => yard(cc + c, rr + r), [x - c, z - r], s);
        rims.push(kindDepth(railOwnShare(S)));
      }
      const range = (v: number[]) => Math.max(...v) - Math.min(...v);
      expect(range(edges), `one pixel over every ${q} rows`).toBeLessThan(tol);
      expect(Math.abs(edges.reduce((a, b) => a + b) / edges.length), 'on the line').toBeLessThan(0.05);
      expect(range(rims), `rim, one pixel over every ${q} rows`).toBeLessThan(Math.max(2 * tol, 0.05));
      for (const d of rims) expect(d).toBeGreaterThan(0.75);
    }
    // The shader takes the same line from the window's bits (no more fetches) and draws the yard by it.
    expect(PAINT_FRAGMENT).toContain('L0 = paintRailSide(W.x, M.xy, Q0, dir, nrm, sp0);');
    expect(PAINT_FRAGMENT).toContain('S.edgeAt = -(x ? L0.z : L1.z);');
    expect(PAINT_FRAGMENT).toContain('L.ownShare = S.edgeFit > 0.0 ? mix(S.railOwn, paintEdgeShare(clamp(-S.edgeAt, -2.0, 2.5)), S.edgeFit) : S.railOwn;');
  });

  test('where three kinds meet, the heaviest wins, never a lighter one', () => {
    // A road a pixel wide (column 1) beside a car park (column 0), a river all along the left (c < 0): near the car park's
    // pixel the four nearest are car park and road, but the river weighs more than the road.
    const [park, river] = [KIND_CODE.parking, KIND_CODE.river];
    const kinds = (c: number) => (c < 0 ? river : c === 0 ? park : c === 1 ? road : 0);
    for (const x of [0.3, 0.45, 0.55, 0.7]) {
      const at = infraKindAt((c) => kinds(c), [x, 0.5]);
      const S = kindShare((c) => kinds(c), [x, 0.5]);
      expect(at.top).toBe(S.top);
      const w = (k: number) => kindWindowWeight((c) => kinds(c), [x, 0.5], k);
      for (const k of [park, river, road]) expect(w(at.top)).toBeGreaterThanOrEqual(w(k) - 1e-12);
    }
  });
});

/** A kind's weight among the 5 x 5 pixels nearest p, at the finest level (every kind counts as it is there). */
function kindWindowWeight(kindAt: (c: number, r: number) => number, p: [number, number], k: number): number {
  const [nc, nr] = [Math.round(p[0]), Math.round(p[1])];
  let w = 0;
  for (let j = -2; j <= 2; j++) for (let i = -2; i <= 2; i++) {
    if (kindAt(nc + i, nr + j) === k) w += kindWeightOf(nc + i - p[0]) * kindWeightOf(nr + j - p[1]);
  }
  return w;
}
function kindWeightOf(y: number): number {
  const u = Math.abs(y) / 1.25;
  return u < 1 ? (4 - 6 * u * u + 3 * u ** 3) / 6 : u < 2 ? (2 - u) ** 3 / 6 : 0;
}

describe('a street\'s edges', () => {
  test('come out straight from a rippling bilinear field: its line, its half width from the cells around', () => {
    const s = levelSpacing(2);
    const glsl = glslFunctions(PAINT_FRAGMENT, ['paintStreetHalfFor', 'paintStreetFitFor', 'paintStreetPlaneFit', 'paintStreetMiss']);
    const thr = paintThresholdM('road_street', s);
    let worstFit = 0;
    let worstBilinear = 0;
    let fitted = 0;
    let all = 0;
    for (const h of [1.75, 2, 3, 4.5]) for (const deg of [7, 23, 41, 66]) for (const off of [0, 1.3, 2.9]) {
      const [ux, uz] = [Math.cos((deg * Math.PI) / 180), Math.sin((deg * Math.PI) / 180)];
      // Signed distance from the centreline, and the distance bytes the bake stores (h less it, in 0.25 m steps).
      const xAt = (px: number, pz: number) => -uz * px + ux * pz - off;
      const dAt = (c: number, r: number) => Math.round((h - Math.abs(xAt(c * s, r * s))) / SDF_UNIT) * SDF_UNIT;
      // As paintStreetCell: the cell (c, r)'s line, edge or plane (its middle's signed distance from the centreline and
      // its gradient per metre, and its half width), the best of the eight sides'; where the second fits nearly as well,
      // the one that better says the pixels (2, 0) and (0, 2) beyond the cell.
      const cell = (c: number, r: number) => {
        const d = [dAt(c, r), dAt(c + 1, r), dAt(c, r + 1), dAt(c + 1, r + 1)];
        const cands: { q: number; h: number; f: number[] }[] = [];
        for (let code = 0; code < 8; code++) {
          const g = [code & 1 ? -1 : 1, code & 2 ? -1 : 1, code & 4 ? -1 : 1];
          const hh = code === 0 ? 1000 : glsl.paintStreetHalfFor(d[0], d[1], d[2], d[3], g[0], g[1], g[2], s);
          const q = code === 0 ? glsl.paintStreetPlaneFit(d[0], d[1], d[2], d[3], s)
            : glsl.paintStreetFitFor(d[0], d[1], d[2], d[3], g[0], g[1], g[2], hh, s);
          const fc = [hh - d[0], g[0] * (hh - d[1]), g[1] * (hh - d[2]), g[2] * (hh - d[3])];
          cands.push({ q, h: hh, f: [0.25 * (fc[0] + fc[1] + fc[2] + fc[3]), (0.5 * (fc[1] - fc[0] + fc[3] - fc[2])) / s,
            (0.5 * (fc[2] - fc[0] + fc[3] - fc[1])) / s] });
        }
        cands.sort((x, y) => y.q - x.q);
        let pick = cands[0];
        if (cands[1].q > STREET_TIE * cands[0].q) {
          const miss = (k: { h: number; f: number[] }) => glsl.paintStreetMiss(k.f[0], k.f[1], k.f[2], k.h, 2, 0, s, dAt(c + 2, r))
            + glsl.paintStreetMiss(k.f[0], k.f[1], k.f[2], k.h, 0, 2, s, dAt(c, r + 2));
          if (miss(cands[1]) < miss(pick)) pick = cands[1];
        }
        return pick;
      };
      // Along the street's drawn edge (|x| = h - thr) on both sides, over 60 m.
      for (let a = -30; a <= 30; a += 0.37) for (const side of [-1, 1]) {
        const e = side * (h - thr) + off;
        const [px, pz] = [ux * a - uz * e, uz * a + ux * e];
        const [c, r] = [Math.floor(px / s), Math.floor(pz / s)];
        const [tx, tz] = [px / s - c, pz / s - r];
        const d = [dAt(c, r), dAt(c + 1, r), dAt(c, r + 1), dAt(c + 1, r + 1)];
        const bil = (d[0] * (1 - tx) + d[1] * tx) * (1 - tz) + (d[2] * (1 - tx) + d[3] * tx) * tz;
        all++;
        // The bilinear distance at the true edge should read thr: how far off it is, in metres.
        worstBilinear = Math.max(worstBilinear, Math.abs(bil - thr));
        // As paintLineAround: the four cells whose middles are nearest, each by its fit, weighted bilinearly by where
        // the point lies between their middles.
        const lo = [tx > 0.5 ? 0 : -1, tz > 0.5 ? 0 : -1];
        let [sum, inside] = [0, 0];
        for (let j = 0; j < 2; j++) for (let i = 0; i < 2; i++) {
          const off2 = [tx - lo[0] - i - 0.5, tz - lo[1] - j - 0.5];
          const w = (1 - Math.abs(off2[0])) * (1 - Math.abs(off2[1]));
          const k = cell(c + lo[0] + i, r + lo[1] + j);
          const x = k.f[0] + (k.f[1] * off2[0] + k.f[2] * off2[1]) * s;
          sum += w * k.q;
          inside += w * k.q * (k.h - Math.abs(x));
        }
        if (sum > 0.9) { fitted++; worstFit = Math.max(worstFit, Math.abs(inside / sum - thr)); }
      }
    }
    // Bilinear, the edge was off by up to half a metre (0.46 m) where the cell spans the street's middle, a tenth of a
    // pixel, scalloped with the grid; from the cells around, the edge is within 0.2 m (the distances' 0.25 m steps)
    // wherever lines fit, and they fit nearly everywhere along it.
    expect(worstBilinear).toBeGreaterThan(0.4);
    expect(worstFit).toBeLessThan(0.2);
    expect(fitted / all).toBeGreaterThan(0.9);
    // The shader draws a street alone in its cell so.
    expect(PAINT_FRAGMENT).toContain('L.lineFit = paintLineAround(b, R, t, m.w, PAINT_KIND_ROAD_STREET, e, L.lineGrad);');
    // Only where streets are drawn (paintStreetStrength: their reach and their width on screen).
    expect(PAINT_FRAGMENT).toContain('} else if (kAlone == PAINT_KIND_ROAD_STREET && paintStreetStrength > 0.0) {');
  });

  test('a surface far wider than a street goes to packed snow inside; a street keeps its tone', () => {
    const glsl = glslFunctions(PAINT_FRAGMENT, ['paintStreetSurface']);
    for (let d = 0; d <= 12; d += 0.25) expect(glsl.paintStreetSurface(d)).toBeCloseTo(streetSurface(d), 9);
    // A 9 m street reaches 4.5 m inside: none.
    expect(streetSurface(4.5)).toBe(0);
    expect(streetSurface(STREET_SNOW_FROM_M)).toBe(0);
    expect(streetSurface(STREET_SNOW_TO_M)).toBeGreaterThan(0.5);
    // By its depth inside its own pixels, as a yard's (paintYardDepth), in the street's look.
    expect(PAINT_FRAGMENT).toContain('c = mix(c, PAINT_SNOW_BANK, paintStreetSurface(d));');
    expect(PAINT_FRAGMENT).toMatch(/kind == PAINT_KIND_RAILWAY \|\| kind == PAINT_KIND_ROAD_STREET\s+\? paintYardDepth\(dy/);
  });

  test('are gone before the buildings: all gone where the far buildings are half faded, at every quality', () => {
    for (const q of Object.keys(QUALITY) as Quality[]) {
      const { buildingNear, buildingFar } = QUALITY[q];
      const [from, to] = streetReach(buildingFar);
      expect(from).toBeLessThan(to);
      // Where the buildings are half faded.
      let half = buildingFar;
      for (let d = FADE_FROM * buildingFar; d <= buildingFar; d += 1) if (farOpacity(d, buildingNear, buildingFar) >= 0.5) half = d;
      expect(to).toBeLessThanOrEqual(half + 1);
      // And the streets are full where the buildings are.
      expect(from).toBeGreaterThan(0.7 * FADE_FROM * buildingFar);
      // All gone before any node blends mask level 2 into level 1: the 2 -> 1 hand-over never meets a street.
      expect(to).toBeLessThan(morphStart(2, lodRanges(QUALITY[q].lodD0)));
    }
    expect(PAINT_FRAGMENT).toContain('(1.0 - smoothstep(uStreetReach.x, uStreetReach.y, length(vViewPosition)))');
    const renderer = readFileSync('src/terrain/terrainRenderer.ts', 'utf8');
    expect(renderer).toContain('uStreetReach: { value: new Vector2(...streetReach(QUALITY[quality].buildingFar)) }');
    // Set every frame from the quality, or from the buildings' far range as drawn where the triangle budget makes it
    // shorter (scaled only by the tests' streetReachScale, 1 otherwise).
    expect(renderer).toContain('const [from, to] = streetReach(Math.min(QUALITY[this.quality].buildingFar, this.buildingFar ?? Infinity));');
    expect(readFileSync('src/app.ts', 'utf8')).toContain('this.terrain.setBuildingFar(this.buildings.nowFar);');
    expect(renderer).toContain('this.paintUniforms.uStreetReach.value.set(from * this.streetReachScale, to * this.streetReachScale);');
    expect(renderer).toContain('streetReachScale = 1;');
  });
});

describe('the hand-over from a finer mask level to a coarser one', () => {
  test('the shader\'s own composition: the morphed drawing where both levels draw, the two levels cross-fading where only the finer does', () => {
    const glsl = glslFunctions(PAINT_FRAGMENT, ['paintHandOver', 'paintStreetFade']);
    for (const z of [0, 0.3, 1]) for (let t = 0; t <= 1.0001; t += 0.05) {
      const keep = glsl.paintStreetFade(t);
      // A piece over snow (the coarser level draws nothing): falls with the blend, never rises, nothing at its end.
      expect(glsl.paintHandOver(0.6, 1, 0, keep, z)).toBeCloseTo((1 - z) * 0.6 + z * streetHandOver(1, 0, t), 9);
    }
    for (const z of [0.5, 1]) {
      let prev = 2;
      for (let t = 0; t <= 1.0001; t += 0.01) {
        const c = glsl.paintHandOver(1, 1, 0, glsl.paintStreetFade(Math.min(t, 1)), z);
        expect(c).toBeLessThanOrEqual(prev + 1e-12);
        prev = c;
      }
      // At the blend's end the coarser level's drawing alone (where the piece is all of the point).
      expect(glsl.paintHandOver(0.7, 0.9, 0.2, glsl.paintStreetFade(1), 1)).toBeCloseTo(0.2, 9);
    }
    // Composed per channel, premultiplied colour and cover alike.
    expect(PAINT_FRAGMENT).toContain('paintHandOver(drawn.a, fine.a, coarse.a, keep, z)');
  });

  test('any kind the finer level draws and the coarser does not takes it, not only streets', () => {
    // A street only where it is drawn at all (within the streets' reach, which ends before any 2 -> 1 band begins).
    expect(PAINT_FRAGMENT).toContain('z = max(paintStreetStrength > 0.0 ? F.street : 0.0, fineOn * (1.0 - coarseOn));');
    // The morphed drawing is not made where it is not used.
    expect(PAINT_FRAGMENT).toContain('vec4 drawn = z < 1.0 ? paintInfraDraw(');
  });
});

describe('an infrastructure kind this build does not know', () => {
  test('draws nothing: its code reads as none, never past the shader\'s tables', () => {
    for (let code = 0; code < 16; code++) expect(knownInfraKind(code)).toBe(code < INFRA_KINDS.length ? code : 0);
    // Code 7 (streets) is known; the first code past the table is not.
    expect(knownInfraKind(7)).toBe(7);
    expect(knownInfraKind(INFRA_KINDS.length)).toBe(0);
    // Every kind the shader reads goes through paintKnownKind, besides the decoding itself.
    const body = PAINT_FRAGMENT.replace(MASK_CODE_GLSL, '');
    const reads = body.match(/paintInfraKind\(/g) ?? [];
    const guarded = body.match(/paintKnownKind\((raw\.[xyzw]|paintInfraKind\()/g) ?? [];
    expect(reads.length).toBe(6);
    expect(guarded.length).toBe(6);
    // Where it shares a cell with a known kind, the known one fades out towards it as towards none.
    expect(PAINT_FRAGMENT).toContain('cover *= strength * (1.0 - mix(F.infraUnknown, C.infraUnknown, k));');
  });
});

describe('the paint reads three\'s vViewPosition', () => {
  test('the terrain is a MeshStandardMaterial, whose program declares the varying the paint stage reads', () => {
    const meta = { format: 'garmisch-map-2', W: 4, H: 4, mPerPx: 10, originE: 0, originN: 0, utmZone: 32, minElev: 0, maxElev: 10,
      source: 'test' } as const;
    const hf = new Heightfield(meta, new Uint16Array(16));
    const tex = new DataArrayTexture(new Uint8Array(4), 1, 1, 1);
    const cdlod: CdlodUniforms = { uHeights: { value: tex }, uNormals: { value: tex }, uEye: { value: { x: 0, y: 0, z: 0 } },
      uEyeLift: { value: 0 }, uNow: { value: 0 }, uGrid: { value: 0 }, uFloorY: { value: 0 } };
    const one = new DataTexture(new Uint8Array(4), 1, 1);
    const paint: PaintUniforms = { uMasks: { value: tex }, uPaintInfo: { value: one }, uPaintDetail: { value: 1 }, uPaintNight: { value: 0 },
      uStreetReach: { value: new Vector2(4500, 5550) },
      uFreeride: { value: one }, uFreerideCount: { value: 0 }, uPickRing: { value: new Vector4() }, uPickRingPx: { value: new Vector3() } };
    const material = createTerrainMaterial(hf, cdlod, { normal: one, cover: one }, null, paint);
    expect(material).toBeInstanceOf(MeshStandardMaterial);
    const shader = { uniforms: {}, vertexShader: ShaderLib.standard.vertexShader, fragmentShader: ShaderLib.standard.fragmentShader };
    material.onBeforeCompile(shader as unknown as WebGLProgramParametersWithUniforms, undefined as never);
    for (const program of [shader.vertexShader, shader.fragmentShader]) expect(program).toMatch(/varying vec3 vViewPosition;/);
    expect(shader.fragmentShader).toContain('length(vViewPosition)');
    // The paint stage declares none of its own: it is three's.
    expect(PAINT_FRAGMENT).not.toMatch(/varying\s+vec3\s+vViewPosition/);
  });
});
