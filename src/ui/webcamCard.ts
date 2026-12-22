/**
 * A webcam's card, opened by a tap on its marker (labels/webcamLabels.ts), where the tap card stands and closed as it is.
 * The rules of live/webcams.ts: the picture as it comes (never cropped or changed), a tap on it opens the camera's own
 * page, and the credit stands with it. The picture is asked for when the card opens and let go when it closes; none is
 * asked for before a tap. A marker that stands for several cameras steps through them.
 */
import type { App } from '../app';
import type { WebcamGroup } from '../labels/webcamLabels';
import { WEBCAM_CREDIT, webcamImageUrl, webcamPageUrl } from '../live/webcams';
import { webcamPosition, webcamSub } from './liveText';
import { CLOSE_ICON } from './sheet';

export interface WebcamCard {
  /** Opens the card of a marker's cameras, at the first. */
  show(group: WebcamGroup): void;
  close(): void;
  isOpen(): boolean;
}

const arrow = (d: string) => `<svg viewBox="0 0 24 24" width="20" height="20" aria-hidden="true">
  <path d="${d}" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"/></svg>`;

export function createWebcamCard(app: App): WebcamCard {
  const card = document.createElement('section');
  card.id = 'webcam-card';
  card.hidden = true;
  card.setAttribute('role', 'dialog');
  card.setAttribute('aria-labelledby', 'webcam-title');
  card.setAttribute('aria-describedby', 'webcam-sub');
  card.innerHTML = `
    <div class="webcam-head">
      <div class="card-text"><h2 id="webcam-title"></h2><p id="webcam-sub"><span class="webcam-kind">Webcam · </span><span id="webcam-where"></span></p></div>
      <button id="webcam-close" class="icon-button" type="button" aria-label="Close">${CLOSE_ICON}</button>
    </div>
    <a id="webcam-picture" target="_blank" rel="noopener noreferrer"><span id="webcam-wait" role="status"></span></a>
    <div id="webcam-steps">
      <button id="webcam-prev" class="icon-button" type="button" aria-label="Previous webcam">${arrow('M14.5 6 L8.5 12 L14.5 18')}</button>
      <span id="webcam-place" aria-live="polite"></span>
      <button id="webcam-next" class="icon-button" type="button" aria-label="Next webcam">${arrow('M9.5 6 L15.5 12 L9.5 18')}</button>
    </div>
    <div class="webcam-foot">
      <a id="webcam-open" class="wide-button" target="_blank" rel="noopener noreferrer">Open on foto-webcam.eu</a>
      <p id="webcam-credit">Picture: <a target="_blank" rel="noopener noreferrer"></a></p>
    </div>`;
  document.body.appendChild(card);
  const $ = <T extends HTMLElement>(sel: string) => card.querySelector<T>(sel)!;
  const links = [$<HTMLAnchorElement>('#webcam-picture'), $<HTMLAnchorElement>('#webcam-open'), $<HTMLAnchorElement>('#webcam-credit a')];
  links[2].textContent = WEBCAM_CREDIT;
  const wait = $('#webcam-wait');
  let group: WebcamGroup | null = null;
  let index = 0;
  let picture: HTMLImageElement | null = null;

  /** Lets the picture go: one still on its way is no longer asked for. */
  const drop = () => {
    if (!picture) return;
    picture.onload = picture.onerror = null;
    picture.removeAttribute('src');
    picture.remove();
    picture = null;
  };
  const load = () => {
    drop();
    const cam = group!.cams[index];
    $('#webcam-title').textContent = cam.name;
    $('#webcam-where').textContent = webcamSub(cam);
    $('#webcam-place').textContent = webcamPosition(index, group!.cams.length);
    for (const a of links) a.href = webcamPageUrl(cam.id);
    links[0].setAttribute('aria-label', `${cam.name}: open the webcam's page`);
    wait.textContent = 'Loading the picture…';
    wait.hidden = false;
    const img = new Image();
    picture = img;
    img.alt = `The newest picture of the webcam ${cam.name}`;
    img.draggable = false;
    img.referrerPolicy = 'no-referrer';
    img.hidden = true;
    img.onload = () => {
      img.hidden = false;
      wait.hidden = true;
      app.requestFrame(); // (a picture of another shape: the labels keep clear of the card)
    };
    img.onerror = () => { wait.textContent = 'The picture cannot be loaded now.'; };
    links[0].appendChild(img);
    img.src = webcamImageUrl(cam.id, 640);
  };

  // As on the tap card (card.ts): the touch that opened the card ends in a click on whatever now lies under the finger;
  // the card's buttons and links take a click only after a press on the card, or from the keyboard (detail 0).
  let pressed = false;
  card.addEventListener('pointerdown', () => { pressed = true; });
  card.addEventListener('click', (e) => {
    if (e.detail === 0 || pressed) return;
    e.preventDefault();
    e.stopPropagation();
  }, true);

  const close = () => {
    if (card.hidden) return;
    card.hidden = true;
    group = null;
    drop();
    app.requestFrame();
  };
  const step = (by: number) => {
    index = (index + by + group!.cams.length) % group!.cams.length;
    load();
  };
  $('#webcam-close').addEventListener('click', close);
  $('#webcam-prev').addEventListener('click', () => step(-1));
  $('#webcam-next').addEventListener('click', () => step(1));
  return {
    show(g) {
      group = g;
      index = 0;
      pressed = false;
      $('#webcam-steps').hidden = g.cams.length < 2;
      card.hidden = false;
      load();
      app.requestFrame();
    },
    close,
    isOpen: () => !card.hidden,
  };
}
