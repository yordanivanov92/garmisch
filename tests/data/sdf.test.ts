// The ground-paint geometry (tools/bake/lib/sdf.ts) on synthetic shapes: exact distances, the union of overlapping
// shapes, and which code each channel of a pixel gets (snow: paint id; infrastructure: INFRA_KINDS code).
import { describe, expect, test } from 'vitest';
import { INFRA_KINDS, MASK_SAMPLES, PAINT_MIN_WIDTH_M, SDF_UNIT, SDF_ZERO, maskInfraKind, maskSnowId, paintThresholdM, paintedAt } from '../../src/data/formats';
import { MaskPainter, idReachM, polygonDistance, polylineDistance, sdfByte, type PaintShape, type Pt } from '../../tools/bake/lib/sdf';

const P = (x: number, z: number): Pt => ({ x, z });
const square = (x0: number, z0: number, x1: number, z1: number): Pt[] => [P(x0, z0), P(x1, z0), P(x1, z1), P(x0, z1), P(x0, z0)];
/** Pixel (c, r) of a painted tile, c, r ∈ [−1, 256]: [snowId, infraKind, sdfSnow, sdfInfra]. */
const pixel = (mask: Uint8Array, c: number, r: number): [number, number, number, number] => {
  const k = 4 * ((r + 1) * MASK_SAMPLES + c + 1);
  return [maskSnowId(mask[k], mask[k + 1]), maskInfraKind(mask[k + 1]), mask[k + 2], mask[k + 3]];
};
const code = (kind: (typeof INFRA_KINDS)[number]): number => INFRA_KINDS.indexOf(kind);
const [ROAD_MAJOR, ROAD_MINOR, RAILWAY, RIVER, LAKE, PARKING, STREET] = [1, 2, 3, 4, 5, 6, 7];
const S = 5;   // level-2 pixel size

/**
 * Samples (3 x 3 a pixel over the core) the drawing rule leaves undrawn although all 8 samples around are drawn, in pixel
 * coordinates: the nearest pixel's infrastructure code, drawn where the bilinear sdfInfra exceeds its kind's threshold.
 */
function enclosedUndrawn(m: Uint8Array, s: number): string[] {
  const K = 3;
  const v = (c: number, r: number) => (pixel(m, Math.max(-1, Math.min(256, c)), Math.max(-1, Math.min(256, r)))[3] - SDF_ZERO) * SDF_UNIT;
  const drawn = (a: number, b: number): boolean => {
    const u = a / K, w = b / K, i = Math.floor(u), j = Math.floor(w), fu = u - i, fv = w - j;
    const k = pixel(m, Math.round(u), Math.round(w))[1];
    const f = (v(i, j) * (1 - fu) + v(i + 1, j) * fu) * (1 - fv) + (v(i, j + 1) * (1 - fu) + v(i + 1, j + 1) * fu) * fv;
    return k !== 0 && f > paintThresholdM(INFRA_KINDS[k], s);
  };
  const out: string[] = [];
  for (let b = 0; b < 256 * K; b++) {
    for (let a = 0; a < 256 * K; a++) {
      if (drawn(a, b)) continue;
      let enclosed = true;
      for (let db = -1; db <= 1 && enclosed; db++) for (let da = -1; da <= 1; da++) if ((da || db) && !drawn(a + da, b + db)) { enclosed = false; break; }
      if (enclosed) out.push(`(${(a / K).toFixed(2)}, ${(b / K).toFixed(2)})`);
    }
  }
  return out;
}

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
    // Codes never change: road_street was appended as 7.
    expect(INFRA_KINDS).toEqual(['none', 'road_major', 'road_minor', 'railway', 'river', 'lake', 'parking', 'road_street']);
    expect([code('road_major'), code('road_minor'), code('railway'), code('river'), code('lake'), code('parking'), code('road_street')])
      .toEqual([ROAD_MAJOR, ROAD_MINOR, RAILWAY, RIVER, LAKE, PARKING, STREET]);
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
    // Two crossing ribbons 10 m wide: at the crossing the nearest edge of the union is the corner (5, 5), 7.07 m away;
    // the larger of the two ribbons' own distances would say 5 m. The closing (as drawn at level 2: pistes 0.5 m wider,
    // rho 3.75 m) rounds the four concave corners with arcs about (9.25, 9.25), so the crossing reads its distance to
    // the closed union less the piste's margin: 9.25√2 − 3.75 − 0.5 m.
    const cross = new MaskPainter([ribbon(1, 'piste', [P(-200, 0), P(200, 0)], 10), ribbon(2, 'piste', [P(0, -200), P(0, 200)], 10)]);
    const m = cross.paint(-10.5 * S, -10.5 * S, S);   // pixel (10, 10) is centred on (0, 0)
    expect(pixel(m, 10, 10)[2]).toBe(sdfByte(9.25 * Math.SQRT2 - 3.75 - 0.5));
    expect(pixel(m, 13, 10)[2]).toBe(sdfByte(5));      // (15, 0): beyond the corners, the ribbon's own distance
    // Two areas sharing an edge: no seam along it.
    const pair = new MaskPainter([area(1, 'piste', [square(0, 0, 50, 50)]), area(2, 'piste', [square(50, 0, 100, 50)])]);
    const q = pair.paint(-2.5, -2.5, S);              // pixel (c, r) is centred on (5c, 5r)
    for (let r = 1; r < 10; r++) expect(pixel(q, 10, r)[2], `row ${r}`).toBe(sdfByte(Math.min(5 * r, 50 - 5 * r)));
    // A line over an area of the same slope: the area's edge inside the ribbon leaves no trace.
    const slope = new MaskPainter([area(1, 'piste', [square(0, 0, 40, 200)]), ribbon(2, 'piste', [P(20, 100), P(20, 400)], 30)]);
    const s = slope.paint(-2.5, -2.5, S);
    // The area's bottom edge inside the ribbon leaves no trace: the nearest edges are the ribbon's and the concave
    // corners where it leaves the area, (5, 200) and (35, 200). As drawn (0.5 m wider) and closed (rho 3.75 m) the corner
    // at (4.5, 200.5) is rounded by an arc about (0.75, 204.25); a pixel reads its distance to that, less the margin.
    // At (20, 200), in the middle of the ribbon: 15.46 m (the ribbon's edge alone would say 15 m).
    const arc = (x: number, z: number) => Math.hypot(x - 0.75, z - 204.25) - 3.75 - 0.5;
    expect(pixel(s, 4, 40)[2]).toBe(sdfByte(arc(20, 200)));
    // At (10, 195): 8.83 m, not the area's bottom edge straight below (5 m), which lies inside the ribbon.
    expect(pixel(s, 2, 39)[2]).toBe(sdfByte(arc(10, 195)));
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
    // The railway's edges inside the lake are not edges of the infrastructure union, and the 0.5 m gap between the
    // major road (edge x = 204.5) and the lake (x = 205) is closed: the nearest edge is the road's far side.
    expect(at(225, 250)[3]).toBe(sdfByte(Math.min(225 - 195.5, 300 - 250)));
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

