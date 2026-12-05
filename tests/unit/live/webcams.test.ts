import { expect, test } from 'vitest';
import { worldToLonLat } from '../../../src/live/geo';
import { WEBCAMS, WEBCAM_CREDIT, webcamImageUrl, webcamPageUrl } from '../../../src/live/webcams';

/** The map box in world metres (E 646000–666480, N 5247000–5272600). */
const BOX = { minX: 646000 - 656240, maxX: 666480 - 656240, minZ: 5259800 - 5272600, maxZ: 5259800 - 5247000 };

test('17 cameras inside the map box with valid links', () => {
  expect(WEBCAMS).toHaveLength(17);
  expect(new Set(WEBCAMS.map((w) => w.id)).size).toBe(17);
  expect(WEBCAMS.some((w) => w.id.startsWith('meilerhuette-nord'))).toBe(false);
  for (const w of WEBCAMS) {
    expect(w.x, w.id).toBeGreaterThan(BOX.minX);
    expect(w.x, w.id).toBeLessThan(BOX.maxX);
    expect(w.z, w.id).toBeGreaterThan(BOX.minZ);
    expect(w.z, w.id).toBeLessThan(BOX.maxZ);
    expect(w.elevM).toBeGreaterThanOrEqual(700);
    expect(w.elevM).toBeLessThanOrEqual(2970);
    expect(w.viewDeg).toBeGreaterThanOrEqual(0);
    expect(w.viewDeg).toBeLessThan(360);
    expect([30, 60]).toContain(w.intervalMin);
    expect(w.name.length).toBeGreaterThan(0);
    for (const width of [400, 640, 1200] as const) {
      expect(webcamImageUrl(w.id, width)).toBe(`https://www.foto-webcam.eu/webcam/${w.id}/current/${width}.jpg`);
    }
    expect(webcamPageUrl(w.id)).toBe(`https://www.foto-webcam.eu/webcam/${w.id}/`);
    expect(Object.isFrozen(w)).toBe(true);
  }
  // places: the summit cameras sit together on the Zugspitze, the Wank camera north-east of town
  const at = (id: string) => WEBCAMS.find((w) => w.id === id)!;
  const summit = worldToLonLat(at('zugspitze').x, at('zugspitze').z);
  expect(summit.latDeg).toBeCloseTo(47.42083, 6);
  expect(summit.lonDeg).toBeCloseTo(10.98473, 6);
  expect(Math.hypot(at('zugspitze-sued').x - at('zugspitze-nord').x, at('zugspitze-sued').z - at('zugspitze-nord').z)).toBeLessThan(200);
  expect(at('wank').x).toBeGreaterThan(at('hausberg').x);
  expect(at('wank').z).toBeLessThan(at('hausberg').z);
  expect(at('leutasch').intervalMin).toBe(60);
  expect(WEBCAM_CREDIT).toBe('www.foto-webcam.eu');
  expect(() => webcamPageUrl('../x')).toThrow();
  expect(() => webcamImageUrl('wank', 800 as 640)).toThrow();
});
