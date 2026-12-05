import { expect, test } from 'vitest';
import type { HttpDeps } from '../../src/net/http';
import { relayNativeFromWorker, serveNativeRelay, type NativeCall, type NativeReply } from '../../src/net/nativeRelay';

/**
 * A worker and its page joined by fake ports: what one side posts reaches the other's listeners on a later turn, as
 * structured clones; a transferred ArrayBuffer is moved (detached on the sending side), anything else copied.
 */
function ports() {
  const toWorker: ((data: unknown) => void)[] = [];
  const pageListeners = new Set<(e: MessageEvent) => void>();
  const sentByPage: { msg: unknown; transfer: Transferable[] }[] = [];
  const sentByWorker: unknown[] = [];
  const deliver = (msg: unknown, transfer: Transferable[], to: (clone: unknown) => void) => {
    const clone = structuredClone(msg, { transfer });
    setTimeout(() => to(clone), 0);
  };
  const workerSide = {
    post: (msg: NativeCall) => {
      sentByWorker.push(msg);
      deliver(msg, [], (c) => { for (const l of [...pageListeners]) l({ data: c } as MessageEvent); });
    },
    onMessage: (handler: (data: unknown) => void) => { toWorker.push(handler); },
  };
  const pagePort = {
    postMessage: (msg: unknown, transfer: Transferable[] = []) => {
      sentByPage.push({ msg, transfer });
      deliver(msg, transfer, (c) => { for (const h of toWorker) h(c); });
    },
    addEventListener: (_type: 'message', l: (e: MessageEvent) => void) => { pageListeners.add(l); },
    removeEventListener: (_type: 'message', l: (e: MessageEvent) => void) => { pageListeners.delete(l); },
  };
  return { workerSide, pagePort, sentByPage, sentByWorker, pageListeners, toWorker };
}

test('a call from the worker is answered by the page\'s native side; replies find their call whatever their order', async () => {
  const p = ports();
  const asked: { url: string; as: string }[] = [];
  const native: NonNullable<HttpDeps['native']> = async (url, as) => {
    asked.push({ url, as });
    // the first call answers last
    if (url.endsWith('/slow')) await new Promise((r) => setTimeout(r, 20));
    return { status: url.endsWith('/missing') ? 404 : 200, body: as === 'json' ? { url } : `text of ${url}`, headers: { Date: 'Sat, 05 Dec 2026 06:00:00 GMT' } };
  };
  serveNativeRelay(p.pagePort, native);
  const viaRelay = relayNativeFromWorker(p.workerSide.post, p.workerSide.onMessage)!;
  const [slow, fast, missing] = await Promise.all([
    viaRelay('https://a.example/slow', 'json'), viaRelay('https://a.example/fast', 'text'), viaRelay('https://a.example/missing', 'text'),
  ]);
  expect(slow).toEqual({ status: 200, body: { url: 'https://a.example/slow' }, headers: { Date: 'Sat, 05 Dec 2026 06:00:00 GMT' } });
  expect(fast).toEqual({ status: 200, body: 'text of https://a.example/fast', headers: { Date: 'Sat, 05 Dec 2026 06:00:00 GMT' } });
  expect(missing.status).toBe(404);
  expect(asked).toEqual([
    { url: 'https://a.example/slow', as: 'json' }, { url: 'https://a.example/fast', as: 'text' }, { url: 'https://a.example/missing', as: 'text' },
  ]);
  expect(p.sentByWorker.map((m) => (m as NativeCall).type)).toEqual(['nativeCall', 'nativeCall', 'nativeCall']);
  expect(new Set(p.sentByWorker.map((m) => (m as NativeCall).seq)).size).toBe(3);
});

test('bytes cross as a transferred ArrayBuffer, decoded from the native side\'s base64', async () => {
  const p = ports();
  const bytes = Uint8Array.from({ length: 200 }, (_, i) => (i * 11) % 256);
  // Android's Base64.DEFAULT breaks lines every 76 characters
  const base64 = Buffer.from(bytes).toString('base64').replace(/.{76}/g, '$&\n');
  serveNativeRelay(p.pagePort, async (url) => ({ status: 200, body: url.includes('bad') ? '%%% not base64' : base64, headers: {} }));
  const viaRelay = relayNativeFromWorker(p.workerSide.post, p.workerSide.onMessage)!;
  const r = await viaRelay('https://opendata.dwd.de/x.zip', 'bytes');
  expect(r.body).toBeInstanceOf(Uint8Array);
  expect([...(r.body as Uint8Array)]).toEqual([...bytes]);
  const reply = p.sentByPage[0];
  expect((reply.msg as { body: unknown }).body).toBeInstanceOf(ArrayBuffer);
  expect(reply.transfer).toHaveLength(1);
  expect((reply.transfer[0] as ArrayBuffer).byteLength).toBe(0); // moved, not copied
  // a body that is not base64 goes over as it came: http.ts reports it as an answer it cannot read
  expect((await viaRelay('https://opendata.dwd.de/bad.zip', 'bytes')).body).toBe('%%% not base64');
});

test('a native call that fails rejects in the worker; stop ends the page side', async () => {
  const p = ports();
  const stop = serveNativeRelay(p.pagePort, async () => { throw new Error('no connection'); });
  const viaRelay = relayNativeFromWorker(p.workerSide.post, p.workerSide.onMessage)!;
  await expect(viaRelay('https://a.example/x', 'text')).rejects.toThrow('no connection');
  stop();
  expect(p.pageListeners.size).toBe(0);
});

test('messages that are not relay replies do not disturb a waiting call', async () => {
  const p = ports();
  let answer: (v: { status: number; body: unknown; headers: Record<string, string> }) => void = () => {};
  serveNativeRelay(p.pagePort, () => new Promise((resolve) => { answer = resolve; }));
  const viaRelay = relayNativeFromWorker(p.workerSide.post, p.workerSide.onMessage)!;
  const waiting = viaRelay('https://a.example/x', 'text');
  let settled = false;
  void waiting.then(() => { settled = true; }, () => { settled = true; });
  // the call has reached the page and waits for its native answer
  await new Promise((r) => setTimeout(r, 5));
  expect(p.sentByWorker).toHaveLength(1);
  // the snow worker's own messages, replies to no call, and a page message that is no call
  for (const h of p.toWorker) h({ type: 'view', view: {} });
  for (const h of p.toWorker) h({ type: 'nativeReply', seq: 999, ok: true, status: 200, body: 'not yours', headers: {} } satisfies NativeReply);
  for (const h of p.toWorker) h({ type: 'nativeReply', seq: 'x', ok: false, error: 'not yours' });
  for (const h of p.toWorker) h(null);
  for (const l of p.pageListeners) l({ data: { type: 'refresh' } } as MessageEvent);
  await new Promise((r) => setTimeout(r, 5));
  expect(settled).toBe(false);
  expect(p.sentByPage).toEqual([]);
  answer({ status: 200, body: 'the answer', headers: {} });
  expect(await waiting).toEqual({ status: 200, body: 'the answer', headers: {} });
});