describe('closing gaps in the infrastructure union', () => {
  const area = (id: number, kind: PaintShape['kind'], rings: Pt[][]): PaintShape => ({ id, kind, rings });
  const ribbon = (id: number, kind: PaintShape['kind'], line: Pt[], widthM: number): PaintShape => ({ id, kind, lines: [line], halfWidth: widthM / 2 });
  /** Metres of a sdf byte. */
  const metres = (b: number) => (b - SDF_ZERO) * SDF_UNIT;
  /** Where the bilinear sdf along row r crosses zero between pixels c and c + 1 (pixel centres at x0 + (c + 0.5) s). */
  const crossing = (m: Uint8Array, c: number, r: number, x0: number, s: number) => {
    const a = metres(pixel(m, c, r)[3]), b = metres(pixel(m, c + 1, r)[3]);
    return x0 + (c + 0.5) * s + (s * a) / (a - b);
  };

  test('two parallel bars 0.8 px apart: no negative sample between them', () => {
    // Level 2 (5 m pixels): car parks x ∈ [0, 100.5] and [104.5, 300]; pixel 20 is centred at x = 102.5, in the gap.
    const m = new MaskPainter([area(1, 'parking', [square(0, 0, 100.5, 400)]), area(2, 'parking', [square(104.5, 0, 300, 400)])]).paint(0, 0, S);
    for (let r = 5; r < 75; r++) {
      for (let c = 15; c < 26; c++) expect(metres(pixel(m, c, r)[3]), `pixel (${c}, ${r})`).toBeGreaterThan(0);
      expect(pixel(m, 20, r)[1], `row ${r}`).toBe(PARKING);
    }
  });

  test('two parallel bars 2.5 px apart: the gap stays, at its true width within half a pixel', () => {
    for (const s of [5, 10, 20]) {
      const gap = 2.5 * s;
      const m = new MaskPainter([area(1, 'parking', [square(-500, 0, 100, 4000)]), area(2, 'parking', [square(100 + gap, 0, 2000, 4000)])]).paint(0, 0, s);
      const r = Math.round(1000 / s);
      // The pixels in the gap keep their exact distances (to the nearer bar).
      for (let c = 0; c < 256; c++) {
        const x = (c + 0.5) * s;
        if (x <= 100 || x >= 100 + gap) continue;
        expect(metres(pixel(m, c, r)[3]), `s ${s}, pixel ${c}`).toBeCloseTo(-Math.min(x - 100, 100 + gap - x), 1);
      }
      const left = Math.floor(100 / s - 0.5), right = Math.floor((100 + gap) / s - 0.5);
      const width = crossing(m, right, r, 0, s) - crossing(m, left, r, 0, s);
      expect(Math.abs(width - gap), `s ${s}`).toBeLessThanOrEqual(s / 2);
    }
  });

  test('an isolated bar and road keep their edges (moved by less than 0.1 px)', () => {
    for (const s of [5, 10, 20]) {
      const bar = new MaskPainter([area(1, 'parking', [square(103.3, -100, 403.3, 5000)])]).paint(0, 0, s);
      const road = new MaskPainter([ribbon(2, 'road_minor', [P(-100, 251.7), P(5000, 251.7)], 6.5)]).paint(0, 0, s);
      const r = Math.round(1000 / s);
      for (let c = 0; c < 256; c++) {
        const x = (c + 0.5) * s;
        // Every sample is the exact distance to the bar (to the byte).
        expect(pixel(bar, c, r)[3], `s ${s}, bar pixel ${c}`).toBe(sdfByte(Math.min(x - 103.3, 403.3 - x)));
        const z = (c + 0.5) * s;
        expect(pixel(road, r, c)[3], `s ${s}, road pixel ${c}`).toBe(sdfByte(3.25 - Math.abs(z - 251.7)));
      }
      const c0 = Math.floor(103.3 / s - 0.5);
      expect(Math.abs(crossing(bar, c0, r, 0, s) - 103.3), `s ${s}`).toBeLessThan(0.1 * s);
    }
  });

  test('a concave corner is filled no further than the closing radius implies', () => {
    // An L of two car parks at level 0 (20 m pixels, closing radius 15 m); its concave corner at (100, 100) opens to
    // +x, +z. The closing fills the corner up to the arc of radius 15 m about c = (115, 115): on the diagonal up to
    // 15(√2 − 1) = 6.2 m from the corner. Tile origin (−8, −8): pixel (5, 5) is centred at (102, 102), 2.83 m out on
    // the diagonal; pixel (6, 6) at (122, 122), 22 m from the L.
    const L = [area(1, 'parking', [square(-1000, -1000, 200, 100)]), area(2, 'parking', [square(-1000, -1000, 100, 200)])];
    const m = new MaskPainter(L).paint(-8, -8, 20);
    const rho = 15;
    expect(metres(pixel(m, 5, 5)[3])).toBeCloseTo(rho * Math.SQRT2 - Math.hypot(2, 2) - rho, 0);   // filled: +3.4 m
    expect(pixel(m, 5, 5)[1]).toBe(PARKING);
    expect(pixel(m, 6, 6)[3]).toBe(sdfByte(-22));                                                  // beyond: untouched
    // At level 2 (closing radius 3.75 m), pixel (20, 20) centred at (102.5, 102.5) lies 3.54 m out on the diagonal,
    // beyond 15(√2 − 1)/4 = 1.55 m: not filled; its distance is to the arc about (103.75, 103.75): −(3.75 − 1.77) m.
    const fine = new MaskPainter(L).paint(0, 0, S);
    expect(metres(pixel(fine, 20, 20)[3])).toBeCloseTo(-(3.75 - Math.hypot(1.25, 1.25)), 0);
    expect(metres(pixel(fine, 21, 21)[3])).toBeCloseTo(-7.5, 1);
  });

  test('a filled gap takes a kind of a shape beside it, never one farther than 2 rho (1.5 px)', () => {
    // Level 1 (10 m pixels, rho 7.5 m): car parks x ∈ [0, 100] and [104.5, 300], z ∈ [0, 400], a 4.5 m gap; a railway
    // along z = −15 (edge −13). Pixel (10, 0) is centred at (102.25, 2.5), in the gap, 15.5 m from the railway's edge:
    // beyond 2 rho = 15 m, so the railway is not beside this gap and the pixel stays parking.
    const shapes = [area(1, 'parking', [square(0, 0, 100, 400)]), area(2, 'parking', [square(104.5, 0, 300, 400)]),
      ribbon(3, 'railway', [P(-100, -15), P(400, -15)], 4)];
    const s = 10, x0 = -2.75, z0 = -2.5;
    const m = new MaskPainter(shapes).paint(x0, z0, s);
    expect(metres(pixel(m, 10, 0)[3])).toBeGreaterThan(0);
    expect(pixel(m, 10, 0)[1]).toBe(PARKING);
    // Every code lies within 2 rho of a shape of its kind.
    const own = (sh: PaintShape, q: Pt) => (sh.rings ? polygonDistance(q, sh.rings[0], []) : sh.halfWidth! - polylineDistance(q, sh.lines![0]));
    for (let r = -1; r < 60; r++) {
      for (let c = -1; c < 60; c++) {
        const kind = INFRA_KINDS[pixel(m, c, r)[1]];
        if (kind === 'none') continue;
        const q = P(x0 + (c + 0.5) * s, z0 + (r + 0.5) * s);
        const near = Math.max(...shapes.filter((sh) => sh.kind === kind).map((sh) => own(sh, q)));
        expect(near, `pixel (${c}, ${r}) ${kind}`).toBeGreaterThan(-15 - 1e-9);
      }
    }
  });

  test('the gap is measured as drawn: thin kinds paint beyond their edges at coarse levels', () => {
    // Level 0 (20 m pixels, rho 15 m): railways paint 10 m beyond their edges (paintThresholdM −10 m). Two railways
    // 4 m wide along x = 0 and x = 35: a true gap of 31 m (1.55 px), drawn 11 m (0.55 px): closed. Pixel 5 of a tile
    // at x0 = −92.5 is centred at x = 17.5, midway.
    const s = 20;
    expect(paintThresholdM('railway', s)).toBe(-10);
    const rails = (b: number) => [ribbon(1, 'railway', [P(0, -3000), P(0, 3000)], 4), ribbon(2, 'railway', [P(b, -3000), P(b, 3000)], 4)];
    const near = new MaskPainter(rails(35)).paint(-92.5, -92.5, s);
    for (let r = 0; r < 140; r++) {   // z up to 2,700 m: clear of the lines' ends at 3,000 m
      expect(metres(pixel(near, 5, r)[3]), `row ${r}`).toBeGreaterThan(0);
      expect(pixel(near, 5, r)[1], `row ${r}`).toBe(RAILWAY);
    }
    // 55 m apart: true gap 51 m, drawn 31 m (1.55 px): open, and the pixel midway (x0 = −82.5, centre 27.5) keeps its
    // exact distance.
    const far = new MaskPainter(rails(55)).paint(-82.5, -82.5, s);
    for (let r = 0; r < 140; r++) expect(pixel(far, 5, r)[3], `row ${r}`).toBe(sdfByte(-(27.5 - 2)));
  });

  test('a line beside an area does not swell: the filled gap between them takes the area', () => {
    // Level 2: a railway along z = 50 (4 m: edges 48 and 52, drawn to 53) and a car park z ∈ [58, 400]: drawn 5 m apart,
    // under 2 rho (7.5 m), so the gap is filled. Row r of a tile at z0 = 1 is centred at z = 5r + 3.5: row 9 (48.5) is
    // drawn by the railway, row 10 (53.5) lies in the gap, row 11 (58.5) in the car park.
    const m = new MaskPainter([ribbon(1, 'railway', [P(-100, 50), P(3000, 50)], 4), area(2, 'parking', [square(-100, 58, 3000, 400)])]).paint(0, 1, S);
    for (let c = 0; c < 256; c++) {
      expect(pixel(m, c, 9)[1], `column ${c}`).toBe(RAILWAY);
      expect(metres(pixel(m, c, 10)[3]), `column ${c}`).toBeGreaterThan(0);
      expect(pixel(m, c, 10)[1], `column ${c}`).toBe(PARKING);
      expect(pixel(m, c, 11)[1], `column ${c}`).toBe(PARKING);
      // On its other side the railway keeps its code as far as its ids reach (row 8, z = 43.5, 2.5 m outside its edge).
      expect(pixel(m, c, 8)[1], `column ${c}`).toBe(RAILWAY);
    }
    // Level 1 (10 m pixels, rho 7.5 m): the railway is drawn 4 m beyond its edges (to 56); a car park z ∈ [66, 400] lies
    // 10 m from that, under 2 rho: filled. Row r of a tile at z0 = −2 is centred at z = 10r + 3: row 5 (53) is drawn by
    // the railway, row 6 (63) lies in the gap and takes the car park.
    const coarse = new MaskPainter([ribbon(1, 'railway', [P(-100, 50), P(3000, 50)], 4), area(2, 'parking', [square(-100, 66, 3000, 400)])]).paint(0, -2, 10);
    for (let c = 0; c < 256; c++) {
      expect(pixel(coarse, c, 5)[1], `column ${c}`).toBe(RAILWAY);
      expect(metres(pixel(coarse, c, 6)[3]), `column ${c}`).toBeGreaterThan(0);
      expect(pixel(coarse, c, 6)[1], `column ${c}`).toBe(PARKING);
    }
  });

  test('a car park behind a nearer line does not take the gap beyond that line', () => {
    // Level 2: a railway along z = 48 (drawn to 51), a 5 m street along z = 60 (drawn from 56.25) and a car park from
    // z = 58 over the street's far half. Row 10 (53.5) lies in the filled gap between railway and street, 2.5 m from the
    // railway as drawn, 2.75 m from the street and 4.5 m from the car park: the two shapes beside the gap are the
    // railway and the street, so the street takes it (a railway never swells into a gap beside a street); the car park
    // would reach over the street.
    const m = new MaskPainter([ribbon(1, 'railway', [P(-100, 48), P(3000, 48)], 4), ribbon(2, 'road_street', [P(-100, 60), P(3000, 60)], 5),
      area(3, 'parking', [square(-100, 58, 3000, 400)])]).paint(0, 1, S);
    for (let c = 0; c < 256; c++) {
      expect(metres(pixel(m, c, 10)[3]), `column ${c}`).toBeGreaterThan(paintThresholdM('road_street', S));
      expect(pixel(m, c, 9)[1], `column ${c}`).toBe(RAILWAY);
      expect(pixel(m, c, 10)[1], `column ${c}`).toBe(STREET);
      expect(pixel(m, c, 11)[1], `column ${c}`).toBe(PARKING);
    }
  });

  test('a filled gap between a railway or a river and a road or street goes to the road or street; a street before a road', () => {
    // Level 2: a railway along z = 50 (edge 52, drawn to 53) and a road along z = 62 (6.5 m: edge 58.75, drawn there):
    // drawn 5.75 m apart, filled. Row r of a tile at z0 = 1: row 9 (48.5) lies on the railway, row 10 (53.5) 0.5 m from
    // the railway as drawn, 5.25 m from the road; row 11 (58.5) 0.25 m from the road. The railway, the darkest and
    // thinnest line, keeps its own drawn width: the road takes the whole gap.
    const m = new MaskPainter([ribbon(1, 'railway', [P(-100, 50), P(3000, 50)], 4), ribbon(2, 'road_minor', [P(-100, 62), P(3000, 62)], 6.5)]).paint(0, 1, S);
    for (let c = 0; c < 256; c++) {
      for (const r of [10, 11]) expect(metres(pixel(m, c, r)[3]), `column ${c}, row ${r}`).toBeGreaterThan(0);
      expect(pixel(m, c, 9)[1], `column ${c}`).toBe(RAILWAY);
      expect(pixel(m, c, 10)[1], `column ${c}`).toBe(ROAD_MINOR);
      expect(pixel(m, c, 11)[1], `column ${c}`).toBe(ROAD_MINOR);
    }
    // A river keeps its width too: a 14 m brook along z = 40 (edge 47) and a 5 m street along z = 58 (edge 55.5, drawn to
    // 54.25), drawn 7.25 m apart: row 9 (48.5) is 1.5 m from the brook, row 10 (53.5) 0.75 m from the street as drawn.
    // The street takes both; the brook's pixels are those of its own 14 m.
    const bank = new MaskPainter([ribbon(1, 'river', [P(-100, 40), P(3000, 40)], 14), ribbon(2, 'road_street', [P(-100, 58), P(3000, 58)], 5)]).paint(0, 1, S);
    for (let c = 0; c < 256; c++) {
      for (const r of [9, 10]) expect(metres(pixel(bank, c, r)[3]), `column ${c}, row ${r}`).toBeGreaterThan(paintThresholdM('road_street', S));
      expect(pixel(bank, c, 8)[1], `column ${c}`).toBe(RIVER);
      expect(pixel(bank, c, 9)[1], `column ${c}`).toBe(STREET);
      expect(pixel(bank, c, 10)[1], `column ${c}`).toBe(STREET);
    }
    // Between a road and a street the street takes the gap: a road along z = 48 (edge 51.25) and a 4 m street along
    // z = 60 (edge 58, drawn to 56.75): row 10 (53.5) is 2.25 m from the road, 3.25 m from the street as drawn.
    const side = new MaskPainter([ribbon(1, 'road_minor', [P(-100, 48), P(3000, 48)], 6.5), ribbon(2, 'road_street', [P(-100, 60), P(3000, 60)], 4)]).paint(0, 1, S);
    for (let c = 0; c < 256; c++) {
      expect(pixel(side, c, 9)[1], `column ${c}`).toBe(ROAD_MINOR);
      expect(pixel(side, c, 10)[1], `column ${c}`).toBe(STREET);
    }
    // A railway and a river are of one class and split a gap by distance as drawn: a railway along z = 50 (drawn to 53)
    // and a 14 m river along z = 67 (edge 60): row 10 (53.5) is 0.5 m from the railway as drawn, row 11 (58.5) 1.5 m from
    // the river.
    const tracks = new MaskPainter([ribbon(1, 'railway', [P(-100, 50), P(3000, 50)], 4), ribbon(2, 'river', [P(-100, 67), P(3000, 67)], 14)]).paint(0, 1, S);
    for (let c = 0; c < 256; c++) {
      expect(metres(pixel(tracks, c, 10)[3]), `column ${c}`).toBeGreaterThan(0);
      expect(pixel(tracks, c, 10)[1], `column ${c}`).toBe(RAILWAY);
      expect(pixel(tracks, c, 11)[1], `column ${c}`).toBe(RIVER);
    }
    expect(enclosedUndrawn(m, S)).toEqual([]);
    expect(enclosedUndrawn(bank, S)).toEqual([]);
  });

  test('a street crossing a road mapped as two carriageways takes no pixel between them', () => {
    // Level 2: two carriageways of a road along z = 40 and z = 53 (6.5 m: edges 43.25 and 49.75, 6.5 m apart: the closing
    // fills the median) and a 4 m street across them along x = 602.5 (pixel column 120). Rows 8 (43.5) and 9 (48.5) lie in
    // the median; on the street they are drawn by the street at their centres, yet the road, on top, keeps its closed
    // footprint whole: the street ends at the road's edge on either side, and the road's code draws there.
    const shapes = [ribbon(1, 'road_minor', [P(-100, 40), P(3000, 40)], 6.5), ribbon(2, 'road_minor', [P(-100, 53), P(3000, 53)], 6.5),
      ribbon(3, 'road_street', [P(602.5, -200), P(602.5, 300)], 4)];
    const m = new MaskPainter(shapes).paint(0, 1, S);
    for (const c of [50, 119, 120, 121, 200]) {
      for (const r of [8, 9]) {
        expect(pixel(m, c, r)[1], `column ${c}, row ${r}`).toBe(ROAD_MINOR);
        expect(metres(pixel(m, c, r)[3]), `column ${c}, row ${r}`).toBeGreaterThan(paintThresholdM('road_minor', S));
      }
    }
    // Beyond the road the street is a street.
    for (const r of [2, 3, 13, 14]) expect(pixel(m, 120, r)[1], `row ${r}`).toBe(STREET);
    expect(enclosedUndrawn(m, S)).toEqual([]);
    // Level 1 holds no street at all; the road's closed median is road there too.
    const l1 = new MaskPainter(shapes).paint(0, 1, 10);
    expect(pixel(l1, 60, 4)[1]).toBe(ROAD_MINOR);
  });

  test('a street or road beside two railway tracks takes no pixel between them; one crossing them keeps the pixels it is drawn at', () => {
    // Level 2: two 4 m tracks along z = 50 and z = 59 (drawn to 53 and from 56: 3 m apart, the closing fills the gap) and
    // a line beside the second, along z = 64 (a 4 m street drawn from 60.75; a 6.5 m road drawn from 60.75 too), and a
    // 4 m street across all of them along x = 602.5 (pixel column 120, drawn 3.25 m either side). Row 10 (53.5) lies in
    // the gap between the tracks, 0.5 m from the first as drawn and 7.25 m from the line beside: within 2 rho, so the
    // line was one of the two candidates nearest as drawn (both tracks are one code), and took the gap by GAP_CLASS: a
    // grey or yellow chip inside the dark railway band. The gap lies in the railways' own closed footprint, so the railway
    // takes it, except where a line crossing the tracks is drawn at the pixel centre (a level crossing, as before).
    for (const [kind, width, code] of [['road_street', 4, STREET], ['road_minor', 6.5, ROAD_MINOR]] as const) {
      const shapes = [ribbon(1, 'railway', [P(-100, 50), P(3000, 50)], 4), ribbon(2, 'railway', [P(-100, 59), P(3000, 59)], 4),
        ribbon(3, kind, [P(-100, 64), P(3000, 64)], width), ribbon(4, 'road_street', [P(602.5, -200), P(602.5, 300)], 4)];
      const m = new MaskPainter(shapes).paint(0, 1, S);
      const between: string[] = [];
      for (let r = 0; r < 256; r++) {
        for (let c = 0; c < 256; c++) {
          const k = pixel(m, c, r)[1];
          if (k !== STREET && k !== ROAD_MAJOR && k !== ROAD_MINOR) continue;
          const rail = (a: number, b: number) => pixel(m, a, b)[1] === RAILWAY;
          if (c !== 120 && [[1, 0], [0, 1], [1, 1], [1, -1]].some(([a, b]) => rail(c + a, r + b) && rail(c - a, r - b))) between.push(`${kind} (${c}, ${r})`);
        }
      }
      expect(between).toEqual([]);
      for (const c of [50, 118, 119, 121, 122, 200]) {
        for (const r of [9, 10, 11]) expect(pixel(m, c, r)[1], `${kind}: column ${c}, row ${r}`).toBe(RAILWAY);
        expect(metres(pixel(m, c, 10)[3]), `${kind}: column ${c}`).toBeGreaterThan(paintThresholdM('railway', S));
        expect(pixel(m, c, 12)[1], `${kind}: column ${c}, row 12`).toBe(code);
      }
      // The level crossing: the street is drawn between the tracks, the railway on top over each track.
      expect([8, 9, 10, 11, 12].map((r) => pixel(m, 120, r)[1]), kind).toEqual([STREET, RAILWAY, STREET, RAILWAY, kind === 'road_street' ? STREET : ROAD_MINOR]);
      expect(enclosedUndrawn(m, S)).toEqual([]);
    }
  });

  test('a street meeting a diagonal road takes no pixel between two of the road\'s pixels', () => {
    // Level 2: a 6.5 m road along the diagonal x − z = 0 and 4 m streets meeting it square from the north-east side, at
    // offsets along the road that put its pixel staircase in every phase. Where the street's last pixel sits in a notch of
    // the staircase (the road's pixels on either side of it in a row, column or diagonal) the road takes it: the street
    // ends at the road's edge, the junction is drawn as before (no undrawn sample enclosed).
    const shapes: PaintShape[] = [ribbon(1, 'road_minor', [P(-100, -100), P(1400, 1400)], 6.5)];
    const u = Math.SQRT1_2;
    for (let k = 0; k < 12; k++) {
      const t = 200 + 80 * k + 0.83 * k;
      shapes.push(ribbon(2 + k, 'road_street', [P(t, t), P(t + 40 * u, t - 40 * u)], 4));
    }
    const m = new MaskPainter(shapes).paint(0, 1, S);
    const between: string[] = [];
    let streets = 0;
    for (let r = 0; r < 256; r++) {
      for (let c = 0; c < 256; c++) {
        if (pixel(m, c, r)[1] !== STREET) continue;
        streets++;
        const road = (a: number, b: number) => [ROAD_MAJOR, ROAD_MINOR].includes(pixel(m, a, b)[1]);
        if ([[1, 0], [0, 1], [1, 1], [1, -1]].some(([a, b]) => road(c + a, r + b) && road(c - a, r - b))) between.push(`(${c}, ${r})`);
      }
    }
    expect(streets).toBeGreaterThan(12 * 5);
    expect(between).toEqual([]);
    expect(enclosedUndrawn(m, S)).toEqual([]);
  });

  test('a railway is drawn no wider than 8 m clear of other paint; beside paint the closing joins to it, its edge is the kind boundary', () => {
    // Level 2 (5 m pixels): 4 m railways (drawn 6 m wide alone) along z = z0 at four phases of the pixel grid, each with a
    // 4 m street along it 1.75 m away as drawn (a filled gap: the street's), a street converging on it at a shallow angle,
    // overlapping it and crossing, a road along it overlapping half its width, a street crossing it square at x = 1100,
    // and nothing else from x = 1115 on. Across the railway, at every pixel column at least 12 m from the square crossing,
    // the railway's own drawn width (the nearest pixel's code railway, the bilinear distance above its threshold, the run
    // through the centre line) is more than 0; clear of other paint at most 8 m; beside paint the closing joins to it, the
    // railway's edge there is the kind boundary between pixels, at most a pixel's half diagonal beyond its last pixel on
    // either side: at most its drawn width plus a pixel diagonal.
    const shapes: PaintShape[] = [];
    const rails = [50, 351.25, 652.5, 953.75];
    rails.forEach((z0, k) => {
      const id = 10 * k;
      shapes.push(ribbon(id + 1, 'railway', [P(-100, z0), P(3000, z0)], 4), ribbon(id + 2, 'road_street', [P(-100, z0 + 8.5), P(300, z0 + 8.5)], 4),
        ribbon(id + 3, 'road_street', [P(400, z0 - 30), P(700, z0), P(800, z0 + 10)], 4), ribbon(id + 4, 'road_major', [P(850, z0 + 5), P(1050, z0 + 5)], 9),
        ribbon(id + 5, 'road_street', [P(1100, z0 - 100), P(1100, z0 + 100)], 4));
    });
    const m = new MaskPainter(shapes).paint(0, 1, S);
    const thr = paintThresholdM('railway', S);
    const beside = 2 * (2 - thr) + S * Math.SQRT2;
    const v = (c: number, r: number) => metres(pixel(m, c, r)[3]);
    const drawn = (x: number, z: number): boolean => {
      const u = x / S - 0.5, w = (z - 1) / S - 0.5, i = Math.floor(u), j = Math.floor(w), fu = u - i, fv = w - j;
      if (pixel(m, Math.round(u), Math.round(w))[1] !== RAILWAY) return false;
      return (v(i, j) * (1 - fu) + v(i + 1, j) * fu) * (1 - fv) + (v(i, j + 1) * (1 - fu) + v(i + 1, j + 1) * fu) * fv > thr;
    };
    const bad: string[] = [];
    const widest = [0, 0];
    for (const z0 of rails) {
      for (let c = 0; c < 256; c++) {
        const x = (c + 0.5) * S;
        if (Math.abs(x - 1100) < 12) continue;
        let w = 0;
        for (const sg of [1, -1]) for (let t = sg === 1 ? 0 : 0.25; t < 30 && drawn(x, z0 + sg * t); t += 0.25) w += 0.25;
        const clear = x > 1112;
        widest[clear ? 0 : 1] = Math.max(widest[clear ? 0 : 1], w);
        if (!(w > 0 && w <= (clear ? 8 : beside))) bad.push(`x ${x}, z ${z0}: ${w} m${clear ? ' (clear)' : ''}`);
      }
    }
    expect(bad, `widest clear ${widest[0]} m, beside paint ${widest[1]} m`).toEqual([]);
    expect(enclosedUndrawn(m, S)).toEqual([]);
  });

  test('a railway keeps every pixel its centre line crosses: beside a road on a diagonal its centre line is drawn throughout', () => {
    // Level 2: a 4 m railway at 30° and 60° through the tile with a 9 m road along it 6 m off (overlapping the railway as
    // drawn) and a 4 m street 11.5 m off (a filled gap, the street's). Where the road or street takes the pixels beside the
    // railway, a railway on a diagonal would be left as pixels meeting at their corners, its centre line undrawn between
    // them; every point of its centre line (each 0.5 m) is drawn railway by formats.ts's rule.
    const thr = paintThresholdM('railway', S);
    const undrawn: string[] = [];
    for (const deg of [30, 60]) {
      for (const [kind, w, off] of [['road_major', 9, 6], ['road_street', 4, 11.5]] as const) {
        const a = (deg * Math.PI) / 180, dx = Math.cos(a), dz = Math.sin(a), nx = -dz, nz = dx;
        const L = (o: number) => [P(640 - dx * 900 + nx * o, 640 - dz * 900 + nz * o), P(640 + dx * 900 + nx * o, 640 + dz * 900 + nz * o)];
        const m = new MaskPainter([ribbon(1, 'railway', L(0), 4), ribbon(2, kind, L(off), w)]).paint(0, 1, S);
        const v = (c: number, r: number) => metres(pixel(m, c, r)[3]);
        for (let t = -300; t <= 300; t += 0.5) {
          const x = 640 + dx * t, z = 640 + dz * t;
          const u = x / S - 0.5, q = (z - 1) / S - 0.5, i = Math.floor(u), j = Math.floor(q), fu = u - i, fv = q - j;
          const f = (v(i, j) * (1 - fu) + v(i + 1, j) * fu) * (1 - fv) + (v(i, j + 1) * (1 - fu) + v(i + 1, j + 1) * fu) * fv;
          if (pixel(m, Math.round(u), Math.round(q))[1] !== RAILWAY || !(f > thr)) undrawn.push(`${deg}° ${kind}: (${x.toFixed(1)}, ${z.toFixed(1)})`);
        }
        expect(enclosedUndrawn(m, S), `${deg}° ${kind}`).toEqual([]);
      }
    }
    expect(undrawn).toEqual([]);
  });

  test('a filled gap\'s candidates are the shapes within 2 rho of it as drawn: a street beyond 2 rho by its own edge takes the gap beside a railway', () => {
    // Level 2: a 4 m railway along z = 50 (drawn to 53) and a 4 m street along z = 63.2 (edge 61.2, drawn to 59.95): drawn
    // 6.95 m apart, under 2 rho = 7.5 m, filled. Row 10 (53.5) lies 0.5 m beyond the railway as drawn; the street's own
    // edge is 7.7 m off (beyond 2 rho), its drawn edge 6.45 m: it is beside the gap as drawn and takes it.
    const m = new MaskPainter([ribbon(1, 'railway', [P(-100, 50), P(3000, 50)], 4), ribbon(2, 'road_street', [P(-100, 63.2), P(3000, 63.2)], 4)]).paint(0, 1, S);
    for (let c = 0; c < 256; c++) {
      expect(pixel(m, c, 9)[1], `column ${c}`).toBe(RAILWAY);
      for (const r of [10, 11]) {
        expect(pixel(m, c, r)[1], `column ${c}, row ${r}`).toBe(STREET);
        expect(metres(pixel(m, c, r)[3]), `column ${c}, row ${r}`).toBeGreaterThan(paintThresholdM('road_street', S));
      }
    }
    expect(enclosedUndrawn(m, S)).toEqual([]);
  });

  test('where a filled gap takes a car park beside a line, no undrawn sample is left enclosed by paint', () => {
    // Two corners from the map, where a filled gap pixel next to a line's drawn edge took the car park (threshold 0): the
    // line's pixels beside it hold distances below 0 that its own threshold draws, so a sample on the car park's side of
    // the seam, read with the car park's threshold, was left undrawn inside paint. Level 0: a road meeting two car parks
    // (the hole at pixel (247.33, 102.33)); level 1: a railway past four car parks (at (80.33, 135.67)).
    const road = [
      ribbon(1, 'road_minor', [P(4912.8, 2084.3), P(4928.3, 2077), P(4940.2, 2070.9), P(4955.7, 2061.2), P(4977.2, 2044.8), P(4979.9, 2042.8), P(4994.8, 2031.7), P(5011.5, 2020)], 6.5),
      area(2, 'parking', [[P(5008.1, 2013.5), P(4996, 2001.7), P(4975, 1987.4), P(4956.1, 2012.1), P(4957.4, 2019), P(4954.1, 2022.5), P(4940.1, 2018.5), P(4929.1, 2034.1), P(4939.4, 2045.2), P(4944.9, 2051.2), P(5001.2, 2017.6), P(5008.1, 2013.5)]]),
      area(3, 'parking', [[P(4896.5, 2075.8), P(4902.9, 2075.4), P(4899.4, 2070.6), P(4893.6, 2058.6), P(4853, 2065.2), P(4857.1, 2071.4), P(4834.6, 2078.7), P(4835.5, 2084.6), P(4854.4, 2086.1), P(4896.5, 2075.8)]]),
    ];
    const railway = [
      ribbon(1, 'railway', [P(709.5, 1352), P(831.3, 1359.3), P(857.7, 1359.1)], 4),
      area(2, 'parking', [[P(806.4, 1418.6), P(766.4, 1403.4), P(751, 1398.9), P(742.8, 1400.1), P(735, 1400), P(732.7, 1399.9), P(726.2, 1391.8), P(722.3, 1389.4), P(716.8, 1387.6), P(703.8, 1383.5), P(700.1, 1396.5), P(695.5, 1397.7), P(685.7, 1391.2), P(673.6, 1413.7), P(685.4, 1421.8), P(693.7, 1422.4), P(711.3, 1417.9), P(724.7, 1418), P(732.6, 1419.3), P(740.6, 1421.7), P(757.4, 1428.1), P(766.1, 1434.4), P(813.9, 1486.1), P(846.1, 1465.6), P(858, 1478.1), P(884.9, 1460.3), P(885.7, 1456.7), P(909.1, 1442.3), P(918.6, 1440.8), P(936, 1430.1), P(915.3, 1410.6), P(906.8, 1414.8), P(897.5, 1420.2), P(887.5, 1423.1), P(868.1, 1422.5), P(851.1, 1420.3), P(814.3, 1421), P(806.4, 1418.6)]]),
      area(3, 'parking', [[P(781.2, 1273.2), P(811.9, 1247.8), P(793.8, 1224.9), P(791.7, 1226.7), P(787, 1230.5), P(793.3, 1238.9), P(770.7, 1253.6), P(780.4, 1265.9), P(777.7, 1268.1), P(781.2, 1273.2)]]),
      area(4, 'parking', [[P(759.7, 1365.9), P(758.2, 1371.3), P(752.2, 1392), P(757.1, 1393.7), P(790.6, 1404.2), P(790.5, 1392), P(792.2, 1391.9), P(805.3, 1391.4), P(804.8, 1367.1), P(772.1, 1364), P(759.7, 1365.9)]]),
      area(5, 'parking', [[P(752.2, 1392), P(758.2, 1371.3), P(759.7, 1365.9), P(716.1, 1362.3), P(709.6, 1374.6), P(717.1, 1379.6), P(731.2, 1384.6), P(752.2, 1392)]]),
      area(6, 'parking', [[P(643, 1476.1), P(637.6, 1487.1), P(634.7, 1499), P(635.1, 1507.5), P(642.5, 1528.2), P(654, 1525.4), P(654.2, 1521.5), P(648.6, 1508.4), P(645.4, 1497.3), P(646.1, 1477.8), P(643, 1476.1)]]),
    ];
    for (const [shapes, s] of [[road, 20], [railway, 10]] as const) {
      const m = new MaskPainter([...shapes]).paint(0, 0, s);
      expect(enclosedUndrawn(m, s), `s ${s}`).toEqual([]);
    }
  });

  test('outside every shape and every filled gap, a pixel takes the shape whose drawn edge is nearest', () => {
    // The Garmisch station yard at level 1 (10 m pixels): two tracks (drawn 4 m beyond their edges) end beside a car
    // park's corner. Pixel (172, 58), at (1725, 585), lies outside both and outside the closed union, within reach of
    // both; the tracks as drawn are nearer than the car park. A car park's code there (threshold 0) would paint the
    // tracks' distances, which reach above 0 across the cell, as a sliver of parking along the tracks.
    const yard = [
      ribbon(1, 'railway', [P(1720.6, 562.2), P(1732.2, 581.3), P(1738.4, 590.8), P(1745, 599.5)], 4),
      ribbon(2, 'railway', [P(1730, 557.1), P(1742.5, 578), P(1749.8, 589.8)], 4),
      area(3, 'parking', [[P(1634.3, 572.7), P(1659.5, 626.6), P(1683.7, 615.4), P(1658.4, 561.4), P(1650.4, 565.2), P(1634.3, 572.7)]]),
      area(4, 'parking', [[P(1674.1, 474.5), P(1655, 482.8), P(1682.6, 543.9), P(1692, 574.6), P(1706.3, 578.7), P(1722.6, 583.3), P(1674.1, 474.5)]]),
      area(5, 'parking', [[P(1705.5, 624.3), P(1736.2, 686.3), P(1761.2, 674.1), P(1728, 613.2), P(1711.3, 614.1), P(1705.5, 624.3)]]),
    ];
    const m = new MaskPainter(yard).paint(0, 0, 10);
    expect(pixel(m, 172, 58)[1]).toBe(RAILWAY);
    expect(pixel(m, 171, 58)[1]).toBe(PARKING);
  });

  test('thin shapes alone keep their exact distances at every level (both channels)', () => {
    for (const s of [5, 10, 20]) {
      const m = new MaskPainter([ribbon(1, 'railway', [P(-100, 251.7), P(5000, 251.7)], 4), ribbon(2, 'nordic', [P(-100, 951.7), P(5000, 951.7)], 4),
        ribbon(3, 'river', [P(-100, 1651.7), P(5000, 1651.7)], 14)]).paint(0, 0, s);
      const c = Math.round(1000 / s);
      for (let r = 0; r < 256; r++) {
        const z = (r + 0.5) * s;
        expect(pixel(m, c, r)[3], `s ${s}, infra row ${r}`).toBe(sdfByte(Math.max(2 - Math.abs(z - 251.7), 7 - Math.abs(z - 1651.7))));
        expect(pixel(m, c, r)[2], `s ${s}, snow row ${r}`).toBe(sdfByte(2 - Math.abs(z - 951.7)));
      }
    }
  });
});

