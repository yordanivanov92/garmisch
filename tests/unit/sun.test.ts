import { expect, test } from 'vitest';
import { dayGrade, GARMISCH, lightingFor, sunPosition, type LightingParams } from '../../src/sky/sun';

const deg = (r: number) => r * 180 / Math.PI;
const rad = (d: number) => d * Math.PI / 180;

// --- From the brief, verbatim ---

test('winter solstice solar noon', () => { const s = sunPosition(new Date('2026-12-21T11:14:00Z'), 47.49, 11.09);
  expect(deg(s.elevationRad)).toBeCloseTo(19.07, 0); expect(Math.abs(deg(s.azimuthRad) - 180)).toBeLessThan(2); });
test('summer solstice solar noon', () => { const s = sunPosition(new Date('2026-06-21T11:17:30Z'), 47.49, 11.09);
  expect(Math.abs(deg(s.elevationRad) - 65.95)).toBeLessThan(0.5); });
test('midnight is below the horizon', () => { expect(sunPosition(new Date('2026-12-21T23:00:00Z'), 47.49, 11.09).elevationRad).toBeLessThan(0); });
test('morning sun is in the east', () => { const a = deg(sunPosition(new Date('2026-12-21T08:00:00Z'), 47.49, 11.09).azimuthRad); expect(a).toBeGreaterThan(100); expect(a).toBeLessThan(160); });
test('never dark: light stays usable at every sun height', () => {
  for (let e = -60; e <= 70; e += 0.5) { const L = lightingFor(Math.PI, e * Math.PI / 180);
    expect(L.sunIntensity + L.hemiIntensity).toBeGreaterThanOrEqual(1.0); expect(L.lightDir.y).toBeGreaterThanOrEqual(0.13);
    expect(Math.hypot(L.lightDir.x, L.lightDir.y, L.lightDir.z)).toBeCloseTo(1, 5); } });
test('night flag', () => { expect(lightingFor(0, -0.2).isNight).toBe(true); expect(lightingFor(Math.PI, 0.3).isNight).toBe(false); });
test('south sun lights from +z', () => { expect(lightingFor(Math.PI, 0.4).lightDir.z).toBeGreaterThan(0.5); });

// --- Additional behaviour ---

test('GARMISCH coordinates', () => {
  expect(GARMISCH).toEqual({ lat: 47.49, lon: 11.09 });
});

test('azimuth is normalised to [0, 2π)', () => {
  for (let h = 0; h < 24; h++) {
    const a = sunPosition(new Date(Date.UTC(2026, 2, 20, h, 30)), GARMISCH.lat, GARMISCH.lon).azimuthRad;
    expect(a).toBeGreaterThanOrEqual(0); expect(a).toBeLessThan(2 * Math.PI);
  }
});

test('afternoon sun is in the west', () => {
  const a = deg(sunPosition(new Date('2026-12-21T14:30:00Z'), GARMISCH.lat, GARMISCH.lon).azimuthRad);
  expect(a).toBeGreaterThan(200); expect(a).toBeLessThan(260);
});

test('full day at and above 10°: exact day values', () => {
  for (const e of [10, 20, 65]) {
    const L = lightingFor(Math.PI, rad(e));
    expect(L.isNight).toBe(false);
    expect(L.sunIntensity).toBe(3.1); expect(L.hemiIntensity).toBe(1.9);
    expect(L.sunColor).toBe(0xffe0b8); expect(L.hemiSky).toBe(0xc6dcff); expect(L.hemiGround).toBe(0xa3add0);
    expect(L.skyTop).toBe(0x3f86d8); expect(L.skyHorizon).toBe(0xcfe2f4); expect(L.fogColor).toBe(0xb9d3ee);
  }
});

test('east sun lights from +x', () => {
  const d = lightingFor(Math.PI / 2, rad(30)).lightDir;
  expect(d.x).toBeCloseTo(Math.cos(rad(30)), 9); expect(d.y).toBeCloseTo(Math.sin(rad(30)), 9); expect(d.z).toBeCloseTo(0, 9);
});

test('north sun lights from -z', () => {
  expect(lightingFor(0, rad(30)).lightDir.z).toBeLessThan(-0.5);
});

test('daytime light direction is clamped to 8° elevation', () => {
  for (const e of [7, 2, 0, -1.9]) expect(lightingFor(Math.PI, rad(e)).lightDir.y).toBeCloseTo(Math.sin(rad(8)), 9);
  expect(lightingFor(Math.PI, rad(30)).lightDir.y).toBeCloseTo(Math.sin(rad(30)), 9);
});

test('night is below -2°, with a fixed cool moon from the south-east at 35°', () => {
  expect(lightingFor(Math.PI, rad(-2)).isNight).toBe(false);
  expect(lightingFor(Math.PI, rad(-2.01)).isNight).toBe(true);
  for (const [az, e] of [[0, -3], [Math.PI, -10], [4, -45], [1, -90]]) {
    const L = lightingFor(az, rad(e));
    expect(L.isNight).toBe(true);
    const c = Math.cos(rad(35)) / Math.SQRT2;
    expect(L.lightDir.x).toBeCloseTo(c, 9); expect(L.lightDir.y).toBeCloseTo(Math.sin(rad(35)), 9); expect(L.lightDir.z).toBeCloseTo(c, 9);
    expect(L.hemiIntensity).toBeGreaterThanOrEqual(0.5);
    // The moon brightens from the hand-over; full moonlight from -6°.
    if (e <= -6) expect(L.sunIntensity).toBeGreaterThanOrEqual(0.6);
  }
  const moon = lightingFor(Math.PI, rad(-20)).sunColor;
  expect(moon & 0xff).toBeGreaterThan((moon >> 16) & 0xff); // blue dominates red
});

