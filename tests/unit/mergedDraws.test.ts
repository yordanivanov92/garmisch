import { expect, test } from 'vitest';
import { IN_SHADOW, IN_VIEW, OrderedDraws, PAGE, PagedDraws, pagedTriangles, type DrawRange } from '../../src/mergedDraws';

// The index lists of a mesh drawn without WEBGL_multi_draw (src/mergedDraws.ts): each pass's stretch holds exactly the
// geometries it draws; a change writes little; nothing is written while nothing changes.

/** A repeatable random number, 0..1. */
function random(seed: number): () => number {
  let s = seed;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 2 ** 32;
  };
}

/** Geometries one after another in a source of indices, each index its own number (so what is drawn tells whose it is). */
function geometries(counts: number[]): { infos: DrawRange[]; source: Uint32Array } {
  let start = 0;
  const infos = counts.map((count) => {
    const info = { start, count };
    start += count;
    return info;
  });
  return { infos, source: Uint32Array.from({ length: start }, (_, i) => i + 1) };
}

/** The indices of a stretch's triangles that have a size, in rising order. */
function triangles(list: Uint32Array, at: { start: number; count: number }): Uint32Array {
  const out: number[] = [];
  for (let i = at.start; i < at.start + at.count; i += 3) if (list[i] !== list[i + 1]) out.push(list[i], list[i + 1], list[i + 2]);
  return Uint32Array.from(out).sort();
}

test('each pass\'s stretch of the paged list holds what it draws and nothing else, however the geometries come, go and change', () => {
  const next = random(7);
  const { infos, source } = geometries(Array.from({ length: 40 }, () => 3 * (1 + Math.floor(next() * 250))));
  const versions = infos.map(() => 0);
  const passes = infos.map(() => 0);
  const list = new PagedDraws(infos.reduce((n, g) => n + Math.ceil(g.count / PAGE) * PAGE, 0));
  let sent = 0;
  const mirror = new Uint32Array(list.indices.length);
  for (let step = 0; step < 150; step++) {
    for (let k = 0; k < 3; k++) passes[Math.floor(next() * infos.length)] = Math.floor(next() * 4);
    // Now and then a geometry is written anew: other indices in the same place.
    if (step % 10 === 0) {
      const id = Math.floor(next() * infos.length);
      for (let i = 0; i < infos[id].count; i++) source[infos[id].start + i] += 100_000;
      versions[id]++;
    }
    const ids = infos.map((_, id) => id).filter((id) => passes[id] !== 0).sort(() => next() - 0.5);
    list.lay(ids, ids.length, passes, infos, versions, source, (start, count) => {
      sent += count;
      mirror.set(list.indices.subarray(start, start + count), start);
    });
    for (const [at, pass] of [[list.view, IN_VIEW], [list.shadow, IN_SHADOW]] as const) {
      const want = ids.filter((id) => passes[id] & pass).flatMap((id) => [...source.subarray(infos[id].start, infos[id].start + infos[id].count)]);
      // (What was sent is what is drawn: the graphics chip's copy, not only the page's.)
      expect(String(triangles(mirror, at)) === String(Uint32Array.from(want).sort()), `step ${step}, pass ${pass}`).toBe(true);
      expect(at.count / 3).toBe(ids.filter((id) => passes[id] & pass).reduce((n, id) => n + pagedTriangles(infos[id].count / 3), 0));
    }
  }
  // Three of 40 change a step (each may push pages of the parts behind it): far less than the whole list goes up.
  const whole = infos.reduce((n, g) => n + g.count, 0);
  expect(sent / 150).toBeLessThan(0.35 * whole);
  // Nothing changed: nothing written, in whatever order the geometries are listed.
  const ids = infos.map((_, id) => id).filter((id) => passes[id] !== 0).reverse();
  list.lay(ids, ids.length, passes, infos, versions, source, () => { throw new Error('written though nothing changed'); });
});

test('an ordered list holds its geometries in the order given, and is written only when that, or one of them, changes', () => {
  const { infos } = geometries([6, 3, 9]);
  const versions = [0, 0, 0];
  const indices = new Uint32Array(40);
  const list = new OrderedDraws(indices, 10);
  const sent: [number, number][] = [];
  const lay = (ids: number[]) => list.lay(ids, ids.length, infos, versions, null, (start, count) => sent.push([start, count]));
  lay([2, 0]);
  expect([...indices.subarray(10, 10 + list.count)]).toEqual([9, 10, 11, 12, 13, 14, 15, 16, 17, 0, 1, 2, 3, 4, 5]);
  lay([2, 0]);
  expect(sent).toEqual([[10, 15]]);
  lay([0, 2]);
  expect([...indices.subarray(10, 16)]).toEqual([0, 1, 2, 3, 4, 5]);
  versions[2]++;
  lay([0, 2]);
  expect(sent.length).toBe(3);
  lay([]);
  expect(list.count).toBe(0);
  expect(sent.length).toBe(3);
});
