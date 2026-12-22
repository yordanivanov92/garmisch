/**
 * The settings sheet: quality, labels, diagnostics, attribution. Also the map's local time: Europe/Berlin, whatever zone
 * the phone is set to (the time shown is set in the time bar, ui/timeBar.ts).
 */

import type { App } from '../app';
import { loadAttribution } from '../data/load';
import type { Quality } from '../quality';
import { createAboutSnow } from './aboutSnow';
import { creditLines } from './attribution';
import { CLOSE_ICON } from './icons';
import type { LayerSettings } from './layerSettings';

const ZONE = 'Europe/Berlin';
const MINUTES_PER_DAY = 1440;

const berlinParts = new Intl.DateTimeFormat('en-GB', {
  timeZone: ZONE, year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric', hourCycle: 'h23',
});

/** Calendar date and time of an instant on the clocks in Berlin. */
function inBerlin(d: Date): { y: number; mo: number; day: number; h: number; mi: number } {
  const p: Record<string, number> = {};
  for (const part of berlinParts.formatToParts(d)) if (part.type !== 'literal') p[part.type] = Number(part.value);
  return { y: p.year, mo: p.month, day: p.day, h: p.hour, mi: p.minute };
}

/** Minutes since midnight on the clocks in Berlin at an instant, 0-1439. */
export function berlinMinutes(d: Date): number {
  const b = inBerlin(d);
  return b.h * 60 + b.mi;
}

/** Berlin's offset from UTC at an instant, in minutes. */
function berlinOffset(d: Date): number {
  const b = inBerlin(d);
  const asUtc = Date.UTC(b.y, b.mo - 1, b.day, b.h, b.mi);
  return Math.round((asUtc - Math.floor(d.getTime() / 60_000) * 60_000) / 60_000);
}

/** The instant at which the clocks in Berlin show the given minutes of the day, on the Berlin date of day. */
export function berlinTimeAt(minutes: number, day: Date): Date {
  const b = inBerlin(day);
  const wall = Date.UTC(b.y, b.mo - 1, b.day, 0, minutes);
  // Guess with the offset at the wall time read as UTC, then correct with the offset at the guess.
  let t = wall - berlinOffset(new Date(wall)) * 60_000;
  t = wall - berlinOffset(new Date(t)) * 60_000;
  return new Date(t);
}

