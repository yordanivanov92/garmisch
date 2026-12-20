import { afterEach, beforeEach, expect, onTestFinished, test, vi } from 'vitest';
import { BoxGeometry, Mesh, MeshStandardMaterial, PerspectiveCamera, Scene, type WebGLRenderer } from 'three';
import { addSky, isSkyCompiled, setSkyCompiled, SKY_DEFINE, SKY_UNIFORMS, skyMaterial, skyUniformsDraw } from '../../../src/live/skyGlsl';
import { addSkyStandIns, SkySwitch } from '../../../src/live/skySwitch';

// The live sky's include in the materials only while the sky or rain is drawn (src/live/skyGlsl.ts skyMaterial,
// src/live/skySwitch.ts): the switch waits for the new state's programs, compiled off the frame. The pictures, and that
// no frame compiles a program, are in sky.spec.ts.

/** A renderer as the switch uses it: compile() makes one program per call and notes the state it compiled. */
function fakeRenderer(parallel: boolean) {
  const programs: { ready: boolean; used: number; isReady(): boolean; getUniforms(): void }[] = [];
  const compiled: { on: boolean; defines: unknown; target: unknown; standIn: boolean }[] = [];
  let target: unknown = null;
  const renderer = {
    info: { programs },
    extensions: { has: (name: string) => parallel && name === 'KHR_parallel_shader_compile' },
    getRenderTarget: () => target,
    setRenderTarget: (t: unknown) => { target = t; },
    compile: (scene: Scene) => {
      const m = scene.children[0] as unknown as { material: MeshStandardMaterial } | undefined;
      compiled.push({ on: isSkyCompiled(), defines: { ...m?.material.defines }, target, standIn: scene.name === 'stand-ins' });
      const p = { ready: !parallel, used: 0, isReady() { return this.ready; }, getUniforms() { this.used++; } };
      programs.push(p);
    },
  };
  return { renderer: renderer as unknown as WebGLRenderer, programs, compiled };
}

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => {
  setSkyCompiled(false);
  vi.useRealTimers();
});

test('a material carries the include\'s define, 0 or 1, and addSky puts all of its code behind it', () => {
  const m = skyMaterial(new MeshStandardMaterial());
  expect(m.defines).toEqual({ STANDARD: '', [SKY_DEFINE]: 0 });
  const shader = { uniforms: {}, vertexShader: '#include <common>\n#include <project_vertex>', defines: m.defines,
    fragmentShader: '#include <common>\n#include <lights_fragment_end>\n#include <fog_fragment>' };
  addSky(shader);
  // every line the include adds is inside an #if LIVE_SKY block
  for (const src of [shader.vertexShader, shader.fragmentShader]) {
    let depth = 0;
    for (const line of src.split('\n')) {
      if (line.startsWith(`#if ${SKY_DEFINE}`)) depth++;
      else if (line === '#endif' && depth > 0) depth--;
      else if (!line.startsWith('#include') && line.trim() !== '' && depth === 0) throw new Error(`outside the define: ${line}`);
    }
  }
  expect(() => addSky({ uniforms: {}, vertexShader: '', fragmentShader: '' })).toThrow(/skyMaterial/);
  const v = m.version;
  setSkyCompiled(true);
  expect(m.defines?.[SKY_DEFINE]).toBe(1);
  expect(m.version).toBe(v + 1);
  // a material made while it is on carries it on
  expect(skyMaterial(new MeshStandardMaterial()).defines?.[SKY_DEFINE]).toBe(1);
  m.dispose();
  setSkyCompiled(false);
  expect(m.defines?.[SKY_DEFINE]).toBe(1);
});

test('the include is wanted for a cloud layer, rain or snow, or the shadow test mode; not for a clear sky', () => {
  const u = SKY_UNIFORMS;
  expect(skyUniformsDraw()).toBe(false);
  u.uSkyCount.value = 2;
  expect(skyUniformsDraw()).toBe(true);
  u.uSkyCount.value = 0;
  u.uPrecipOn.value.x = 1;
  expect(skyUniformsDraw()).toBe(true);
  u.uPrecipOn.value.x = 0;
  u.uSkyView.value.w = 1;
  expect(skyUniformsDraw()).toBe(false);
  u.uSkyView.value.w = 2;
  expect(skyUniformsDraw()).toBe(true);
  u.uSkyView.value.w = 0;
});

