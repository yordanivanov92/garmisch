import { describe, expect, test } from 'vitest';
import { workerFetchParsed, type WorkerPort } from '../../../src/live/client';
import { BODY_AS, handleLiveRequest, liveWorker, type FromWorker, type ToWorker } from '../../../src/live/worker';
import type { Http, HttpAnswer, HttpBody, HttpDeps, HttpFailure } from '../../../src/net/http';
import { makeResortHtml } from './makeResortHtml';
import { HOUR } from './answers';

const T = Date.UTC(2026, 11, 5, 9, 1);
const PAGE = makeResortHtml([{ area: 'garmisch-classic', group: 'lifts', rows: [{ name: 'Kreuzeckbahn', type: 'Kabinenbahn', state: 'open' }] }]);

/** An Http that answers from a table and records what it was asked. */
function fakeHttp(answer: (url: string, as: HttpBody) => HttpAnswer<unknown> | HttpFailure | Error): Http & { asked: [string, HttpBody][] } {
  const asked: [string, HttpBody][] = [];
  return {
    asked,
    async get<V>(url: string, as: HttpBody) {
      asked.push([url, as]);
      const a = answer(url, as);
      if (a instanceof Error) throw a;
      return a as HttpAnswer<V> | HttpFailure;
    },
  };
}

describe('live worker', () => {
  test('a request is fetched and read; the answer carries the server time', async () => {
    const http = fakeHttp(() => ({ ok: true, body: PAGE, receivedMs: T, serverMs: T + 2000 }));
    const a = await handleLiveRequest(http, { seq: 7, id: 'facilities', url: 'https://zugspitze.de/anlagen' });
    expect(http.asked).toEqual([['https://zugspitze.de/anlagen', 'text']]);
    expect(a.type).toBe('answer');
    expect(a.seq).toBe(7);
    expect(a.id).toBe('facilities');
    if (!('parsed' in a.result)) throw new Error('not parsed');
    expect(a.result.serverMs).toBe(T + 2000);
    expect(a.result.parsed).toMatchObject({ id: 'facilities', ok: true, dataMs: T, received: true });

    // no server time: none passed on; a page the parser refuses is still an answer (the core records the refusal)
    const plain = await handleLiveRequest(fakeHttp(() => ({ ok: true, body: '<html></html>', receivedMs: T, serverMs: null })),
      { seq: 8, id: 'parking', url: 'https://zugspitze.de/parken' });
    expect(plain.result).not.toHaveProperty('serverMs');
    expect(plain.result).toMatchObject({ parsed: { id: 'parking', ok: false, refused: true } });
  });

  test('a failure carries its kind and the time the host may be asked again', async () => {
    for (const f of [
      { ok: false, kind: 'offline', retryAtMs: T + 60_000 },
      { ok: false, kind: 'status', status: 503, retryAtMs: T + 120_000 },
      { ok: false, kind: 'timeout', retryAtMs: T + 60_000 },
      { ok: false, kind: 'wait', retryAtMs: T + HOUR },
    ] as HttpFailure[]) {
      const a = await handleLiveRequest(fakeHttp(() => f), { seq: 1, id: 'radar', url: 'https://api.brightsky.dev/radar' });
      expect(a.result).toMatchObject({ kind: f.kind, retryAtMs: f.retryAtMs });
      expect((a.result as { error: string }).error).toMatch(f.kind === 'status' ? /HTTP 503/ : /./);
    }
    // a request that cannot be made at all is answered too, never left hanging
    const bad = await handleLiveRequest(fakeHttp(() => new TypeError('Invalid URL')), { seq: 2, id: 'radar', url: '::' });
    expect(bad.result).toMatchObject({ kind: 'offline' });
  });

  test('every source is read as the core expects it', () => {
    expect(BODY_AS).toEqual({
      radar: 'json', 'weather-valley': 'json', 'weather-summit': 'json', 'cloud-base': 'text', satellite: 'json',
      facilities: 'text', parking: 'text',
    });
  });

  test('in a browser the worker fetches itself, without the cache; DWD through the page\'s /dwd path', async () => {
    const posted: FromWorker[] = [];
    const fetched: { url: string; cache: RequestCache | undefined }[] = [];
    const fetchFn = (async (input: string | URL | Request, init?: RequestInit) => {
      fetched.push({ url: String(input), cache: init?.cache });
      return new Response(String(input).includes('/dwd/') ? 'no cloud base here' : PAGE, { headers: { date: new Date(T).toUTCString() } });
    }) as typeof fetch;
    const onMessage = liveWorker((m) => posted.push(m), { fetch: fetchFn, now: () => T, sleep: instantSpacing });
    onMessage({ type: 'init', native: false, origin: 'http://localhost:4193' } satisfies ToWorker);
    onMessage({ type: 'request', seq: 1, id: 'facilities', url: 'https://zugspitze.de/anlagen' } satisfies ToWorker);
    await until(() => posted.length === 1);
    expect(posted[0]).toMatchObject({ type: 'answer', seq: 1, id: 'facilities', result: { parsed: { ok: true }, serverMs: T } });
    onMessage({ type: 'request', seq: 2, id: 'cloud-base', url: 'https://opendata.dwd.de/weather/weather_reports/poi/10963-BEOB.csv' } satisfies ToWorker);
    await until(() => posted.length === 2);
    expect(fetched).toEqual([
      { url: 'https://zugspitze.de/anlagen', cache: 'no-store' },
      { url: 'http://localhost:4193/dwd/weather/weather_reports/poi/10963-BEOB.csv', cache: 'no-store' },
    ]);
  });

  test('a request before init is answered offline, without a fetch', async () => {
    const posted: FromWorker[] = [];
    const fetchFn = (() => { throw new Error('must not fetch'); }) as unknown as typeof fetch;
    const onMessage = liveWorker((m) => posted.push(m), { fetch: fetchFn, now: () => T, sleep: () => new Promise(() => {}) });
    onMessage({ type: 'request', seq: 5, id: 'facilities', url: 'https://zugspitze.de/anlagen' } satisfies ToWorker);
    expect(posted).toEqual([{ type: 'answer', seq: 5, id: 'facilities', result: { error: 'worker not started', kind: 'offline', retryAtMs: 0 } }]);
  });

  test('on the phone every request goes through the page by the shared relay (src/net/nativeRelay.ts)', async () => {
    const posted: FromWorker[] = [];
    const fetchFn = (() => { throw new Error('the WebView must not fetch'); }) as unknown as typeof fetch;
    const onMessage = liveWorker((m) => posted.push(m), { fetch: fetchFn, now: () => T, sleep: () => new Promise(() => {}) });
    onMessage({ type: 'init', native: true, origin: 'https://localhost' } satisfies ToWorker);
    onMessage({ type: 'request', seq: 3, id: 'facilities', url: 'https://zugspitze.de/anlagen' } satisfies ToWorker);
    await until(() => posted.length === 1);
    expect(posted[0]).toEqual({ type: 'nativeCall', seq: 1, url: 'https://zugspitze.de/anlagen', as: 'text' });
    onMessage({ type: 'nativeReply', seq: 1, ok: true, status: 200, body: PAGE, headers: { Date: new Date(T).toUTCString() } } satisfies ToWorker);
    await until(() => posted.length === 2);
    expect(posted[1]).toMatchObject({ type: 'answer', seq: 3, id: 'facilities', result: { parsed: { ok: true }, serverMs: T } });
  });
});

