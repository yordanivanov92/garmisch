// The ground-paint geometry (tools/bake/lib/sdf.ts) on synthetic shapes: exact distances, the union of overlapping
// shapes, and which code each channel of a pixel gets (snow: paint id; infrastructure: INFRA_KINDS code).
import { describe, expect, test } from 'vitest';
import { INFRA_KINDS, MASK_SAMPLES, PAINT_MIN_WIDTH_M, SDF_UNIT, SDF_ZERO, maskInfraKind, maskSnowId, paintThresholdM } from '../../src/data/formats';
import { MaskPainter, idReachM, polygonDistance, polylineDistance, sdfByte, type PaintShape, type Pt } from '../../tools/bake/lib/sdf';

const P = (x: number, z: number): Pt => ({ x, z });
const square = (x0: number, z0: number, x1: number, z1: number): Pt[] => [P(x0, z0), P(x1, z0), P(x1, z1), P(x0, z1), P(x0, z0)];
/** Pixel (c, r) of a painted tile, c, r ∈ [−1, 256]: [snowId, infraKind, sdfSnow, sdfInfra]. */
const pixel = (mask: Uint8Array, c: number, r: number): [number, number, number, number] => {
  const k = 4 * ((r + 1) * MASK_SAMPLES + c + 1);
  return [maskSnowId(mask[k], mask[k + 1]), maskInfraKind(mask[k + 1]), mask[k + 2], mask[k + 3]];
};
const code = (kind: (typeof INFRA_KINDS)[number]): number => INFRA_KINDS.indexOf(kind);
const [ROAD_MAJOR, ROAD_MINOR, RAILWAY, RIVER, LAKE, PARKING] = [1, 2, 3, 4, 5, 6];
const S = 5;   // level-2 pixel size

describe('distances', () => {
  test('polygon with a hole', () => {
    const outer = square(0, 0, 100, 100);
    const hole = square(40, 40, 60, 60);
    expect(polygonDistance(P(20, 50), outer, [hole])).toBeCloseTo(20, 9);
    expect(polygonDistance(P(35, 50), outer, [hole])).toBeCloseTo(5, 9);
    expect(polygonDistance(P(50, 50), outer, [hole])).toBeCloseTo(-10, 9);
    expect(polygonDistance(P(-5, 50), outer, [hole])).toBeCloseTo(-5, 9);
    expect(polygonDistance(P(103, 104), outer, [hole])).toBeCloseTo(-5, 9);
    // Either ring orientation gives the same answer, and an open ring is closed.
    expect(polygonDistance(P(20, 50), [...outer].reverse(), [[...hole].reverse()])).toBeCloseTo(20, 9);
    expect(polygonDistance(P(20, 50), outer.slice(0, 4), [hole.slice(0, 4)])).toBeCloseTo(20, 9);
  });

  test('polyline', () => {
    const line = [P(0, 0), P(100, 0), P(100, 100)];
    expect(polylineDistance(P(50, 10), line)).toBeCloseTo(10, 9);
    expect(polylineDistance(P(110, 50), line)).toBeCloseTo(10, 9);
    expect(polylineDistance(P(-3, 4), line)).toBeCloseTo(5, 9);
    expect(polylineDistance(P(105, -5), line)).toBeCloseTo(Math.SQRT2 * 5, 9);
    expect(polylineDistance(P(7, 7), [P(3, 4)])).toBeCloseTo(5, 9);
  });

  test('sdf bytes', () => {
    expect(sdfByte(0)).toBe(SDF_ZERO);
    expect(sdfByte(1)).toBe(SDF_ZERO + 1 / SDF_UNIT);
    expect(sdfByte(-0.125)).toBe(SDF_ZERO);        // rounded half up
    expect(sdfByte(100)).toBe(255);
    expect(sdfByte(-100)).toBe(0);
  });
});

