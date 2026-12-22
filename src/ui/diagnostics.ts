/**
 * The diagnostics overlay: frame rate over the last second, quality, triangles, draw calls,
 * rendered pixels, the forest's work in the last frame (its update's time, tree draw calls, cards
 * written, bytes sent to the graphics chip), the graphics chip, and whether it has the two extensions the map's speed
 * depends on (WEBGL_multi_draw, KHR_parallel_shader_compile). Reads the app's figures twice a second while shown and
 * in view, and not at all once the map has stopped. While it is shown the map is drawn every
 * frame, so the frame rate is measured honestly; otherwise the map draws only when something
 * changes, and the overlay says which it is.
 */
import type { App } from '../app';

const REFRESH_MS = 500;
const NAMES = { low: 'Low', medium: 'Medium', high: 'High' } as const;
const count = new Intl.NumberFormat('en-GB');

export function createDiagnostics(app: App, shown: boolean): { show(on: boolean): void } {
  const box = document.createElement('div');
  box.id = 'diag';
  box.setAttribute('aria-live', 'off');
  box.innerHTML = `
    <dl>
      <dt>Speed</dt><dd data-k="fps"></dd>
      <dt>Quality</dt><dd data-k="quality"></dd>
      <dt>Triangles</dt><dd data-k="triangles"></dd>
      <dt>Draw calls</dt><dd data-k="calls"></dd>
      <dt>Pixels</dt><dd data-k="pixels"></dd>
      <dt>Forest</dt><dd data-k="forest"></dd>
      <dt>Drawing</dt><dd data-k="loop"></dd>
      <dt>Multi-draw</dt><dd data-k="multiDraw"></dd>
      <dt>Parallel compile</dt><dd data-k="parallelCompile"></dd>
    </dl>
    <p data-k="gpu"></p>`;
  document.body.appendChild(box);
  const field = (k: string) => box.querySelector<HTMLElement>(`[data-k="${k}"]`)!;
  const fields = { fps: field('fps'), quality: field('quality'), triangles: field('triangles'), calls: field('calls'),
    pixels: field('pixels'), forest: field('forest'), gpu: field('gpu'), loop: field('loop'),
    multiDraw: field('multiDraw'), parallelCompile: field('parallelCompile') };

  const refresh = () => {
    const s = app.stats();
    const c = app.canvas;
    fields.fps.textContent = `${s.fps} fps`;
    fields.quality.textContent = NAMES[s.quality];
    fields.triangles.textContent = count.format(s.triangles);
    fields.calls.textContent = count.format(s.calls);
    fields.pixels.textContent = `${count.format(s.pixels)} (${c.width} × ${c.height})`;
    const w = app.forestView.work();
    fields.forest.textContent = `${w.updateMs.toFixed(1)} ms, ${count.format(s.treeCalls)} calls, ${count.format(w.wrote)} cards, ${count.format(Math.round(w.uploaded / 1024))} KB sent`;
    fields.gpu.textContent = s.gpu;
    fields.multiDraw.textContent = s.gpuHas.multiDraw ? 'yes' : 'no';
    fields.parallelCompile.textContent = s.gpuHas.parallelCompile ? 'yes' : 'no';
    fields.loop.textContent = s.loop === 'continuous' ? 'every frame while shown' : 'on change';
  };

  // Refreshed only while shown, in view and with the map running; back in view, refreshed at once.
  let timer = 0;
  let wanted = shown;
  let stopped = false;
  const sync = () => {
    box.hidden = !wanted;
    window.clearInterval(timer);
    timer = 0;
    app.setContinuous(wanted && !stopped && !document.hidden);
    if (!wanted || stopped || document.hidden) return;
    refresh();
    timer = window.setInterval(refresh, REFRESH_MS);
  };
  const show = (on: boolean) => { wanted = on; sync(); };
  document.addEventListener('visibilitychange', sync);
  app.onFailure(() => { stopped = true; sync(); });
  sync();
  return { show };
}