describe('the page\'s side of the worker', () => {
  /** A worker in memory: what the page posts goes to liveWorker's handler, what it posts comes back as messages. */
  function linked(fetchFn: typeof fetch) {
    const listeners = new Map<string, Set<(e: MessageEvent) => void>>([['message', new Set()], ['error', new Set()]]);
    const toPage = (m: FromWorker) => queueMicrotask(() => listeners.get('message')!.forEach((l) => l({ data: m } as MessageEvent)));
    const handle = liveWorker(toPage, { fetch: fetchFn, now: () => T, sleep: instantSpacing });
    const sent: unknown[] = [];
    const port: WorkerPort = {
      postMessage: (m: unknown) => { sent.push(m); queueMicrotask(() => handle(m)); },
      addEventListener: (type: string, l: (e: MessageEvent) => void) => { listeners.get(type)!.add(l); },
      removeEventListener: (type: string, l: (e: MessageEvent) => void) => { listeners.get(type)!.delete(l); },
    };
    const count = () => listeners.get('message')!.size + listeners.get('error')!.size;
    return { port, sent, count, fail: () => listeners.get('error')!.forEach((l) => l(new Event('error') as MessageEvent)) };
  }

  test('requests and answers pair by number; the native route is served from the page by the shared relay', async () => {
    const native: HttpDeps['native'] = async (url) => ({ status: 200, body: url.endsWith('parken') ? 'not a page' : PAGE, headers: {} });
    const w = linked((() => Promise.reject(new Error('no fetch'))) as unknown as typeof fetch);
    const { fetchParsed, stop } = workerFetchParsed(w.port, native, 'https://localhost');
    const [a, b] = await Promise.all([
      fetchParsed('facilities', 'https://zugspitze.de/anlagen'),
      fetchParsed('parking', 'https://zugspitze.de/parken'),
    ]);
    expect(w.sent[0]).toEqual({ type: 'init', native: true, origin: 'https://localhost' });
    expect(w.sent.filter((m) => (m as { type: string }).type === 'nativeReply')).toHaveLength(2);
    expect(a).toMatchObject({ parsed: { id: 'facilities', ok: true } });
    expect(b).toMatchObject({ parsed: { id: 'parking', ok: false } });
    // stopped: the page no longer listens (relay included)
    stop();
    expect(w.count()).toBe(0);
  });

  test('a Worker is a WorkerPort', () => {
    const port: WorkerPort | null = null as Worker | null;     // checked by the compiler
    expect(port).toBeNull();
  });

  test('a worker that fails answers every request in flight, and every later one, as offline', async () => {
    const w = linked((() => new Promise(() => {})) as unknown as typeof fetch);
    const { fetchParsed } = workerFetchParsed(w.port, null, 'http://localhost');
    const p = fetchParsed('radar', 'https://api.brightsky.dev/radar');
    await new Promise((r) => setTimeout(r, 0));
    w.fail();
    expect(await p).toMatchObject({ kind: 'offline' });
    expect(await fetchParsed('radar', 'https://api.brightsky.dev/radar')).toMatchObject({ kind: 'offline' });
    expect(w.sent[0]).toEqual({ type: 'init', native: false, origin: 'http://localhost' });
  });
});

/** A sleep that lets the 1 s between requests to a host pass at once and never ends the 20 s limit. */
const instantSpacing = (ms: number): Promise<void> => (ms < 20_000 ? Promise.resolve() : new Promise(() => {}));

async function until(ok: () => boolean): Promise<void> {
  for (let i = 0; i < 100 && !ok(); i++) await new Promise((r) => setTimeout(r, 0));
  expect(ok()).toBe(true);
}
