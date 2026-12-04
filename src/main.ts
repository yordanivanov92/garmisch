// Boot: read the URL parameters, build the app, show it or explain why it cannot be shown.
import { App, DataError, NoWebGL2Error } from './app';
import { PRESETS, presetState, type PresetName } from './camera/mapCamera';
import type { Quality } from './quality';
import { createTestApi } from './testApi';

const MESSAGES = {
  data: 'Map data could not be loaded.',
  webgl: 'This phone cannot show the 3D map (WebGL 2 is missing).',
  other: 'The 3D map could not start.',
};

const params = new URLSearchParams(location.search);

function isQuality(v: string | null): v is Quality {
  return v === 'low' || v === 'medium' || v === 'high';
}

function storedQuality(): string | null {
  try {
    return localStorage.getItem('garmisch.quality');
  } catch {
    return null;
  }
}

function startTime(): Date | null {
  const iso = params.get('time');
  if (iso === null) return null;
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? null : d;
}

const viewParam = params.get('view');
const view: PresetName = viewParam !== null && Object.hasOwn(PRESETS, viewParam) ? (viewParam as PresetName) : 'overview';
const qualityParam = params.get('quality');
const stored = storedQuality();
const quality: Quality = isQuality(qualityParam) ? qualityParam : isQuality(stored) ? stored : 'medium';

const loading = document.getElementById('loading')!;
const errorBox = document.getElementById('error')!;

async function boot(): Promise<App> {
  try {
    const app = await App.create(document.getElementById('map')!, { quality, still: params.get('still') === '1', time: startTime() });
    app.setCamera(presetState(view, app.hf));
    app.onContextChange((lost) => { loading.hidden = !lost; });
    await app.frame();
    loading.hidden = true;
    return app;
  } catch (e) {
    loading.hidden = true;
    errorBox.textContent = e instanceof DataError ? MESSAGES.data : e instanceof NoWebGL2Error ? MESSAGES.webgl : MESSAGES.other;
    errorBox.hidden = false;
    if (!(e instanceof DataError) && !(e instanceof NoWebGL2Error)) console.error(e);
    throw e;
  }
}

window.__garmisch = createTestApi(boot());
// A failed start is shown on the page; keep it from also surfacing as an unhandled rejection.
window.__garmisch.ready.catch(() => {});
