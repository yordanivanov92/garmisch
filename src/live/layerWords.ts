/**
 * The live core's words that the controls in the main bundle show: the clouds' label, the notices that are fixed
 * sentences, and the sources' credits. Kept in a module of their own, with nothing else (as busyWords.ts), so that the
 * layers sheet, the live panel and the settings' credits need no part of the core; the modules they belong to
 * (sky.ts, engine.ts, resort.ts, webcams.ts) re-export them.
 */

/** What the clouds are, wherever they are named. */
export const CLOUDS_LABEL = 'Clouds: reconstructed from station reports';

/** The notices that are fixed sentences (the others name an age or a time). */
export const NOTICES = Object.freeze({
  radarUnavailable: 'Rain radar unavailable',
  weatherUnavailable: 'Weather report unavailable',
  liftsUnavailable: 'Lift status unavailable',
  parkingUnavailable: 'Parking status unavailable',
  cloudBaseUnavailable: 'Cloud base unavailable',
  /** Some data's time is ahead of the device clock, or the clock moved back: ages are not known. */
  clockDiffers: "Device clock differs from the data's time",
  /** The live runtime could not be loaded or started (LiveClient.failed); never in a snapshot. */
  liveFailed: 'Live data cannot be shown',
});

export const CLOUD_BASE_CREDIT = 'Deutscher Wetterdienst (DWD), CC BY 4.0';
export const STATUS_CREDIT = 'Lift, piste and parking status: zugspitze.de (Bayerische Zugspitzbahn)';
export const WEBCAM_CREDIT = 'www.foto-webcam.eu';
