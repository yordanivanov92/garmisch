/**
 * Polite HTTP for the app's live data sources. Per host: requests start at least 1 s apart, in call order; after a
 * failure of the host (no answer, a timeout, 408, 425, 429, 5xx, an unreadable body) the host is left alone for a while
 * (Retry-After if the server sent one, 1 min to 24 h; else 1 min doubling to 60 min) and a request to it in that time
 * returns `kind: 'wait'` without touching the network. A success ends the back-off, unless it started before the
 * host's latest failure. Every request has 20 s to deliver its whole answer.
 *
 * On the phone every request goes through the native HTTP of the Android shell (`nativeHosts: 'all'`,
 * `capacitorNative()`). Elsewhere hosts go through `fetch`; hosts without CORS (opendata.dwd.de) are then reached only
 * through the Vite dev proxy `/dwd` or Playwright routes.
 */
import { Capacitor, CapacitorHttp } from '@capacitor/core';

export type HttpBody = 'json' | 'text' | 'bytes';
export interface HttpAnswer<T> {
  ok: true; body: T;
  /** The local clock (deps.now) when the answer was complete. */
  receivedMs: number;
  /**
   * The server's clock for this answer: its `Date` header plus its `Age` header (seconds, 0 when absent), in epoch ms.
   * Null when `Date` is absent, cannot be parsed or cannot be read (a cross-origin fetch hides it unless the server
   * exposes it in Access-Control-Expose-Headers).
   */
  serverMs: number | null;
}
/**
 * A request that brought no usable answer.
 * - `offline`: no answer (no network, refused, broken off).
 * - `status`: an answer that is not 2xx (`status` holds it), or a 2xx answer whose body cannot be read as asked (JSON
 *   that does not parse, bytes that are not base64; `status` holds the 2xx).
 * - `timeout`: no whole answer within 20 s.
 * - `wait`: not sent, the host is in back-off.
 * `retryAtMs` (deps.now's clock): for a failure of the host (offline, timeout, 408, 425, 429, 5xx, an unreadable 2xx
 * body) and for `wait`, when the host's back-off ends. Any other status (400, 403, 404, 410 …) is an answer about that
 * URL alone: the host's back-off is left as it was, and `retryAtMs` is now + 60 min, as advice for that URL.
 * A cross-origin fetch cannot see Retry-After unless the server exposes it (Access-Control-Expose-Headers); without it
 * the doubling rule applies.
 * On the native route a body labelled JSON that does not parse makes the native call fail (Android parses it itself):
 * that comes back as `offline`, not `status`.
 */
export interface HttpFailure { ok: false; kind: 'offline' | 'status' | 'timeout' | 'wait'; status?: number; retryAtMs: number }
export interface Http {
  /**
   * GET `url` (absolute, or relative to the page) and read its body as `as`: 'json' parsed, 'text' a string, 'bytes' a
   * Uint8Array. Never rejects for network or server reasons: those come back as an HttpFailure.
   */
  get<T>(url: string, as: HttpBody): Promise<HttpAnswer<T> | HttpFailure>;
}
export interface HttpDeps {
  fetch: typeof fetch;
  /**
   * The native route for `nativeHosts`, or null where there is none (then every host goes through fetch). Rejects when
   * there is no answer; resolves with any status. Its body is the answer's text, for 'json' possibly already parsed,
   * for 'bytes' base64 text or the bytes themselves (Uint8Array or ArrayBuffer: the page relay of a worker,
   * nativeRelay.ts); header names may come in any letter case.
   */
  native: null | ((url: string, as: HttpBody) => Promise<{ status: number; body: unknown; headers: Record<string, string> }>);
  now: () => number;
  sleep: (ms: number) => Promise<void>;
  /**
   * Host names (as URL.hostname gives them) that take the native route, or 'all'. On the phone pass 'all': the
   * WebView's fetch sends a User-Agent naming the device model, the native route a generic one.
   * 'all' is for remote hosts only: a relative or same-origin URL would go native too, so the app's own files are
   * loaded with plain fetch, never through an Http.
   */
  nativeHosts: readonly string[] | 'all';
}

const SECOND = 1000;
const MINUTE = 60 * SECOND;
/** Least time between the starts of two requests to one host. */
const SPACING_MS = SECOND;
const TIMEOUT_MS = 20 * SECOND;
const BACKOFF_MIN_MS = MINUTE;
/** The doubling back-off tops out here. */
const BACKOFF_MAX_MS = 60 * MINUTE;
/** A server's Retry-After is honoured up to this; longer is taken for a nonsense value. */
const RETRY_AFTER_MAX_MS = 24 * 60 * MINUTE;
/** Advice for retrying a URL whose answer was a status about that URL alone (404 and the like). */
const URL_RETRY_MS = 60 * MINUTE;
/** Sent by the native route (the only route whose User-Agent can be set): names the app, nothing about the phone. */
const USER_AGENT = 'garmisch-map/1.0';

