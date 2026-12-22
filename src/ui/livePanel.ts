/**
 * The live chip (in #hud-chips: nothing while every part shown is fresh, else the first notice) and the live panel it
 * opens: each part shown with its age, the notices, the resort's items that match nothing on the map, and the credits of
 * what is shown. Both follow the live client's ticks; the page is written only when a text changes.
 */
import type { App } from '../app';
import type { LayerSettings } from './layerSettings';
import { liveChip, noteText, panelCredits, panelLines, panelNotices, unmatchedLines, type LiveNow } from './liveText';
import { createSheet, type Sheet } from './sheet';

export function createLivePanel(app: App, settings: LayerSettings, opts: { open: () => void }): Sheet {
  // the last of the row's chips (the time, the snow, the live data: in the order main.ts makes them)
  const chip = document.createElement('button');
  chip.id = 'live-chip';
  chip.className = 'hud-chip';
  chip.type = 'button';
  chip.hidden = true;
  chip.setAttribute('aria-haspopup', 'dialog');
  chip.innerHTML = '<span><span></span></span>';
  const chipText = chip.querySelector('span span')!;
  document.getElementById('hud-chips')!.append(chip);
  chip.addEventListener('click', opts.open);

  const panel = createSheet({ id: 'live-panel', title: 'Live data', back: 'open-layers', onOpen: () => { shown = ''; write(); }, body: `
    <ul id="live-notices" class="live-notices"></ul>
    <div class="group" id="live-parts-group"><h3 class="group-title">What is shown, and how old it is</h3><ul id="live-parts" class="live-parts"></ul></div>
    <p id="live-none" class="live-none"></p>
    <div class="group" id="live-unmatched-group">
      <h3 class="group-title">On the resort's page, but not found on this map</h3>
      <ul id="live-unmatched" class="live-unmatched"></ul>
    </div>
    <div class="group attribution" id="live-credits-group"><h3 class="group-title">Sources</h3><div id="live-credits"></div></div>` });
  const $ = (id: string) => panel.el.querySelector<HTMLElement>(`#${id}`)!;
  const fill = (id: string, items: HTMLElement[]) => {
    $(id).replaceChildren(...items);
    const group = document.getElementById(`${id}-group`);
    if (group) group.hidden = items.length === 0;
    else $(id).hidden = items.length === 0;
  };
  const el = (tag: string, text: string, cls = '') => {
    const e = document.createElement(tag);
    e.textContent = text;
    if (cls) e.className = cls;
    return e;
  };

  const now = (): LiveNow => ({ snap: app.live.snapshot(), note: app.precipNote(), failed: app.live.failed?.() ?? false });

  /** What the panel was last written from: written again only when it would read differently. */
  let shown = '';
  const write = () => {
    const live = now(), snap = live.snap, s = settings.get();
    const parts = snap ? panelLines(snap, s) : [];
    const t = { parts, notices: panelNotices(live, s),
      unmatched: s.status ? unmatchedLines(app.live.matches().unmatched) : [], credits: panelCredits(snap, s), any: snap !== null, failed: live.failed };
    const key = JSON.stringify(t);
    if (key === shown) return;
    shown = key;
    fill('live-notices', t.notices.map((n) => el('li', n)));
    fill('live-parts', parts.map((p) => el('li', p.text, p.tone)));
    const none = t.failed && t.notices.length > 0 ? 'It could not be started. Open the app again to try once more.' : !t.any && !t.failed ? 'No live data yet.' : parts.length === 0 ? 'Every layer with live data is switched off.' : '';
    $('live-none').textContent = none;
    $('live-none').hidden = none === '';
    fill('live-unmatched', t.unmatched.map((u) => {
      const li = document.createElement('li');
      li.append(el('span', u.name, 'item-name'), el('span', `${u.where} · ${u.state}`, 'item-state'));
      return li;
    }));
    fill('live-credits', t.credits.map((c) => el('p', c)));
  };
  const update = () => {
    const live = now(), text = liveChip(live, settings.get());
    // (the open time bar says that itself: live.css)
    chip.classList.toggle('for-time', text !== null && text === noteText(live));
    if (text !== null && chipText.textContent !== text) {
      chipText.textContent = text;
      app.requestFrame(); // the labels keep clear of the chip: placed again with a frame
    }
    if (chip.hidden !== (text === null)) {
      chip.hidden = text === null;
      app.requestFrame();
    }
    if (panel.isOpen()) write();
  };
  app.live.onTick(update);
  settings.onChange(update);
  update();
  return panel;
}
