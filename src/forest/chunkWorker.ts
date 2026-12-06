/**
 * Worker for forestView.ts: loads a tree chunk, reads it and prepares its trees (chunkPrep.ts), off the main thread,
 * and transfers them back. Requests carry an id: { id, ok: true, data } or { id, ok: false, reason }.
 */
import { fetchTreeChunk } from '../data/load';
import { prepareTrees, transferablesOf, type PrepRequest } from './chunkPrep';

export interface ChunkJob { id: number; key: string; base: string; req: PrepRequest }

const scope = self as unknown as { onmessage: ((e: MessageEvent<ChunkJob>) => void) | null; postMessage(m: unknown, t?: Transferable[]): void };

scope.onmessage = (e) => {
  const { id, key, base, req } = e.data;
  fetchTreeChunk(key, base).then(
    (chunk) => {
      const data = prepareTrees(chunk, req);
      scope.postMessage({ id, ok: true, data }, transferablesOf(data));
    },
    (err: unknown) => scope.postMessage({ id, ok: false, reason: err instanceof Error ? err.message : String(err) }),
  );
};
