/**
 * The time shown: a chip in the HUD's chip row that says it ("Now", or "Mon 7 Dec 14:00 · forecast"), and the bar the
 * chip opens: "Now", the days the snow's frames reach, the time of day, and a play button that runs from now to the
 * last frame at PLAY_HOURS_PER_S map hours a second.
 *
 * The bar holds no time of its own: it shows the app's (App.shownTime), whoever set it, and sets it through
 * App.setTime, or App.playTo while it plays. All its times are read on the clocks in Berlin. "Now" follows the clock: it
 * is read every CLOCK_MS while the page is in view, and the sun moves on at each new minute; with a time picked no timer
 * runs. A play is driven by the frames themselves (App.onFrame), so nothing is drawn once it has ended; it stops at the
 * last frame, at a touch of the map, at anything touched in the bar and when the page is hidden, and leaves the map at
 * the time it had reached.
 */
import type { App } from '../app';
import { CLOSE_ICON } from './icons';
import { berlinMinutes, berlinTimeAt, formatMinutes } from './settings';

/** How fast a play runs: map hours a second. */
export const PLAY_HOURS_PER_S = 6;
/** Days ahead offered at most (the frames reach no further, snow/frames.ts FRAME_DAYS). */
const MAX_DAYS = 7;
const MINUTE = 60_000;
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const DAY_MINUTES = 1440;
/** With "Now" on, the clock is read this often (ms); the sun moves on each new minute. */
const CLOCK_MS = 10_000;
/** The snow counts as the present's while its newest frame up to now is at most this old. */
const SNOW_NOW_MS = 3 * HOUR;

const dayParts = new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/Berlin', weekday: 'short', day: 'numeric', month: 'short' });

/** The Berlin date of an instant: "Mon 7 Dec". */
function dateLabel(tMs: number): string {
  let weekday = '', day = '', month = '';
  for (const p of dayParts.formatToParts(tMs)) {
    if (p.type === 'weekday') weekday = p.value;
    else if (p.type === 'day') day = p.value;
    else if (p.type === 'month') month = p.value;
  }
  return `${weekday} ${day} ${month}`;
}

/** The instant at which the clocks in Berlin show `minutes` of the day, `day` days after the Berlin date of nowMs. */
export function instantOf(nowMs: number, day: number, minutes: number): number {
  return berlinTimeAt(day * DAY_MINUTES + minutes, new Date(nowMs)).getTime();
}

/** Days from the Berlin date of nowMs to that of tMs (0: the same date; negative: before it). */
export function dayOf(nowMs: number, tMs: number): number {
  // Berlin's midnights are 23, 24 or 25 h apart.
  return Math.round((instantOf(tMs, 0, 0) - instantOf(nowMs, 0, 0)) / DAY);
}

/** Where a play from now ends: the last frame's time; null when no frame lies after now. */
export function playEnd(nowMs: number, lastFrameMs: number | null): number | null {
  return lastFrameMs !== null && lastFrameMs > nowMs ? lastFrameMs : null;
}

/** Where a play starts: from the forecast time shown on, if there is any of it left to play; else from now. */
export function playStart(shownMs: number | null, nowMs: number, endMs: number): number {
  return shownMs !== null && shownMs > nowMs && shownMs < endMs ? shownMs : nowMs;
}

/** The days to offer: today, and each later Berlin date the frames reach into. */
export function daysOffered(nowMs: number, lastFrameMs: number | null): { label: string; day: number }[] {
  const days = [{ label: 'Today', day: 0 }];
  const end = playEnd(nowMs, lastFrameMs);
  for (let day = 1; end !== null && day <= MAX_DAYS && instantOf(nowMs, day, 0) < end; day++) {
    days.push({ label: dateLabel(instantOf(nowMs, day, DAY_MINUTES / 2)), day });
  }
  return days;
}

/** A picked instant, kept within what the frames reach; with no frame after now it stays as it is (the sun alone moves). */
export function clampPick(tMs: number, nowMs: number, lastFrameMs: number | null): number {
  const end = playEnd(nowMs, lastFrameMs);
  return end === null ? tMs : Math.min(tMs, end);
}

