/**
 * The live worker: fetches a source's address and reads the answer (parseAnswer) off the main thread. It holds no live
 * state: the client (client.ts) asks with `{ type: 'request', seq, id, url }` and gets back exactly one
 * `{ type: 'answer', seq, id, result }`. The one `Http` it keeps for every source holds only the transport's own timing
 * (1 s between requests to a host, the host's back-off), as it would on the main thread.
 *
 * On the phone every request must take the Android shell's native route (no request may carry the WebView's
 * User-Agent, which names the device model), and that route exists only on the page: the worker's Http hands each
 * request to the page through the shared relay (src/net/nativeRelay.ts: `nativeCall` out, `nativeReply` back), as the
 * snow worker does. The page says at start whether it has the route (`init`). In a browser the worker fetches itself,
 * with `cache: 'no-store'` (the core takes a server's `Date` for the time only from an answer that did not come from a
 * cache), and reaches opendata.dwd.de, which sends no CORS headers, through the same-origin /dwd proxy path (the dev
 * server's, or a test's route).
 *
 * Messages, in order: the page's `init` first, then requests and native replies; the worker's answers and native calls.
 */
import { createHttp, type Http, type HttpBody, type HttpFailure } from '../net/http';
import { relayNativeFromWorker, type NativeCall, type NativeReply } from '../net/nativeRelay';
import { parseAnswer, type ParsedAnswer, type SourceId } from './engine';

/** A request for a source's answer; `url` from sourceUrl. */
export interface LiveRequest { type: 'request'; seq: number; id: SourceId; url: string }
/**
 * What came of a request: the answer as parseAnswer read it (a refused page included) with the server's time when it
 * sent one, or a failure of the transport with its kind and when the host may be asked again (HttpFailure: `wait` means
 * the request was not sent, the host being in back-off).
 */
export type LiveResult = { parsed: ParsedAnswer; serverMs?: number } | { error: string; kind: HttpFailure['kind']; retryAtMs: number };
export interface LiveAnswer { type: 'answer'; seq: number; id: SourceId; result: LiveResult }
/** Sent by the page once, before any request: whether it has the native route, and the page's origin (for /dwd). */
export interface LiveInit { type: 'init'; native: boolean; origin: string }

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
export async function handleLiveRequest(http: Http, msg: Omit<LiveRequest, 'type'>): Promise<LiveAnswer> {
  const { seq, id, url } = msg;
  const type = 'answer';
  const why = (e: unknown): string => String((e as Error)?.message ?? e).slice(0, 100);
  let a: Awaited<ReturnType<Http['get']>>;
  try {
    a = await http.get<unknown>(url, BODY_AS[id]);
  } catch (e) {
    // a request that could not be made (an address that does not parse): answered, as no answer
    return { type, seq, id, result: { error: `request not made (${why(e)})`, kind: 'offline', retryAtMs: 0 } };
  }
  if (!a.ok) return { type, seq, id, result: { error: failureText(a), kind: a.kind, retryAtMs: a.retryAtMs } };
  try {
    const parsed = await parseAnswer(id, a.body, a.receivedMs);
    return { type, seq, id, result: a.serverMs === null ? { parsed } : { parsed, serverMs: a.serverMs } };
  } catch (e) {
    // parseAnswer never rejects; if it did, the answer came but could not be read: not the network's fault
    return { type, seq, id, result: { error: `answer not read (${why(e)})`, kind: 'status', retryAtMs: 0 } };
  }
}

/** In a browser: DWD's files through the page's same-origin /dwd proxy path; other hosts as they are. */
function viaDwdProxy(http: Http, origin: string): Http {
  return {
    get: (url, as) => {
      let u: URL;
      try {
        u = new URL(url);
      } catch {
        return http.get(url, as);
      }
      return http.get(u.hostname === 'opendata.dwd.de' ? new URL(`/dwd${u.pathname}${u.search}`, origin).href : url, as);
    },
  };
}

/**
 * The worker's message handling, as a plain function: give it the way to post to the page and the transport's clock,
 * sleep and fetch, and pass it each message. Makes the one Http at `init` (its native route the shared relay when the
 * page has one); a request before it is answered `offline` (no fetch, which on the phone would go out with the
 * WebView's User-Agent).
 */
export function liveWorker(post: (m: FromWorker) => void,
  env: { fetch: typeof fetch; now: () => number; sleep: (ms: number) => Promise<void> }): (msg: unknown) => void {
  const handlers: ((data: unknown) => void)[] = [];
  const noStore = ((input: RequestInfo | URL, init?: RequestInit) => env.fetch(input, { ...init, cache: 'no-store' })) as typeof fetch;
  let http: Http | null = null;
  const init = (msg: LiveInit): void => {
    if (http) return;
    const native = msg.native ? relayNativeFromWorker((call) => post(call), (h) => handlers.push(h)) : null;
    const made = createHttp({ fetch: noStore, native, nativeHosts: native ? 'all' : [], now: env.now, sleep: env.sleep });
    http = native ? made : viaDwdProxy(made, msg.origin);
  };
  handlers.push((data) => {
    const msg = data as ToWorker;
    if (msg?.type === 'init') { init(msg); return; }
    if (msg?.type !== 'request') return;                    // nativeReply: the relay's own handler takes it
    if (!http) {
      // before `init` the worker cannot know whether it must take the native route: it does not fetch (fails closed)
      post({ type: 'answer', seq: msg.seq, id: msg.id, result: { error: 'worker not started', kind: 'offline', retryAtMs: 0 } });
      return;
    }
    void handleLiveRequest(http, msg).then(post);
  });
  return (data) => { for (const h of [...handlers]) h(data); };
}

// The worker itself (only when this module runs as one).
if ('WorkerGlobalScope' in globalThis) {
  const scope = globalThis as unknown as { onmessage: ((e: MessageEvent) => void) | null; postMessage(m: unknown): void };
  const onMessage = liveWorker((m) => scope.postMessage(m), {
    fetch: (input, init) => fetch(input, init), now: () => Date.now(), sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
  });
  scope.onmessage = (e) => onMessage(e.data);
}
