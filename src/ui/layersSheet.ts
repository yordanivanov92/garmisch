/**
 * The layers sheet: a switch for each live layer with one line of what it is (liveText.ts layerNote), and the way to the
 * live panel. A switch works at once (the settings' listeners: main.ts) and is remembered (layerSettings.ts).
 */
import type { LayerSettings } from './layerSettings';
import { LAYER_KEYS, layerNote } from './liveText';
import { createSheet, type Sheet } from './sheet';

/** "Clouds: reconstructed …" as the switch's name and, under it, its line; read as the one sentence it is. */
function noteHtml(note: string): string {
  const cut = note.indexOf(': ');
  return `<span class="layer-name">${note.slice(0, cut)}<span class="unseen">: </span></span><span class="layer-note">${note.slice(cut + 2)}</span>`;
}

export function createLayersSheet(settings: LayerSettings, opts: { openPanel: () => void }): Sheet {
  const sheet = createSheet({ id: 'layers', title: 'Layers', back: 'open-layers', body: `
    <div class="group layer-list">
      ${LAYER_KEYS.map((k) => `<label class="row" for="layer-${k}">
        <span class="layer-text">${noteHtml(layerNote(k))}</span>
        <span class="switch"><input id="layer-${k}" type="checkbox" role="switch"><span class="track" aria-hidden="true"></span></span>
      </label>`).join('')}
    </div>
    <div class="group"><button id="open-live-panel" class="wide-button" type="button">How old is the live data?</button></div>` });
  const inputs = new Map(LAYER_KEYS.map((k) => [k, sheet.el.querySelector<HTMLInputElement>(`#layer-${k}`)!]));
  const show = () => {
    const s = settings.get();
    for (const [k, input] of inputs) input.checked = s[k];
    // the car parks are read only with the lift status: their switch waits for it, and says so
    const cars = inputs.get('carParks')!;
    cars.disabled = !s.status;
    if (!s.status) cars.checked = false;
    const row = cars.closest('.row')!;
    row.classList.toggle('waits', !s.status);
    row.querySelector('.layer-text')!.innerHTML = noteHtml(layerNote('carParks', s.status));
  };
  for (const [k, input] of inputs) input.addEventListener('change', () => settings.set(k, input.checked));
  settings.onChange(show);
  show();
  sheet.el.querySelector('#open-live-panel')!.addEventListener('click', opts.openPanel);
  return sheet;
}
