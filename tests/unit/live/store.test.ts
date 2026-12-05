import { expect, test } from 'vitest';
import { memoryLiveStore } from '../../../src/live/store';

test('the memory store holds the last text written', async () => {
  const store = memoryLiveStore();
  expect(await store.read()).toBeNull();
  await store.write('one');
  await store.write('two');
  expect(await store.read()).toBe('two');
});

test('a failed write leaves the last text whole', async () => {
  const store = memoryLiveStore();
  await store.write('kept');
  store.failNextWrite();
  await expect(store.write('lost')).rejects.toThrow(/failed/);
  expect(await store.read()).toBe('kept');
  await store.write('next');
  expect(await store.read()).toBe('next');
});
