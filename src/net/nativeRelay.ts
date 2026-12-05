/**
 * The phone's native HTTP for code in a Web Worker. Capacitor's bridge lives on the page (window.androidBridge and the
 * native-bridge script are put into the page, not into workers), so a worker cannot call CapacitorHttp itself. The
 * worker keeps its one Http (createHttp, with its per-host spacing and back-off) and hands only the transport to the
 * page: relayNativeFromWorker is the `native` of that Http, serveNativeRelay answers its calls on the page with
 * capacitorNative(). Where the page has no native side (a browser), the worker is told so when it starts and its Http
 * uses fetch instead; then no call is relayed.
 *
 * Messages (the worker's own message union includes these two): the worker posts
 * { type: 'nativeCall', seq, url, as } and the page answers { type: 'nativeReply', seq, ok: true, status, body, headers }
 * or { type: 'nativeReply', seq, ok: false, error }. Bytes cross as a transferred ArrayBuffer, not base64 text.
 */
import type { HttpBody, HttpDeps } from './http';

export interface NativeCall { type: 'nativeCall'; seq: number; url: string; as: HttpBody }
export type NativeReply =
  | { type: 'nativeReply'; seq: number; ok: true; status: number; body: unknown; headers: Record<string, string> }
  | { type: 'nativeReply'; seq: number; ok: false; error: string };

type NativeFn = NonNullable<HttpDeps['native']>;

const isReply = (d: unknown): d is NativeReply => (d as { type?: unknown } | null)?.type === 'nativeReply';
const isCall = (d: unknown): d is NativeCall => (d as { type?: unknown } | null)?.type === 'nativeCall';

/**
 * The worker half: a `native` for the worker's Http that posts each call with `post` and settles it with the page's
 * reply. `onMessage` registers a handler for every message the worker receives; replies to no waiting call and other
 * messages are ignored.
 */
export function relayNativeFromWorker(post: (msg: NativeCall) => void, onMessage: (handler: (data: unknown) => void) => void): NativeFn {
  let seq = 0;
  const waiting = new Map<number, { resolve: (r: Awaited<ReturnType<NativeFn>>) => void; reject: (e: Error) => void }>();
  onMessage((data) => {
    if (!isReply(data)) return;
    const call = waiting.get(data.seq);
    if (!call) return;
    waiting.delete(data.seq);
    if (data.ok) call.resolve({ status: data.status, body: data.body instanceof ArrayBuffer ? new Uint8Array(data.body) : data.body, headers: data.headers });
    else call.reject(new Error(data.error));
  });
  return (url, as) => new Promise((resolve, reject) => {
    const id = ++seq;
    waiting.set(id, { resolve, reject });
    post({ type: 'nativeCall', seq: id, url, as });
  });
}

/** What serveNativeRelay needs of a Worker. */
export interface RelayPort {
  postMessage(msg: unknown, transfer: Transferable[]): void;
  addEventListener(type: 'message', listener: (e: MessageEvent) => void): void;
  removeEventListener(type: 'message', listener: (e: MessageEvent) => void): void;
}

/** Base64 text (line breaks allowed, as Android writes it) as bytes; null when it is not base64. */
function fromBase64(text: string): Uint8Array | null {
  let binary: string;
  try {
    binary = atob(text.replace(/\s+/g, ''));
  } catch {
    return null;
  }
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
  return out;
}

/**
 * The page half: answers the worker's nativeCall messages through `native` (capacitorNative()). A body asked as bytes
 * goes over as a transferred ArrayBuffer (one that is not base64 goes over as it came, and the worker's Http reports it).
 * Returns a function that stops answering.
 */
export function serveNativeRelay(worker: RelayPort, native: NativeFn): () => void {
  const listener = (e: MessageEvent): void => {
    const call = e.data;
    if (!isCall(call)) return;
    native(call.url, call.as).then((r) => {
      let body = r.body;
      const transfer: Transferable[] = [];
      if (call.as === 'bytes' && typeof body === 'string') {
        const bytes = fromBase64(body);
        if (bytes) {
          body = bytes.buffer;
          transfer.push(bytes.buffer);
        }
      }
      const reply: NativeReply = { type: 'nativeReply', seq: call.seq, ok: true, status: r.status, body, headers: { ...(r.headers ?? {}) } };
      worker.postMessage(reply, transfer);
    }, (err: unknown) => {
      const reply: NativeReply = { type: 'nativeReply', seq: call.seq, ok: false, error: (err as Error)?.message || String(err) };
      worker.postMessage(reply, []);
    });
  };
  worker.addEventListener('message', listener);
  return () => worker.removeEventListener('message', listener);
}
