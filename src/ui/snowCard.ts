/**
 * The snow on the cards: the snow card of a place on open ground, and the snow line on the card of a piste, a lift or a
 * hut (card.ts shows them). The texts are snowText.ts's; the numbers are the snow layer's at the time shown, as the map
 * draws them.
 */
import type { App } from '../app';
import type { GroundPoint } from '../pick/ground';
import { cardLines, MODELLED, placeLine, stateAge, type PlaceSnow } from './snowText';

/** A card's texts; snow: the snow line, note: the small type under it, credit: whose the status is, and its age. */
export interface CardTexts { title: string; sub: string; facts: string[]; snow?: string; note?: string; credit?: string }

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

const shownMs = (app: App): number => app.shownTime?.getTime() ?? Date.now();

/** Whether the snow shown is a forecast: the time shown lies ahead of the (true) present, and a frame does too. */
function isForecast(app: App): boolean {
  const now = Date.now() + (app.snow.view()?.clockOffsetMs ?? 0);
  return app.shownTime !== null && shownMs(app) > now && (app.snow.frames().at(-1)?.at ?? 0) > now;
}

function snowAt(app: App, p: GroundPoint, onPiste: boolean): PlaceSnow | null {
  const sample = app.snowLayer.sampleAt(p.x, p.z);
  return sample && { sample, onPiste, forecast: isForecast(app) };
}

/** The snow card of a place on open ground; null where the snow is off or does not reach. */
export function groundCard(app: App, p: GroundPoint): CardTexts | null {
  const s = snowAt(app, p, false);
  if (!s) return null;
  const v = app.snow.view();
  const lines = cardLines({ sample: s.sample, forecast: s.forecast, elev: app.hf.heightAt(p.x, p.z), stateAgeMs: v ? stateAge(v, Date.now()) : 0 });
  const [title, ...facts] = lines.slice(0, -2);
  return { title, sub: lines[lines.length - 2], facts, note: lines[lines.length - 1] };
}

/** `card` with the snow line of its place, if the snow reaches it. */
export function withSnowLine(app: App, card: CardTexts, p: GroundPoint & { onPiste: boolean }): CardTexts {
  const s = snowAt(app, p, p.onPiste);
  return s ? { ...card, snow: placeLine(s), note: MODELLED } : card;
}

/**
 * Calls cb when the snow a card gives may have changed: new frames or a new view, or the time shown moved by a minute;
 * by an hour during a play (ui/timeBar.ts: six a second can be read, every frame's could not), and where it ends.
 */
export function followSnow(app: App, cb: () => void): () => void {
  let at = shownMs(app);
  const offSnow = app.snow.onChange(cb);
  const offFrames = app.onFrame(() => {
    const now = shownMs(app);
    if (Math.abs(now - at) < (app.playing ? HOUR : MINUTE)) return;
    at = now;
    cb();
  });
  return () => { offSnow(); offFrames(); };
}
