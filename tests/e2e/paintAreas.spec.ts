import { expect, test } from '@playwright/test';
import { INFRA_KINDS } from '../../src/data/formats';
import { detachedPieces, shownKindFragment, shownKinds } from './paintComponents';
import { probePaint, realMask } from './paintProbe';

// Where two infrastructure kinds meet, the boundary is one edge: no piece of one kind's colour lies apart inside
// another's (a lens, a sliver, a drop hanging on by a thread). The terrain material's own paint stage (paintProbe.ts)
// draws the real finest masks from above, at 0.1 m an image pixel, around places where a railway meets a street, a
// road or a car park, a street meets a road and a road meets a car park. Each kind's drawn area (paintComponents.ts:
// where the infrastructure covers a pixel, the kind whose colour it shows, read from the shader's own choice; opened
// by a disc 0.1 m in radius, so that a piece hanging on by a thread counts as apart) must have no piece under 30 m²
// that touches no edge of the image and lies with three quarters of its rim or more on other infrastructure, not snow
// (a small piece in the snow is a small feature of the map, as a street's stub running into a car park).
// The opening also takes away whatever is narrower than 0.2 m before the pieces are counted: drops under a device
// pixel at 250 m are not seen (the Hausberg stop and Hammersbach keep four and two of 0.01 to 0.02 m², where the band's
// line comes back in, fading, beside the pixels that turn it off).
// Before the railway's band was drawn only where no other kind's pixel lies inside it (RAIL_BAND_INSIDE in paint.ts),
// four of these places drew such pieces: a railway sliver of 1.9 m² inside the street south of Farchant, a road lens
// of 2.2 m² inside the railway at the B 23 tooth, railway drops (0.8 m²) and street specks along the Hausberg stop's
// edge, and street specks of 0.4 m² inside the railway at Hammersbach.

/** World centre (m), the half side of the square drawn (m). */
const PLACES: Record<string, [number, number, number]> = {
  'rail south of Farchant, the second band end': [3028, -7212, 40],
  'rail south of Farchant, the band end': [3069, -7320, 40],
  'the B 23 tooth': [-9252, -587, 40],
  'the Hausberg stop': [1588, -1313, 50],
  'the Farchant line': [2911, -6329, 40],
  'Hammersbach': [-3728, 208, 40],
  'the station yard and its car park': [1747, -2012, 50],
  'a street meeting a road (1278)': [1278, -2033, 40],
  'a road meeting a car park (Ausserfernbahn)': [-6400, -905, 40],
};
const PX = 0.1;

test.describe('where two infrastructure kinds meet, no piece of one lies apart inside the other', () => {
  for (const [name, [x, z, half]] of Object.entries(PLACES)) {
    test(name, async ({ page }, info) => {
      // The probe draws no app: the same in either project.
      test.skip(info.project.name !== 'portrait', 'drawn once');
      const real = realMask(x, z);
      const n = Math.round((2 * half) / PX);
      const img = await probePaint(page, real.mask, {
        x0: x - real.ox - half, z0: z - real.oz - half, x1: x - real.ox + half, z1: z - real.oz + half, w: n, h: n,
      }, shownKindFragment());
      const pieces = detachedPieces(shownKinds(img), n, n, PX, 30, PX);
      const at = (p: { x: number; y: number }) => `${(x - half + p.x * PX).toFixed(1)}, ${(z - half + p.y * PX).toFixed(1)}`;
      const apart = pieces.filter((p) => p.enclosed >= 0.75).map((p) => `${INFRA_KINDS[p.kind]} ${p.area} m² at ${at(p)}`);
      console.log(`${name}: ${pieces.length} small pieces, ${apart.length} inside other kinds`);
      expect(apart).toEqual([]);
    });
  }
});