describe('painting a tile', () => {
  const area = (id: number, kind: PaintShape['kind'], rings: Pt[][]): PaintShape => ({ id, kind, rings });
  const ribbon = (id: number, kind: PaintShape['kind'], line: Pt[], widthM: number): PaintShape => ({ id, kind, lines: [line], halfWidth: widthM / 2 });

  test('the code table and accessors', () => {
    expect(INFRA_KINDS).toEqual(['none', 'road_major', 'road_minor', 'railway', 'river', 'lake', 'parking']);
    expect([code('road_major'), code('road_minor'), code('railway'), code('river'), code('lake'), code('parking')])
      .toEqual([ROAD_MAJOR, ROAD_MINOR, RAILWAY, RIVER, LAKE, PARKING]);
    expect(maskSnowId(0xa0, 0x5f)).toBe(0xfa0);
    expect(maskInfraKind(0x5f)).toBe(5);
  });

  test('id is set up to 0.75 px outside an edge', () => {
    // Pixel 40 is centred at x = 202.5. An edge at 199 lies 0.7 px from it, an edge at 198.5 0.8 px. (A lake: an outline
    // kind, whose drawing threshold is 0, so its ids reach the brief's 0.75 px.)
    const near = new MaskPainter([area(3, 'lake', [square(100, 100, 199, 300)])]).paint(0, 0, S);
    const far = new MaskPainter([area(3, 'lake', [square(100, 100, 198.5, 300)])]).paint(0, 0, S);
    expect(pixel(near, 39, 40)).toEqual([0, LAKE, 0, sdfByte(1.5)]);
    expect(pixel(near, 40, 40)).toEqual([0, LAKE, 0, sdfByte(-3.5)]);
    expect(pixel(near, 41, 40)).toEqual([0, 0, 0, sdfByte(-8.5)]);
    expect(pixel(far, 40, 40)).toEqual([0, 0, 0, sdfByte(-4)]);
    expect(pixel(far, 39, 40)[1]).toBe(LAKE);
    // Inside deeper than 32 m the distance saturates; far outside it is 0.
    expect(pixel(near, 30, 40)[3]).toBe(255);
    expect(pixel(near, 200, 200)).toEqual([0, 0, 0, 0]);
  });

  test('thin kinds carry their ids as far as the drawing rule paints, plus half a pixel diagonal', () => {
    // A 4 m track at level 0 (20 m pixels) is painted down to −10 m: its ids reach 10 + 14.14 m outside its edge.
    expect(idReachM('nordic', 20)).toBeCloseTo(10 + 10 * Math.SQRT2, 9);
    expect(idReachM('lake', 20)).toBe(15);
    // Pixel (c, 5) of a tile at the origin is centred at x = 20c + 10. A track along x = 96 has its edge 24 m from pixel
    // 3 (x = 70): the id is there. Along x = 96.3 the edge is 24.3 m away: no id.
    const at96 = new MaskPainter([ribbon(9, 'nordic', [P(96, -500), P(96, 5000)], 4)]).paint(0, 0, 20);
    const at963 = new MaskPainter([ribbon(9, 'nordic', [P(96.3, -500), P(96.3, 5000)], 4)]).paint(0, 0, 20);
    expect(pixel(at96, 3, 5)).toEqual([9, 0, sdfByte(-24), 0]);
    expect(pixel(at963, 3, 5)).toEqual([0, 0, sdfByte(-24.3), 0]);
    expect(pixel(at963, 4, 5)[0]).toBe(9);
  });

  test('drawing threshold per kind and pixel size', () => {
    expect(paintThresholdM('nordic', 20)).toBe(-10);       // 4 m line, level 0
    expect(paintThresholdM('road_minor', 10)).toBe(-2.75); // 6.5 m line, level 1
    expect(paintThresholdM('road_major', 5)).toBe(0);      // 9 m line, level 2: 1.8 px wide, its true edge
    expect(paintThresholdM('lake', 20)).toBe(0);
    expect(PAINT_MIN_WIDTH_M.piste).toBe(5);
    // The most negative threshold lies inside the stored range.
    expect(Math.min(...(['piste', 'nordic', 'railway', 'road_major', 'road_minor', 'river'] as const).map((k) => paintThresholdM(k, 20))))
      .toBeGreaterThan(-SDF_ZERO * SDF_UNIT);
  });

  test('aprons: pixel −1 and 256 lie where the neighbours\' pixels 255 and 0 lie', () => {
    const painter = new MaskPainter([ribbon(7, 'road_minor', [P(-100, 37), P(3000, 41)], 6.5)]);
    const a = painter.paint(0, 0, S);
    const b = painter.paint(256 * S, 0, S);
    for (let r = -1; r <= 256; r++) {
      expect(pixel(a, 256, r)).toEqual(pixel(b, 0, r));
      expect(pixel(a, 255, r)).toEqual(pixel(b, -1, r));
    }
    // Pixel (256, 6) of the first tile is centred at (1282.5, 32.5), about 3 m outside the road: it carries the road's id.
    expect(pixel(a, 256, 6)).toEqual([0, ROAD_MINOR, 0, sdfByte(3.25 - polylineDistance(P(1282.5, 32.5), [P(-100, 37), P(3000, 41)]))]);
  });

  test('a ribbon mapped over an area makes one surface: the distance is to the edge of the union', () => {
    // Two crossing ribbons 10 m wide: at the crossing the nearest edge is the corner (5, 5), 7.07 m away; the larger
    // of the two ribbons' own distances would say 5 m.
    const cross = new MaskPainter([ribbon(1, 'piste', [P(-200, 0), P(200, 0)], 10), ribbon(2, 'piste', [P(0, -200), P(0, 200)], 10)]);
    const m = cross.paint(-10.5 * S, -10.5 * S, S);   // pixel (10, 10) is centred on (0, 0)
    expect(pixel(m, 10, 10)[2]).toBe(sdfByte(Math.hypot(5, 5)));
    // Two areas sharing an edge: no seam along it.
    const pair = new MaskPainter([area(1, 'piste', [square(0, 0, 50, 50)]), area(2, 'piste', [square(50, 0, 100, 50)])]);
    const q = pair.paint(-2.5, -2.5, S);              // pixel (c, r) is centred on (5c, 5r)
    for (let r = 1; r < 10; r++) expect(pixel(q, 10, r)[2], `row ${r}`).toBe(sdfByte(Math.min(5 * r, 50 - 5 * r)));
    // A line over an area of the same slope: the area's edge inside the ribbon leaves no trace.
    const slope = new MaskPainter([area(1, 'piste', [square(0, 0, 40, 200)]), ribbon(2, 'piste', [P(20, 100), P(20, 400)], 30)]);
    const s = slope.paint(-2.5, -2.5, S);
    // At (20, 200), on the area's bottom edge in the middle of the ribbon, the nearest edge is the ribbon's (15 m).
    expect(pixel(s, 4, 40)[2]).toBe(sdfByte(15));
    // At (10, 195) the nearest union edge is the corner where the ribbon leaves the area, (5, 200), 7.07 m away, not
    // the area's bottom edge straight below (5 m), which lies inside the ribbon.
    expect(pixel(s, 2, 39)[2]).toBe(sdfByte(Math.hypot(5, 5)));
  });

  test('deepest inside wins among pistes; each channel keeps its own code; infrastructure in its order', () => {
    const painter = new MaskPainter([
      area(1, 'piste', [square(0, 0, 100, 100)]),
      ribbon(2, 'piste', [P(90, -50), P(90, 150)], 30),
      ribbon(3, 'nordic', [P(-50, 50), P(300, 50)], 4),
      ribbon(14, 'road_minor', [P(-50, 150), P(300, 150)], 6.5),
      ribbon(15, 'road_major', [P(200, -50), P(200, 300)], 9),
      ribbon(16, 'railway', [P(220, -50), P(220, 300)], 4),
      area(17, 'lake', [square(205, 170, 300, 300)]),
    ]);
    const m = painter.paint(-2.5, -2.5, S);
    const at = (x: number, z: number) => pixel(m, x / S, z / S);
    expect(at(20, 20)[0]).toBe(1);                       // deep in the area
    expect(at(95, 20)[0]).toBe(2);                       // near the area's edge, in the middle of the ribbon
    expect(at(50, 50)[0]).toBe(1);                       // nordic track under the piste
    expect(at(150, 50).slice(0, 2)).toEqual([3, 0]);     // nordic track alone
    expect(at(90, 150).slice(0, 2)).toEqual([2, ROAD_MINOR]);   // piste over the road: both kept
    expect(at(150, 150).slice(0, 2)).toEqual([0, ROAD_MINOR]);
    expect(at(200, 150).slice(0, 2)).toEqual([0, ROAD_MAJOR]);  // major over minor
    expect(at(200, 50).slice(0, 2)).toEqual([3, ROAD_MAJOR]);   // the nordic track over the major road: both kept
    expect(at(220, 200)[1]).toBe(RAILWAY);               // railway over the lake
    expect(at(260, 250)).toEqual([0, LAKE, 0, 255]);     // 40 m from the lake's shore
    expect(at(290, 250)).toEqual([0, LAKE, 0, sdfByte(10)]);
    // The railway's edges inside the lake are not edges of the infrastructure union.
    expect(at(225, 250)[3]).toBe(sdfByte(Math.min(225 - 205, 300 - 250)));
  });

  test('a loipe beside a road keeps its snow id on the pixels the road is drawn on', () => {
    // Level 2: a 4 m loipe along z = 50 (edge z = 52) and a 6.5 m road along z = 55.25 (edge z = 52). Pixel row 10 is
    // centred at z = 52.5: inside the road, 0.5 m outside the loipe, whose fragments the rule paints down to −1 m.
    // Both codes are needed there. Row 11 (z = 57.5) lies 5.5 m from the loipe, beyond its reach (4.54 m).
    const painter = new MaskPainter([ribbon(5, 'nordic', [P(-100, 50), P(2000, 50)], 4), ribbon(20, 'road_minor', [P(-100, 55.25), P(2000, 55.25)], 6.5)]);
    const m = painter.paint(0, 0, S);
    for (let c = 0; c < 256; c++) {
      expect(pixel(m, c, 10).slice(0, 2), `column ${c}`).toEqual([5, ROAD_MINOR]);
      expect(pixel(m, c, 9).slice(0, 2), `column ${c}`).toEqual([5, 0]);
      expect(pixel(m, c, 11).slice(0, 2), `column ${c}`).toEqual([0, ROAD_MINOR]);
    }
  });

  test('rivers, lakes and parking: codes 4 to 6 in their order', () => {
    // A parking area on a river polygon on a lake; a river line (14 m) off to one side. Parking over river over lake.
    const painter = new MaskPainter([
      area(20, 'lake', [square(0, 0, 400, 400)]),
      area(21, 'river', [square(100, 0, 200, 400)]),
      area(22, 'parking', [square(150, 150, 250, 250)]),
      ribbon(23, 'river', [P(600, -50), P(600, 500)], 14),
    ]);
    const m = painter.paint(-2.5, -2.5, S);
    const at = (x: number, z: number) => pixel(m, x / S, z / S);
    expect(at(50, 50).slice(0, 2)).toEqual([0, LAKE]);
    expect(at(120, 50).slice(0, 2)).toEqual([0, RIVER]);
    expect(at(170, 200).slice(0, 2)).toEqual([0, PARKING]);
    expect(at(230, 200).slice(0, 2)).toEqual([0, PARKING]);
    expect(at(300, 50).slice(0, 2)).toEqual([0, LAKE]);
    expect(at(600, 200)).toEqual([0, RIVER, 0, sdfByte(7)]);
    expect(at(610, 200)).toEqual([0, RIVER, 0, sdfByte(-3)]);   // 3 m outside: still within 0.75 px
    // A snow id above 255 shares byte 1 with the infrastructure code.
    const high = new MaskPainter([area(4000, 'piste', [square(0, 0, 100, 100)]), area(30, 'parking', [square(0, 0, 100, 100)])]).paint(-2.5, -2.5, S);
    expect(pixel(high, 10, 10).slice(0, 2)).toEqual([4000, PARKING]);
    expect(() => new MaskPainter([area(4096, 'piste', [square(0, 0, 10, 10)])])).toThrow(/1\.\.4095/);
  });

  test('no single-pixel ids where tracks of one kind share pixels', () => {
    // Six loipen 4.5 m apart, diagonal across 20 m pixels: the deepest track changes from pixel to pixel. Snow ids
    // are per track; railways in the same place all carry one kind code.
    const lines = [0, 1, 2, 3, 4, 5].map((k) => [P(-100, -100 + 4.5 * k * Math.SQRT2), P(2000, 1700 + 4.5 * k * Math.SQRT2)]);
    const painter = new MaskPainter([...lines.map((l, k) => ribbon(10 + k, 'nordic', l, 4)), ...lines.map((l, k) => ribbon(20 + k, 'railway', l, 4))]);
    const m = painter.paint(0, 0, 20);
    expect(painter.cleaned).toBeGreaterThan(0);
    expect(painter.cleanedInfra).toBe(0);
    let inside = 0;
    for (let r = 0; r < 256; r++) {
      for (let c = 0; c < 256; c++) {
        const [id, kind, snow, infra] = pixel(m, c, r);
        if (infra >= SDF_ZERO) expect(kind).toBe(RAILWAY);
        if (id === 0 || snow < SDF_ZERO) continue;
        inside++;
        const around = [-1, 0, 1].flatMap((dr) => [-1, 0, 1].filter((dc) => dr || dc).map((dc) => pixel(m, c + dc, r + dr)[0]));
        expect(around, `pixel (${c}, ${r})`).toContain(id);
      }
    }
    expect(inside).toBeGreaterThan(50);
  });
});
