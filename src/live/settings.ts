/**
 * The live layers' switches and "Keep animating", and what they start as. In a module of its own, with nothing else, so
 * that the controls can use them without the live core in the main bundle (client.ts re-exports them).
 */
export interface LiveSettings { clouds: boolean; precipitation: boolean; status: boolean; busyness: boolean; carParks: boolean; webcams: boolean; keepAnimating: boolean }
export const LIVE_DEFAULTS: LiveSettings = Object.freeze({
  clouds: true, precipitation: true, status: true, busyness: true, carParks: true, webcams: true, keepAnimating: false,
});
