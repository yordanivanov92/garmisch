import { ShaderLib, type Material } from 'three';
import { expect, test } from 'vitest';
import { createBuildingCasterMaterial, createBuildingMaterial, createBuildingUniforms } from '../../src/buildings/buildingMaterial';
import { createLiftMaterial, createLiftUniforms } from '../../src/lifts/liftMaterial';

// Programs shared between materials that differ only by a value (phase-1 performance report, fix 10): each program
// less is one compile less at every start. three shares a program between materials whose keys are equal, so their
// sources must be equal too; what differs goes into each material's own uniforms.

/** A material's program source as the renderer makes it (its onBeforeCompile on three's own), and its uniforms. */
function compiled(m: Material, lib: 'standard' | 'depth') {
  const shader = { vertexShader: ShaderLib[lib].vertexShader, fragmentShader: ShaderLib[lib].fragmentShader, uniforms: {} as Record<string, { value: unknown }>,
    defines: m.defines };
  m.onBeforeCompile(shader as never, null as never);
  return shader;
}

test('the buildings\' near and far levels share one program, and their casters another: the level is a uniform', () => {
  const u = createBuildingUniforms();
  for (const [make, lib] of [[createBuildingMaterial, 'standard'], [createBuildingCasterMaterial, 'depth']] as const) {
    const near = make('near', u), far = make('far', u);
    expect(near.customProgramCacheKey()).toBe(far.customProgramCacheKey());
    const a = compiled(near, lib), b = compiled(far, lib);
    expect(a.vertexShader).toBe(b.vertexShader);
    expect(a.fragmentShader).toBe(b.fragmentShader);
    expect(a.uniforms.uBuildingFar.value).toBe(0);
    expect(b.uniforms.uBuildingFar.value).toBe(1);
    // the far caster's shadow comes and goes building by building (SEED_CAST) behind the uniform
    if (lib === 'depth') expect(a.vertexShader).toMatch(/if \(uBuildingFar > 0\.5 && fract\(buildingSeedOf\(bId\)/);
  }
});

test('the lifts\' models and carriers share a key: their programs differ only by what three keys anyway (sides)', () => {
  const u = createLiftUniforms();
  const statics = createLiftMaterial('static', u), carriers = createLiftMaterial('carriers', u);
  expect(statics.customProgramCacheKey()).toBe(carriers.customProgramCacheKey());
  expect(statics.side).not.toBe(carriers.side);
  const a = compiled(statics, 'standard'), b = compiled(carriers, 'standard');
  expect(a.vertexShader).toBe(b.vertexShader);
  expect(a.fragmentShader).toBe(b.fragmentShader);
});
