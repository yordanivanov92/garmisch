import { ShaderChunk, ShaderLib, Scene, Vector3 } from 'three';
import { afterEach, describe, expect, test } from 'vitest';
import { QUALITY } from '../../src/quality';
import { FAR_ALL_M, FAR_FROM_M, FAR_RADIUS_M, FILTER_TEXELS, fitShadowFilter, SHADOW_GLSL, SHADOW_UNIFORMS, withShadowFilter } from '../../src/sky/shadowFilter';
import { SkyRig } from '../../src/sky/skyRig';
import { lightingFor } from '../../src/sky/sun';

const far = SHADOW_UNIFORMS.uShadowFar.value;
afterEach(() => { far.set(0, 0, 0, 0); });

describe("in three's shadow include", () => {
  const chunk = ShaderChunk.shadowmap_pars_fragment;

  test('stands in the place of the lookup, once, in the compare branch', () => {
    expect(chunk.split('float shadowLit(').length).toBe(2);
    expect(chunk.split('shadow = shadowLit( shadowMap, shadowCoord.xyz, radius, phi );').length).toBe(2);
    // three's own lookup stays for a light without the uniform's (no directional light casts)
    const at = chunk.indexOf('shadow = shadowLit(');
    const own = chunk.indexOf('shadow = (', at);
    expect(chunk.slice(at, own)).toContain('#else');
    expect(chunk.lastIndexOf('defined( SHADOWMAP_TYPE_PCF )', at)).toBeGreaterThan(-1);
    expect(chunk.indexOf('defined( SHADOWMAP_TYPE_VSM )')).toBeGreaterThan(own);
    // the bias is in the coordinate, and the box's edge is checked, before it
    expect(chunk.lastIndexOf('shadowCoord.z += shadowBias;', at)).toBeGreaterThan(-1);
    expect(chunk.lastIndexOf('if ( frustumTest ) {', at)).toBeGreaterThan(-1);
    // every lit material of three's takes the chunk in when its program is made
    expect(ShaderLib.standard.fragmentShader).toContain('#include <shadowmap_pars_fragment>');
  });

  test('balanced blocks and conditions', () => {
    for (const s of [chunk, SHADOW_GLSL]) {
      expect(s.split('{').length).toBe(s.split('}').length);
      expect((s.match(/^\s*#if/gm) ?? []).length).toBe((s.match(/^\s*#endif/gm) ?? []).length);
    }
  });

  test('refuses an include whose lookup is not the one it knows', () => {
    expect(() => withShadowFilter('float getShadow( sampler2DShadow shadowMap ) { return 1.0; }')).toThrow(/has changed/);
    expect(() => withShadowFilter('')).toThrow(/has changed/);
  });
});

describe('fitted to the shadow box', () => {
  test('the disc and the distances in the map\'s own measures', () => {
    fitShadowFilter('half', 800, 14_000, 2048);
    expect(far.x * 1600).toBeCloseTo(FAR_RADIUS_M, 6);
    expect(far.y * 14_000).toBeCloseTo(FAR_FROM_M, 6);
    expect(far.z * 14_000).toBeCloseTo(FAR_ALL_M, 6);
    expect(far.w).toBe(1);
    fitShadowFilter('whole', 800, 14_000, 2048);
    expect(far.w).toBe(2);
    fitShadowFilter('off', 800, 14_000, 2048);
    expect(far.w).toBe(0);
  });

  test("off once three's disc is as wide as the far one: at the change the two are the same width", () => {
    const half = (FAR_RADIUS_M / FILTER_TEXELS) * 2048 / 2;
    fitShadowFilter('half', half - 1, 14_000, 2048);
    expect(far.w).toBe(1);
    expect(far.x * 2048).toBeCloseTo(FILTER_TEXELS, 2);
    fitShadowFilter('half', half + 1, 14_000, 2048);
    expect(far.w).toBe(0);
  });

  test('by the sky at every update, as its quality says: low keeps the old lookup', () => {
    const l = lightingFor(198 * Math.PI / 180, 17 * Math.PI / 180);
    const view = { target: { x: 0, y: 700, z: 0 }, distance: 450, cameraPosition: new Vector3(0, 900, 400), domeRadius: 50_000, minY: 600, maxY: 2960 };
    const modes = (['low', 'medium', 'high'] as const).map((q) => {
      const rig = new SkyRig(new Scene(), QUALITY[q].shadowMap);
      rig.shadowFilter = QUALITY[q].shadowFilter;
      rig.update(l, l.lightDir, view);
      expect(far.z * rig.shadowCamera.far).toBeCloseTo(FAR_ALL_M, 6);
      return far.w;
    });
    expect(modes).toEqual([0, 1, 2]);
    // zoomed out it is off at every quality
    const rig = new SkyRig(new Scene(), QUALITY.high.shadowMap);
    rig.shadowFilter = 'whole';
    rig.update(l, l.lightDir, { ...view, distance: 9000 });
    expect(far.w).toBe(0);
  });
});
