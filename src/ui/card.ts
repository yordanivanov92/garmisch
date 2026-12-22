/**
 * The tap card: what a tap on the map picked (pick/pick.ts), its name, what it is and its facts, in a card over the map
 * (bottom-centre upright, bottom-right on its side, above the preset views, inside the safe area). A tap on empty ground
 * or the close button closes it, and so does Back. The picked item is highlighted on the map while the card is open
 * (App.select). The name labels keep clear of the card (labels/labelView.ts): each change draws one frame, which places
 * them again.
 */
import type { App } from '../app';
import type { PickHit } from '../pick/pick';
import { PAINT_COLOURS, PICK_COLOURS, TRACK_COLOUR } from '../terrain/paint';

const CLOSE = `<svg viewBox="0 0 24 24" width="20" height="20" aria-hidden="true">
  <path d="M6 6 L18 18 M18 6 L6 18" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"/>
</svg>`;

export interface TapCard {
  /** A tap at client point (x, y): opens the card of what it picks, or closes the card if it picks nothing. */
  tapAt(clientX: number, clientY: number): void;
  /** Opens the card of a hit, highlighted on the map. */
  show(hit: PickHit): void;
  /** Closes the card and takes the highlight off. */
  hide(): void;
  isOpen(): boolean;
}

/** The card's texts as shown, or null while it is closed. */
export function shownCard(): { title: string; sub: string; facts: string[]; credit?: string } | null {
  const el = document.getElementById('card');
  if (!el || el.hidden) return null;
  const text = (id: string) => document.getElementById(id)?.textContent ?? '';
  const credit = text('card-credit');
  return { title: text('card-title'), sub: text('card-sub'), facts: [...el.querySelectorAll('#card-facts li')].map((li) => li.textContent ?? ''),
    ...(credit ? { credit } : {}) };
}

export function createCard(app: App): TapCard {
  const card = document.createElement('section');
  card.id = 'card';
  card.hidden = true;
  card.setAttribute('role', 'dialog');
  card.setAttribute('aria-labelledby', 'card-title');
  card.setAttribute('aria-describedby', 'card-sub');
  card.innerHTML = `
    <div class="card-text">
      <h2 id="card-title"></h2>
      <p class="card-kind"><span class="card-dot" aria-hidden="true"></span><span id="card-sub"></span></p>
      <ul id="card-facts"></ul>
      <p id="card-credit"></p>
    </div>
    <button id="card-close" class="icon-button" type="button" aria-label="Close">${CLOSE}</button>`;
  document.body.appendChild(card);
  const $ = (sel: string) => card.querySelector<HTMLElement>(sel)!;
  let open: PickHit | null = null;

  /** The dot's colour: a piste's difficulty, a track's violet, else the pick colour the map highlights in. */
  const tone = (hit: PickHit): string => {
    if (hit.kind === 'piste') {
      const d = app.features?.pistes.find((p) => p.id === hit.id)?.difficulty ?? 'unknown';
      return PAINT_COLOURS.edge[d];
    }
    return hit.kind === 'nordic' ? TRACK_COLOUR : PICK_COLOURS.ring;
  };

  // A tap on the map opens the card when the finger lifts; the browser then sends that touch a click, hit-tested
  // against the page as it is now, so where the close button has just appeared under the finger the click would close
  // the card at once. The button closes it only for a press on the card since it opened (a pointer down on the card:
  // on the button, or beside it, where the browser may move a finger's click onto the button), or from the keyboard
  // (a click with no press: detail 0). The touch that opened the card went down on the map, outside it.
  let pressed = false;

  /** Stops the open area card's updates (null: none). */
  let stopUpdates: (() => void) | null = null;

  /** Writes a card's texts. */
  const write = (t: { title: string; sub: string; facts: string[]; credit?: string }) => {
    $('#card-title').textContent = t.title;
    $('#card-sub').textContent = t.sub;
    $('#card-facts').replaceChildren(...t.facts.map((fact) => {
      const li = document.createElement('li');
      li.textContent = fact;
      return li;
    }));
    $('#card-credit').textContent = t.credit ?? '';
  };

  const show = (hit: PickHit) => {
    if (!app.features) return;
    pressed = false;
    stopUpdates?.();
    stopUpdates = null;
    // a ski area's card says its busyness, a lift's its estimated wait and its status (a piste's, a station's and a car park's too), from the live data; they follow it while open
    // (the next minute, the time moved): written again when its texts change
    const first = app.cardOf(hit);
    if (!first) return;
    if (hit.kind === 'area' || hit.kind === 'lift' || hit.kind === 'piste' || hit.kind === 'station' || hit.kind === 'carPark') {
      let last = JSON.stringify(first);
      stopUpdates = app.live.onTick(() => {
        const now = app.cardOf(hit);
        const key = JSON.stringify(now);
        if (now && key !== last) { last = key; write(now); }
      });
    }
    write(first);
    $('.card-dot').style.background = tone(hit);
    card.hidden = false;
    open = hit;
    app.select(hit);
  };

  const hide = () => {
    stopUpdates?.();
    stopUpdates = null;
    if (!open && card.hidden) return;
    card.hidden = true;
    open = null;
    app.select(null);
  };

  card.addEventListener('pointerdown', () => { pressed = true; });
  $('#card-close').addEventListener('click', (e) => {
    if (e.detail === 0 || pressed) hide();
  });
  return {
    tapAt: (x, y) => {
      const hit = app.pick(x, y);
      if (hit) show(hit);
      else hide();
    },
    show,
    hide,
    isOpen: () => open !== null,
  };
}
