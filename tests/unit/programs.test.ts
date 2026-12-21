import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import type { WebGLRenderer } from 'three';
import { compileFailed, compileOffFrame } from '../../src/programs';

// Programs made off the frame loop (src/programs.ts): whoever asked goes on once they are in, and hears of a failure,
// in the compile's own task and in the polling timer alike (an error there has no caller to reach).

/** A renderer whose compile makes one program: ready when told to be, its first use as given. */
function fakeRenderer(parallel: boolean, firstUse: () => void) {
  const programs: { ready: boolean; isReady(): boolean; getUniforms(): void }[] = [];
  const gl = { lost: false, isContextLost() { return this.lost; } };
  const renderer = {
    info: { programs },
    extensions: { has: (name: string) => parallel && name === 'KHR_parallel_shader_compile' },
    getContext: () => gl,
  } as unknown as WebGLRenderer;
  const compile = () => { programs.push({ ready: false, isReady() { return this.ready; }, getUniforms: firstUse }); };
  return { renderer, programs, gl, compile };
}

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

for (const parallel of [true, false]) {
  test(`a program whose first use throws is reported once, after done, and nothing is left uncaught (${parallel ? 'polled for' : 'in the compile\'s task'})`, () => {
    const boom = new Error('no such program');
    const { renderer, programs, compile } = fakeRenderer(parallel, () => { throw boom; });
    const told: unknown[] = [];
    compileOffFrame(renderer, compile, () => told.push('done'), (e) => told.push(e));
    if (parallel) {
      vi.advanceTimersByTime(40);
      expect(told).toEqual([]);
      programs[0].ready = true;
    }
    // an error thrown in the timer would come out of here
    vi.runAllTimers();
    expect(told).toEqual(['done', boom]);
  });
}

test('a compile that throws is reported the same way', () => {
  const { renderer } = fakeRenderer(false, () => {});
  const told: unknown[] = [];
  const boom = new Error('compile');
  compileOffFrame(renderer, () => { throw boom; }, () => told.push('done'), (e) => told.push(e));
  expect(told).toEqual(['done', boom]);
});

test('compileFailed warns, but not of a lost context', () => {
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  const { renderer, gl } = fakeRenderer(false, () => {});
  const boom = new Error('compile');
  gl.lost = true;
  compileFailed(renderer, 'the warm-up', boom);
  expect(warn).not.toHaveBeenCalled();
  gl.lost = false;
  compileFailed(renderer, 'the warm-up', boom);
  expect(warn.mock.calls).toEqual([['Programs for the warm-up could not be made ahead of the frames:', boom]]);
});
