import { expect, test } from 'vitest';
import { createHttp, type HttpAnswer, type HttpBody, type HttpDeps, type HttpFailure } from '../../src/net/http';

const SECOND = 1000;
const MINUTE = 60 * SECOND;
const T0 = Date.UTC(2026, 11, 5, 10, 17);

/** An answer, a network error, no answer ever, or an answer after a delay. */
type Reply = Response | Error | 'hang' | { afterMs: number; response: Response };
type NativeReply = { status: number; body: unknown; headers: Record<string, string> } | Error;

/**
 * createHttp on a virtual clock: `sleep` registers a timer that fires only when nothing else can happen, so time moves
 * the way real time would, and `run` drives a promise to its end. Requests are answered by `reply` / `nativeReply`.
 */
function harness(opts: { reply?: (url: string) => Reply; nativeReply?: (url: string, as: HttpBody) => NativeReply; nativeHosts?: string[] | 'all' } = {}) {
  let t = T0;
  const timers: { at: number; fire: () => void }[] = [];
  const fetches: { url: string; at: number; signal: AbortSignal | null | undefined }[] = [];
  const natives: { url: string; as: HttpBody; at: number }[] = [];
  const fetchFn = ((input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    fetches.push({ url, at: t, signal: init?.signal });
    const r = (opts.reply ?? (() => new Response('{}')))(url);
    if (r === 'hang') {
      return new Promise<Response>((_, reject) => init?.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError'))));
    }
    if (r instanceof Error) return Promise.reject(r);
    if (r instanceof Response) return Promise.resolve(r);
    return new Promise<Response>((resolve) => { timers.push({ at: t + r.afterMs, fire: () => resolve(r.response) }); });
  }) as typeof fetch;
  const native: HttpDeps['native'] = opts.nativeReply
    ? (url, as) => {
      natives.push({ url, as, at: t });
      const r = opts.nativeReply!(url, as);
      return r instanceof Error ? Promise.reject(r) : Promise.resolve(r);
    }
    : null;
  const http = createHttp({
    fetch: fetchFn, native, nativeHosts: opts.nativeHosts ?? [], now: () => t,
    sleep: (ms) => new Promise<void>((fire) => { timers.push({ at: t + Math.max(0, ms), fire }); }),
  });
  async function run<T>(p: Promise<T>): Promise<T> {
    let done = false;
    let value: T;
    let error: unknown = null;
    p.then((v) => { done = true; value = v; }, (e) => { done = true; error = e ?? new Error('rejected'); });
    for (;;) {
      await new Promise((r) => setTimeout(r, 0));
      if (done) {
        if (error) throw error;
        return value!;
      }
      timers.sort((a, b) => a.at - b.at);
      const next = timers.shift();
      if (!next) throw new Error('stuck: nothing left to wait for');
      t = Math.max(t, next.at);
      next.fire();
    }
  }
  return {
    http, fetches, natives, run,
    get now() { return t; },
    set now(v: number) { t = v; },
  };
}

const failure = (r: HttpAnswer<unknown> | HttpFailure): HttpFailure => {
  if (r.ok) throw new Error('expected a failure');
  return r;
};
const answer = <T>(r: HttpAnswer<T> | HttpFailure): HttpAnswer<T> => {
  if (!r.ok) throw new Error(`expected an answer, got ${JSON.stringify(r)}`);
  return r;
};

test('two requests to one host are at least 1 s apart; other hosts are not delayed', async () => {
  const h = harness();
  const a1 = h.http.get('https://a.example/1', 'json');
  const a2 = h.http.get('https://a.example/2', 'json');
  const b1 = h.http.get('https://b.example/1', 'json');
  await h.run(Promise.all([a1, a2, b1]));
  const at = Object.fromEntries(h.fetches.map((f) => [f.url, f.at - T0]));
  expect(at).toEqual({ 'https://a.example/1': 0, 'https://a.example/2': SECOND, 'https://b.example/1': 0 });
  // a later request 0.4 s after the last one waits the remaining 0.6 s
  h.now += 400;
  const before = h.now;
  answer(await h.run(h.http.get('https://a.example/3', 'json')));
  expect(h.fetches.at(-1)!.at - before).toBe(600);
  // and one long after goes at once
  h.now += 10 * SECOND;
  const later = h.now;
  answer(await h.run(h.http.get('https://a.example/4', 'json')));
  expect(h.fetches.at(-1)!.at).toBe(later);
});

test('concurrent calls to one host start in call order, 1 s apart; a failure still takes its slot', async () => {
  const h = harness({ reply: (url) => (url.endsWith('/1') ? new Response('', { status: 500 }) : new Response('{}')) });
  const calls = [1, 2, 3].map((k) => h.http.get(`https://a.example/${k}`, 'json'));
  const results = await h.run(Promise.all(calls));
  // /1 starts at 0 and fails at once, but /2 has already taken the 1 s slot: the back-off only stops requests that
  // start after the failure.
  expect(h.fetches.map((f) => [f.url, f.at - T0])).toEqual([['https://a.example/1', 0]]);
  expect(failure(results[0])).toMatchObject({ kind: 'status', status: 500, retryAtMs: T0 + MINUTE });
  expect(failure(results[1])).toMatchObject({ kind: 'wait', retryAtMs: T0 + MINUTE });
  expect(failure(results[2])).toMatchObject({ kind: 'wait', retryAtMs: T0 + MINUTE });
});

test('a slow request does not hold the next one back beyond its 1 s slot', async () => {
  let n = 0;
  const h = harness({ reply: () => (++n === 1 ? 'hang' : new Response('{}')) });
  const slow = h.http.get('https://a.example/slow', 'json');
  const next = h.http.get('https://a.example/next', 'json');
  answer(await h.run(next));
  expect(h.fetches.map((f) => f.at - T0)).toEqual([0, SECOND]);
  expect(failure(await h.run(slow)).kind).toBe('timeout');
});

test('a 429 with Retry-After: 120 blocks the host for 120 s; failures double the wait up to 60 min; a success resets it', async () => {
  let status = 429;
  let retryAfter: string | null = '120';
  const h = harness({
    reply: () => new Response('{}', { status, headers: retryAfter === null ? {} : { 'Retry-After': retryAfter } }),
  });
  const get = () => h.run(h.http.get('https://a.example/x', 'json'));
  const first = failure(await get());
  expect(first).toMatchObject({ kind: 'status', status: 429, retryAtMs: T0 + 120 * SECOND });
  // blocked: no request goes out
  h.now = T0 + 119 * SECOND;
  expect(failure(await get())).toEqual({ ok: false, kind: 'wait', retryAtMs: T0 + 120 * SECOND });
  expect(h.fetches).toHaveLength(1);
  // further failures without Retry-After: 2, 4, 8, 16, 32, 60, 60 min (the second failure in a row waits 2 min)
  status = 503;
  retryAfter = null;
  const waits: number[] = [];
  let at = T0 + 120 * SECOND;
  for (let k = 0; k < 7; k++) {
    h.now = at;
    const f = failure(await get());
    expect(f.kind).toBe('status');
    waits.push((f.retryAtMs - h.now) / MINUTE);
    at = f.retryAtMs;
  }
  expect(waits).toEqual([2, 4, 8, 16, 32, 60, 60]);
  expect(h.fetches).toHaveLength(8);
  // a success resets it: the next failure waits 1 min
  status = 200;
  h.now = at;
  answer(await get());
  status = 500;
  h.now += 5 * SECOND;
  const f = failure(await get());
  expect(f.retryAtMs - h.now).toBe(MINUTE);
});

test('Retry-After as an HTTP date counts from the server clock; waits clamp to 1 min..24 h; an unparsable one is ignored', async () => {
  let headers: Record<string, string> = {};
  const h = harness({ reply: () => new Response('', { status: 503, headers }) });
  const get = () => h.run(h.http.get('https://a.example/x', 'json'));
  // the server's clock is 1 h behind the phone's; Retry-After is 5 min after the server's Date
  const server = T0 - 60 * MINUTE;
  headers = { Date: new Date(server).toUTCString(), 'Retry-After': new Date(server + 5 * MINUTE).toUTCString() };
  let f = failure(await get());
  expect(f.retryAtMs - h.now).toBe(5 * MINUTE);
  // 5 s is raised to 1 min
  h.now = f.retryAtMs;
  headers = { 'Retry-After': '5' };
  f = failure(await get());
  expect(f.retryAtMs - h.now).toBe(MINUTE);
  // 2 h is honoured as sent
  h.now = f.retryAtMs;
  headers = { 'Retry-After': '7200' };
  f = failure(await get());
  expect(f.retryAtMs - h.now).toBe(120 * MINUTE);
  // a week is taken for nonsense and cut to 24 h
  h.now = f.retryAtMs;
  headers = { 'Retry-After': String(7 * 86400) };
  f = failure(await get());
  expect(f.retryAtMs - h.now).toBe(24 * 60 * MINUTE);
  // not parsable: the doubling rule (5th failure in a row: 16 min)
  h.now = f.retryAtMs;
  headers = { 'Retry-After': 'soon' };
  f = failure(await get());
  expect(f.retryAtMs - h.now).toBe(16 * MINUTE);
});

test('a native host goes through the native route and never through fetch', async () => {
  const h = harness({
    reply: () => { throw new Error('fetch must not be called'); },
    nativeReply: () => ({ status: 200, body: 'a;b\n1;2\n', headers: {} }),
    nativeHosts: ['opendata.dwd.de'],
  });
  const r = answer(await h.run(h.http.get<string>('https://opendata.dwd.de/climate/x.csv', 'text')));
  expect(r.body).toBe('a;b\n1;2\n');
  expect(h.fetches).toHaveLength(0);
  expect(h.natives).toEqual([{ url: 'https://opendata.dwd.de/climate/x.csv', as: 'text', at: T0 }]);
  // spacing and back-off hold on the native route too
  const second = h.http.get('https://opendata.dwd.de/climate/y.csv', 'text');
  answer(await h.run(second));
  expect(h.natives[1].at - T0).toBe(SECOND);
  // without a native side (the browser), the host goes through fetch
  const web = harness({ reply: () => new Response('csv'), nativeHosts: ['opendata.dwd.de'] });
  expect(answer(await web.run(web.http.get('https://opendata.dwd.de/x.csv', 'text'))).body).toBe('csv');
  expect(web.fetches).toHaveLength(1);
});

test('bytes come back as Uint8Array from both routes (the native route answers base64)', async () => {
  const bytes = Uint8Array.from({ length: 300 }, (_, i) => (i * 7) % 256);
  // Android's Base64.DEFAULT breaks lines every 76 characters
  const base64 = Buffer.from(bytes).toString('base64').replace(/.{76}/g, '$&\n');
  const h = harness({
    reply: () => new Response(bytes),
    nativeReply: (url) => ({ status: 200, body: url.includes('bad') ? '%%% not base64' : base64, headers: {} }),
    nativeHosts: ['opendata.dwd.de'],
  });
  const viaFetch = answer(await h.run(h.http.get<Uint8Array>('https://api.example/x.zip', 'bytes')));
  expect(viaFetch.body).toBeInstanceOf(Uint8Array);
  expect([...viaFetch.body]).toEqual([...bytes]);
  const viaNative = answer(await h.run(h.http.get<Uint8Array>('https://opendata.dwd.de/x.zip', 'bytes')));
  expect(viaNative.body).toBeInstanceOf(Uint8Array);
  expect([...viaNative.body]).toEqual([...bytes]);
  expect(h.natives[0].as).toBe('bytes');
  // a body that is not base64 is a failed answer
  const bad = failure(await h.run(h.http.get('https://opendata.dwd.de/bad.zip', 'bytes')));
  expect(bad).toMatchObject({ kind: 'status', status: 200 });
});

test('the native route may hand bytes over as bytes (the worker\'s page relay does)', async () => {
  const bytes = Uint8Array.from({ length: 50 }, (_, i) => i * 3);
  const h = harness({
    nativeReply: (url) => ({ status: 200, body: url.includes('buffer') ? bytes.slice().buffer : bytes.slice(), headers: {} }),
    nativeHosts: 'all',
  });
  for (const url of ['https://n.example/view.zip', 'https://n.example/buffer.zip']) {
    const r = answer(await h.run(h.http.get<Uint8Array>(url, 'bytes')));
    expect(r.body).toBeInstanceOf(Uint8Array);
    expect([...r.body]).toEqual([...bytes]);
  }
});

test('json and text from both routes; the native side may answer json already parsed', async () => {
  const h = harness({
    reply: () => new Response('{"weather":[1,2]}', { headers: { 'Content-Type': 'application/json' } }),
    nativeReply: (url) => ({ status: 200, body: url.includes('parsed') ? { weather: [1, 2] } : '{"weather":[1,2]}', headers: {} }),
    nativeHosts: ['n.example'],
  });
  expect(answer(await h.run(h.http.get('https://w.example/a', 'json'))).body).toEqual({ weather: [1, 2] });
  expect(answer(await h.run(h.http.get('https://w.example/b', 'text'))).body).toBe('{"weather":[1,2]}');
  expect(answer(await h.run(h.http.get('https://n.example/parsed', 'json'))).body).toEqual({ weather: [1, 2] });
  expect(answer(await h.run(h.http.get('https://n.example/string', 'json'))).body).toEqual({ weather: [1, 2] });
  expect(answer(await h.run(h.http.get('https://n.example/parsed', 'text'))).body).toBe('{"weather":[1,2]}');
});

test('the server clock: Date plus Age from both routes, null where Date is hidden or unparsable', async () => {
  const server = Date.UTC(2026, 11, 5, 9, 0, 0);
  let headers: Record<string, string> = {};
  const h = harness({
    reply: () => new Response('{}', { headers }),
    nativeReply: () => ({ status: 200, body: '{}', headers }),
    nativeHosts: ['n.example'],
  });
  const get = (url: string) => h.run(h.http.get(url, 'json'));
  headers = { Date: new Date(server).toUTCString(), Age: '30' };
  let r = answer(await get('https://w.example/1'));
  expect(r.serverMs).toBe(server + 30 * SECOND);
  expect(r.receivedMs).toBe(h.now);
  // the native route keeps the server's letter case
  headers = { date: new Date(server).toUTCString(), AGE: '30' };
  expect(answer(await get('https://n.example/1')).serverMs).toBe(server + 30 * SECOND);
  // no Age: 0
  headers = { DATE: new Date(server).toUTCString() };
  expect(answer(await get('https://n.example/2')).serverMs).toBe(server);
  // a cross-origin fetch hides Date unless the server exposes it
  headers = { Age: '30' };
  r = answer(await get('https://w.example/2'));
  expect(r.serverMs).toBeNull();
  expect(answer(await get('https://n.example/3')).serverMs).toBeNull();
  headers = { Date: 'yesterday-ish' };
  expect(answer(await get('https://w.example/3')).serverMs).toBeNull();
});

test('timeout, offline and an undecodable answer are failures with back-off; get never throws for them', async () => {
  let reply: Reply = 'hang';
  const h = harness({ reply: () => reply });
  // nothing within 20 s: a timeout, and the request is aborted
  const start = h.now;
  const t = failure(await h.run(h.http.get('https://a.example/x', 'json')));
  expect(t).toMatchObject({ kind: 'timeout' });
  expect(h.now - start).toBe(20 * SECOND);
  expect(h.fetches[0].signal?.aborted).toBe(true);
  expect(t.retryAtMs).toBe(h.now + MINUTE);
  // offline: the network refuses
  reply = new TypeError('Failed to fetch');
  h.now = t.retryAtMs;
  const o = failure(await h.run(h.http.get('https://a.example/x', 'json')));
  expect(o).toMatchObject({ kind: 'offline', retryAtMs: h.now + 2 * MINUTE });
  // a 200 whose body is not JSON: a failed answer with its status
  reply = new Response('<html>maintenance</html>', { status: 200 });
  h.now = o.retryAtMs;
  const u = failure(await h.run(h.http.get('https://a.example/x', 'json')));
  expect(u).toMatchObject({ kind: 'status', status: 200, retryAtMs: h.now + 4 * MINUTE });
  // the native side failing (no network on the phone) is offline too
  const n = harness({ nativeReply: () => new Error('UnknownHostException'), nativeHosts: ['n.example'] });
  expect(failure(await n.run(n.http.get('https://n.example/x', 'text')))).toMatchObject({ kind: 'offline', retryAtMs: T0 + MINUTE });
});

test('fetch is called on its own, not as a method (a browser fetch throws then)', async () => {
  const calls: unknown[] = [];
  const fetchFn = function (this: unknown) {
    calls.push(this);
    return Promise.resolve(new Response('{}'));
  } as unknown as typeof fetch;
  const http = createHttp({ fetch: fetchFn, native: null, nativeHosts: [], now: () => T0, sleep: () => new Promise(() => {}) });
  answer(await http.get('https://a.example/x', 'json'));
  expect(calls).toEqual([undefined]);
});

test('a success that started before a 429 leaves the 429\'s Retry-After in force', async () => {
  const h = harness({
    reply: (url) => (url.endsWith('/slow') ? { afterMs: 3 * SECOND, response: new Response('{}') }
      : url.endsWith('/busy') ? new Response('', { status: 429, headers: { 'Retry-After': '600' } })
        : url.endsWith('/fail') ? new Response('', { status: 503 })
          : new Response('{}')),
  });
  const slow = h.http.get('https://a.example/slow', 'json'); // starts at 0, answers at 3 s
  const busy = h.http.get('https://a.example/busy', 'json'); // starts at 1 s, 429 at once
  const [s, b] = await h.run(Promise.all([slow, busy]));
  answer(s);
  expect(failure(b)).toMatchObject({ kind: 'status', status: 429, retryAtMs: T0 + SECOND + 600 * SECOND });
  expect(h.now).toBe(T0 + 3 * SECOND);
  // at 5 s the host is still blocked: nothing goes out
  h.now = T0 + 5 * SECOND;
  expect(failure(await h.run(h.http.get('https://a.example/next', 'json')))).toEqual({ ok: false, kind: 'wait', retryAtMs: T0 + 601 * SECOND });
  expect(h.fetches).toHaveLength(2);
  // and the failure still counts: the next failure without Retry-After waits 2 min
  h.now = T0 + 601 * SECOND;
  const f = failure(await h.run(h.http.get('https://a.example/fail', 'json')));
  expect(f.retryAtMs - h.now).toBe(2 * MINUTE);
});

/** One request answered with `status` (the harness's reply is swapped for it). */
async function harnessStatus(h: ReturnType<typeof harness>, status: number): Promise<HttpFailure> {
  return failure(await h.run(h.http.get(`https://a.example/status-${status}`, 'json')));
}

test('only 408, 425, 429, 5xx, timeouts and network errors back off the host; a 404 is about its URL alone', async () => {
  const h = harness({
    reply: (url) => {
      const status = Number(/status-(\d+)/.exec(url)?.[1] ?? 200);
      return new Response(status === 200 ? '{}' : '', { status });
    },
  });
  for (const status of [408, 425, 429, 500, 503, 599]) {
    const f = await harnessStatus(h, status);
    expect(f.kind).toBe('status');
    expect(failure(await h.run(h.http.get('https://a.example/status-200', 'json'))).kind).toBe('wait');
    h.now = f.retryAtMs;
    answer(await h.run(h.http.get('https://a.example/status-200', 'json'))); // resets
  }
  // a 503: the host waits 1 min. Then 404, 403, 410, 400 change nothing about the host
  let f = await harnessStatus(h, 503);
  expect(f.retryAtMs - h.now).toBe(MINUTE);
  h.now = f.retryAtMs;
  for (const status of [404, 403, 410, 400]) {
    const before = h.fetches.length;
    const u = await harnessStatus(h, status);
    expect(u).toEqual({ ok: false, kind: 'status', status, retryAtMs: h.now + 60 * MINUTE });
    expect(h.fetches.length).toBe(before + 1);
  }
  // the host is not blocked: the next request goes out (1 s after the last start)
  const start = h.now;
  f = await harnessStatus(h, 503);
  expect(h.fetches.at(-1)!.at).toBe(start + SECOND);
  // and the 404s did not reset the count either: this is the 2nd host failure in a row
  expect(f.retryAtMs - h.now).toBe(2 * MINUTE);
});

test("with nativeHosts 'all' every host goes native and fetch is never called", async () => {
  const h = harness({
    reply: () => { throw new Error('fetch must not be called'); },
    nativeReply: () => ({ status: 200, body: '{"weather":[]}', headers: {} }),
    nativeHosts: 'all',
  });
  answer(await h.run(h.http.get('https://api.brightsky.dev/weather?x=1', 'json')));
  answer(await h.run(h.http.get('https://opendata.dwd.de/x.csv', 'text')));
  expect(h.fetches).toHaveLength(0);
  expect(h.natives.map((n) => n.url)).toEqual(['https://api.brightsky.dev/weather?x=1', 'https://opendata.dwd.de/x.csv']);
  // without a native side, 'all' means nothing goes native
  const web = harness({ nativeHosts: 'all' });
  answer(await web.run(web.http.get('https://api.brightsky.dev/x', 'json')));
  expect(web.fetches).toHaveLength(1);
});
