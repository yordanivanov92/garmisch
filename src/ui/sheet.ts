/**
 * A sheet over the map as the settings sheet is (settings.ts): from below upright, from the side on a phone held on its
 * side, over a scrim; closed by its button, the scrim, Escape and Back; the focus goes to its close button and back to
 * what opened it. The controls and the cards make way while it is open.
 */
import { CLOSE_ICON } from './icons';

export interface Sheet {
  readonly el: HTMLElement;
  open(): void;
  close(): void;
  isOpen(): boolean;
}

/** A sheet #id with this title and body; onOpen runs before it shows; back: where the focus goes when what opened it is gone. */
export function createSheet(o: { id: string; title: string; body: string; onOpen?: () => void; back: string }): Sheet {
  const scrim = document.createElement('div');
  scrim.className = 'scrim';
  const el = document.createElement('section');
  el.id = o.id;
  el.className = 'sheet';
  el.setAttribute('role', 'dialog');
  el.setAttribute('aria-modal', 'true');
  el.setAttribute('aria-labelledby', `${o.id}-title`);
  el.inert = true;
  el.innerHTML = `
    <header class="sheet-head">
      <h2 id="${o.id}-title">${o.title}</h2>
      <button class="icon-button sheet-close" type="button" aria-label="Close">${CLOSE_ICON}</button>
    </header>${o.body}`;
  document.body.append(scrim, el);
  const closeButton = el.querySelector<HTMLButtonElement>('.sheet-close')!;
  let opener: HTMLElement | null = null;

  const isOpen = () => el.classList.contains('open');
  const open = () => {
    if (isOpen()) return;
    opener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    o.onOpen?.();
    el.scrollTop = 0;
    el.inert = false;
    document.body.classList.add('sheet-open');
    el.classList.add('open');
    scrim.classList.add('open');
    closeButton.focus({ preventScroll: true });
  };
  const close = () => {
    if (!isOpen()) return;
    el.inert = true;
    document.body.classList.remove('sheet-open');
    el.classList.remove('open');
    scrim.classList.remove('open');
    // what opened it, if it is still there to see (a chip may have gone, a sheet closed)
    const there = opener && opener.isConnected && !opener.closest('[inert], [hidden]') && opener !== document.body ? opener : document.getElementById(o.back);
    there?.focus({ preventScroll: true });
  };
  closeButton.addEventListener('click', close);
  scrim.addEventListener('click', close);
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && isOpen()) close(); });
  return { el, open, close, isOpen };
}
