/**
 * The live worker: fetches a source's address and reads the answer (parseAnswer) off the main thread. It holds no live
 * state: the client (client.ts) asks with `{ seq, id, url }` and gets back exactly one `{ seq, id, result }`. The one
 * `Http` it keeps for every source holds only the transport's own timing (1 s between requests to a host, the host's
 * back-off), as it would on the main thread.
 *
 * On the phone every request must take the Android shell's native route (no request may carry the WebView's
 * User-Agent, which names the device model), and that route exists only on the main thread: a worker has no bridge to
 * the shell. So the main thread says at start whether it has one (`init`), and if it has, the worker's Http sends each
 * request through it (`nativeCall` out, `nativeReply` back; workerFetchParsed in client.ts answers them). In a browser
 * the worker fetches itself, with `cache: 'no-store'`: the core takes a server's `Date` for the time only from an
 * answer that did not come from a cache.
 *
 * Messages, in order: the page's `init` first, then requests and native replies; the worker's answers and native calls.
 */
import { createHttp, type Http, type HttpBody, type HttpDeps, type HttpFailure } from '../net/http';
import { parseAnswer, type ParsedAnswer, type SourceId } from './engine';

/** A request for a source's answer; `url` from sourceUrl. */
export interface LiveRequest { seq: number; id: SourceId; url: string }
/**
 * What came of a request: the answer as parseAnswer read it (a refused page included) with the server's time when it
 * sent one, or a failure of the transport with its kind and when the host may be asked again (HttpFailure: `wait` means
 * the request was not sent, the host being in back-off).
 */
export type LiveResult = { parsed: ParsedAnswer; serverMs?: number } | { error: string; kind: HttpFailure['kind']; retryAtMs: number };
export interface LiveAnswer { seq: number; id: SourceId; result: LiveResult }

/** The worker asks the page to make a request by the native route. */
export interface NativeCall { nativeCall: number; url: string; as: HttpBody }
/** The page's reply: the native route's answer, or that it brought none. */
export type NativeReply = { nativeReply: number; status: number; body: unknown; headers: Record<string, string> }
  | { nativeReply: number; failed: true };
/** Sent by the page once, before any request: whether it has the native route. */
export interface LiveInit { init: { native: boolean } }

export type ToWorker = LiveInit | LiveRequest | NativeReply;
export type FromWorker = LiveAnswer | NativeCall;

/** How each source's answer is read (what parseAnswer takes). The satellite is never asked for in this version (its
 *  hint is off) and would need its picture decoded first; read as JSON, a picture is refused. */
export const BODY_AS: Readonly<Record<SourceId, HttpBody>> = Object.freeze({
  radar: 'json', 'weather-valley': 'json', 'weather-summit': 'json', 'cloud-base': 'text', satellite: 'json',
  facilities: 'text', parking: 'text',
});

/** The words for a failure, as the core keeps them (SourceStatus.lastError). */
function failureText(f: HttpFailure): string {
  switch (f.kind) {
    case 'offline': return 'no answer (offline)';
    case 'status': return `HTTP ${f.status ?? '?'}`;
    case 'timeout': return 'no whole answer in time';
    case 'wait': return 'host in back-off: not asked';
  }
}

/** Fetches and reads one request. Never rejects: whatever happens, the request is answered. */
export async function handleLiveRequest(http: Http, msg: LiveRequest): Promise<LiveAnswer> {
  const { seq, id, url } = msg;
  const why = (e: unknown): string => String((e as Error)?.message ?? e).slice(0, 100);
  let a: Awaited<ReturnType<Http['get']>>;
  try {
    a = await http.get<unknown>(url, BODY_AS[id]);
  } catch (e) {
    // a request that could not be made (an address that does not parse): answered, as no answer
    return { seq, id, result: { error: `request not made (${why(e)})`, kind: 'offline', retryAtMs: 0 } };
  }
  if (!a.ok) return { seq, id, result: { error: failureText(a), kind: a.kind, retryAtMs: a.retryAtMs } };
  try {
    const parsed = await parseAnswer(id, a.body, a.receivedMs);
    return { seq, id, result: a.serverMs === null ? { parsed } : { parsed, serverMs: a.serverMs } };
  } catch (e) {
    // parseAnswer never rejects; if it did, the answer came but could not be read: not the network's fault
    return { seq, id, result: { error: `answer not read (${why(e)})`, kind: 'status', retryAtMs: 0 } };
  }
}

/** The native route as the worker's Http sees it: each call goes to the page, and its reply settles it. */
function nativeRelay(post: (m: NativeCall) => void): { native: NonNullable<HttpDeps['native']>; settle(r: NativeReply): void } {
  let next = 0;
  const waiting = new Map<number, { resolve: (r: { status: number; body: unknown; headers: Record<string, string> }) => void; reject: (e: Error) => void }>();
  return {
    native: (url, as) => new Promise((resolve, reject) => {
      const n = ++next;
      waiting.set(n, { resolve, reject });
      post({ nativeCall: n, url, as });
    }),
    settle(r) {
      const w = waiting.get(r.nativeReply);
      if (!w) return;
      waiting.delete(r.nativeReply);
      if ('failed' in r) w.reject(new Error('no answer by the native route'));
      else w.resolve({ status: r.status, body: r.body, headers: r.headers });
    },
  };
}

/**
 * The worker's message handling, as a plain function: give it the way to post to the page and the transport's clock,
 * sleep and fetch, and pass it each message. Makes the one Http at `init`; a request before it is answered
 * `offline` (no fetch, which on the phone would go out with the WebView's User-Agent).
 */
export function liveWorker(post: (m: FromWorker) => void,
  env: { fetch: typeof fetch; now: () => number; sleep: (ms: number) => Promise<void> }): (msg: ToWorker) => void {
  const relay = nativeRelay(post);
  const noStore = ((input: RequestInfo | URL, init?: RequestInit) => env.fetch(input, { ...init, cache: 'no-store' })) as typeof fetch;
  let http: Http | null = null;
  const make = (native: boolean): Http => createHttp({
    fetch: noStore, native: native ? relay.native : null, nativeHosts: native ? 'all' : [], now: env.now, sleep: env.sleep,
  });
  return (msg) => {
    if ('init' in msg) { http ??= make(msg.init.native === true); return; }
    if ('nativeReply' in msg) { relay.settle(msg); return; }
    if (!http) {
      // before `init` the worker cannot know whether it must take the native route: it does not fetch (fails closed)
      post({ seq: msg.seq, id: msg.id, result: { error: 'worker not started', kind: 'offline', retryAtMs: 0 } });
      return;
    }
    void handleLiveRequest(http, msg).then(post);
  };
}

// The worker itself (only when this module runs as one).
if ('WorkerGlobalScope' in globalThis) {
  const scope = globalThis as unknown as { onmessage: ((e: MessageEvent) => void) | null; postMessage(m: unknown): void };
  const onMessage = liveWorker((m) => scope.postMessage(m), {
    fetch: (input, init) => fetch(input, init), now: () => Date.now(), sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
  });
  scope.onmessage = (e) => onMessage(e.data as ToWorker);
}