for (const parallel of [false, true]) {
  test(`switches on only once the programs with the include are compiled and in, ${parallel ? 'with' : 'without'} parallel compile`, () => {
    const { renderer, programs, compiled } = fakeRenderer(parallel);
    const scene = new Scene();
    const m = skyMaterial(new MeshStandardMaterial());
    scene.add(new Mesh(new BoxGeometry(), m));
    const standIns = new Scene();
    standIns.name = 'stand-ins';
    const leave = addSkyStandIns(standIns);
    onTestFinished(leave);
    const sceneTarget = { name: 'post target' };
    const frames: number[] = [];
    const sw = new SkySwitch({ renderer, scene, camera: new PerspectiveCamera(), sceneTarget: () => sceneTarget as never,
      requestFrame: () => frames.push(1) });

    // a frame that wants the sky: not yet; the compile starts off the frame
    sw.step(true);
    expect(isSkyCompiled()).toBe(false);
    expect(compiled).toEqual([]);
    vi.advanceTimersByTime(0);
    // the scene and the stand-ins, with the include, into the post chain's target; then put back as they were
    expect(compiled.map((c) => [c.on, c.target, c.standIn])).toEqual([[true, sceneTarget, false], [true, sceneTarget, true]]);
    expect(compiled[0].defines).toMatchObject({ [SKY_DEFINE]: 1 });
    expect(isSkyCompiled()).toBe(false);
    expect(m.defines?.[SKY_DEFINE]).toBe(0);
    expect(renderer.getRenderTarget()).toBe(null);
    if (parallel) {
      // until the programs are ready, frames meanwhile do not switch, and none is used (it would wait for its link)
      sw.step(true);
      vi.advanceTimersByTime(100);
      expect(isSkyCompiled()).toBe(false);
      expect(frames).toEqual([]);
      expect(programs.map((p) => p.used)).toEqual([0, 0]);
      for (const p of programs) p.ready = true;
    }
    vi.runAllTimers();
    // each new program used once (without parallel compile, in the compile's own task: its link waited for), then a
    // frame asked for, which switches
    expect(programs.map((p) => p.used)).toEqual([1, 1]);
    expect(frames).toEqual([1]);
    expect(isSkyCompiled()).toBe(false);
    sw.step(true);
    expect(isSkyCompiled()).toBe(true);
    expect(m.defines?.[SKY_DEFINE]).toBe(1);

    // never back: a frame without the sky keeps the include (the same picture), and nothing more is compiled
    sw.step(false);
    vi.runAllTimers();
    expect(isSkyCompiled()).toBe(true);
    expect(compiled).toHaveLength(2);
    expect(frames).toEqual([1]);
  });
}

test('a compile ready for a sky that has gone switches when the next sky comes, without compiling again', () => {
  const { renderer, compiled } = fakeRenderer(false);
  const sw = new SkySwitch({ renderer, scene: new Scene(), camera: new PerspectiveCamera(), sceneTarget: () => null, requestFrame: () => {} });
  sw.step(true);
  vi.runAllTimers();
  sw.step(false);
  expect(isSkyCompiled()).toBe(false);
  sw.step(true);
  expect(isSkyCompiled()).toBe(true);
  expect(compiled).toHaveLength(1);
});

test('a page that starts with the include (a sky likely) compiles nothing when the sky comes', () => {
  const { renderer, compiled } = fakeRenderer(false);
  setSkyCompiled(true);
  const sw = new SkySwitch({ renderer, scene: new Scene(), camera: new PerspectiveCamera(), sceneTarget: () => null, requestFrame: () => {} });
  sw.step(true);
  sw.step(false);
  vi.runAllTimers();
  expect(compiled).toEqual([]);
  expect(isSkyCompiled()).toBe(true);
});

test('a compile that throws (a lost context) still switches: the frame makes what it needs, as it always could', () => {
  const { renderer } = fakeRenderer(false);
  (renderer as unknown as { compile: () => void }).compile = () => { throw new Error('context lost'); };
  let asked = 0;
  const sw = new SkySwitch({ renderer, scene: new Scene(), camera: new PerspectiveCamera(), sceneTarget: () => null,
    requestFrame: () => { asked++; } });
  sw.step(true);
  expect(() => vi.runAllTimers()).toThrow(/context lost/);
  // the materials are as they were, and the next frame switches
  expect(isSkyCompiled()).toBe(false);
  expect(asked).toBe(1);
  sw.step(true);
  expect(isSkyCompiled()).toBe(true);
});
