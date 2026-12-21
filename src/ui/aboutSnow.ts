/**
 * "About the snow" in the settings sheet: what the snow on the map is and is not (snowText.ts ABOUT_SNOW), each measuring
 * station's newest reading beside the model's depth, and what the baked start had to do without. Nothing while the snow is
 * off.
 */
import type { App } from '../app';
import { ABOUT_SNOW, provisionalLine, stationLines } from './snowText';

/** Fills `box`, a <details>, and returns its refresh, for the ages of the readings (called as the sheet opens). */
export function createAboutSnow(app: App, box: HTMLDetailsElement): () => void {
  box.innerHTML = '<summary>About the snow</summary><ul class="snow-claims"></ul><ul class="snow-stations"></ul><p class="snow-provisional"></p>';
  const list = (sel: string, lines: readonly string[]) => box.querySelector(sel)!.replaceChildren(...lines.map((line) => {
    const li = document.createElement('li');
    li.textContent = line;
    return li;
  }));
  list('.snow-claims', ABOUT_SNOW);
  const refresh = () => {
    const v = app.snow.view();
    box.hidden = v === null;
    list('.snow-stations', v ? stationLines(v, Date.now()) : []);
    const provisional = box.querySelector<HTMLElement>('.snow-provisional')!;
    provisional.textContent = provisionalLine(v) ?? '';
    provisional.hidden = provisional.textContent === '';
  };
  app.snow.onChange(refresh);
  refresh();
  return refresh;
}
