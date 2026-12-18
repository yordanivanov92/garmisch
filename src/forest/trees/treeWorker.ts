/**
 * Worker for treeAssets.ts: loads and prepares the tree data (treeAssetData.ts) off the main thread and transfers it
 * back. One request per worker: { ok: true, data } or { ok: false, asset, reason }.
 */
import { loadTreeAssetData, transferables, TreeAssetError, type TreeAssetRequest } from './treeAssetData';

const scope = self as unknown as { onmessage: ((e: MessageEvent<TreeAssetRequest>) => void) | null; postMessage(m: unknown, t?: Transferable[]): void };

scope.onmessage = (e) => {
  loadTreeAssetData(e.data).then(
    (data) => scope.postMessage({ ok: true, data }, transferables(data)),
    (err: unknown) => scope.postMessage({
      ok: false,
      asset: err instanceof TreeAssetError ? err.asset : 'tree assets',
      reason: err instanceof TreeAssetError ? err.reason : err instanceof Error ? err.message : String(err),
    }),
  );
};
