/**
 * The system Back button (Android). The app's shell asks the page first, through
 * window.garmischBack(): it closes the top-most open sheet and returns true, or returns false when
 * nothing is open, and the shell then does what Back always did (leave the map).
 */

export interface BackStack {
  /** Adds a handler on top: it closes what it owns and returns true, or returns false if that is not open. */
  add(handler: () => boolean): void;
  /** Runs the handlers from the top until one handles Back; false if none did. */
  handle(): boolean;
}

export function createBackStack(): BackStack {
  const handlers: (() => boolean)[] = [];
  return {
    add: (h) => { handlers.push(h); },
    handle: () => {
      for (let k = handlers.length - 1; k >= 0; k--) {
        try {
          if (handlers[k]()) return true;
        } catch (e) {
          console.warn('Back handler failed', e);
        }
      }
      return false;
    },
  };
}

declare global {
  interface Window {
    /** Called by the Android shell on Back: true if the page closed something, so the app stays. */
    garmischBack?: () => boolean;
  }
}
