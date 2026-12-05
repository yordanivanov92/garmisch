/**
 * The snow worker: a thin shell around SnowService, so the engine never runs on the page. It builds the one Http (on the
 * phone its native route is the page's relay, src/net/nativeRelay.ts; in a browser it is fetch, with opendata.dwd.de,
 * which sends no CORS headers, reached through the dev server's /dwd proxy), the store (IndexedDB when live, memory
 * when only the baked state is shown) and the service, and forwards messages (protocol.ts).
 */
import type { SnowStartMeta } from '../data/load';
import { createHttp, type Http } from '../net/http';
import { relayNativeFromWorker } from '../net/nativeRelay';
import { unpackSnowGrid } from './grid';
import type { FromWorker, ToWorker } from './protocol';
import { SnowService } from './service';
import { idbStore, memoryStore } from './store';

/** The worker's side of its port (typed here: the project's TypeScript library is the page's, not the worker's). */
const scope = self as unknown as {
  postMessage(msg: FromWorker, transfer: Transferable[]): void;
  onmessage: ((e: MessageEvent) => void) | null;
};
const handlers: ((data: unknown) => void)[] = [];
scope.onmessage = (e) => { for (const h of handlers) h(e.data); };
const post = (msg: FromWorker, transfer: Transferable[] = []): void => scope.postMessage(msg, transfer);

let service: SnowService | null = null;
let started: Promise<void> = new Promise(() => {});

/** In a browser: DWD's files through the same-origin /dwd proxy (dev server, test routes); other hosts as they are. */
function viaDwdProxy(http: Http): Http {
  return {
    get: (url, as) => {
      const u = new URL(url);
      return http.get(u.hostname === 'opendata.dwd.de' ? new URL(`/dwd${u.pathname}${u.search}`, location.origin).href : url, as);
    },
  };
}

function init(msg: { mode: 'baked' | 'live'; base: string; grid: Uint8Array; meta: SnowStartMeta; native: boolean }): void {
  const native = msg.native ? relayNativeFromWorker((call) => post(call), (h) => handlers.push(h)) : null;
  const http = createHttp({
    fetch: (input, init) => fetch(input, init), native, nativeHosts: 'all', now: () => Date.now(),
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  });
  service = new SnowService({
    http: native ? http : viaDwdProxy(http),
    store: msg.mode === 'live' ? idbStore() : memoryStore(),
    now: () => Date.now(),
    base: msg.base,
    get: (path) => fetch(path),
    grid: unpackSnowGrid(msg.grid), meta: msg.meta,
    post,
  });
  started = service.start();
  started.catch((e: unknown) => post({ type: 'failed', reason: (e as Error)?.message || String(e) }));
}

handlers.push((data) => {
  const msg = data as ToWorker;
  switch (msg.type) {
    case 'init':
      try {
        init(msg);
      } catch (e) {
        post({ type: 'failed', reason: (e as Error)?.message || String(e) });
      }
      break;
    case 'refresh':
      started.then(() => service!.refresh().catch((e: unknown) => console.error('snow: a round failed', e)), () => {});
      break;
    case 'depth':
      started.then(() => post({ type: 'depth', id: msg.id, depth: service!.depthAt(msg.x, msg.z) }),
        () => post({ type: 'depth', id: msg.id, depth: null }));
      break;
    default:
      break; // nativeReply: the relay's own handler takes it
  }
});
