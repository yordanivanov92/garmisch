/** The test handle, window.__garmisch: drives the app from end-to-end tests. */
import type { App } from './app';
import { clampState, presetState, type CameraState, type PresetName } from './camera/mapCamera';
import type { Quality } from './quality';

export interface TestApi {
  /** Resolves once the first frame is drawn; rejects if the app could not start. */
  ready: Promise<void>;
  getCamera(): CameraState;
  /** Changes some camera fields; the result is clamped into the valid range. */
  setCamera(s: Partial<CameraState>): void;
  /** Moves to a preset view and resolves after the next frame. Jumps for now; animate is not used yet. */
  flyTo(name: PresetName, animate?: boolean): Promise<void>;
  setQuality(q: Quality): void;
  /** Fixes the time of day to an ISO instant; null follows the clock. */
  setTime(iso: string | null): void;
  stats(): ReturnType<App['stats']>;
  frame(): Promise<void>;
}

declare global {
  interface Window { __garmisch: TestApi }
}

/** Builds the test handle around the app that appReady resolves to, once its first frame is drawn. */
export function createTestApi(appReady: Promise<App>): TestApi {
  let app: App | null = null;
  const ready = appReady.then((a) => { app = a; });
  const need = (): App => {
    if (!app) throw new Error('The map is not ready yet');
    return app;
  };
  return {
    ready,
    getCamera: () => need().camera,
    setCamera: (s) => {
      const a = need();
      a.setCamera(clampState({ ...a.camera, ...s }, a.hf));
    },
    flyTo: async (name) => {
      const a = need();
      a.setCamera(clampState(presetState(name, a.hf), a.hf));
      await a.frame();
    },
    setQuality: (q) => need().setQuality(q),
    setTime: (iso) => {
      const d = iso === null ? null : new Date(iso);
      if (d && Number.isNaN(d.getTime())) throw new Error(`Not an ISO instant: ${iso}`);
      need().setTime(d);
    },
    stats: () => need().stats(),
    frame: () => need().frame(),
  };
}
