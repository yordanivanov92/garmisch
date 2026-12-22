import { describe, expect, it, vi } from 'vitest';
import type { CameraState } from '../../src/camera/mapCamera';
import type { Quality } from '../../src/quality';
import { at, forestRig, TOWN } from './forestRig';

// Real data, CPU only: the map draws nothing while nothing changes, so the forest must come to a stop.
vi.setConfig({ testTimeout: 300_000 });

describe('the forest at rest', () => {
  // Where the near trees pass the room alone and are thinned evenly (evenLimit): the thinning decides how many trees stand
  // near enough for a finer level, and those what is left for the rest. Each view, and the pan that led to it (m, eastwards), if any.
  const views: [string, Quality, CameraState, number][] = [
    ['north-east of the town', 'low', at(TOWN.x + 2400, TOWN.z, 1500, 200, 25), 4800],
    ['the slopes above the town', 'medium', at(-897.1, 1537.2, 730, 315.77, 24.08), 0],
    ['close up', 'medium', at(-45.9, 937.3, 532.9, 327.05, 21.53), 0],
    ['close up, another way', 'high', at(565, 1228.2, 704.2, 19.8, 16.37), 0],
  ];
  for (const [name, q, view, metres] of views) {
    it(`${name} at ${q}${metres ? `, after a pan of ${metres} m` : ''}: nothing changes any more within 10 s`, async () => {
      const { forest, step, settle } = forestRig(q, 'terrain', 1 / 30);
      const from = (m: number): CameraState => ({ ...view, tx: view.tx - m });
      if (metres) await settle(from(metres), 'before the pan', 300);
      for (let m = metres - 13; m > 0; m -= 13) await step(from(m), `the pan, ${m} m before`);
      expect(await settle(view, 'at rest', 300)).not.toBeNull();
      forest.dispose();
    });
  }
});