describe('streets', () => {
  const area = (id: number, kind: PaintShape['kind'], rings: Pt[][]): PaintShape => ({ id, kind, rings });
  const ribbon = (id: number, kind: PaintShape['kind'], line: Pt[], widthM: number): PaintShape => ({ id, kind, lines: [line], halfWidth: widthM / 2 });
  const metres = (b: number) => (b - SDF_ZERO) * SDF_UNIT;

  test('painted at level 2 with exact distances; not at all at levels 1 and 0', () => {
    expect([5, 10, 20].map((s) => paintedAt('road_street', s))).toEqual([true, false, false]);
    expect([5, 10, 20].every((s) => paintedAt('railway', s) && paintedAt('parking', s))).toBe(true);
    // A 5 m street along z = 251.7 alone.
    const street = [ribbon(1, 'road_street', [P(-100, 251.7), P(5000, 251.7)], 5)];
    const m = new MaskPainter(street).paint(0, 0, S);
    const c = Math.round(1000 / S);
    for (let r = 0; r < 256; r++) {
      const z = (r + 0.5) * S;
      expect(pixel(m, c, r)[3], `row ${r}`).toBe(sdfByte(2.5 - Math.abs(z - 251.7)));
      if (Math.abs(z - 251.7) < 2.5) expect(pixel(m, c, r)[1], `row ${r}`).toBe(STREET);
    }
    for (const s of [10, 20]) {
      const coarse = new MaskPainter(street).paint(0, 0, s);
      for (let r = -1; r <= 256; r++) for (let c = -1; c <= 256; c++) expect(pixel(coarse, c, r), `s ${s}`).toEqual([0, 0, 0, 0]);
      // Beside a road, levels 1 and 0 hold the road alone, to the byte: the street closes no gap there and moves no distance.
      const pair = [ribbon(2, 'road_major', [P(-100, 100), P(5000, 100)], 9), ribbon(3, 'road_street', [P(-100, 130), P(5000, 130)], 5)];
      const roadAlone = new MaskPainter([pair[0]]).paint(0, 0, s);
      const both = new MaskPainter(pair).paint(0, 0, s);
      expect(Buffer.from(both).equals(Buffer.from(roadAlone)), `s ${s}`).toBe(true);
    }
  });

  test('a street beside a car park keeps its width; through a car park the car park lies on top', () => {
    // Level 2: a 4 m street along z = 50 (edge 52, drawn less than 1.5 m beyond it) and a car park z ∈ [57, 400], drawn
    // under 5 m apart: filled, and the gap takes the car park. Row r of a tile at z0 = 1 is centred at z = 5r + 3.5: row 9
    // (48.5) on the street, row 10 (53.5) in the gap, row 11 (58.5) in the car park.
    expect(paintThresholdM('road_street', S)).toBeGreaterThan(-1.5);
    const m = new MaskPainter([ribbon(1, 'road_street', [P(-100, 50), P(3000, 50)], 4), area(2, 'parking', [square(-100, 57, 3000, 400)])]).paint(0, 1, S);
    for (let c = 0; c < 256; c++) {
      expect(pixel(m, c, 9)[1], `column ${c}`).toBe(STREET);
      expect(metres(pixel(m, c, 10)[3]), `column ${c}`).toBeGreaterThan(0);
      expect(pixel(m, c, 10)[1], `column ${c}`).toBe(PARKING);
    }
    // A street across a car park: the car park is painted whole over it (its aisles and through roads cut it into no
    // pieces), the street keeps its code outside it up to its edge; a railway over the car park keeps its code.
    const across = new MaskPainter([area(1, 'parking', [square(0, 0, 400, 400)]), ribbon(2, 'road_street', [P(-100, 200), P(500, 200)], 5),
      ribbon(3, 'railway', [P(300, -100), P(300, 500)], 4)]).paint(-2.5, -2.5, S);   // pixel (c, r) centred at (5c, 5r)
    expect(pixel(across, 20, 40)[1]).toBe(PARKING);   // (100, 200): on the street, inside the car park
    expect(pixel(across, 79, 40)[1]).toBe(PARKING);   // (395, 200): on the street, 5 m inside the car park's edge
    expect(pixel(across, 81, 40)[1]).toBe(STREET);    // (405, 200): on the street, 5 m outside it
    expect(pixel(across, 60, 40)[1]).toBe(RAILWAY);   // (300, 200): the crossing
  });

  test('a filled gap pixel that seams leave alone with a car park\'s code takes the line as well', () => {
    // A small road loop beside car parks at level 1 (10 m pixels). The closing fills the loop; its gap pixels take the
    // car park beside it (a kind before lines in a gap), and where that would leave a speck against the road's pixels
    // they take the road (the seam pass). Pixel (150, 190), at (1505, 1905), would be left the one car park pixel among
    // the road's.
    const loop = [
      ribbon(1, 'road_minor', [P(1491.5, 1895.9), P(1488.2, 1897.1), P(1486.3, 1898.2), P(1484.3, 1900), P(1482.9, 1901.9)], 6.5),
      ribbon(2, 'road_minor', [P(1521.4, 1889.5), P(1548, 1884.3)], 6.5),
      ribbon(3, 'road_minor', [P(1480.9, 1910.1), P(1481.5, 1912.6), P(1482.5, 1915.2), P(1483.9, 1917.1), P(1485.8, 1919), P(1488.1, 1920.4), P(1490.7, 1921.3), P(1493.4, 1921.7), P(1496.2, 1921.6), P(1499.3, 1921), P(1502.2, 1919.6), P(1504.6, 1918), P(1506.4, 1916.5), P(1508.5, 1914), P(1510, 1911.4), P(1521.4, 1889.5)], 6.5),
      ribbon(4, 'road_minor', [P(1482.9, 1901.9), P(1481.6, 1904.6), P(1481, 1907.4), P(1480.9, 1910.1)], 6.5),
      ribbon(5, 'road_minor', [P(1511.5, 1891.5), P(1507.5, 1892.3), P(1491.5, 1895.9)], 6.5),
      ribbon(6, 'road_minor', [P(1521.4, 1889.5), P(1511.5, 1891.5)], 6.5),
      area(7, 'parking', [[P(1558.1, 1865.6), P(1548.6, 1827), P(1507.3, 1835.3), P(1510, 1847.4), P(1481.5, 1854.2), P(1480.7, 1852), P(1457.7, 1857), P(1462.8, 1872.1), P(1464.6, 1878), P(1466.4, 1883.6), P(1469.3, 1883), P(1558.1, 1865.6)]]),
      area(8, 'parking', [[P(1567.1, 1978.7), P(1567.7, 1976.7), P(1567.7, 1965.9), P(1568.9, 1954.2), P(1568.3, 1918), P(1578.4, 1921.8), P(1582.1, 1936.7), P(1612.5, 1940.2), P(1636.7, 1941.6), P(1654.8, 1936.4), P(1674.1, 1922.3), P(1677.9, 1909), P(1664.4, 1892.2), P(1654.4, 1885.2), P(1653.4, 1881.2), P(1717.9, 1872), P(1715.9, 1857.9), P(1649, 1869.7), P(1529.4, 1892.7), P(1533.7, 1901.8), P(1527.5, 1905.8), P(1522.7, 1899.8), P(1519.1, 1905.7), P(1521.2, 1918.7), P(1525.4, 1927.3), P(1529.5, 1932.1), P(1533.3, 1943.5), P(1529.5, 1946.9), P(1529.4, 1950), P(1525.7, 1953.6), P(1531.5, 1977.6), P(1536.7, 1997.7), P(1543.8, 1996.1), P(1547.5, 1993.6), P(1549.8, 1990.7), P(1551.3, 1987.5), P(1553.2, 1985.1), P(1558, 1982.2), P(1561, 1981.2), P(1564.6, 1981.1), P(1566.4, 1980.2), P(1567.1, 1978.7)]]),
      area(9, 'parking', [[P(1466.6, 1901), P(1444.6, 1905), P(1454.4, 1930.5), P(1460.4, 1943.8), P(1476.8, 1969.8), P(1480.6, 1969), P(1477.7, 1947.6), P(1480.1, 1942.9), P(1468.6, 1906.9), P(1466.6, 1901)]]),
      area(10, 'parking', [[P(1558.1, 1865.6), P(1558.4, 1866.7), P(1559.7, 1873.8), P(1609.1, 1864), P(1599.3, 1828.9), P(1596.4, 1826.2), P(1548.6, 1827), P(1558.1, 1865.6)]]),
      area(11, 'parking', [[P(1444.6, 1905), P(1420.6, 1922.6), P(1420.8, 1930.2), P(1434.2, 1943.4), P(1454.4, 1930.5), P(1444.6, 1905)]]),
    ];
    const m = new MaskPainter(loop).paint(0, 0, 10);
    expect(pixel(m, 150, 190)[1]).toBe(ROAD_MINOR);
    const lone: string[] = [];
    for (let r = 180; r <= 200; r++) {
      for (let c = 140; c <= 160; c++) {
        const k = pixel(m, c, r)[1];
        let shared = false;
        for (let dr = -1; dr <= 1; dr++) for (let dc = -1; dc <= 1; dc++) if ((dr || dc) && pixel(m, c + dc, r + dr)[1] === k) shared = true;
        if (k !== 0 && !shared) lone.push(`(${c}, ${r}) ${k}`);
      }
    }
    expect(lone).toEqual([]);
  });

  test('a pixel the rule draws by its true distance is drawn by its stored byte: the code is chosen as the byte reads back', () => {
    // A street ending on a road in Garmisch at level 2. Pixel (110, 235), at (552.5, 1177.5), lies 0.1 m inside the
    // road's edge (threshold 0) and 0.3 m inside the street as drawn (threshold −1.25 m). The road on top took it, but
    // its distance stores as 0, which does not exceed the road's threshold: a pixel undrawn between road and street.
    const junction = [
      ribbon(1, 'road_minor', [P(555.7, 1178.8), P(500.8, 1231.1)], 6.5),
      ribbon(2, 'road_minor', [P(604.1, 1122.9), P(587.4, 1141.9)], 6.5),
      ribbon(3, 'road_minor', [P(587.4, 1141.9), P(567, 1166.9), P(555.7, 1178.8)], 6.5),
      ribbon(4, 'road_street', [P(520.4, 1124.8), P(515.6, 1130.4), P(507.2, 1140.3)], 5.0),
      ribbon(5, 'road_street', [P(596, 1225.6), P(592.7, 1220.8), P(588.8, 1216.7), P(576.1, 1209.7), P(555.7, 1178.8)], 5.0),
      ribbon(6, 'road_street', [P(582, 1186.8), P(567, 1166.9)], 3.5),
    ];
    const m = new MaskPainter(junction).paint(0, 0, S);
    const [, k, , d] = pixel(m, 110, 235);
    expect(k).not.toBe(0);
    expect(metres(d)).toBeGreaterThan(paintThresholdM(INFRA_KINDS[k], S));
  });

  test('a street stub alone in a pixel between a road and a car park leaves no single-pixel code', () => {
    // Level 2, pixel (c, r) centred at (5c, 5r): a road along z = 0 (edge 3.25), a car park from z = 7, and a 3.5 m access
    // road at x = 500 from the road into the car park. Pixel (100, 1) at (500, 5) lies in the 3.75 m gap the closing
    // fills, on the street, which alone is drawn at its centre: none of its neighbours is a street pixel. The union's
    // distance there (1.75 m) exceeds the car park's threshold (0), so the car park, which most neighbours carry, takes it
    // and the rule still draws it.
    const m = new MaskPainter([ribbon(1, 'road_minor', [P(-100, 0), P(3000, 0)], 6.5), area(2, 'parking', [square(-100, 7, 3000, 400)]),
      ribbon(3, 'road_street', [P(500, 0), P(500, 9)], 3.5)]).paint(-2.5, -2.5, S);
    expect([pixel(m, 100, 0)[1], pixel(m, 99, 1)[1], pixel(m, 101, 1)[1], pixel(m, 100, 2)[1]]).toEqual([ROAD_MINOR, PARKING, PARKING, PARKING]);
    expect(pixel(m, 100, 1)[1]).toBe(PARKING);
    expect(metres(pixel(m, 100, 1)[3])).toBeGreaterThan(paintThresholdM('parking', S));
    // The street 1.5 m off the pixel centre, towards pixel (101, 1): there the street as drawn (0.5 m away) is nearer than
    // the road and the car park, the two shapes beside that gap pixel are the street and the road, and the street takes
    // it. The street keeps two pixels across the gap, neither alone; the closing draws both whatever their code.
    const off = new MaskPainter([ribbon(1, 'road_minor', [P(-100, 0), P(3000, 0)], 6.5), area(2, 'parking', [square(-100, 7, 3000, 400)]),
      ribbon(3, 'road_street', [P(501.5, 0), P(501.5, 9)], 3.5)]).paint(-2.5, -2.5, S);
    expect([99, 100, 101, 102].map((c) => pixel(off, c, 1)[1])).toEqual([PARKING, STREET, STREET, PARKING]);
    for (const c of [100, 101]) expect(metres(pixel(off, c, 1)[3])).toBeGreaterThan(paintThresholdM('road_street', S));
  });
});

