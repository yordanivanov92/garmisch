import { afterEach, beforeAll, expect, test, vi } from 'vitest';
import { loadSnowStart, type SnowStart } from '../../../src/data/load';
import { createSnowClient, loadSnowClient, roundDue, type SnowClient } from '../../../src/snow/client';
import { FIXTURE_BASE, readFileFetcher } from '../../fixtures/serve';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

let start: SnowStart;
beforeAll(async () => {
  start = await loadSnowStart(FIXTURE_BASE, readFileFetcher);
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

/** A worker that posts nothing by itself: `emit` delivers a message from it to the page. */
function fakeWorker() {
  const target = new EventTarget();
  const sent: unknown[] = [];
  const worker = Object.assign(target, {
    postMessage: (msg: unknown) => { sent.push(msg); },
    terminate: () => {},
  }) as unknown as Worker;
  const emit = (data: unknown) => target.dispatchEvent(new MessageEvent('message', { data }));
  return { worker, sent, emit };
}

/** Resolves on the client's next change. */
const nextChange = (client: SnowClient) => new Promise<void>((resolve) => { const off = client.onChange(() => { off(); resolve(); }); });

test('a round is due on return after more than 10 min by the larger of the monotonic and the wall clock', () => {
  // the monotonic clock stood still while the phone slept; the wall clock went on
  expect(roundDue(1 * MINUTE, 20 * MINUTE)).toBe(true);
  expect(roundDue(11 * MINUTE, 11 * MINUTE)).toBe(true);
  // both small: no round
  expect(roundDue(1 * MINUTE, 2 * MINUTE)).toBe(false);
  expect(roundDue(10 * MINUTE, 10 * MINUTE)).toBe(false);
  // a wall clock set back: the monotonic one decides, either way
  expect(roundDue(1 * MINUTE, -5 * HOUR)).toBe(false);
  expect(roundDue(11 * MINUTE, -5 * HOUR)).toBe(true);
  // never a round before: due
  expect(roundDue(Infinity, Infinity)).toBe(true);
  expect(roundDue(Infinity, NaN)).toBe(true);
});

test('a listener that throws does not keep the others from being called, and each is reported once', () => {
  vi.stubGlobal('location', { href: 'http://localhost/' });
  const error = vi.spyOn(console, 'error').mockImplementation(() => {});
  const w = fakeWorker();
  const client = createSnowClient('baked', start, { worker: () => w.worker, native: null });
  const calls: string[] = [];
  client.onChange(() => { calls.push('a'); throw new Error('a listener failed'); });
  client.onChange(() => { calls.push('b'); });
  client.onChange(() => { calls.push('c'); throw new Error('c listener failed'); });
  w.emit({ type: 'view', view: { phase: 'baked' } });
  w.emit({ type: 'view', view: { phase: 'baked' } });
  expect(calls).toEqual(['a', 'b', 'c', 'a', 'b', 'c']);
  // once per listener that throws: a later, different fault is still seen
  expect(error).toHaveBeenCalledTimes(2);
  expect(String(error.mock.calls[0][0])).toMatch(/^snow: /);
  expect(error.mock.calls.map((c) => (c[1] as Error).message)).toEqual(['a listener failed', 'c listener failed']);
  client.dispose();
});

test('a worker that cannot be made gives a map without snow, with one console.warn, never a rejection', async () => {
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  const info = vi.spyOn(console, 'info').mockImplementation(() => {});
  const client = loadSnowClient('live', FIXTURE_BASE, { get: readFileFetcher, worker: () => { throw new Error('no workers here'); }, native: null });
  // the map does not wait: the client is there at once, without snow until the start is loaded
  expect(client.frames()).toEqual([]);
  expect(client.view()).toBeNull();
  await nextChange(client);
  expect(client.frames()).toEqual([]);
  expect(client.view()).toBeNull();
  expect(await client.depthAt(0, 0)).toBeNull();
  expect(warn).toHaveBeenCalledTimes(1);
  expect(String(warn.mock.calls[0][0])).toContain('no workers here');
  expect(info).not.toHaveBeenCalled();
  client.refresh();
  client.dispose();
});

test('the client is there before the baked start is loaded; once it is, the start frame shows and the worker gets it', async () => {
  vi.stubGlobal('location', { href: 'http://localhost/' });
  const w = fakeWorker();
  const client = loadSnowClient('baked', FIXTURE_BASE, { get: readFileFetcher, worker: () => w.worker, native: null });
  const seen: string[] = [];
  client.onChange(() => seen.push(client.view()?.phase ?? 'none'));
  expect(client.frames()).toEqual([]);
  await nextChange(client);
  expect(client.frames()).toHaveLength(1);
  expect(client.frames()[0].at).toBe(start.frame.at);
  expect((w.sent[0] as { type: string }).type).toBe('init');
  // the listeners given before the start was loaded hear of it, and of what the worker sends
  w.emit({ type: 'view', view: { phase: 'baked' } });
  expect(seen).toEqual(['none', 'baked']);
  client.dispose();
});

test('loaded resolves with the first whole set of frames, or once there will be none', async () => {
  vi.stubGlobal('location', { href: 'http://localhost/' });
  const w = fakeWorker();
  const client = createSnowClient('baked', start, { worker: () => w.worker, native: null });
  let done = false;
  void client.loaded!.then(() => { done = true; });
  w.emit({ type: 'frame', set: 1, frame: start.frame });
  await Promise.resolve();
  expect(done).toBe(false);
  w.emit({ type: 'frames', set: 1, view: { phase: 'baked' } });
  await client.loaded;
  client.dispose();
  const gone = createSnowClient('baked', start, { worker: () => fakeWorker().worker, native: null });
  gone.dispose();
  await gone.loaded;
  await loadSnowClient('off').loaded;
});