/** The times of the first and the last snow frame. */
export interface FrameSpan { firstMs: number; lastMs: number }

/** What the snow of a time shown is: the forecast's, the present's (no snow is known for it), or nothing to say. */
export function snowOf(shownMs: number, nowMs: number, frames: FrameSpan | null): 'forecast' | 'now' | null {
  if (!frames) return null;
  if (shownMs > nowMs && shownMs <= frames.lastMs) return 'forecast';
  // Before now, or later with no forecast at all, the frame shown is the present's, if it is one.
  const present = frames.lastMs <= nowMs ? frames.lastMs : frames.firstMs;
  return (shownMs <= nowMs || frames.lastMs <= nowMs) && nowMs - present <= SNOW_NOW_MS ? 'now' : null;
}

/** The chip's words for the time shown (null: following the clock), its parts apart by " · ". skyKnown: whether the live
 *  data knows the sky of then; "forecast" is said of both, or of the snow alone. */
export function chipText(shownMs: number | null, nowMs: number, frames: FrameSpan | null, skyKnown = true): string {
  if (shownMs === null) return 'Now';
  const date = dayOf(nowMs, shownMs) === 0 ? 'Today' : dateLabel(shownMs);
  const snow = snowOf(shownMs, nowMs, frames);
  const what = snow === 'forecast' ? (skyKnown ? ' · forecast' : ' · snow forecast') : snow === 'now' ? ' · snow as of now' : '';
  return `${date} ${formatMinutes(berlinMinutes(new Date(shownMs)))}${what}${skyKnown ? '' : ' · sky not known'}`;
}

/** The bar's note of what the live data lacks for the time shown: radar, the radar's own note, and the sky. */
export function noteText(radar: string, skyKnown: boolean): string {
  if (skyKnown) return radar;
  return radar === '' ? 'cloud cover not known for this time' : 'no radar, cloud cover not known for this time';
}

// ---------------------------------------------------------------------------------------------------- the bar

/** day: 0 = today … 7 (outside that only for a time given in the address); minutes of the Berlin day. */
export interface TimeBarState { mode: 'now' | 'fixed' | 'playing'; day: number; minutes: number }

export interface TimeBar {
  open(): void;
  close(): void;
  isOpen(): boolean;
  state(): TimeBarState;
  /** Whether the last touch of the map stopped a play: its tap is then used up (it opens no card). */
  tookTouch(): boolean;
}

const CLOCK = `<svg viewBox="0 0 20 20" width="18" height="18" aria-hidden="true">
  <circle cx="10" cy="10" r="7.6" fill="none" stroke="currentColor" stroke-width="1.8"/>
  <path d="M10 5.8 V10 L13 11.8" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/>
</svg>`;
const PLAY = `<svg class="play" viewBox="0 0 24 24" width="24" height="24" aria-hidden="true"><path d="M8 5.2 V18.8 L19 12 Z" fill="currentColor" stroke="currentColor" stroke-width="1.6" stroke-linejoin="round"/></svg>`;
const STOP = `<svg class="stop" viewBox="0 0 24 24" width="24" height="24" aria-hidden="true"><path d="M8 5.5 V18.5 M16 5.5 V18.5" fill="none" stroke="currentColor" stroke-width="3.6" stroke-linecap="round"/></svg>`;

/**
 * The slider's filled track, ending under the middle of its 28 px thumb, for each FILL_STEP minutes of the day: made
 * once, so a play writes no new text every frame.
 */
const FILL_STEP = 4;
const FILLS = Array.from({ length: DAY_MINUTES / FILL_STEP + 1 }, (_, k) =>
  `calc(14px + (100% - 28px) * ${Math.min(1, (k * FILL_STEP) / (DAY_MINUTES - 1)).toFixed(4)})`);

/**
 * Builds the chip (first in #hud-chips) and the bar (in #hud: both from ui/hud.ts), showing the time the app started
 * with.
 */
