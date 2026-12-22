// Boot: read the URL parameters, build the app and its controls, show them or explain why they cannot be shown.
import { App, DataError, NoWebGL2Error } from './app';
import { attachGestures } from './camera/gestures';
import { PRESETS, presetState, type PresetName } from './camera/mapCamera';
import type { MapFeatures } from './data/formats';
import { lateLive, type LiveMode } from './live/late';
import type { Quality } from './quality';
import { loadSnowClient } from './snow/client';
import { createTestApi } from './testApi';
import { createBackStack } from './ui/back';
import { createCard } from './ui/card';
import { createDiagnostics } from './ui/diagnostics';
import { createHud } from './ui/hud';
import { createLayerSettings } from './ui/layerSettings';
import { createLayersSheet } from './ui/layersSheet';
import { createLivePanel } from './ui/livePanel';
import { createOneOpen, type Openable } from './ui/oneOpen';
import { createSettings, storedLabels } from './ui/settings';
import { createSnowChip } from './ui/snowChip';
import { createTimeBar } from './ui/timeBar';
import { createWebcamCard } from './ui/webcamCard';
import './ui/styles.css';
import './ui/timeBar.css';
import './ui/live.css';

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
// The live client matches the resort's names to the map's features: the ones the app has read (none if it could not).
const liveFeatures = (features: MapFeatures | null) => () =>
  features ? Promise.resolve(features) : Promise.reject(new Error('data/features.json could not be loaded'));
// For tests: post=copy or post=target forces how post-processing gets the scene.
// The live sky's include from the start where a sky is likely: with live data (real or fixture), or for tests that will
// show a test sky (sky=1); otherwise it comes in when a sky first does (AppOptions.skyAtStart).
const skyAtStart = liveMode !== 'off' || params.get('sky') === '1';
const postParam = params.get('post');
const postPath = postParam === 'copy' || postParam === 'target' ? postParam : 'auto';
// For tests: still=1 is still mode (AppOptions.still); still=open opens in still mode, then runs the live loop from the
// first complete frame on (App.goLive): for tests about the live loop that are not about how it opens.
const stillParam = params.get('still');
// For tests: debug=cracks shows gaps in the terrain as magenta (see AppOptions.debug).
const debug = params.get('debug') === 'cracks' ? 'cracks' : null;
// For tests: shadows=off draws no shadows.
const shadows = params.get('shadows') !== 'off';
// For tests: labels=on|off shows or hides the name labels for this visit (not saved); otherwise the saved setting.
const labelsParam = params.get('labels');
const labelsOn = labelsParam === 'on' ? true : labelsParam === 'off' ? false : storedLabels();
// The live layers' switches and "Keep animating", as last chosen. Markers for the webcams only with live data, and (for
// tests, as the names) not with labels=off.
const layers = createLayerSettings();
const switches = () => ({ ...layers.get(), webcams: layers.get().webcams && labelsParam !== 'off' });
const loading = document.getElementById('loading')!;
const errorBox = document.getElementById('error')!;

function showError(message: string): void {
  loading.hidden = true;
  errorBox.textContent = message;
  errorBox.hidden = false;
}

/** The controls over the map: touch navigation, the HUD, the sheets, the cards and diagnostics. */
function startControls(app: App): void {
  const diag = params.get('diag') === '1';
  const card = createCard(app);
  // One sheet, panel or card at a time: whatever opens closes the others first. The time bar is not one of them: a card
  // stands above or beside it.
  const one = createOneOpen();
  const open = (o: Openable & { open(): void }) => { one.opening(o); o.open(); };
  const tapCard: Openable = { isOpen: () => card.isOpen(), close: () => card.hide() };
  const webcam = createWebcamCard(app);
  const diagnostics = createDiagnostics(app, diag);
  const settings = createSettings(app, { diag, onDiag: (on) => diagnostics.show(on), layers });
  createHud(app, { openSettings: () => open(settings), ...(liveMode === 'off' ? {} : { openLayers: () => open(sheet) }) });
  // The chips stand in the order they are made: the time, the snow, the live data.
  const timeBar = createTimeBar(app);
  createSnowChip(app, () => {
    one.opening(settings);
    settings.openAboutSnow();
  });
  const panel = createLivePanel(app, layers, { open: () => open(panel) });
  const sheet = createLayersSheet(layers, { openPanel: () => open(panel) });
  for (const o of [tapCard, webcam, settings, sheet, panel]) one.add(o);
  attachGestures(app.canvas, app, { onTap: (x, y) => {
    // A tap that stopped a play of the time does nothing else.
    if (timeBar.tookTouch()) return;
    const cams = app.webcamAt(x, y);
    one.opening(cams ? webcam : tapCard);
    if (cams) webcam.show(cams);
    else card.tapAt(x, y);
  } });
  // A touch of the map ends in a click on whatever now lies under the finger: a card it opened, or a bar or chip that made
  // way for one. Those take only the clicks that began on them (detail 0: from the keyboard).
  let onMap = false;
  document.addEventListener('pointerdown', (e) => { onMap = e.target === app.canvas; }, true);
  document.addEventListener('click', (e) => {
    if (!onMap || e.detail === 0 || e.target === app.canvas) return;
    e.preventDefault();
    e.stopPropagation();
  }, true);
  layers.onChange((s) => {
    app.setLayers(switches());
    app.live.settingsChanged();
    if (!s.webcams) webcam.close();
  });
  // Android Back: close the sheet, the panel or the card that is open, else the time bar; otherwise leave Back to the
  // system.
  const back = createBackStack();
  back.add(() => {
    if (!timeBar.isOpen()) return false;
    timeBar.close();
    return true;
  });
  back.add(() => one.back());
  window.garmischBack = () => back.handle();
}

async function boot(): Promise<App> {
  try {
    const app = await App.create(document.getElementById('map')!, { quality, still: stillParam === '1' || stillParam === 'open', time, postPath, debug, shadows, snow, skyAtStart,
      liveData: liveMode !== 'off',
      live: (ctx, features) => lateLive(liveMode, ctx, { features: liveFeatures(features), settings: () => layers.get() }),
      layers: switches(), keepAnimating: () => layers.get().keepAnimating, labels: { layer: document.getElementById('labels')!, on: labelsOn } });
    app.setCamera(presetState(view, app.hf, app.aspect));
    app.onContextChange((lost) => { loading.hidden = !lost; });
    await app.frame();
    // still=open: the first complete frame in still mode, then the live loop (see App.goLive).
    if (stillParam === 'open') app.goLive();
    loading.hidden = true;
    // The live data after the first frame (its runtime is loaded then): the map never waits for it, and it never fails
    // the start.
    void app.startLive();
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
