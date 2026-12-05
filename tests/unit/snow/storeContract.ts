/**
 * What every SnowStore must do, as checks that need no test framework: the unit tests run them against memoryStore, the
 * browser suite (Task 5) against idbStore. `make` returns an empty store; its failNextWrite() makes the next write fail
 * half-way (for idbStore the browser suite can make an IndexedDB request throw inside the write's transaction).
 */
import type { Saved, SavedParts, SavedSnapshot } from '../../../src/snow/persist';
import type { SnowStore } from '../../../src/snow/store';
import type { BrightSkyRow } from '../../../src/snow/weather';

export type TestStore = SnowStore & { failNextWrite(): void };
export interface StoreCheck { name: string; run(): Promise<void> }

const HOUR = 3_600_000;
const T0 = Date.UTC(2026, 11, 5, 0);
const GRID = { w: 512, h: 640, fingerprint: '0123456789abcdef' };

/** Bytes of a few hundred kB, different for each tag. */
function bytes(tag: number, n = 300_000): Uint8Array {
  const out = new Uint8Array(n);
  for (let i = 0; i < n; i++) out[i] = (i * 31 + tag * 7) & 255;
  return out;
}
const snap = (k: number): SavedSnapshot => ({ at: T0 + k * HOUR, id: `${T0 + k * HOUR}-${k}`, bytes: bytes(100 + k) });
function saved(current: Uint8Array, keep: SavedSnapshot[], fresh: SavedSnapshot[]): Saved {
  return { version: 2, grid: GRID, current, keep: keep.map(({ at, id }) => ({ at, id })), newSnapshots: fresh };
}

function check(ok: boolean, what: string): void {
  if (!ok) throw new Error(`store contract: ${what}`);
}
function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (!(a instanceof Uint8Array) || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}
/** That `parts` hold `current` and exactly `snapshots`, in that order. */
function expectParts(parts: SavedParts | undefined, current: Uint8Array, snapshots: SavedSnapshot[], when: string): void {
  check(parts !== undefined, `${when}: no state`);
  const p = parts!;
  check(p.version === 2 && JSON.stringify(p.grid) === JSON.stringify(GRID), `${when}: version or grid differ`);
  check(sameBytes(p.current, current), `${when}: current part differs`);
  check(p.snapshots.length === snapshots.length, `${when}: ${p.snapshots.length} snapshots, expected ${snapshots.length}`);
  snapshots.forEach((s, k) => {
    const got = p.snapshots[k];
    check(got.at === s.at && got.id === s.id && sameBytes(got.bytes, s.bytes), `${when}: snapshot ${k} differs`);
  });
}
async function rejects(p: Promise<unknown>, what: string): Promise<void> {
  let failed = false;
  try {
    await p;
  } catch {
    failed = true;
  }
  check(failed, `${what} did not fail`);
}

function row(k: number, temperature: number): BrightSkyRow {
  return { timestamp: new Date(T0 + k * HOUR).toISOString(), temperature, dew_point: -3, relative_humidity: 80,
    precipitation: 0.2, cloud_cover: 100, solar: null, sunshine: 0, wind_speed: 4 };
}

export function storeContract(make: () => TestStore | Promise<TestStore>): StoreCheck[] {
  return [
    {
      name: 'a torn write is not visible',
      async run() {
        const store = await make();
        const [s1, s2, s3] = [snap(1), snap(2), snap(3)];
        const a = bytes(1);
        await store.writeState(saved(a, [s1, s2], [s1, s2]));
        expectParts((await store.readState())?.parts, a, [s1, s2], 'after the first write');
        // the next write fails half-way: nothing of it shows, the previous state is whole
        store.failNextWrite();
        await rejects(store.writeState(saved(bytes(2), [s2, s3], [s3])), 'the failing write');
        expectParts((await store.readState())?.parts, a, [s1, s2], 'after the failed write');
        // the engine then saves every snapshot of its keep: that write goes through
        const c = bytes(3);
        await store.writeState(saved(c, [s2, s3], [s2, s3]));
        expectParts((await store.readState())?.parts, c, [s2, s3], 'after the repeated write');
      },
    },
    {
      name: 'writeState deletes snapshots that left keep',
      async run() {
        const store = await make();
        const [s1, s2, s3] = [snap(1), snap(2), snap(3)];
        await store.writeState(saved(bytes(1), [s1, s2], [s1, s2]));
        const b = bytes(2);
        await store.writeState(saved(b, [s2, s3], [s3]));
        expectParts((await store.readState())?.parts, b, [s2, s3], 'after the second write');
        // s1 is gone from the store: a state that keeps it again without its bytes is refused
        await rejects(store.writeState(saved(bytes(3), [s1, s2, s3], [])), 'a write keeping a deleted snapshot');
        expectParts((await store.readState())?.parts, b, [s2, s3], 'after the refused write');
      },
    },
    {
      name: 'a write that keeps a snapshot the store does not hold is refused whole',
      async run() {
        const store = await make();
        const [s1, s2] = [snap(1), snap(2)];
        // a first write whose snapshot bytes were never handed over
        await rejects(store.writeState(saved(bytes(1), [s1, s2], [s2])), 'a write with a missing snapshot');
        check((await store.readState()) === null, 'the refused first write left a state');
        await store.writeState(saved(bytes(2), [s1], [s1]));
        await rejects(store.writeState(saved(bytes(3), [s1, s2], [])), 'a write with a missing snapshot');
        expectParts((await store.readState())?.parts, bytes(2), [s1], 'after the refused write');
      },
    },
    {
      name: 'stored bytes are copies; rows round-trip with their forecast hour and outlive clearState',
      async run() {
        const store = await make();
        check((await store.readState()) === null && (await store.readRows()) === null, 'a new store is not empty');
        const s1 = snap(1);
        const a = bytes(1);
        const big = new Uint8Array(a.length + 16);
        big.set(a, 8);
        const view = big.subarray(8, 8 + a.length);
        await store.writeState(saved(view, [s1], [{ ...s1, bytes: s1.bytes.slice() }]));
        view.fill(0);
        const parts = (await store.readState())?.parts;
        expectParts(parts, a, [s1], 'after changing the written bytes');
        parts!.current.fill(0);
        expectParts((await store.readState())?.parts, a, [s1], 'after changing the read bytes');
        // each station's rows keep their own first forecast hour (null: no forecast stored)
        const makeRows = () => ({ valley: { rows: [row(0, -1), row(1, -2)], firstForecastAt: T0 + HOUR },
          summit: { rows: [row(0, -9)], firstForecastAt: null } });
        const rows = makeRows();
        await store.writeRows(rows);
        rows.valley.rows[0].temperature = 99;
        rows.valley.firstForecastAt = 0;
        const back = await store.readRows();
        check(JSON.stringify(back) === JSON.stringify(makeRows()), 'rows or their first forecast hours differ');
        await store.clearState();
        check((await store.readState()) === null, 'clearState left a state');
        check(JSON.stringify(await store.readRows()) === JSON.stringify(back), 'clearState removed the rows');
        // a cleared store holds no snapshot either
        await rejects(store.writeState(saved(bytes(2), [s1], [])), 'a write keeping a cleared snapshot');
      },
    },
  ];
}