describe('closing gaps in the snow union', () => {
  const area = (id: number, kind: PaintShape['kind'], rings: Pt[][]): PaintShape => ({ id, kind, rings });
  const ribbon = (id: number, kind: PaintShape['kind'], line: Pt[], widthM: number): PaintShape => ({ id, kind, lines: [line], halfWidth: widthM / 2 });
  const metres = (b: number) => (b - SDF_ZERO) * SDF_UNIT;
  void area;

  test('two cross-country tracks 0.4 px apart as drawn: no gap between them, an id of one of them', () => {
    // Level 2: tracks 4 m wide along z = 50 and z = 58, edges 52 and 56: a 4 m gap, drawn 2 m (nordic paints 1 m beyond).
    // Row 10 of a tile at z0 = 1.5 is centred at z = 54.
    const m = new MaskPainter([ribbon(7, 'nordic', [P(-100, 50), P(3000, 50)], 4), ribbon(8, 'nordic', [P(-100, 58), P(3000, 58)], 4)]).paint(0, 1.5, S);
    for (let c = 0; c < 256; c++) {
      expect(metres(pixel(m, c, 10)[2]), `column ${c}`).toBeGreaterThan(0);
      expect([7, 8], `column ${c}`).toContain(pixel(m, c, 10)[0]);
    }
  });

  test('a piste and a cross-country track: the gap takes the piste (paint order)', () => {
    // A 20 m piste along z = 40 (edge 50) and a 4 m track along z = 56 (edge 54); row 10 of a tile at z0 = −0.5 is at z = 52.
    const m = new MaskPainter([ribbon(7, 'piste', [P(-100, 40), P(3000, 40)], 20), ribbon(8, 'nordic', [P(-100, 56), P(3000, 56)], 4)]).paint(0, -0.5, S);
    for (let c = 0; c < 256; c++) {
      expect(metres(pixel(m, c, 10)[2]), `column ${c}`).toBeGreaterThan(0);
      expect(pixel(m, c, 10)[0], `column ${c}`).toBe(7);
    }
  });

  test('the channels close independently: a road beside a piste is no gap', () => {
    // A 20 m piste along z = 40 (edge 50) and a 6.5 m road along z = 55.25 (edge 52): 2 m apart. Each channel keeps the
    // exact distance to its own shape.
    const m = new MaskPainter([ribbon(7, 'piste', [P(-100, 40), P(3000, 40)], 20), ribbon(9, 'road_minor', [P(-100, 55.25), P(3000, 55.25)], 6.5)]).paint(0, 0, S);
    for (let r = 0; r < 256; r++) {
      const z = (r + 0.5) * S;
      expect(pixel(m, 100, r)[2], `row ${r}`).toBe(sdfByte(10 - Math.abs(z - 40)));
      expect(pixel(m, 100, r)[3], `row ${r}`).toBe(sdfByte(3.25 - Math.abs(z - 55.25)));
    }
  });
});

