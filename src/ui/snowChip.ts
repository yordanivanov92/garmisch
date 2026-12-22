/**
 * The snow's status in the chip row (#hud-chips): how old the snow shown is, or what it waits for (snowText.ts
 * statusChip). Nothing, taking no room, while the snow is up to date or off. A tap opens "About the snow".
 */
import type { App } from '../app';
import { statusChip } from './snowText';

/** An age shown is brought up to date this often while the page is in view, ms. */
const AGE_EVERY_MS = 60_000;

export function createSnowChip(app: App, openAbout: () => void): void {
  const chip = document.createElement('button');
  chip.id = 'snow-chip';
  chip.className = 'hud-chip';
  chip.type = 'button';
  chip.hidden = true;
  chip.innerHTML = '<span><span></span></span>';
  const text = chip.querySelector('span span')!;
  document.getElementById('hud-chips')!.append(chip);
  chip.addEventListener('click', openAbout);

  let timer = 0;
  const update = () => {
    const c = statusChip(app.snow.view(), Date.now());
    const label = c?.text ?? '';
    if (label !== text.textContent) {
      // it may break between its parts, never within one (styles.css)
      const parts = label.split(' · ');
      text.replaceChildren(...parts.flatMap((part, i) => {
        const span = document.createElement('span');
        span.textContent = i < parts.length - 1 ? `${part} ·` : part;
        return i > 0 ? [' ', span] : [span];
      }));
      chip.hidden = c === null;
      // The name labels keep clear of the chip: a frame places them again.
      if (app.labelsOn) app.requestFrame();
    }
    if (c) chip.dataset.tone = c.tone;
    window.clearTimeout(timer);
    timer = c && !document.hidden ? window.setTimeout(update, AGE_EVERY_MS) : 0;
  };
  app.snow.onChange(update);
  document.addEventListener('visibilitychange', update);
  update();
}
