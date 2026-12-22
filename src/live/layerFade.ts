/**
 * The switches of the clouds and of the rain and snow, between the live client and the two layers that draw from its
 * sampler (skyLayer.ts, precipLayer.ts). Each layer is given a client of its own here: the live one while its switch is
 * on, one without a snapshot (nothing to draw) while it is off. For FADE_MS after a switch the clouds' is the live sky
 * scaled down, so that clouds thin out (and come back) as they do when the weather changes, their shadows, fog and light
 * with them; the rain and snow are drawn as they are and faded as a whole (precipFaded, a uniform: their field is not
 * made again for it). Nothing is cut and nothing is drawn by halves.
 *
 * The app steps the fades before the layers read their data (step), once a frame.
 */
import type { LiveClient } from './client';
import type { CloudsNow, LiveSampler } from './sampler';

/** How long a switched layer takes to go or come, ms. */
export const FADE_MS = 600;

export interface LayerSwitches { clouds: boolean; precipitation: boolean }

/** One switch: whether it is on, how far its fade is (0 off, 1 on), and the same smoothed: the share of the layer drawn. */
class Fade {
  at: number;
  share: number;
  constructor(public on: boolean) {
    this.at = this.share = on ? 1 : 0;
  }
  get moving(): boolean {
    return this.at !== (this.on ? 1 : 0);
  }
  move(by: number): void {
    this.at = this.on ? Math.min(1, this.at + by) : Math.max(0, this.at - by);
    this.share = this.at * this.at * (3 - 2 * this.at);
  }
}

/** The client a layer sees: the live one's, with this switch's snapshot and, while it fades, this sampler. */
function switched(live: LiveClient, fade: Fade, sampler?: LiveSampler): LiveClient {
  return {
    ...live,
    // on but not begun (a share of 0 in the switch's first frame): the snapshot already, so the layer loads what it needs
    snapshot: () => (fade.on || fade.at > 0 ? live.snapshot() : null),
    sampler: () => (fade.share === 1 || !sampler ? live.sampler() : sampler),
  };
}

/** A sky with `share` of its clouds and fog (written into `out`; the drift, wind and heights as they are). */
function thinned(c: CloudsNow, share: number, out: CloudsNow): CloudsNow {
  const layers = out.layers;
  Object.assign(out, c);
  out.layers = layers;
  for (let k = 0; k < c.count; k++) {
    const l = Object.assign((layers[k] ??= { ...c.layers[k] }), c.layers[k]);
    l.cover *= share;
  }
  out.valleyCover *= share;
  out.summitCover *= share;
  // the haze clears as the air does: to no limit at all
  out.visibilityValleyM /= share;
  out.visibilitySummitM /= share;
  return out;
}

export class LayerFades {
  /** The client the sky layer reads, and the one the rain and snow layer reads. */
  readonly clouds: LiveClient;
  readonly precipitation: LiveClient;
  private readonly cloudFade: Fade;
  private readonly precipFade: Fade;
  /** When the fades were last stepped (ms); null at rest. */
  private lastMs: number | null = null;

  constructor(live: LiveClient, on: LayerSwitches) {
    const c = (this.cloudFade = new Fade(on.clouds));
    this.precipFade = new Fade(on.precipitation);
    const sky = { layers: [] } as unknown as CloudsNow;
    this.clouds = switched(live, c, {
      precipAt: (s, x, z, t) => live.sampler().precipAt(s, x, z, t),
      precipFrame: (s, t, out) => live.sampler().precipFrame(s, t, out),
      cloudsAt: (s, t) => thinned(live.sampler().cloudsAt(s, t), Math.max(c.share, 1e-6), sky),
    });
    this.precipitation = switched(live, this.precipFade);
  }

  /** How far the rain and snow are faded away (0: drawn in full). */
  readonly precipFaded = (): number => 1 - this.precipFade.share;

  /** Switches; the change shows from the next step on. */
  set(on: LayerSwitches): void {
    this.cloudFade.on = on.clouds;
    this.precipFade.on = on.precipitation;
  }

  /** Before a frame at `nowMs` (a monotonic clock): moves the fades on; at once with `atOnce` (still mode). True while one
   *  is still on its way: the next frame is wanted. */
  step(nowMs: number, atOnce: boolean): boolean {
    if (!this.cloudFade.moving && !this.precipFade.moving) {
      this.lastMs = null;
      return false;
    }
    const by = atOnce ? 1 : this.lastMs === null ? 0 : Math.max(0, nowMs - this.lastMs) / FADE_MS;
    this.lastMs = nowMs;
    this.cloudFade.move(by);
    this.precipFade.move(by);
    const moving = this.cloudFade.moving || this.precipFade.moving;
    if (!moving) this.lastMs = null;
    return moving;
  }
}
