/**
 * The live layers' switches and "Keep animating" as last chosen, kept in localStorage (one key, only what differs from
 * the defaults), and those told when one changes.
 */
import { LIVE_DEFAULTS, type LiveSettings } from '../live/settings';

export const LAYERS_KEY = 'garmisch.layers';

export interface LayerSettings {
  /** The settings now: one object until a change (read every frame). */
  get(): LiveSettings;
  set(key: keyof LiveSettings, on: boolean): void;
  /** Calls cb after each change; returns the call that stops it. */
  onChange(cb: (s: LiveSettings) => void): () => void;
}

/** The settings a stored text gives: the defaults, with the known keys that hold true or false. */
export function readLayers(text: string | null): LiveSettings {
  const out = { ...LIVE_DEFAULTS };
  try {
    const kept = JSON.parse(text ?? '{}') as Record<string, unknown> | null;
    for (const k of Object.keys(out) as (keyof LiveSettings)[]) {
      const v = kept?.[k];
      if (typeof v === 'boolean') out[k] = v;
    }
  } catch { /* not JSON: the defaults */ }
  return out;
}

export function createLayerSettings(): LayerSettings {
  let now: LiveSettings;
  try {
    now = readLayers(localStorage.getItem(LAYERS_KEY));
  } catch {
    now = { ...LIVE_DEFAULTS };
  }
  const listeners = new Set<(s: LiveSettings) => void>();
  return {
    get: () => now,
    set(key, on) {
      if (now[key] === on) return;
      now = { ...now, [key]: on };
      try {
        const changed = Object.entries(now).filter(([k, v]) => v !== LIVE_DEFAULTS[k as keyof LiveSettings]);
        localStorage.setItem(LAYERS_KEY, JSON.stringify(Object.fromEntries(changed)));
      } catch { /* storage unavailable: the choice lasts this session */ }
      for (const cb of [...listeners]) cb(now);
    },
    onChange(cb) {
      listeners.add(cb);
      return () => { listeners.delete(cb); };
    },
  };
}
