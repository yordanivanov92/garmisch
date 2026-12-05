/**
 * Bakes the tree impostor atlases: src/forest/trees/assets/impostor-<variant>-a.png and -b.png, one ATLAS_SIDE_PX
 * square of 8 x 8 frames (frames.ts) per variant. Serves tools/models/bake/bake.html through Vite on port 4199 and
 * renders it in the installed Playwright's headless Chromium (software WebGL), which draws each variant's shipped mesh
 * from every frame direction with the app's own surface functions (bakePage.ts).
 *
 *   npm run models:impostors       (after npm run models:trees)
 *
 * Images are RGB PNGs (no alpha, so browsers decode them exactly), texture row 0 first (WebGL order: a frame's -up
 * side at the top of the file, so the files look upside down). a: frame-space normal (hemi-octahedral, two channels)
 * and snow catch; b: coverage and albedo code. Texels a frame does not cover take the values of the covered texels
 * nearest them, frame by frame, so filtering and mip levels never pull in empty texels' values (no dark fringes).
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { chromium } from '@playwright/test';
import { PNG } from 'pngjs';
import { createServer } from 'vite';
import { ATLAS_FRAMES_PER_SIDE, FRAME_COUNT, frameSlot } from '../../src/forest/trees/frames';
import { ATLAS_SIDE_PX, FRAME_PX } from '../../src/forest/trees/textureMemory';
import { TREE_VARIANTS } from '../../src/forest/trees/variants';

const ROOT = join(import.meta.dirname, '../..');
const OUT = join(ROOT, 'src/forest/trees/assets');
const PORT = 4199;

/** Fills uncovered texels of one frame from covered neighbours, ring by ring. */
function dilate(ch: Float32Array[], cov: Float32Array, x0: number, y0: number): void {
  const W = ATLAS_SIDE_PX;
  const F = FRAME_PX;
  let known = new Uint8Array(F * F);
  for (let y = 0; y < F; y++) for (let x = 0; x < F; x++) known[y * F + x] = cov[(y0 + y) * W + x0 + x] > 0 ? 1 : 0;
  if (!known.some((k) => k)) return;
  for (let it = 0; it < 2 * F; it++) {
    const next = known.slice();
    let grew = false;
    for (let y = 0; y < F; y++) {
      for (let x = 0; x < F; x++) {
        if (known[y * F + x]) continue;
        const sums = ch.map(() => 0);
        let n = 0;
        for (let j = -1; j <= 1; j++) {
          for (let i = -1; i <= 1; i++) {
            const xx = x + i;
            const yy = y + j;
            if (xx < 0 || yy < 0 || xx >= F || yy >= F || !known[yy * F + xx]) continue;
            ch.forEach((c, k) => { sums[k] += c[(y0 + yy) * W + x0 + xx]; });
            n++;
          }
        }
        if (n === 0) continue;
        ch.forEach((c, k) => { c[(y0 + y) * W + x0 + x] = sums[k] / n; });
        next[y * F + x] = 1;
        grew = true;
      }
    }
    known = next;
    if (!grew) break;
  }
}

function writeRgb(file: string, channels: (Float32Array | null)[]): number {
  const png = new PNG({ width: ATLAS_SIDE_PX, height: ATLAS_SIDE_PX, colorType: 2 });
  for (let i = 0; i < ATLAS_SIDE_PX * ATLAS_SIDE_PX; i++) {
    for (let k = 0; k < 3; k++) png.data[i * 4 + k] = channels[k] ? Math.round(channels[k]![i]) : 0;
    png.data[i * 4 + 3] = 255;
  }
  const bytes = PNG.sync.write(png, { colorType: 2, deflateLevel: 9 });
  writeFileSync(file, bytes);
  return bytes.length;
}

async function main(): Promise<void> {
  // No HMR and no watching: the PNGs this writes must not reload the bake page mid-run.
  const server = await createServer({
    root: ROOT, logLevel: 'warn',
    server: { port: PORT, strictPort: true, hmr: false, watch: { ignored: ['**/src/forest/trees/assets/**', '**/.cache/**'] } },
  });
  await server.listen();
  const browser = await chromium.launch({ args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist'] });
  try {
    const page = await browser.newPage();
    page.on('console', (m) => { if (m.type() === 'error') console.log('page:', m.text()); });
    page.on('pageerror', (e) => console.log('page error:', e.message));
    await page.goto(`http://localhost:${PORT}/tools/models/bake/bake.html`);
    await page.waitForFunction('window.bakeReady === true', null, { timeout: 120_000 });
    mkdirSync(OUT, { recursive: true });
    const only = process.argv.slice(2);
    for (let v = 0; v < TREE_VARIANTS.length; v++) {
      if (only.length > 0 && !only.includes(TREE_VARIANTS[v].name)) continue;
      const t = Date.now();
      const r = await page.evaluate((i) => (window as unknown as { bakeVariant(i: number): Promise<{ name: string; a: string; b: string }> }).bakeVariant(i), v);
      const a = Buffer.from(r.a, 'base64');
      const b = Buffer.from(r.b, 'base64');
      const W = ATLAS_SIDE_PX;
      const F = FRAME_PX;
      const ch = [0, 1, 2].map(() => new Float32Array(W * W));
      const cov = new Float32Array(W * W);
      const code = new Float32Array(W * W);
      for (let f = 0; f < FRAME_COUNT; f++) {
        const [col, row] = frameSlot(f);
        for (let y = 0; y < F; y++) {
          for (let x = 0; x < F; x++) {
            const s = f * F * F + y * F + x;
            const d = (row * F + y) * W + col * F + x;
            for (let k = 0; k < 3; k++) ch[k][d] = a[s * 4 + k];
            cov[d] = a[s * 4 + 3];
            code[d] = b[s];
          }
        }
      }
      for (let row = 0; row < ATLAS_FRAMES_PER_SIDE; row++) {
        for (let col = 0; col < ATLAS_FRAMES_PER_SIDE; col++) dilate([...ch, code], cov, col * F, row * F);
      }
      const sa = writeRgb(join(OUT, `impostor-${r.name}-a.png`), ch);
      const sb = writeRgb(join(OUT, `impostor-${r.name}-b.png`), [cov, code, null]);
      console.log(`${r.name}: ${((Date.now() - t) / 1000).toFixed(0)} s, ${sa + sb} bytes`);
    }
  } finally {
    await browser.close();
    await server.close();
  }
}

await main();
