/**
 * The building worker: decodes a fetched building chunk and packs it for drawing (chunkGeometry.ts), off the page's
 * thread, so a town coming into range does not stall a frame. Answers each request with its id.
 */
import { parseBuildingChunk } from '../data/load';
import { packBuildingChunk, packedBuffers, type ChunkPlace, type PackedChunk } from './chunkGeometry';

export interface DecodeRequest { id: number; key: string; place: ChunkPlace; bytes: ArrayBuffer; path: string }
export type DecodeReply = { id: number; packed: PackedChunk } | { id: number; error: string };

interface WorkerScope {
  onmessage: ((e: MessageEvent<DecodeRequest>) => void) | null;
  postMessage(msg: DecodeReply, transfer: Transferable[]): void;
}
const scope = self as unknown as WorkerScope;

scope.onmessage = (e) => {
  const { id, key, place, bytes, path } = e.data;
  try {
    const packed = packBuildingChunk(parseBuildingChunk(key, bytes, path), place);
    scope.postMessage({ id, packed }, packedBuffers(packed));
  } catch (err) {
    scope.postMessage({ id, error: (err as Error).message }, []);
  }
};
