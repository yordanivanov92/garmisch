/**
 * Cost of the live engine's per-frame calls (LiveSampler), on recorded weather and a synthetic wet radar series, also
 * while a refetched radar series and sky are cross-faded in:
 * time per call over 10 000 calls, and allocation over 300 000 calls (steady state, after warm-up), seen as the number
 * of young-generation collections (scavenges) V8 reports to a PerformanceObserver. A difference of heapUsed cannot
 * see allocation: short-lived garbage is collected between the two readings. A control that allocates 2 small
 * objects a call shows what the count looks like when something does allocate.
 *
 *     npx tsx tools/live/bench-engine.ts
 */
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { PerformanceObserver, constants } from 'node:perf_hooks';
import { deflateSync } from 'node:zlib';
import { applyAnswer, emptyLive, parseAnswer, snapshot, type LiveState, type SourceId } from '../../src/live/engine';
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

const accept = async (s: LiveState, id: SourceId, body: unknown, t: number): Promise<LiveState> =>
  applyAnswer(s, await parseAnswer(id, body, t), t);

async function main(): Promise<void> {
  const now = W.recordedMs as number;
  const t0 = now - 12 * 300_000;
  let s = await accept(emptyLive(), 'weather-valley', weather(W.valley), now);
  s = await accept(s, 'weather-summit', weather(W.summit), now);
  s = await accept(s, 'radar', { radar: Array.from({ length: 25 }, (_, k) => ({ timestamp: iso(t0 + k * 300_000), source: `RADARCOMP::RV::${iso(t0 + Math.min(k, 12) * 300_000)}`, precipitation_5: frame(k) })) }, now);
  const snap = snapshot(s, now, { statusEnabled: true, satelliteEnabled: true });
  // a third of the way through the cross-fades after a refetch of the radar and of both stations
  let f = await accept(s, 'radar', { radar: Array.from({ length: 25 }, (_, k) => ({ timestamp: iso(t0 + k * 300_000), source: `RADARCOMP::RV::${iso(t0 + Math.min(k, 12) * 300_000)}`, precipitation_5: frame(k + 1) })) }, now + 30_000);
  f = await accept(f, 'weather-valley', weather(W.valley.slice(1)), now + 30_000);
  f = await accept(f, 'weather-summit', weather(W.summit.slice(1)), now + 30_000);
  const fading = snapshot(f, now + 60_000, { statusEnabled: true, satelliteEnabled: true });
  if (!fading.radarPrevious || fading.skyFading.length === 0) throw new Error('no cross-fade to measure');
  const sampler = createSampler();
  const out = new Float32Array(N);
  const sink = new Float64Array(1);
  const keep: unknown[] = [null];
  // As a renderer calls them: one time per frame (here every 1000 calls), places on a grid. A caller passing a new
  // fractional number to a call V8 does not inline boxes it itself (16 bytes); that is the caller's allocation, not the
  // sampler's, and a time held for the frame is boxed once.
  let frameT = now;
  const tick = (i: number): void => { if (i % 1000 === 0) frameT = now + ((i / 1000) % 600) * 1000; };
  const calls: [string, (i: number) => void][] = [
    ['nothing (baseline)', (i) => { tick(i); sink[0] += i; }],
    ['control: 2 objects a call', (i) => { tick(i); keep[0] = { a: i, b: { c: i } }; }],
    ['precipAt', (i) => { tick(i); sink[0] += sampler.precipAt(snap, (i % 97) * 150 - 7000, (i % 89) * 150 - 6000, frameT).rateMmH; }],
    ['cloudsAt', (i) => { tick(i); sink[0] += sampler.cloudsAt(snap, frameT).driftSummit.x; }],
    ['precipFrame', (i) => { tick(i); sampler.precipFrame(snap, frameT, out); sink[0] += out[i % N]; }],
    ['precipAt, fading', (i) => { tick(i); sink[0] += sampler.precipAt(fading, (i % 97) * 150 - 7000, (i % 89) * 150 - 6000, frameT).rateMmH; }],
    ['cloudsAt, fading', (i) => { tick(i); sink[0] += sampler.cloudsAt(fading, frameT).driftSummit.x; }],
    ['precipFrame, fading', (i) => { tick(i); sampler.precipFrame(fading, frameT, out); sink[0] += out[i % N]; }],
  ];
  let scavenges = 0;
  const obs = new PerformanceObserver((list) => {
    for (const e of list.getEntries()) {
      if ((e as { detail?: { kind?: number } }).detail?.kind === constants.NODE_PERFORMANCE_GC_MINOR) scavenges++;
    }
  });
  obs.observe({ entryTypes: ['gc'] });
  const settle = (): Promise<void> => new Promise((r) => setTimeout(r, 50));
  for (const [name, call] of calls) {
    for (let i = 0; i < 50_000; i++) call(i);                    // warm-up
    const a = performance.now();
    for (let i = 0; i < 10_000; i++) call(i);
    const ms = performance.now() - a;
    const n = 300_000;
    await settle();
    scavenges = 0;
    for (let i = 0; i < n; i++) call(i);
    await settle();
    const seen = scavenges;
    console.log(`${name}: 10 000 calls in ${ms.toFixed(2)} ms (${((ms * 1000) / 10_000).toFixed(2)} µs a call); ${n} calls, ${seen} scavenges`);
  }
  obs.disconnect();
  if (sink[0] === 0.5) console.log(keep);
}

void main();
