import { Color } from 'three';
import { describe, expect, test } from 'vitest';
import { createLiftCasterMaterial, LATTICE_GLSL, PART_COLOURS } from '../../src/lifts/liftMaterial';
import { glslFunctions } from './glsl';

const glsl = glslFunctions(LATTICE_GLSL, ['liftLatticeFar', 'liftLatticeLegs', 'liftLatticeBracing', 'liftLatticeAlpha'],
  ['LATTICE_PANEL', 'LATTICE_LEG', 'LATTICE_STRUT']);

/** A lattice face's opacity at (across, up) on a face of half-width hw, metres per pixel fx across and fy up. */
function alpha(a: number, y: number, hw: number, fx: number, fy: number): number {
  const cover = Math.max(glsl.liftLatticeLegs(a, hw, fx), glsl.liftLatticeBracing(a, y, hw, fx, fy));
  return glsl.liftLatticeAlpha(cover, glsl.liftLatticeFar(fx, fy));
}

const luma = (hex: string) => {
  const c = new Color(hex);
  return 0.2126 * c.r + 0.7152 * c.g + 0.0722 * c.b;
};

describe('lattice towers', () => {
  test('far away (struts under half a pixel) a lattice face is solid steel: no pixel of it cut out, legs or bracing', () => {
    for (const [fx, fy] of [[0.64, 0.64], [1, 1], [3, 3], [2, 0.4], [6, 0.2]]) {
      for (let a = -2.95; a <= 2.95; a += 0.11) {
        for (let y = 0; y < 40; y += 0.13) {
          const v = alpha(a, y, 3, fx, fy);
          expect(v, `alpha ${v} at ${a.toFixed(2)}, ${y.toFixed(2)}, fw ${fx} × ${fy}`).toBe(1);
        }
      }
    }
  });

  test('between near and far the panels close up gradually: never more open than close up', () => {
    // Mid-panel: open close up, solid far away, in between at least as covered as the step before.
    let last = -1;
    for (let fw = 0.2; fw <= 0.8; fw += 0.02) {
      const v = alpha(1.5, 2.5, 3, fw, fw);
      expect(v).toBeGreaterThanOrEqual(last - 1e-9);
      last = v;
    }
    expect(alpha(1.5, 2.5, 3, 0.2, 0.2)).toBe(0);
    expect(alpha(1.5, 2.5, 3, 0.8, 0.8)).toBe(1);
  });

  test('close up the bracing is cut out: open panels between the struts', () => {
    // Mid-panel, between the diagonals' crossing and a leg, 1 cm per pixel.
    expect(alpha(1.5, 2.5, 3, 0.01, 0.01)).toBe(0);
    // A leg.
    expect(alpha(2.9, 1.2, 3, 0.01, 0.01)).toBe(1);
    // Struts a pixel and a bit wide (a tower 800 m away on a phone): still drawn as struts, open between them.
    expect(alpha(1.5, 2.5, 3, 0.25, 0.25)).toBe(0);
    expect(alpha(0, 0, 3, 0.25, 0.25)).toBeGreaterThan(0.9);
    // A face seen nearly edge-on (coarse across, fine up): its horizontals are still drawn, and the panels open.
    expect(alpha(1.5, 2.5, 3, 0.6, 0.05)).toBeLessThan(0.1);
    expect(alpha(1.5, 0, 3, 0.6, 0.05)).toBeGreaterThan(0.9);
  });

  test('legs and outline are darker steel than the faces', () => {
    expect(luma(PART_COLOURS.darkSteel)).toBeLessThan(0.6 * luma(PART_COLOURS.lattice));
  });

  test('the shadow is cast by the same cut', () => {
    const m = createLiftCasterMaterial();
    const shader = { vertexShader: '#include <common>\n#include <uv_vertex>\n#include <begin_vertex>', fragmentShader: '#include <common>\n#include <alphatest_fragment>', uniforms: {} };
    m.onBeforeCompile(shader as never, null as never);
    expect(shader.fragmentShader).toContain('liftLatticeAlpha(');
    expect(shader.fragmentShader).toContain('discard');
  });
});
