import { expect, test } from '@playwright/test';
import { INFRA_KINDS } from '../../src/data/formats';
import { detachedPieces, edgeStrays, shownKindFragment, shownKinds } from './paintComponents';
import { probePaint, realMask } from './paintProbe';

// Every test here has a page of its own: they run in parallel across the workers (playwright.config.ts).
test.describe.configure({ mode: 'parallel' });

// Where a railway meets a street, a road or a car park, its edge is one clean boundary: no piece of one kind's colour
// lies apart inside another's (a lens, a sliver, a drop hanging on by a thread), and the railway's edge is a straight
// line, no tab, tick, jog or saw. The terrain material's own paint stage (paintProbe.ts) draws the real finest masks
// from above, at 0.1 m an image pixel, around such places (and where a street meets a road, a road a car park).
// - Pieces apart: each kind's drawn area (paintComponents.ts: where the infrastructure covers a pixel, the kind whose
//   colour it shows, read from the shader's own choice; opened by a disc 0.1 m in radius, so that a piece hanging on by
//   a thread counts as apart) must have no piece under 30 m² that touches no edge of the image and lies with three
//   quarters of its rim or more on other infrastructure, not snow. The opening takes away what is narrower than 0.2 m:
//   under a device pixel at 250 m.
// - The railway's edge (edgeStrays): within 10 m of the place, over every 6 m of the railway's edge beside another
//   kind, its spread across the line fitted to it, at most EDGE_SPREAD_M (the image's own steps take about 0.1 m).
// Neither may pass for want of data: each place must read its tiles and draw both the railway and another kind.
// Seen failing before the railway's edge was the line through its steps (RAIL_STEP_KEEP in paint.ts), at 6172411: a
// tab of 2.9 m south of Farchant, jogs of 1.1 m at the Farchant line and 0.8 m beside it, 0.9 m beside the station's
// car park. Before 6172411, pieces at four places: a railway sliver of 1.9 m² inside the street south of Farchant, a road
// lens of 2.2 m² inside the railway at the B 23 tooth, railway drops of 0.8 m² along the Hausberg stop's edge, street
// specks of 0.4 m² inside the railway at Hammersbach.
// The street pixels wedged between the railway and the Bahnhof car park at (1536, -2606) are a map feature (four pixels
// of street in the mask, enclosed): the car park places' squares keep clear of them.

/** World centre (m), the half side of the square drawn (m), and whether the railway's edge is measured there. */
const PLACES: Record<string, [number, number, number, boolean]> = {
  'rail south of Farchant, the second band end': [3028, -7212, 40, false],
  'rail south of Farchant, the band end': [3069, -7320, 40, true],
  'rail south of Farchant, between a road and a street': [3164, -7465, 30, true],
  'the B 23 tooth': [-9252, -587, 40, false],
  'the Hausberg stop': [1588, -1313, 50, false],
  'the Farchant line': [2911, -6329, 40, true],
  'beside the Farchant line': [2918, -6358, 30, true],
  'Hammersbach': [-3728, 208, 40, true],
  'the car park west of the station': [1538, -2625, 15, false],
  'beside the car park west of the station': [1540, -2590, 12, true],
  'the station yard and its car park': [1747, -2012, 50, false],
  'a street meeting a road (1278)': [1278, -2033, 40, false],
  'a road meeting a car park (Ausserfernbahn)': [-6400, -905, 40, true],
};
const PX = 0.1;
const EDGE_SPREAD_M = 0.6;
const RAIL = INFRA_KINDS.indexOf('railway');

test.describe('where a railway meets other kinds: no piece apart, a straight edge', () => {
  for (const [name, [x, z, half, edge]] of Object.entries(PLACES)) {
    test(name, async ({ page }, info) => {
      // The probe draws no app: the same in either project.
      test.skip(info.project.name !== 'portrait', 'drawn once');
      const real = realMask(x, z);
      // The masks of the place's square are there.
      const [c0, r0] = [Math.floor((x - real.ox - half) / 5), Math.floor((z - real.oz - half) / 5)];
      for (let r = r0; r <= r0 + (2 * half) / 5 + 1; r++) for (let c = c0; c <= c0 + (2 * half) / 5 + 1; c++) real.mask.pixelAt(c, r);
      expect(real.missing(), 'the masks are there').toBe(0);
      const n = Math.round((2 * half) / PX);
      const img = await probePaint(page, real.mask, {
        x0: x - real.ox - half, z0: z - real.oz - half, x1: x - real.ox + half, z1: z - real.oz + half, w: n, h: n,
      }, shownKindFragment());
      const kinds = shownKinds(img);
      let [rail, other] = [0, 0];
      for (const k of kinds) if (k === RAIL) rail++; else if (k > 0) other++;
      if (name !== 'a street meeting a road (1278)') expect(rail * PX * PX, 'railway drawn (m²)').toBeGreaterThan(20);
      expect(other * PX * PX, 'another kind drawn (m²)').toBeGreaterThan(20);
      const at = (p: { x: number; y: number }) => `${(x - half + p.x * PX).toFixed(1)}, ${(z - half + p.y * PX).toFixed(1)}`;
      const pieces = detachedPieces(kinds, n, n, PX, 30, PX);
      const apart = pieces.filter((p) => p.enclosed >= 0.75).map((p) => `${INFRA_KINDS[p.kind]} ${p.area} m² at ${at(p)}`);
      // The railway's edge within 10 m of the place.
      const c = Math.round(Math.min(half, 13) / PX);
      const m = Math.round(n / 2);
      const crop = new Int8Array(4 * c * c);
      for (let j = 0; j < 2 * c; j++) for (let i = 0; i < 2 * c; i++) crop[j * 2 * c + i] = kinds[(m - c + j) * n + m - c + i];
      const strays = edgeStrays(crop, 2 * c, 2 * c, PX, RAIL);
      const worst = strays.length ? strays[0].spread : 0;
      console.log(`${name}: ${apart.length} pieces apart; the railway's edge spreads ${worst} m at worst`);
      expect(apart).toEqual([]);
      if (edge) expect(worst, 'the railway edge\'s spread across its line over 6 m (m)').toBeLessThanOrEqual(EDGE_SPREAD_M);
    });
  }
});
