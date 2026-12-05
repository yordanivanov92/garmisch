/**
 * The building worker: decodes a fetched building chunk and packs the cell levels asked for (chunkGeometry.ts), off the
 * page's thread, so a town coming into range does not stall a frame. It keeps the raw bytes of the chunks the page
 * says to keep (the page fetches a chunk's bytes once while it stays in the cache, and asks for its levels as they
 * come within reach). Answers each request with its id.
 */
import { parseBuildingChunk } from '../data/load';
import { packBuildingChunk, packedBuffers, type ChunkPlace, type PackedChunk, type PackWant } from './chunkGeometry';

/**
 * bytes: the chunk's raw bytes, or null where the worker keeps them from an earlier request; drop: chunks whose bytes
 * it lets go first.
 */
export interface DecodeRequest {
  id: number; key: string; place: ChunkPlace; bytes: ArrayBuffer | null; path: string; want: PackWant | null; drop: string[];
}
export type DecodeReply = { id: number; packed: PackedChunk } | { id: number; error: string };

/** Answers one request from the raw bytes kept (cache, updated: dropped, and the request's bytes kept). */
export function decode(cache: Map<string, ArrayBuffer>, req: DecodeRequest): PackedChunk {
  for (const k of req.drop) cache.delete(k);
  if (req.bytes) cache.set(req.key, req.bytes);
  const bytes = cache.get(req.key);
  if (!bytes) throw new Error(`${req.path}: not kept`);
  return packBuildingChunk(parseBuildingChunk(req.key, bytes, req.path), req.place, req.want);
}

interface WorkerScope {
  onmessage: ((e: MessageEvent<DecodeRequest>) => void) | null;
  postMessage(msg: DecodeReply, transfer: Transferable[]): void;
}

if (typeof self !== 'undefined' && typeof window === 'undefined') {
  const scope = self as unknown as WorkerScope;
  const cache = new Map<string, ArrayBuffer>();
  scope.onmessage = (e) => {
    const { id } = e.data;
    try {
      const packed = decode(cache, e.data);
      scope.postMessage({ id, packed }, packedBuffers(packed));
    } catch (err) {
      scope.postMessage({ id, error: (err as Error).message }, []);
    }
  };
}
