/**
 * Times the snow model over the recorded season on a synthetic 512 × 640 grid (the real map's size), one core.
 * Run: npx tsx tools/snow/bench.ts [observed] — to the end of the fixture forcing, or with `observed` to its last
 * observed hour. Prints each of three runs, the best, and cell-hours per second. The machine's load affects the result.
 */
import { readFileSync } from 'node:fs';
import { SECTORS, type SnowGrid } from '../../src/snow/grid';
import { advance, newState } from '../../src/snow/model';
import { buildForcing, trimRows } from '../../src/snow/weather';

const HOUR = 3_600_000;
const W = 512;
const H = 640;
const RUNS = 3;

/** Heights 700–2900 m with ridges (flat to steep), forest below 1700 m, a piste every 40 columns, snowmaking below 2000 m. */
function syntheticGrid(): SnowGrid {
  const n = W * H;
  const f = () => new Float32Array(n);
  const g: SnowGrid = { w: W, h: H, cell: 40, originE: 0, originN: 0, elev: f(), nx: f(), ny: f(), nz: f(), slope: f(),
    forest: f(), piste: f(), snowmaking: f(), skyView: f(), horizon: new Float32Array(n * SECTORS) };
  for (let r = 0; r < H; r++) {
    for (let c = 0; c < W; c++) {
      const i = r * W + c;
      const x = c * 40;
      const z = r * 40;
      g.elev[i] = 700 + 1100 * (1 - Math.cos((Math.PI * r) / H)) + 300 * Math.sin(x / 900) * Math.cos(z / 1300);
      const gx = (300 / 900) * Math.cos(x / 900) * Math.cos(z / 1300);
      const gz = ((1100 * Math.PI) / (H * 40)) * Math.sin((Math.PI * r) / H) - (300 / 1300) * Math.sin(x / 900) * Math.sin(z / 1300);
      const len = Math.hypot(gx, 1, gz);
      g.nx[i] = -gx / len;
      g.ny[i] = 1 / len;
      g.nz[i] = -gz / len;
      g.slope[i] = Math.acos(1 / len);
      g.forest[i] = g.elev[i] < 1700 ? Math.max(0, 0.5 + 0.5 * Math.sin(x / 300 + z / 500)) : 0;
      const onPiste = c % 40 < 3;
      g.piste[i] = onPiste ? 1 : 0;
      g.snowmaking[i] = onPiste && g.elev[i] < 2000 ? 1 : 0;
      let sum = 0;
      for (let k = 0; k < SECTORS; k++) {
        const hz = ((10 + 10 * Math.sin(k + x / 700 + z / 900)) * Math.PI) / 180;
        g.horizon[i * SECTORS + k] = hz;
        sum += Math.cos(hz) ** 2;
      }
      g.skyView[i] = sum / SECTORS;
    }
  }
  return g;
}

function station(dwd: string): { until: number; rows: ReturnType<typeof trimRows> } {
  const file = JSON.parse(readFileSync(new URL(`../../tests/fixtures/snow/weather-${dwd}.json`, import.meta.url), 'utf8'));
  return { until: Date.parse(file.firstForecastAt), rows: trimRows({ weather: file.rows }) };
}

const g = syntheticGrid();
const valley = station('01550');
const summit = station('05792');
const forcing = buildForcing(valley.rows, summit.rows, new Date(Math.min(valley.until, summit.until)));
const until = process.argv[2] === 'observed' ? forcing.observedUntil : forcing.t0 + forcing.n * HOUR;
const cells = W * H;
const times: number[] = [];
let hours = 0;
for (let run = 1; run <= RUNS; run++) {
  const s = newState(g, forcing.t0);
  const t0 = performance.now();
  hours = advance(g, forcing, s, until).hours;
  const seconds = (performance.now() - t0) / 1000;
  times.push(seconds);
  let snowy = 0;
  for (let i = 0; i < cells; i++) if (s.swe[i] > 0) snowy++;
  const share = ((100 * snowy) / cells).toFixed(0);
  console.log(`run ${run}: ${seconds.toFixed(2)} s for ${hours} h × ${cells} cells; snow on ${share} % of cells`);
}
const best = Math.min(...times);
console.log(`best of ${RUNS}: ${best.toFixed(2)} s, ${((hours * cells) / best / 1e6).toFixed(1)} M cell-hours/s`);