interface HostState {
  /** Settles when the latest caller has its slot (or its 'wait'): keeps starts in call order. */
  queue: Promise<unknown>;
  /** The earliest start of the next request. */
  nextStart: number;
  /** Back-off: no request starts before this. */
  blockedUntil: number;
  /** Failures of the host in a row. */
  failures: number;
  /** Counts the host's failures ever: a success resets the back-off only if none was recorded since it started. */
  failureSeq: number;
}

/** An answer as both routes give it: status, a header by lower-case name, and the body read as asked. */
interface Raw { status: number; header: (name: string) => string | null; body: () => Promise<unknown>; discard: () => void }

/** Statuses that say something about the host rather than the URL: they put the host in back-off. */
const hostStatus = (status: number): boolean => status === 408 || status === 425 || status === 429 || (status >= 500 && status <= 599);

/** What a request came to, short of a timeout. */
type Outcome = { kind: 'answer'; raw: Raw; body: unknown } | { kind: 'status'; raw: Raw } | { kind: 'undecodable'; raw: Raw } | { kind: 'offline' };

/** Thrown while reading a body that cannot be read as asked. */
class Undecodable extends Error {}

export function createHttp(deps: HttpDeps): Http {
  const hosts = new Map<string, HostState>();
  const allNative = deps.nativeHosts === 'all';
  const nativeHosts = new Set(deps.nativeHosts === 'all' ? [] : deps.nativeHosts);
  // called unbound: a browser's fetch throws when called as a method of another object
  const fetchFn = deps.fetch;

  const stateOf = (host: string): HostState => {
    let s = hosts.get(host);
    if (!s) hosts.set(host, (s = { queue: Promise.resolve(), nextStart: -Infinity, blockedUntil: -Infinity, failures: 0, failureSeq: 0 }));
    return s;
  };

  /**
   * This host's next start, in call order: true once it is due, false (no slot used) if the host is in back-off before
   * or after the wait for it.
   */
  const slot = (s: HostState): Promise<boolean> => {
    const mine = s.queue.then(async () => {
      if (deps.now() < s.blockedUntil) return false;
      const wait = s.nextStart - deps.now();
      if (wait > 0) await deps.sleep(wait);
      if (deps.now() < s.blockedUntil) return false;
      s.nextStart = deps.now() + SPACING_MS;
      return true;
    });
    s.queue = mine.catch(() => {}); // a failed wait must not stop the calls queued after it
    return mine;
  };

  const fail = (s: HostState, kind: 'offline' | 'status' | 'timeout', status?: number, retryAfterMs: number | null = null): HttpFailure => {
    s.failures++;
    s.failureSeq++;
    s.blockedUntil = deps.now() + (retryAfterMs ?? Math.min(BACKOFF_MAX_MS, BACKOFF_MIN_MS * 2 ** (s.failures - 1)));
    return status === undefined ? { ok: false, kind, retryAtMs: s.blockedUntil } : { ok: false, kind, status, retryAtMs: s.blockedUntil };
  };

  const send = async (url: URL, as: HttpBody, signal: AbortSignal): Promise<Raw> => {
    if (deps.native && (allNative || nativeHosts.has(url.hostname))) {
      const r = await deps.native(url.href, as);
      const headers = new Map(Object.entries(r.headers ?? {}).map(([k, v]) => [k.toLowerCase(), String(v)]));
      return { status: r.status, header: (name) => headers.get(name) ?? null, body: async () => nativeBody(r.body, as), discard: () => {} };
    }
    const res = await fetchFn(url.href, { signal });
    return {
      status: res.status,
      header: (name) => res.headers.get(name),
      body: async () => {
        if (as === 'bytes') return new Uint8Array(await res.arrayBuffer());
        const text = await res.text();
        return as === 'text' ? text : parseJson(text);
      },
      discard: () => { res.body?.cancel().catch(() => {}); },
    };
  };

  const attempt = async (url: URL, as: HttpBody, signal: AbortSignal): Promise<Outcome> => {
    let raw: Raw;
    try {
      raw = await send(url, as, signal);
    } catch {
      return { kind: 'offline' };
    }
    if (raw.status < 200 || raw.status > 299) {
      raw.discard();
      return { kind: 'status', raw };
    }
    try {
      return { kind: 'answer', raw, body: await raw.body() };
    } catch (e) {
      return e instanceof Undecodable ? { kind: 'undecodable', raw } : { kind: 'offline' };
    }
  };

  return {
    async get<T>(url: string, as: HttpBody): Promise<HttpAnswer<T> | HttpFailure> {
      const target = new URL(url, typeof location === 'undefined' ? undefined : location.href);
      const s = stateOf(target.host);
      if (!(await slot(s))) return { ok: false, kind: 'wait', retryAtMs: s.blockedUntil };
      const seqAtStart = s.failureSeq;

      const abort = new AbortController();
      const outcome = await Promise.race([attempt(target, as, abort.signal), deps.sleep(TIMEOUT_MS).then(() => null)]);
      if (outcome === null) {
        abort.abort();
        return fail(s, 'timeout');
      }
      if (outcome.kind === 'offline') return fail(s, 'offline');
      const serverMs = serverClock(outcome.raw.header);
      if (outcome.kind === 'undecodable') return fail(s, 'status', outcome.raw.status);
      if (outcome.kind === 'status') {
        const status = outcome.raw.status;
        if (hostStatus(status)) return fail(s, 'status', status, retryAfter(outcome.raw.header('retry-after'), serverMs, deps.now()));
        return { ok: false, kind: 'status', status, retryAtMs: deps.now() + URL_RETRY_MS };
      }
      // a request that started before the host's latest failure says nothing about the host now
      if (s.failureSeq === seqAtStart) {
        s.failures = 0;
        s.blockedUntil = -Infinity;
      }
      return { ok: true, body: outcome.body as T, receivedMs: deps.now(), serverMs };
    },
  };
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    throw new Undecodable('not JSON');
  }
}

