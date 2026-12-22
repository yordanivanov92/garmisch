import { Color, DataArrayTexture, ShaderLib, Texture, Vector2 } from 'three';
import type { WebGLProgramParametersWithUniforms } from 'three';
import { describe, expect, test } from 'vitest';
import type { MapMeta } from '../../src/data/formats';
import { Heightfield } from '../../src/geo/heightfield';
import { snowGlsl } from '../../src/snow/snowGlsl';
import { BARE_COLOURS, GROUND_SNOW_GLSL } from '../../src/terrain/groundSnow';
import { BARE_ASPHALT, NIGHT_TONES, PAINT_COLOURS, PAINT_FRAGMENT } from '../../src/terrain/paint';
import { buildMapTextures, createTerrainMaterial } from '../../src/terrain/terrainMaterial';
import { glslFunctions } from './glsl';
import { colourDistance, litColour, oklab } from './litColour';

const bytes = (hex: string) => [1, 3, 5].map((k) => parseInt(hex.slice(k, k + 2), 16));
const light = (hex: string) => oklab(bytes(hex))[0];
const chroma = (hex: string) => { const [, a, b] = oklab(bytes(hex)); return Math.hypot(a, b); };
/** Noon in December, a low sun, dusk, night. */
const SUNS = [19, 3, -3, -10];
const SNOW = '#e2eefc';

describe('rock and asphalt without snow', () => {
  test('rock is a pale grey of little colour, warm in the open and cooler in its joints, apart from snow at any hour', () => {
    const { rock, rockDark } = BARE_COLOURS;
    expect(light(rock)).toBeGreaterThan(light('#968a80') + 0.08);
    expect(chroma(rock)).toBeLessThan(0.02);
    expect(chroma('#968a80')).toBeGreaterThan(0.02);
    const [r, , b] = bytes(rock), [dr, , db] = bytes(rockDark);
    expect(r).toBeGreaterThan(b);
    expect(db).toBeGreaterThan(dr);
    expect(light(rockDark)).toBeLessThan(light(rock) - 0.12);
    for (const sun of SUNS) expect(colourDistance(litColour(rock, sun), litColour(SNOW, sun)), `sun at ${sun}°`).toBeGreaterThan(0.1);
  });

  test('car parks and streets are neutral and well darker than with snow round them, but no black', () => {
    for (const k of ['parking', 'street'] as const) {
      expect(chroma(BARE_ASPHALT[k])).toBeLessThan(0.01);
      expect(light(BARE_ASPHALT[k])).toBeLessThan(light(PAINT_COLOURS[k]) - 0.12);
      expect(light(BARE_ASPHALT[k])).toBeGreaterThan(0.5);
      // no longer pale against the meadow round them: nearer to it than their snowed tones are
      for (const g of [BARE_COLOURS.meadowGreen, BARE_COLOURS.meadowOchre]) {
        const far = (hex: string) => colourDistance(litColour(hex, 19), litColour(g, 19));
        expect(far(BARE_ASPHALT[k])).toBeLessThan(0.6 * far(PAINT_COLOURS[k]));
      }
    }
    // By the ground's snow; all of it: the tones as they were, by day and by night.
    for (const [kind, name] of [['PARKING', 'PARKING'], ['ROAD_STREET', 'STREET']]) {
      expect(PAINT_FRAGMENT).toContain(`PAINT_INFRA[PAINT_KIND_${kind}] *= mix(PAINT_${name}_BARE / PAINT_INFRA_DAY[PAINT_KIND_${kind}], vec3(1.0), paintGroundSnow);`);
    }
    expect(new Color(NIGHT_TONES.street).r).toBeLessThan(new Color(PAINT_COLOURS.street).r);
  });
});

/** The terrain's fragment program as the renderer makes it. */
function terrainFragment(): string {
  const meta: MapMeta = { format: 'garmisch-map-2', W: 4, H: 4, mPerPx: 10, originE: 0, originN: 0, utmZone: 32, minElev: 1000, maxElev: 1040, source: 'test' };
  const hf = new Heightfield(meta, new Uint16Array(16));
  const v = (value: unknown) => ({ value });
  const cdlod = { uHeights: v(new DataArrayTexture()), uNormals: v(new DataArrayTexture()), uEye: v({ x: 0, y: 0, z: 0 }), uEyeLift: v(0), uNow: v(0), uGrid: v(32), uFloorY: v(0) };
  const paint = { uMasks: v(new DataArrayTexture()), uPaintInfo: v(new Texture()), uPaintDetail: v(1), uPaintNight: v(0), uStreetReach: v(new Vector2(1, 2)), uFreeride: v(new Texture()), uFreerideCount: v(0) };
  const m = createTerrainMaterial(hf, cdlod as never, buildMapTextures(hf), null, paint as never);
  const shader = { uniforms: {}, vertexShader: ShaderLib.standard.vertexShader, fragmentShader: ShaderLib.standard.fragmentShader, defines: m.defines };
  m.onBeforeCompile(shader as unknown as WebGLProgramParametersWithUniforms, undefined as never);
  m.dispose();
  return shader.fragmentShader;
}

describe('the snow costs a fragment nothing where it shows nothing', () => {
  test('no noise is made where no noise can change the ground: bare below the band, white from its end', () => {
    const m = GROUND_SNOW_GLSL.match(/abs\(swe - ([\d.]+)\), vec2\(([\d.]+)\)/);
    expect(m).not.toBeNull();
    const [mid, half] = [Number(m![1]), Number(m![2])];
    const { coverDrawn } = glslFunctions(snowGlsl, ['coverDrawn']);
    for (const noise of [-1, 0, 0.5, 1, 2]) {
      for (const soft of [0.1, 0.5, 1]) {
        expect(coverDrawn(mid - half, noise, soft)).toBeCloseTo(0, 9);
        expect(coverDrawn(mid + half, noise, soft)).toBeCloseTo(1, 9);
      }
    }
  });

  test('off the forest its two stages end at once, and the crowns are not searched for; rock and bare ground are made only where they show', () => {
    const f = terrainFragment();
    expect(f).toContain('float terrainWood = terrainCover > 0.0 ? mix(terrainCover, 1.0, terrainModelled) : 0.0;');
    // each ends after the derivatives it takes, before its noise and its crowns
    const stage = (name: string, end: string, work: string) => {
      const at = f.indexOf(`vec3 ${name}(`);
      const [spread, out, cost] = ['forestSpread(n)', end, work].map((s) => f.indexOf(s, at));
      expect(spread).toBeGreaterThan(at);
      expect(out).toBeGreaterThan(spread);
      expect(cost).toBeGreaterThan(out);
    };
    stage('forestFloor', 'if (cover <= 0.0) return ground;', 'terrainFbm(');
    stage('forestStandIn', 'if (cover <= 0.001) return base;', 'terrainHash(');
    expect(f).toContain('if (terrainGroundSnow < 1.0 && rock < 1.0 && terrainWooded < 1.0)');
    expect(f).toContain('if (rock <= 0.0 || terrainWooded >= 1.0) return snow;');
  });
});
