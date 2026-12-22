/**
 * The on-screen controls over the map: the three preset views, the compass, the settings and the layers button; and the
 * row the chips stand in (#hud-chips: the time, ui/timeBar.ts, first).
 */
import type { App } from '../app';
import { flyTo, isMoving } from '../camera/flyTo';
import { presetState, sameView, type PresetName } from '../camera/mapCamera';

const BUTTONS: { name: Exclude<PresetName, 'overview'>; label: string }[] = [
  { name: 'classic', label: 'Classic' },
  { name: 'zugspitze', label: 'Zugspitze' },
  { name: 'farchant', label: 'Farchant' },
];

/** An eight-toothed gear with a hole, centred in a 24 x 24 box. */
function gearPath(): string {
  const teeth = 8;
  const outer = 10;
  const root = 7.4;
  const pt = (r: number, deg: number) => {
    const a = (deg * Math.PI) / 180;
    return `${(12 + r * Math.cos(a)).toFixed(2)} ${(12 + r * Math.sin(a)).toFixed(2)}`;
  };
  const parts: string[] = [];
  for (let i = 0; i < teeth; i++) {
    const c = (i * 360) / teeth;
    parts.push(`${i === 0 ? 'M' : 'L'}${pt(root, c - 15)}`, `L${pt(outer, c - 9)}`, `L${pt(outer, c + 9)}`, `L${pt(root, c + 15)}`);
  }
  const hole = 3.2;
  return `${parts.join(' ')} Z M${12 + hole} 12 A${hole} ${hole} 0 1 0 ${12 - hole} 12 A${hole} ${hole} 0 1 0 ${12 + hole} 12 Z`;
}

const GEAR = `<svg viewBox="0 0 24 24" width="24" height="24" aria-hidden="true">
  <path d="${gearPath()}" fill="currentColor" fill-rule="evenodd" stroke="currentColor" stroke-width="1.2" stroke-linejoin="round"/>
</svg>`;

/** Three sheets one over another: the live layers. */
const LAYERS = `<svg viewBox="0 0 24 24" width="24" height="24" aria-hidden="true">
  <path d="M12 3 L21 8 L12 13 L3 8 Z" fill="currentColor" stroke="currentColor" stroke-width="1.4" stroke-linejoin="round"/>
  <path d="M3 12.2 L12 17.2 L21 12.2 M3 16.4 L12 21.4 L21 16.4" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/>
</svg>`;

/** A compass needle: red half to the north, slate half to the south, pivot in the middle. */
const NEEDLE = `<svg class="needle" viewBox="-16 -16 32 32" width="36" height="36" aria-hidden="true">
  <path d="M0 -13 L4.6 0 L-4.6 0 Z" fill="#e0453a" stroke="#e0453a" stroke-width="1" stroke-linejoin="round"/>
  <path d="M0 13 L4.6 0 L-4.6 0 Z" fill="#8494a8" stroke="#8494a8" stroke-width="1" stroke-linejoin="round"/>
  <circle r="1.9" fill="#fff"/>
</svg>`;

/** Builds the controls and keeps the compass and the selected view in step with the camera. */
export function createHud(app: App, opts: { openSettings: () => void; /** The layers sheet; none (and no button) without live data. */ openLayers?: () => void }): void {
  const hud = document.createElement('div');
  hud.id = 'hud';
  hud.innerHTML = `
    <div id="hud-chips"></div>
    <div class="hud-corner">
      <button id="open-settings" class="round" type="button" aria-label="Settings" aria-haspopup="dialog">${GEAR}</button>
      <button id="compass" class="round" type="button" aria-label="Turn north up">${NEEDLE}</button>
      ${opts.openLayers ? `<button id="open-layers" class="round" type="button" aria-label="Layers" aria-haspopup="dialog">${LAYERS}</button>` : ''}
    </div>
    <nav class="presets" aria-label="Views">
      ${BUTTONS.map((b) => `<button id="go-${b.name}" type="button" aria-pressed="false"><span>${b.label}</span></button>`).join('')}
    </nav>`;
  document.body.appendChild(hud);
  // The diagnostics stand below the chips, however many rows they take (styles.css #diag).
  const chips = hud.querySelector<HTMLElement>('#hud-chips')!;
  new ResizeObserver(() => {
    const h = chips.offsetHeight;
    document.documentElement.style.setProperty('--chips-height', `${h > 0 ? h + 6 : 0}px`);
  }).observe(chips);

  const needle = hud.querySelector<SVGElement>('.needle')!;
  const buttons = new Map(BUTTONS.map((b) => [b.name, hud.querySelector<HTMLButtonElement>(`#go-${b.name}`)!]));
  // Each view upright and on its side (a preset may be framed differently on its side): a button flies to the one for
  // the view's shape now, and is shown selected at either.
  const upright = new Map(BUTTONS.map((b) => [b.name, presetState(b.name, app.hf)]));
  const wide = new Map(BUTTONS.map((b) => [b.name, presetState(b.name, app.hf, 2)]));
  let active: PresetName | null = null;
  let shownAzimuth = NaN;

  const select = (name: PresetName | null) => {
    if (name === active) return;
    active = name;
    for (const [n, el] of buttons) el.setAttribute('aria-pressed', String(n === name));
  };

  const update = () => {
    const cam = app.camera;
    if (cam.azimuth !== shownAzimuth) {
      shownAzimuth = cam.azimuth;
      // The needle points north: on screen, north is turned back by the azimuth.
      needle.style.transform = `rotate(${-cam.azimuth}rad)`;
    }
    // While a flight is on its way the button pressed stays selected; otherwise the selected
    // button is the view the camera is at, if any.
    if (!isMoving(app)) select(BUTTONS.find((b) => sameView(cam, upright.get(b.name)!) || sameView(cam, wide.get(b.name)!))?.name ?? null);
  };

  for (const [name, el] of buttons) {
    el.addEventListener('click', () => {
      select(name);
      void flyTo(app, (app.aspect > 1 ? wide : upright).get(name)!);
    });
  }
  hud.querySelector('#compass')!.addEventListener('click', () => {
    void flyTo(app, { ...app.camera, azimuth: 0 });
  });
  hud.querySelector('#open-settings')!.addEventListener('click', opts.openSettings);
  if (opts.openLayers) hud.querySelector('#open-layers')!.addEventListener('click', opts.openLayers);
  app.onFrame(update);
  update();
}