test('night sky is dark but not black', () => {
  const top = lightingFor(Math.PI, rad(-30)).skyTop;
  const r = (top >> 16) & 0xff, g = (top >> 8) & 0xff, b = top & 0xff;
  expect(b).toBeGreaterThan(30); expect(b).toBeLessThan(110); expect(b).toBeGreaterThan(r);
  expect(g).toBeLessThan(90);
});

test('low sun is warm: the sun colour is redder than at full day', () => {
  const low = lightingFor(Math.PI, rad(0.5)).sunColor, day = lightingFor(Math.PI, rad(30)).sunColor;
  const warmth = (c: number) => ((c >> 16) & 0xff) - (c & 0xff);
  expect(warmth(low)).toBeGreaterThan(warmth(day));
});

test('intensities change smoothly through twilight', () => {
  let prev = lightingFor(Math.PI, rad(-10));
  for (let i = -99; i <= 100; i++) {
    const L = lightingFor(Math.PI, rad(i / 10));
    expect(Math.abs(L.sunIntensity - prev.sunIntensity)).toBeLessThan(0.15);
    expect(Math.abs(L.hemiIntensity - prev.hemiIntensity)).toBeLessThan(0.15);
    prev = L;
  }
});

test('colours change smoothly with elevation', () => {
  const keys = ['sunColor', 'hemiSky', 'hemiGround', 'skyTop', 'skyHorizon', 'fogColor'] as const;
  const channels = (c: number) => [(c >> 16) & 0xff, (c >> 8) & 0xff, c & 0xff];
  let prev: LightingParams = lightingFor(Math.PI, rad(-60));
  for (let i = -599; i <= 700; i++) {
    const L = lightingFor(Math.PI, rad(i / 10));
    for (const k of keys) {
      const a = channels(prev[k]), b = channels(L[k]);
      for (let ch = 0; ch < 3; ch++) expect(Math.abs(a[ch] - b[ch])).toBeLessThanOrEqual(8);
    }
    prev = L;
  }
});

test('sun-to-moon hand-over happens at the dimmest direct light', () => {
  let minI = Infinity, minE = NaN;
  for (let i = -600; i <= 700; i++) {
    const I = lightingFor(Math.PI, rad(i / 10)).sunIntensity;
    if (I < minI) { minI = I; minE = i / 10; }
  }
  expect(minE).toBeCloseTo(-2, 5);
});

test('the moon is never rose: below -2° the direct light is cool', () => {
  for (let i = -21; i >= -600; i--) {
    const c = lightingFor(Math.PI, rad(i / 10)).sunColor;
    expect(c & 0xff).toBeGreaterThan((c >> 16) & 0xff);
    expect(c & 0xff).toBeGreaterThan((c >> 8) & 0xff);
  }
});

/** Light falling on flat open snow: direct light at its height plus the sky light, as linear luminance. */
function groundLight(L: LightingParams): number {
  const lum = (hex: number) => {
    const lin = (v: number) => { const c = v / 255; return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4; };
    return 0.2126 * lin((hex >> 16) & 0xff) + 0.7152 * lin((hex >> 8) & 0xff) + 0.0722 * lin(hex & 0xff);
  };
  return L.sunIntensity * lum(L.sunColor) * Math.max(L.lightDir.y, 0) + L.hemiIntensity * lum(L.hemiSky);
}

test('the scene darkens as the sun sinks: the moonlit night is never brighter than the hand-over', () => {
  const handOver = groundLight(lightingFor(Math.PI, rad(-2)));
  let prev = groundLight(lightingFor(Math.PI, rad(10)));
  for (let i = 99; i >= -100; i--) {
    const light = groundLight(lightingFor(Math.PI, rad(i / 10)));
    // Never brighter by more than an invisible 0.5% from one tenth of a degree to the next.
    expect(light).toBeLessThanOrEqual(prev * 1.005);
    if (i <= -20) expect(light).toBeLessThanOrEqual(handOver);
    prev = light;
  }
  // The direct light is out at the hand-over, so the moon's direction takes over unseen.
  expect(lightingFor(Math.PI, rad(-2)).sunIntensity).toBe(0);
  const jump = groundLight(lightingFor(Math.PI, rad(-2.01))) - handOver;
  expect(Math.abs(jump)).toBeLessThan(0.002 * handOver);
});

test('the day\'s grade goes with the light, not at one sun height: whole with the sun up, none 4 degrees below', () => {
  for (const el of [0, 5, 60]) expect(dayGrade(rad(el))).toBe(1);
  for (const el of [-4, -10, -60]) expect(dayGrade(rad(el))).toBe(0);
  expect(dayGrade(rad(-2))).toBeCloseTo(0.5, 9);
  // a play passes a tenth of a degree a frame: nowhere more than a few hundredths of the grade
  for (let i = 10; i > -50; i--) {
    const step = dayGrade(rad(i / 10)) - dayGrade(rad((i - 1) / 10));
    expect(step).toBeGreaterThanOrEqual(0);
    expect(step).toBeLessThan(0.05);
  }
});
