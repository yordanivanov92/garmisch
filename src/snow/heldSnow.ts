/**
 * The snow client as the app reads it: the worker's (client.ts), whose set of frames can be held while a play of the time
 * runs over it. A round that comes in meanwhile would end the play's snow in one frame (what fades in does so for one
 * time, snowLayer.ts); it waits here instead. Whatever reads the frames meanwhile (the map, the play itself) has the
 * same set; let go, the newest one is there, and everyone is told once.
 */
import { notifier, type SnowClient } from './client';
import type { SnowFrame } from './frames';

export interface HeldSnow extends SnowClient {
  /** Holds the frames as they are now; false lets go. */
  hold(on: boolean): void;
}

export function holdableSnow(client: SnowClient): HeldSnow {
  let held: readonly SnowFrame[] | null = null;
  const listeners = new Set<() => void>();
  const changed = notifier(listeners);
  // (told of what comes in while held too: the view may have changed)
  client.onChange(changed);
  return {
    ...client,
    frames: () => held ?? client.frames(),
    onChange(cb) {
      listeners.add(cb);
      return () => { listeners.delete(cb); };
    },
    hold(on) {
      if (on === (held !== null)) return;
      const before = held;
      held = on ? client.frames() : null;
      const now = client.frames();
      if (before !== null && before !== now && before.length + now.length > 0) changed();
    },
  };
}
