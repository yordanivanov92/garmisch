import { expect, test } from 'vitest';
import { COVER, coverShare, roofSnow, treeSnow } from '../../src/snow/cover';
import { decodeValue, encodeValue, FRAME_MAX } from '../../src/snow/frames';
import { snowGlsl, SNOW_UNIFORMS } from '../../src/snow/snowGlsl';
import { glslFunctions } from './glsl';

const glsl = glslFunctions(snowGlsl, ['coverDrawn', 'coverShare', 'treeSnow', 'roofSnow', 'snowQuantity']);

test('a strip of 64 water contents at five noises: the shader\'s cover is cover.ts\'s, within 1/255', () => {
  for (let i = 0; i < 64; i++) {
    for (const noise of [-0.5, 0, 0.3, 0.5, 1, 1.5]) {
      const swe = (i / 63) * 1.5 * COVER.deepMm;
      expect(Math.abs(glsl.coverShare(swe, noise) - coverShare(swe, noise))).toBeLessThan(1 / 255);
    }
    const fresh = (i / 63) * 100;
    expect(Math.abs(glsl.treeSnow(fresh) - treeSnow(fresh))).toBeLessThan(1 / 255);
    const roof = (i / 63) * 20;
    expect(Math.abs(glsl.roofSnow(roof) - roofSnow(roof))).toBeLessThan(1 / 255);
  }
});

test('the drawn cover narrows the same band to a crisp edge about its middle: none at no snow, all from COVER.deepMm', () => {
  for (const noise of [0, 0.25, 0.5, 1]) {
    const T = COVER.thresholdMm * (0.5 + noise);
    for (const soft of [0.05, 0.3, 1]) {
      expect(glsl.coverDrawn(0, noise, soft)).toBe(0);
      expect(glsl.coverDrawn(COVER.deepMm, noise, soft)).toBe(1);
      expect(glsl.coverDrawn(T, noise, soft)).toBeCloseTo(0.5, 6);
    }
    // crisp: the change from bare to white takes a tenth of a threshold
    expect(glsl.coverDrawn(0.93 * T, noise, 0.1)).toBe(0);
    expect(glsl.coverDrawn(1.07 * T, noise, 0.1)).toBe(1);
  }
});

test('the shader reads a code as the middle of what it stands for, so the encoding\'s rounding up does not raise the cover', () => {
  let raised = 0;
  let drawn = 0;
  let n = 0;
  for (let q = 2; q <= 14; q += 0.05, n++) {
    const code = encodeValue(q, FRAME_MAX.sweMm);
    raised += coverShare(decodeValue(code, FRAME_MAX.sweMm), 0.5) - coverShare(q, 0.5);
    const d = glsl.coverShare(glsl.snowQuantity(code / 255, FRAME_MAX.sweMm), 0.5) - coverShare(q, 0.5);
    expect(Math.abs(d)).toBeLessThan(0.075);
    drawn += d;
  }
  expect(raised / n).toBeGreaterThan(0.03);
  expect(Math.abs(drawn / n)).toBeLessThan(0.005);
  // no snow stays none, a trace stays a trace, and full scale is deep
  expect(glsl.snowQuantity(0, 2000)).toBe(0);
  expect(glsl.snowQuantity(1 / 255, 2000)).toBeGreaterThan(0);
  expect(glsl.snowQuantity(1, 2000)).toBeGreaterThan(1990);
});

test('two frames are mixed as quantities, not as codes', () => {
  expect(snowGlsl).toMatch(/mix\(a, snowDecode\(textureLod\(uSnowB, uv, 0\.0\)\), uSnowMix\)/);
  expect(snowGlsl).toContain(`vec4(${FRAME_MAX.sweMm}.0, ${FRAME_MAX.sweMm}.0, ${FRAME_MAX.freshMm}.0, ${FRAME_MAX.depthMm}.0)`);
});

test('without a snow layer every material reads deep snow', () => {
  expect([...(SNOW_UNIFORMS.uSnowA.value.image as { data: Uint8Array }).data]).toEqual([255, 255, 255, 255]);
  expect(SNOW_UNIFORMS.uSnowB.value).toBe(SNOW_UNIFORMS.uSnowA.value);
  expect(SNOW_UNIFORMS.uSnowMix.value).toBe(0);
});
