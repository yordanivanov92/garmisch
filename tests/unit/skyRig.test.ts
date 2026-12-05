import { Scene, Vector3 } from 'three';
import { expect, test } from 'vitest';
import { SkyRig } from '../../src/sky/skyRig';
import { lightingFor } from '../../src/sky/sun';

const view = { target: { x: 0, y: 1000, z: 0 }, distance: 3000, cameraPosition: new Vector3(0, 2000, 3000), domeRadius: 50_000, minY: 600, maxY: 3000 };
const rad = (d: number) => d * Math.PI / 180;

test('the bounce light comes from opposite the sun, low over the lit snow', () => {
  const rig = new SkyRig(new Scene(), 1024);
  const l = lightingFor(rad(198), rad(19));
  rig.update(l, l.lightDir, view);
  const towards = rig.bounce.position.clone().sub(rig.bounce.target.position).normalize();
  // Horizontally opposite the light, a little above the horizon.
  expect(towards.x * l.lightDir.x + towards.z * l.lightDir.z).toBeLessThan(0);
  expect(Math.atan2(towards.x, -towards.z)).toBeCloseTo(Math.atan2(-l.lightDir.x, l.lightDir.z), 5);
  expect(towards.y).toBeGreaterThan(0);
  expect(towards.y).toBeLessThan(0.35);
  expect(rig.bounce.intensity).toBeGreaterThan(0);
  expect(rig.bounce.intensity).toBeLessThan(0.5 * rig.sun.intensity);
  expect(rig.bounce.castShadow).toBe(false);
});

test('no bounce light at night, and it fades out with the sun at dusk', () => {
  const rig = new SkyRig(new Scene(), 1024);
  const night = lightingFor(rad(0), rad(-20));
  rig.update(night, night.lightDir, view);
  expect(rig.bounce.intensity).toBe(0);
  let last = Infinity;
  for (let e = 10; e >= -2; e -= 0.5) {
    const l = lightingFor(rad(230), rad(e));
    rig.update(l, l.lightDir, view);
    expect(rig.bounce.intensity).toBeLessThanOrEqual(last + 1e-9);
    last = rig.bounce.intensity;
  }
  expect(last).toBeCloseTo(0, 6);
});
