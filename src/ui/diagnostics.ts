/**
 * The diagnostics overlay: frame rate over the last second, quality, triangles, draw calls,
 * rendered pixels and the graphics chip. Reads the app's figures twice a second while shown.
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
    </dl>
    <p data-k="gpu"></p>`;
  document.body.appendChild(box);
  const field = (k: string) => box.querySelector<HTMLElement>(`[data-k="${k}"]`)!;
  const fields = { fps: field('fps'), quality: field('quality'), triangles: field('triangles'), calls: field('calls'),
    pixels: field('pixels'), gpu: field('gpu') };

  const refresh = () => {
    const s = app.stats();
    const c = app.canvas;
    fields.fps.textContent = `${s.fps} fps`;
    fields.quality.textContent = NAMES[s.quality];
    fields.triangles.textContent = count.format(s.triangles);
    fields.calls.textContent = count.format(s.calls);
    fields.pixels.textContent = `${count.format(s.pixels)} (${c.width} × ${c.height})`;
    fields.gpu.textContent = s.gpu;
  };

  let timer = 0;
  const show = (on: boolean) => {
    box.hidden = !on;
    window.clearInterval(timer);
    if (!on) return;
    refresh();
    timer = window.setInterval(refresh, REFRESH_MS);
  };
  show(shown);
  return { show };
}
