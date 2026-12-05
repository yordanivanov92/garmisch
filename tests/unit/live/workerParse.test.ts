import { expect, test, vi } from 'vitest';
import { handleLiveRequest } from '../../../src/live/worker';
import type { Http } from '../../../src/net/http';

// parseAnswer is documented never to reject; this file makes it reject, to see how the worker labels that
vi.mock('../../../src/live/engine', async (original) => ({
  ...(await original<typeof import('../../../src/live/engine')>()),
  parseAnswer: () => Promise.reject(new Error('reader broke')),
}));

test('an answer that cannot be read is not taken for the network being down', async () => {
  const T = Date.UTC(2026, 11, 5, 9, 1);
  const http: Http = { get: async <V>() => ({ ok: true as const, body: 'page' as V, receivedMs: T, serverMs: null }) };
  const a = await handleLiveRequest(http, { seq: 1, id: 'facilities', url: 'https://zugspitze.de/anlagen' });
  expect(a.result).toMatchObject({ kind: 'status' });
  expect((a.result as { error: string }).error).toMatch(/^answer not read \(reader broke\)/);
});
