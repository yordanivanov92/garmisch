/**
 * The tap card: what a tap on the map picked (pick/pick.ts), its name, what it is and its facts, in a card over the map
 * (bottom-centre upright, bottom-right on its side, above the preset views, inside the safe area). A tap on open ground
 * opens the snow card of that place (snowCard.ts), and the next one moves it there; the close button and Back close a card,
 * and so does a tap where there is neither anything to pick nor snow to tell of. The picked item is highlighted on the
 * map while the card is open, the place tapped ringed (App.select). The name labels keep clear of the card
 * (labels/labelView.ts): each change draws one frame, which places them again.
 */
import type { App } from '../app';
import type { GroundPoint } from '../pick/ground';
import type { PickHit } from '../pick/pick';
import { PAINT_COLOURS, PICK_COLOURS, TRACK_COLOUR } from '../terrain/paint';
import { CLOSE_ICON } from './icons';
import { followSnow, groundCard, withSnowLine, type CardTexts } from './snowCard';

export interface TapCard {
  /** A tap at client point (x, y): opens the card of what it picks, else of the snow there; closes the card if neither. */
  tapAt(clientX: number, clientY: number): void;
  /** Opens the card of a hit, highlighted on the map; with a snow line, given the place it is for. */
  show(hit: PickHit, place?: (GroundPoint & { onPiste: boolean }) | null): void;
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
      <p id="card-snow"></p>
      <p id="card-note"></p>
      <p id="card-credit"></p>
    </div>
    <button id="card-close" class="icon-button" type="button" aria-label="Close">${CLOSE_ICON}</button>`;
  document.body.appendChild(card);
  const $ = (sel: string) => card.querySelector<HTMLElement>(sel)!;
  let open = false;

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

  /** Stops the open card's updates. */
  let stopUpdates = () => {};

  /** Writes a card's texts. */
  const write = (t: CardTexts) => {
    $('#card-title').textContent = t.title;
    $('#card-sub').textContent = t.sub;
    $('#card-facts').replaceChildren(...t.facts.map((fact) => {
      const li = document.createElement('li');
      li.textContent = fact;
      return li;
    }));
    for (const [id, line] of [['#card-snow', t.snow], ['#card-note', t.note]] as const) {
      $(id).textContent = line ?? '';
      $(id).hidden = !line;
    }
    $('#card-credit').textContent = t.credit ?? '';
  };

  /**
   * Opens a card whose texts `texts` gives, and follows what they come from (each of `follow` calls back on a change and
   * returns its stop): written again when they change, closed when there are none any more.
   */
  const openCard = (texts: () => CardTexts | null, dot: string, follow: ((cb: () => void) => () => void)[]): boolean => {
    const first = texts();
    if (!first) return false;
    pressed = false;
    stopUpdates();
    let last = JSON.stringify(first);
    const again = () => {
      const now = texts();
      const key = JSON.stringify(now);
      if (key === last) return;
      last = key;
      if (!now) {
        hide();
        return;
      }
      const height = card.offsetHeight;
      write(now);
      if (card.offsetHeight !== height) app.requestFrame();
    };
    const stops = follow.map((f) => f(again));
    stopUpdates = () => { for (const stop of stops) stop(); stopUpdates = () => {}; };
    write(first);
    $('.card-dot').style.background = dot;
    card.hidden = false;
    document.body.classList.add('card-open'); // (on its side the chips make room: styles.css)
    open = true;
    return true;
  };

  const show: TapCard['show'] = (hit, place = null) => {
    const texts = () => {
      const card = app.features && app.cardOf(hit);
      return card && place ? withSnowLine(app, card, place) : card;
    };
    // a ski area's card says its busyness, a lift's its estimated wait and its status (a piste's, a station's and a car
    // park's too), from the live data; they follow it while open (the next minute, the time moved); the snow line follows
    // the snow
    const live = hit.kind !== 'poi' && hit.kind !== 'nordic' ? [(cb: () => void) => app.live.onTick(cb)] : [];
    if (openCard(texts, tone(hit), place ? [...live, (cb) => followSnow(app, cb)] : live)) app.select(hit);
  };

  /** Opens the snow card of a place on open ground, ringed on the map; false where there is no snow to tell of. */
  const showGround = (p: GroundPoint): boolean => {
    if (!openCard(() => groundCard(app, p), PICK_COLOURS.ring, [(cb) => followSnow(app, cb)])) return false;
    app.select(null, p);
    return true;
  };

  const hide = () => {
    stopUpdates();
    if (!open) return;
    card.hidden = true;
    document.body.classList.remove('card-open');
    open = false;
    app.select(null);
  };

  card.addEventListener('pointerdown', () => { pressed = true; });
  $('#card-close').addEventListener('click', (e) => {
    if (e.detail === 0 || pressed) hide();
  });
  return {
    tapAt: (x, y) => {
      const hit = app.pick(x, y);
      if (hit) {
        show(hit, app.snowPlace(hit, x, y));
        return;
      }
      const ground = app.openGround(x, y);
      if (!ground || !showGround(ground)) hide();
    },
    show,
    hide,
    isOpen: () => open,
  };
}
