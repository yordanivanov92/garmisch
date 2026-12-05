/**
 * The messages between the snow worker (worker.ts) and its client on the page (client.ts), in one place for both.
 *
 * Frames come as a set: one `frame` message per frame (its buffer transferred, never copied), then `frames`, which
 * closes the set and carries the view that goes with it. The client shows a set only once it is closed, and keeps the
 * one before until then. The native relay's two messages (src/net/nativeRelay.ts) travel on the same port.
 */
import type { SnowStartMeta } from '../data/load';
import type { NativeCall, NativeReply } from '../net/nativeRelay';
import type { SnowFrame } from './frames';
import type { SnowDepth, SnowView } from './service';

/** What the snow service posts. */
export type ServiceMessage =
  | { type: 'view'; view: SnowView }
  | { type: 'frame'; set: number; frame: SnowFrame }
  | { type: 'frames'; set: number; view: SnowView };

/** Worker to page. */
export type FromWorker =
  | ServiceMessage
  | { type: 'depth'; id: number; depth: SnowDepth | null }
  /** The worker could not start (a broken baked state): the client turns the snow off. */
  | { type: 'failed'; reason: string }
  | NativeCall;

/** Page to worker. */
export type ToWorker =
  | {
    type: 'init'; mode: 'baked' | 'live';
    /** The map's data directory as an absolute URL (the worker's own URL is not the page's). */
    base: string;
    /** The packed snow grid (inflated) and the baked start's description, as the page loaded them. */
    grid: Uint8Array; meta: SnowStartMeta;
    /** Whether the page answers nativeCall (the phone); otherwise the worker uses fetch. */
    native: boolean;
  }
  | { type: 'refresh' }
  | { type: 'depth'; id: number; x: number; z: number }
  | NativeReply;