describe('thin car parks', () => {
  const area = (id: number, kind: PaintShape['kind'], rings: Pt[][]): PaintShape => ({ id, kind, rings });
  const metres = (b: number) => (b - SDF_ZERO) * SDF_UNIT;
  const LEVELS = [20, 10, 5];

  test('a car park 0.7 px wide is not painted at that level', () => {
    for (const s of LEVELS) {
      // A bar 0.7 px wide along z, crossing the tile.
      const m = new MaskPainter([area(1, 'parking', [square(100 * s, -1000 * s, 100.7 * s, 1000 * s)])]).paint(0, 0, s);
      for (let r = -1; r <= 256; r++) {
        for (let c = 90; c <= 110; c++) {
          expect(pixel(m, c, r)[1], `s ${s}, pixel (${c}, ${r})`).toBe(0);
          expect(metres(pixel(m, c, r)[3]), `s ${s}, pixel (${c}, ${r})`).toBeLessThan(paintThresholdM('parking', s));
        }
      }
    }
  });

  test('a car park level 2 paints is not lost at level 1: too thin for it, it is painted there widened to 1.5 px', () => {
    // A 12 m x 73 m strip, as the one at (1222, -2112): 2.4 px at level 2, 1.2 px at level 1.
    const at = { x: 1000, z: 1000 };
    const long = 73, wide = 12;
    for (const deg of [0, 27, 45, 58]) {
      const [c, q] = [Math.cos((deg * Math.PI) / 180), Math.sin((deg * Math.PI) / 180)];
      const p = (u: number, v: number) => P(at.x + u * c - v * q, at.z + u * q + v * c);
      const ring = [p(0, 0), p(long, 0), p(long, wide), p(0, wide), p(0, 0)];
      const painter = new MaskPainter([area(1, 'parking', [ring])], 500);
      const drawn = (s: number) => {
        const m = painter.paint(0, 0, s);
        return (u: number, v: number): boolean => {
          const o = p(u, v), a = o.x / s - 0.5, b = o.z / s - 0.5, i = Math.floor(a), j = Math.floor(b), fu = a - i, fv = b - j;
          const g = (x: number, y: number) => metres(pixel(m, x, y)[3]);
          return pixel(m, Math.round(a), Math.round(b))[1] === PARKING
            && (g(i, j) * (1 - fu) + g(i + 1, j) * fu) * (1 - fv) + (g(i, j + 1) * (1 - fu) + g(i + 1, j + 1) * fu) * fv > 0;
        };
      };
      const [fine, coarse] = [drawn(5), drawn(10)];
      for (let u = 0; u <= long; u++) {
        // Whole along its middle, no dashes, at both levels; at level 1 no further than 0.25 px (2.5 m) outside it.
        if (u >= 3 && u <= long - 3) expect([fine(u, wide / 2), coarse(u, wide / 2)], `${deg} deg, ${u} m along`).toEqual([true, true]);
        for (const v of [-3, wide + 3]) expect(coarse(u, v), `${deg} deg, ${u} m along, ${v} m across`).toBe(false);
      }
      // At level 0 it is dropped.
      const l0 = painter.paint(0, 0, 20);
      for (let r = -1; r <= 256; r++) for (let k = -1; k <= 256; k++) expect(pixel(l0, k, r)[1]).toBe(0);
    }
  });

  test('a car park 3 px wide keeps its exact distances, corners included', () => {
    for (const s of LEVELS) {
      // A 3 px x 40 px bar inside the tile: its four right-angled corners are kept.
      const ring = square(50.3 * s, 60.1 * s, 53.3 * s, 100.1 * s);
      const m = new MaskPainter([area(1, 'parking', [ring])]).paint(0, 0, s);
      for (let r = -1; r <= 256; r++) {
        for (let c = -1; c <= 256; c++) {
          const d = polygonDistance(P((c + 0.5) * s, (r + 0.5) * s), ring, []);
          expect(pixel(m, c, r)[3], `s ${s}, pixel (${c}, ${r})`).toBe(sdfByte(d));
        }
      }
    }
  });

  test('a wide yard with a thin tail keeps the yard and loses the tail', () => {
    // Level 1 (10 m pixels, rho 7.5 m): a yard [0, 100]² with a tail 8 m (0.8 px) wide along z ∈ [40, 48] out to x = 400,
    // one polygon. The tail goes but for a stub of at most 2 rho; pixels farther than the saturation range (32 m) from
    // the tail keep the yard's exact distance; the yard is drawn.
    const s = 10, x0 = -200, z0 = -200;
    const L = [P(0, 0), P(100, 0), P(100, 40), P(400, 40), P(400, 48), P(100, 48), P(100, 100), P(0, 100), P(0, 0)];
    const yard = square(0, 0, 100, 100);
    const m = new MaskPainter([area(1, 'parking', [L])]).paint(x0, z0, s);
    const tailDistance = (x: number, z: number) => Math.hypot(Math.max(100 - x, 0, x - 400), Math.max(40 - z, 0, z - 48));
    let far = 0;
    for (let r = -1; r <= 256; r++) {
      for (let c = -1; c <= 256; c++) {
        const x = x0 + (c + 0.5) * s, z = z0 + (r + 0.5) * s;
        const at = `pixel (${c}, ${r}) at (${x}, ${z})`;
        if (tailDistance(x, z) > 32 + s) { expect(pixel(m, c, r)[3], at).toBe(sdfByte(polygonDistance(P(x, z), yard, []))); far++; }
        if (x >= 100 + 2 * 7.5 + s / 2 && x <= 420 && z >= 0 && z <= 90) expect(metres(pixel(m, c, r)[3]), at).toBeLessThan(0);
        if (x > 5 && x < 95 && z > 5 && z < 95) {
          expect(metres(pixel(m, c, r)[3]), at).toBeGreaterThan(0);
          expect(pixel(m, c, r)[1], at).toBe(PARKING);
        }
      }
    }
    expect(far).toBeGreaterThan(50000);
  });

  test('where a car park loses thin parts, a piece left under the minimum area goes too', () => {
    // Level 2 (5 m pixels): a 20 m x 20 m yard (400 m²) with a tail 3 m wide; with a 500 m² minimum nothing is painted.
    const L = [P(0, 0), P(20, 0), P(20, 8), P(200, 8), P(200, 11), P(20, 11), P(20, 20), P(0, 20), P(0, 0)];
    const kept = new MaskPainter([area(1, 'parking', [L])]).paint(-50, -50, S);
    const none = new MaskPainter([area(1, 'parking', [L])], 500).paint(-50, -50, S);
    expect(pixel(kept, 12, 12)[1]).toBe(PARKING);   // (12.5, 12.5): in the yard
    for (let r = -1; r <= 256; r++) for (let c = -1; c <= 256; c++) expect(pixel(none, c, r)[1], `pixel (${c}, ${r})`).toBe(0);
  });
});