/** Minutes of the day as HH:MM. */
export function formatMinutes(minutes: number): string {
  const m = ((Math.round(minutes) % MINUTES_PER_DAY) + MINUTES_PER_DAY) % MINUTES_PER_DAY;
  return `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;
}

const QUALITY_KEY = 'garmisch.quality';
const LABELS_KEY = 'garmisch.labels';

/** Whether the name labels are shown, as last chosen ('on' / 'off'; on until chosen). */
export function storedLabels(): boolean {
  try {
    return localStorage.getItem(LABELS_KEY) !== 'off';
  } catch {
    return true;
  }
}
const LEVELS: { q: Quality; label: string }[] = [
  { q: 'low', label: 'Low' },
  { q: 'medium', label: 'Medium' },
  { q: 'high', label: 'High' },
];
/**
 * Credits: the software, then the map data's lines (attribution.json, or the built-in ones), the tree models' and the
 * weather credit in #attribution.
 */
const CREDITS = `
  <h3 class="group-title">Credits</h3>
  <p>Software: three.js (MIT licence, © three.js authors) and Capacitor (MIT licence, © Drifty Co.).
    Licence texts: LICENSES.txt in the app.</p>
  <div id="attribution"></div>`;

const toggle = (id: string, label: string) => `
  <label class="row" for="${id}">
    <span>${label}</span>
    <span class="switch"><input id="${id}" type="checkbox" role="switch"><span class="track" aria-hidden="true"></span></span>
  </label>`;

/**
 * Builds the settings sheet. diag: whether diagnostics start shown; onDiag is told when they are switched.
 */
export function createSettings(app: App, opts: { diag: boolean; onDiag: (on: boolean) => void; layers: LayerSettings }):
  { open(): void; openAboutSnow(): void; close(): void; isOpen(): boolean } {
  const scrim = document.createElement('div');
  scrim.id = 'settings-scrim';
  scrim.className = 'scrim';
  const sheet = document.createElement('section');
  sheet.id = 'settings';
  sheet.className = 'sheet';
  sheet.setAttribute('role', 'dialog');
  sheet.setAttribute('aria-modal', 'true');
  sheet.setAttribute('aria-labelledby', 'settings-title');
  sheet.inert = true;
  sheet.innerHTML = `
    <header class="sheet-head">
      <h2 id="settings-title">Settings</h2>
      <button id="close-settings" class="icon-button" type="button" aria-label="Close">${CLOSE_ICON}</button>
    </header>
    <div class="group">
      <h3 class="group-title" id="quality-title">Quality</h3>
      <div class="segmented" role="group" aria-labelledby="quality-title">
        ${LEVELS.map((l) => `<button id="q-${l.q}" type="button" aria-pressed="false"><span>${l.label}</span></button>`).join('')}
      </div>
    </div>
    <div class="group">
      ${toggle('labels-toggle', 'Labels')}
      ${toggle('animate-toggle', 'Keep animating')}
      ${toggle('diag-toggle', 'Diagnostics')}
    </div>
    <details id="about-snow" class="group"></details>
    <div class="attribution credits">${CREDITS}</div>`;
  document.body.append(scrim, sheet);

  const $ = <T extends HTMLElement>(sel: string) => sheet.querySelector<T>(sel)!;
  const diag = $<HTMLInputElement>('#diag-toggle');
  const labels = $<HTMLInputElement>('#labels-toggle');

  // Quality.
  const showQuality = () => {
    for (const l of LEVELS) $(`#q-${l.q}`).setAttribute('aria-pressed', String(l.q === app.quality));
  };
  for (const l of LEVELS) {
    $(`#q-${l.q}`).addEventListener('click', () => {
      app.setQuality(l.q);
      try { localStorage.setItem(QUALITY_KEY, l.q); } catch { /* storage unavailable: the choice lasts this session */ }
      showQuality();
    });
  }
  showQuality();

  // Attribution: the lines of attribution.json, a built-in line for each required credit it does not give (all of
  // them until it is in, or if it cannot be loaded), and the weather credit.
  const attribution = $('#attribution');
  const showAttribution = (lines: string[]) => attribution.replaceChildren(...lines.map((text) => {
    const line = document.createElement('p');
    line.textContent = text;
    return line;
  }));
  showAttribution(creditLines(null).lines);
  loadAttribution().then((a) => {
    const credits = creditLines(a);
    showAttribution(credits.lines);
    if (credits.builtIn.length > 0) console.info(`attribution.json gives no line for ${credits.builtIn.join(', ')}: showing the built-in ones`);
  }, (e: unknown) => console.info(`Showing the built-in credit lines: ${(e as Error).message}`));

  // Labels.
  labels.checked = app.labelsOn;
  labels.addEventListener('change', () => {
    app.setLabels(labels.checked);
    try { localStorage.setItem(LABELS_KEY, labels.checked ? 'on' : 'off'); } catch { /* storage unavailable: this session only */ }
  });

  // "Keep animating": the live motion goes on without a touch (off: it rests after two minutes).
  const animate = $<HTMLInputElement>('#animate-toggle');
  animate.checked = opts.layers.get().keepAnimating;
  animate.addEventListener('change', () => opts.layers.set('keepAnimating', animate.checked));

  // Diagnostics.
  diag.checked = opts.diag;
  diag.addEventListener('change', () => opts.onDiag(diag.checked));

  const aboutSnow = $<HTMLDetailsElement>('#about-snow');
  const refreshAboutSnow = createAboutSnow(app, aboutSnow);

  // Opening and closing.
  const opener = () => document.getElementById('open-settings');
  const open = () => {
    refreshAboutSnow();
    sheet.inert = false;
    document.body.classList.add('settings-open');
    sheet.classList.add('open');
    scrim.classList.add('open');
    $('#close-settings').focus({ preventScroll: true });
  };
  const close = () => {
    sheet.inert = true;
    document.body.classList.remove('settings-open');
    sheet.classList.remove('open');
    scrim.classList.remove('open');
    opener()?.focus({ preventScroll: true });
  };
  $('#close-settings').addEventListener('click', close);
  scrim.addEventListener('click', close);
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && sheet.classList.contains('open')) close(); });
  const openAboutSnow = () => {
    open();
    aboutSnow.open = true;
    sheet.scrollTop = aboutSnow.offsetTop - 16;
  };
  return { open, openAboutSnow, close, isOpen: () => sheet.classList.contains('open') };
}
