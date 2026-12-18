import { readFileSync } from 'node:fs';
import type { Page } from '@playwright/test';
import { clampState, presetState, type CameraState, type PresetName } from '../../src/camera/mapCamera';
import type { MapFeatures } from '../../src/data/formats';
import { hf } from '../unit/terrain';

// The review views of the real map (task 12), besides the four presets: the Kandahar close up, the town of Garmisch, the
// Eibsee, the railway and tracks at Farchant, and the classic preset at night. Used by budgets.spec, visual.spec,
// realData.spec and the grounding unit test; computed from the real map (public/data).

const DEG = Math.PI / 180;
/** Winter-solstice noon (UTC): the pictures' time. */
export const NOON = '2026-12-21T12:30:00Z';
export const NIGHT = '2026-12-21T22:00:00Z';

export type ReviewViewName = 'classic-close' | 'town' | 'eibsee' | 'farchant-tracks' | 'classic-night';
export interface ReviewView { state: CameraState; time?: string }

const features = JSON.parse(readFileSync(new URL('../../public/data/features.json', import.meta.url), 'utf8')) as MapFeatures;
const kandahar = features.pistes.find((p) => /Kandahar/.test(p.name));
if (!kandahar) throw new Error('features.json has no piste named Kandahar');

const at = (x: number, z: number, distance: number, azimuthDeg: number, tiltDeg: number): CameraState =>
  clampState({ tx: x, tz: z, distance, azimuth: azimuthDeg * DEG, tilt: tiltDeg * DEG }, hf);
const atLatLon = (lat: number, lon: number, distance: number, azimuthDeg: number, tiltDeg: number): CameraState => {
  const p = hf.proj.toWorld(lat, lon);
  return at(p.x, p.z, distance, azimuthDeg, tiltDeg);
};

/** The Kandahar piste: its label point (the target of classic-close). */
export const KANDAHAR = kandahar;

export const REVIEW_VIEWS: Record<ReviewViewName, ReviewView> = {
  'classic-close': { state: at(kandahar.label[0], kandahar.label[2], 700, 200, 35) },
  town: { state: atLatLon(47.4910, 11.0960, 1500, 200, 40) },
  eibsee: { state: atLatLon(47.4566, 10.9760, 2500, 200, 35) },
  'farchant-tracks': { state: atLatLon(47.5297, 11.1117, 1200, 180, 40) },
  'classic-night': { state: clampState(presetState('classic', hf), hf), time: NIGHT },
};

export const PRESET_NAMES: PresetName[] = ['overview', 'classic', 'zugspitze', 'farchant'];

/**
 * Opens a preset or review view in still mode (open() from helpers, with params) and waits until it is settled: a
 * preset (classic-night too) through the view parameter, the others by placing the camera after opening. A review
 * view's own time (classic-night's) comes before params.time; without either, noon.
 */
export async function openView(page: Page, open: (page: Page, params: Record<string, string>) => Promise<void>, name: string,
  params: Record<string, string>): Promise<void> {
  const preset = name === 'classic-night' ? 'classic' : name;
  const time = (REVIEW_VIEWS as Record<string, ReviewView>)[name]?.time ?? params.time ?? NOON;
  if ((PRESET_NAMES as string[]).includes(preset)) {
    await open(page, { still: '1', ...params, time, view: preset });
    return;
  }
  await open(page, { still: '1', ...params, time });
  await page.evaluate((cam) => { window.__garmisch.setCamera(cam); return window.__garmisch.settle(); }, REVIEW_VIEWS[name as ReviewViewName].state);
}
