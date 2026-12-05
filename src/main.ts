// Boot: read the URL parameters, build the app and its controls, show them or explain why they cannot be shown.
import { App, DataError, NoWebGL2Error } from './app';
import { attachGestures } from './camera/gestures';
import { PRESETS, presetState, type PresetName } from './camera/mapCamera';
import { loadFeatures } from './data/load';
import { mapNames } from './live/names';
import { createLive, type LiveMode } from './live/start';
import type { Quality } from './quality';
import { loadSnowClient } from './snow/client';
import { createTestApi } from './testApi';
import { createBackStack } from './ui/back';
import { createDiagnostics } from './ui/diagnostics';
import { createHud } from './ui/hud';
import { createSettings } from './ui/settings';
import './ui/styles.css';

const MESSAGES = {
  data: 'Map data could not be loaded.',
  webgl: 'This phone cannot show the 3D map (WebGL 2 is missing).',
  other: 'The 3D map could not start.',
  stopped: 'The 3D map stopped. Close and reopen the app.',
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

const time = startTime();
// snow=off|baked|live (default live): baked shows the baked state only, with no request leaving the app.
const snowParam = params.get('snow');
const snow = loadSnowClient(snowParam === 'off' || snowParam === 'baked' ? snowParam : 'live');
// live=off|fixture|on (default on): fixture answers every live source inside the page at a fixed clock, no network.
const liveParam = params.get('live');
const liveMode: LiveMode = liveParam === 'off' || liveParam === 'fixture' ? liveParam : 'on';
// The live client matches the resort's names to the map's features (the HTTP cache makes this second read free).
// MERGE: take the app's features once 2B Task 5 has landed
const liveNames = () => loadFeatures().then(mapNames);
// For tests: post=copy or post=target forces how post-processing gets the scene.
const postParam = params.get('post');
const postPath = postParam === 'copy' || postParam === 'target' ? postParam : 'auto';
// For tests: debug=cracks shows gaps in the terrain as magenta (see AppOptions.debug).
const debug = params.get('debug') === 'cracks' ? 'cracks' : null;
// For tests: shadows=off draws no shadows.
const shadows = params.get('shadows') !== 'off';
const loading = document.getElementById('loading')!;
const errorBox = document.getElementById('error')!;

function showError(message: string): void {
  loading.hidden = true;
  errorBox.textContent = message;
  errorBox.hidden = false;
}

/** The controls over the map: touch navigation, the HUD, the settings sheet and diagnostics. */
function startControls(app: App): void {
  const diag = params.get('diag') === '1';
  attachGestures(app.canvas, app);
  const diagnostics = createDiagnostics(app, diag);
  const settings = createSettings(app, { time, diag, onDiag: (on) => diagnostics.show(on) });
  createHud(app, { openSettings: () => settings.open() });
  // Android Back: close the settings sheet if it is open; otherwise leave Back to the system.
  const back = createBackStack();
  back.add(() => {
    if (!settings.isOpen()) return false;
    settings.close();
    return true;
  });
  window.garmischBack = () => back.handle();
}

async function boot(): Promise<App> {
  try {
    const app = await App.create(document.getElementById('map')!, { quality, still: params.get('still') === '1', time, postPath, debug, shadows, snow,
      live: (ctx) => createLive(liveMode, ctx, { names: liveNames }) });
    app.setCamera(presetState(view, app.hf));
    app.onContextChange((lost) => { loading.hidden = !lost; });
    await app.frame();
    loading.hidden = true;
    // The live data after the first frame: the map never waits for it, and it never fails the start.
    void app.live.start();
    // From here on a frame that throws stops the loop: say so rather than leave a frozen map.
    app.onFailure(() => showError(MESSAGES.stopped));
    startControls(app);
    return app;
  } catch (e) {
    showError(e instanceof DataError ? MESSAGES.data : e instanceof NoWebGL2Error ? MESSAGES.webgl : MESSAGES.other);
    if (!(e instanceof DataError) && !(e instanceof NoWebGL2Error)) console.error(e);
    throw e;
  }
}

// A long press would open the browser's menu over the map.
document.addEventListener('contextmenu', (e) => e.preventDefault());

window.__garmisch = createTestApi(boot());
// A failed start is shown on the page; keep it from also surfacing as an unhandled rejection.
window.__garmisch.ready.catch(() => {});