export function createTimeBar(app: App): TimeBar {
  const hud = document.getElementById('hud')!;
  const chip = document.createElement('button');
  chip.id = 'time-chip';
  chip.className = 'hud-chip';
  chip.type = 'button';
  chip.setAttribute('aria-expanded', 'false');
  chip.setAttribute('aria-controls', 'time-bar');
  chip.innerHTML = `<span>${CLOCK}<span id="time-chip-text"></span></span>`;
  document.getElementById('hud-chips')!.prepend(chip);

  const bar = document.createElement('section');
  bar.id = 'time-bar';
  bar.hidden = true;
  bar.setAttribute('aria-label', 'Time shown');
  bar.innerHTML = `
    <div class="time-days-row">
      <div id="time-days">
        <label class="time-pill"><input id="time-now" type="radio" aria-label="Now: follow the clock"><span>Now</span></label>
        <span id="time-day-list" role="group" aria-label="Day"></span>
      </div>
      <button id="close-time" class="icon-button" type="button" aria-label="Close">${CLOSE_ICON}</button>
    </div>
    <div class="slider-row">
      <button id="time-play" type="button">${PLAY}${STOP}</button>
      <input id="time-slider" type="range" min="0" max="1439" step="1" aria-label="Time of day">
      <output id="time-label" for="time-slider"></output>
    </div>
    <p class="time-line"><span id="time-about"></span><span id="time-note" hidden></span></p>`;
  hud.append(bar);

  const $ = <T extends HTMLElement>(sel: string) => bar.querySelector<T>(sel)!;
  const chipWords = chip.querySelector<HTMLElement>('#time-chip-text')!;
  const now = $<HTMLInputElement>('#time-now');
  const dayList = $('#time-day-list');
  const play = $<HTMLButtonElement>('#time-play');
  const slider = $<HTMLInputElement>('#time-slider');
  const label = $<HTMLOutputElement>('#time-label');
  const about = $('#time-about');
  const note = $('#time-note');

  /** The time the bar shows, as the app holds it (App.shownTime): another object there is a time someone else set. */
  let shown: Date | null = app.shownTime;
  /** The play running: where it is and ends; its last whole hour, that hour's minutes in Berlin; its first frame. */
  const run = { on: false, atMs: 0, endMs: 0, hour: NaN, hourMinutes: 0, first: true };
  let stopped = false;
  let tookTouch = false;
  let daysKey = '';
  /** Whether the sky of the time shown was known when the words were last written. */
  let skyKnown = true;

  const present = () => app.presentMs();
  const span = (): FrameSpan | null => {
    const f = app.snow.frames();
    return f.length === 0 ? null : { firstMs: f[0].at, lastMs: f[f.length - 1].at };
  };
  const shownMs = () => (shown === null ? null : shown.getTime());

  // ---- What is shown.

  const text = (el: HTMLElement, s: string) => { if (el.textContent !== s) el.textContent = s; };
  const fill = (minutes: number) => slider.style.setProperty('--fill', FILLS[Math.round(minutes / FILL_STEP)]);
  /** The chip's words: each part in one piece, so that a narrow row breaks between them (timeBar.css). */
  const chipParts = (s: string) => {
    if (chipWords.textContent === s) return;
    const parts = s.split(' · ');
    chip.classList.toggle('long', parts.length > 2);
    chipWords.replaceChildren(...parts.flatMap((part, i) => {
      const el = Object.assign(document.createElement('span'), { textContent: i < parts.length - 1 ? `${part} ·` : part });
      return i > 0 ? [' ', el] : [el];
    }));
  };
  /** What the time shown lacks: "no radar for this time" (no rain or snow is drawn then), and a sky days ahead. */
  const showNote = () => {
    const s = noteText(app.precipNote(), !app.skyUnknown);
    text(note, s);
    note.hidden = s === '';
  };
  const showDays = () => {
    const at = present();
    const days = daysOffered(at, span()?.lastMs ?? null);
    const key = days.map((d) => d.label).join();
    if (key !== daysKey) {
      daysKey = key;
      dayList.replaceChildren(...days.map((d) => {
        const b = document.createElement('button');
        b.type = 'button';
        b.className = 'time-pill';
        b.dataset.day = String(d.day);
        b.append(Object.assign(document.createElement('span'), { textContent: d.label }));
        return b;
      }));
    }
    const t = shownMs();
    const day = t === null ? null : dayOf(at, t);
    let pressed: HTMLElement | null = null;
    for (const b of dayList.children as HTMLCollectionOf<HTMLElement>) {
      const on = Number(b.dataset.day) === day;
      if (on && b.getAttribute('aria-pressed') !== 'true') pressed = b;
      b.setAttribute('aria-pressed', String(on));
    }
    // The day a play has reached, or that was set from elsewhere, comes into the strip's view.
    if (pressed && !bar.hidden) pressed.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  };
  const words = (t: number | null) => {
    const at = present();
    const frames = span();
    skyKnown = !app.skyUnknown;
    const s = chipText(t, at, frames, skyKnown);
    chipParts(s);
    chip.setAttribute('aria-label', t === null ? 'Time shown: now' : `Time shown: ${s}`);
    const snow = t === null ? null : snowOf(t, at, frames);
    // (with the sky not known the note takes the line, and the chip says what the snow is)
    text(about, !skyKnown ? '' : run.on ? 'Playing the forecast' : t === null ? 'Follows the clock'
      : snow === 'forecast' ? 'Snow as forecast' : snow === 'now' ? 'Snow as of now' : '');
  };
  /** Everything as the time shown has it (not while playing: see step). */
  const show = () => {
    const t = shownMs();
    const m = berlinMinutes(shown ?? new Date(present()));
    now.checked = t === null;
    slider.valueAsNumber = m;
    fill(m);
    text(label, formatMinutes(m));
    words(t);
    slider.setAttribute('aria-valuetext', t === null ? `${formatMinutes(m)}, now` : chipWords.textContent!);
    showDays();
    showNote();
    play.disabled = stopped || playEnd(present(), span()?.lastMs ?? null) === null;
  };
  const showPlaying = () => {
    play.setAttribute('aria-label', run.on ? 'Stop' : 'Play the forecast');
    play.classList.toggle('playing', run.on);
    chip.classList.toggle('playing', run.on);
  };

  // ---- "Now" follows the clock.

  let clock = 0;
  /** The minute of the present the map was last told of. */
  let minute = berlinMinutes(new Date(present()));
  const followClock = () => {
    const m = berlinMinutes(new Date(present()));
    if (m === minute) return;
    minute = m;
    show();
    app.setTime(null, false); // a new minute: the sun moves on (no jump: the live motion stays where it stands)
  };
  // The clock runs only while "Now" is on, the app is in view and the map has not stopped (after a failure, moving the
  // sun would only re-run a failing frame). Back in view it catches up at once.
  const syncClock = () => {
    window.clearInterval(clock);
    clock = 0;
    if (shown !== null || stopped || document.hidden) return;
    followClock();
    clock = window.setInterval(followClock, CLOCK_MS);
  };

  // ---- Playing.

  const endPlay = () => {
    if (!run.on) return;
    run.on = false;
    app.playTo(run.atMs, true);
    shown = app.shownTime;
    showPlaying();
    show();
  };
  /** One frame of the play, dt seconds after the one before: by the clock, however long the frames take. */
  const step = (dt: number) => {
    run.atMs += run.first ? 0 : dt * PLAY_HOURS_PER_S * HOUR;
    run.first = false;
    // (a round that comes in meanwhile waits: App.playTo)
    const frames = app.snow.frames();
    run.endMs = frames.length === 0 ? run.atMs : frames[frames.length - 1].at;
    if (run.atMs >= run.endMs) {
      run.atMs = run.endMs;
      endPlay();
      return;
    }
    app.playTo(run.atMs, false);
    shown = app.shownTime;
    // The words by the whole hour (six a second can be read; every frame's minutes could not), the slider every frame.
    const hour = Math.floor(run.atMs / HOUR) * HOUR;
    if (hour !== run.hour) {
      const newDay = !Number.isFinite(run.hour) || dayOf(run.hour, hour) !== 0;
      run.hour = hour;
      run.hourMinutes = berlinMinutes(new Date(hour));
      text(label, formatMinutes(run.hourMinutes));
      words(Math.max(hour, present() + 1));
      showNote();
      if (newDay) showDays();
    }
    const m = Math.min(run.hourMinutes + (run.atMs - hour) / MINUTE, DAY_MINUTES - 1);
    slider.valueAsNumber = m;
    fill(m);
  };
  const startPlay = () => {
    const at = present();
    const end = playEnd(at, span()?.lastMs ?? null);
    if (end === null || stopped) return;
    run.atMs = playStart(shownMs(), at, end);
    run.endMs = end;
    run.hour = NaN;
    run.first = true;
    run.on = true;
    window.clearInterval(clock);
    clock = 0;
    now.checked = false;
    showPlaying();
    app.requestFrame();
  };
  // Every frame: the play's next step; or a time set elsewhere (a test, the address) taken up.
  app.onFrame((dt) => {
    if (run.on && (run.first || app.shownTime === shown)) {
      step(dt);
      return;
    }
    if (app.shownTime === shown) return;
    run.on = false;
    shown = app.shownTime;
    showPlaying();
    show();
    syncClock();
  });
  // A touch of the map stops the play (before the gestures see it: ui comes first).
  app.canvas.addEventListener('pointerdown', () => {
    tookTouch = run.on;
    endPlay();
  }, { capture: true });
  app.canvas.addEventListener('wheel', endPlay, { capture: true, passive: true });

  // ---- Picking.

  /** Shows the instant tMs (at most the last frame's; null: the clock's again), as picked in the bar. */
  const pick = (tMs: number | null) => {
    run.on = false;
    showPlaying();
    shown = tMs === null ? null : new Date(clampPick(tMs, present(), span()?.lastMs ?? null));
    app.setTime(shown);
    show();
    syncClock();
  };
  slider.addEventListener('input', () => {
    const at = present();
    pick(instantOf(at, dayOf(at, shownMs() ?? at), slider.valueAsNumber));
  });
  now.addEventListener('change', () => { if (now.checked) pick(null); });
  dayList.addEventListener('click', (e) => {
    const b = (e.target as Element).closest<HTMLElement>('button');
    if (b) pick(instantOf(present(), Number(b.dataset.day), slider.valueAsNumber));
  });
  play.addEventListener('click', () => { if (run.on) endPlay(); else startPlay(); });

  document.addEventListener('visibilitychange', () => {
    if (document.hidden) endPlay();
    syncClock();
  });
  app.onFailure(() => {
    stopped = true;
    run.on = false;
    showPlaying();
    syncClock();
    play.disabled = true;
  });
  // The radar arrives, ages and moves on with the live data's ticks; the days with the snow's frames.
  // (a play writes note and words together, by the hour)
  app.live.onTick(() => {
    if (run.on) return;
    showNote();
    if (skyKnown === app.skyUnknown) words(shownMs());
  });
  app.snow.onChange(() => {
    if (run.on) return;
    show();
    if (clock !== 0) followClock(); // (the present may have been put right)
  });

  // ---- Opening and closing.

  const isOpen = () => !bar.hidden;
  const setOpen = (on: boolean) => {
    if (on === isOpen()) return;
    const inside = bar.contains(document.activeElement);
    bar.hidden = !on;
    document.body.classList.toggle('time-open', on);
    chip.setAttribute('aria-expanded', String(on));
    if (on && !run.on) show();
    if (on) bar.querySelector('[aria-pressed="true"]')?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    else if (inside) chip.focus({ preventScroll: true });
    // The name labels keep clear of the bar: a frame places them again (labels/labelView.ts).
    app.requestFrame();
  };
  chip.addEventListener('click', () => setOpen(!isOpen()));
  $('#close-time').addEventListener('click', () => setOpen(false));
  bar.addEventListener('keydown', (e) => { if (e.key === 'Escape') setOpen(false); });

  showPlaying();
  show();
  syncClock();
  return {
    open: () => setOpen(true),
    close: () => setOpen(false),
    isOpen,
    state: () => {
      const t = shownMs();
      return { mode: run.on ? 'playing' : t === null ? 'now' : 'fixed', day: t === null ? 0 : dayOf(present(), t),
        minutes: berlinMinutes(shown ?? new Date(present())) };
    },
    tookTouch: () => tookTouch,
  };
}