/** The native route's body as asked: bytes from base64; JSON the native side may already have parsed. */
function nativeBody(body: unknown, as: HttpBody): unknown {
  if (as === 'bytes') {
    if (body instanceof Uint8Array) return body;
    if (body instanceof ArrayBuffer) return new Uint8Array(body);
    let binary: string;
    try {
      if (typeof body !== 'string') throw new TypeError('not text');
      binary = atob(body); // also drops the line breaks Android puts in
    } catch {
      throw new Undecodable('bytes are not base64 text');
    }
    const out = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
    return out;
  }
  if (typeof body === 'string') return as === 'json' ? parseJson(body) : body;
  // the native side parses an answer served as JSON whatever was asked
  return as === 'json' ? body : JSON.stringify(body);
}

/** Date plus Age (see HttpAnswer.serverMs). */
function serverClock(header: (name: string) => string | null): number | null {
  const date = header('date');
  const ms = date === null ? NaN : Date.parse(date);
  if (Number.isNaN(ms)) return null;
  const age = Number(header('age') ?? '0');
  return ms + (Number.isFinite(age) && age > 0 ? age * SECOND : 0);
}

/**
 * The wait a Retry-After header asks for (seconds, or an HTTP date), clamped to 1 min..24 h; null when absent or not
 * parsable. A date counts from the server's own clock where it gave one, so a wrong phone clock does not change the wait.
 */
function retryAfter(value: string | null, serverMs: number | null, nowMs: number): number | null {
  if (value === null) return null;
  const v = value.trim();
  let ms: number;
  if (/^\d+$/.test(v)) ms = Number(v) * SECOND;
  else {
    // an HTTP date names its weekday and month; this keeps Date.parse's leniency from reading "1.5" as a date
    const at = /[a-z]{3}/i.test(v) ? Date.parse(v) : NaN;
    if (Number.isNaN(at)) return null;
    ms = at - (serverMs ?? nowMs);
  }
  return Math.min(RETRY_AFTER_MAX_MS, Math.max(BACKOFF_MIN_MS, ms));
}

/** CapacitorHttp in the Android shell (with a generic User-Agent and the 20 s limits); null in a browser or in Node. */
export function capacitorNative(): HttpDeps['native'] {
  if (!Capacitor.isNativePlatform()) return null;
  return async (url, as) => {
    const r = await CapacitorHttp.get({
      url, responseType: as === 'bytes' ? 'arraybuffer' : as, headers: { 'User-Agent': USER_AGENT },
      connectTimeout: TIMEOUT_MS, readTimeout: TIMEOUT_MS,
    });
    return { status: r.status, body: r.data, headers: r.headers ?? {} };
  };
}
