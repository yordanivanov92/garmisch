/**
 * Cost of the live engine's per-frame calls (LiveSampler), on recorded weather and a synthetic wet radar series:
 * time per call over 10 000 calls, and heap growth per call over a long run (steady state, after warm-up).
 *
 *     node --expose-gc --import tsx tools/live/bench-engine.ts
 */
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { deflateSync } from 'node:zlib';
import { accept, emptyLive, snapshot } from '../../src/live/engine';
import { createSampler } from '../../src/live/sampler';
import { RADAR_BOX } from '../../src/live/radar';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '../..');
const W = JSON.parse(readFileSync(join(ROOT, 'tests/fixtures/live/weather-20261205T0140.json'), 'utf8'));
const N = RADAR_BOX.rows * RADAR_BOX.cols;
const iso = (ms: number): string => new Date(ms).toISOString().replace('.000Z', '+00:00');
const weather = (rows: { timestamp: string }[]): unknown => ({
  weather: rows.map((r) => ({ ...r, source_id: Date.parse(r.timestamp) < W.observedUntilMs ? 1 : 2 })),
  sources: [{ id: 1, observation_type: 'historical' }, { id: 2, observation_type: 'forecast' }],
});
function frame(k: number): string {
  const b = new Uint8Array(N * 2);
  const v = new DataView(b.buffer);
  for (let r = 0; r < RADAR_BOX.rows; r++) {
    for (let c = 0; c < RADAR_BOX.cols; c++) {
      v.setUint16(2 * (r * RADAR_BOX.cols + c), Math.round(300 * Math.exp(-((c - 5 - k) ** 2 + (r - 20) ** 2) / 18)), true);
    }
  }
  return deflateSync(b).toString('base64');
}

async function main(): Promise<void> {
  const now = W.recordedMs as number;
  const t0 = now - 12 * 300_000;
  let s = await accept(emptyLive(), 'weather-valley', weather(W.valley), now);
  s = await accept(s, 'weather-summit', weather(W.summit), now);
  s = await accept(s, 'radar', { radar: Array.from({ length: 25 }, (_, k) => ({ timestamp: iso(t0 + k * 300_000), source: `RADARCOMP::RV::${iso(t0 + Math.min(k, 12) * 300_000)}`, precipitation_5: frame(k) })) }, now);
  const snap = snapshot(s, now);
  const sampler = createSampler();
  const out = new Float32Array(N);
  const sink = new Float64Array(1);
  const calls: [string, (i: number) => void][] = [
    ['nothing (baseline)', (i) => { sink[0] += i; }],
    ['precipAt', (i) => { sink[0] += sampler.precipAt(snap, (i % 97) * 150 - 7000, (i % 89) * 150 - 6000, now + (i % 600) * 1000).rateMmH; }],
    ['cloudsAt', (i) => { sink[0] += sampler.cloudsAt(snap, now + (i % 600) * 1000).driftSummit.x; }],
    ['precipFrame', (i) => { sampler.precipFrame(snap, now + (i % 600) * 1000, out); sink[0] += out[i % N]; }],
  ];
  const gc = (globalThis as { gc?: () => void }).gc;
  for (const [name, call] of calls) {
    for (let i = 0; i < 50_000; i++) call(i);                    // warm-up
    const a = performance.now();
    for (let i = 0; i < 10_000; i++) call(i);
    const ms = performance.now() - a;
    let perCall = NaN;
    if (gc) {
      const n = name === 'precipFrame' ? 200_000 : 2_000_000;
      gc();
      const h0 = process.memoryUsage().heapUsed;
      for (let i = 0; i < n; i++) call(i);
      perCall = (process.memoryUsage().heapUsed - h0) / n;
    }
    console.log(`${name}: 10 000 calls in ${ms.toFixed(2)} ms (${((ms * 1000) / 10_000).toFixed(2)} µs a call), heap growth ${perCall.toFixed(3)} bytes a call`);
  }
  if (!gc) console.log('(run with node --expose-gc for the heap figures)');
}

void main();
