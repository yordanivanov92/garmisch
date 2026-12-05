import { Color } from 'three';
import { lightingFor } from '../../src/sky/sun';

/**
 * A paint colour as the map draws it on level open ground, in sRGB bytes: the albedo (#rrggbb) lit by the app's light for
 * a sun elevation (lightingFor: the sun or the moon, and the sky light), three's Lambert diffuse, its Neutral tone
 * mapping and the sRGB output. No shadow, sky openness or post grade: those change snow and paint alike.
 */
export function litColour(hex: string, sunElevationDeg: number): [number, number, number] {
  const l = lightingFor(Math.PI, (sunElevationDeg * Math.PI) / 180);
  const albedo = new Color(hex);
  const sun = new Color(l.sunColor);
  const sky = new Color(l.hemiSky);
  const cos = Math.max(0, l.lightDir.y);
  const lit = (a: number, s: number, h: number) => (a * (s * l.sunIntensity * cos + h * l.hemiIntensity)) / Math.PI;
  const rgb = [lit(albedo.r, sun.r, sky.r), lit(albedo.g, sun.g, sky.g), lit(albedo.b, sun.b, sky.b)];
  // three's NeutralToneMapping (exposure 1).
  const x = Math.min(...rgb);
  const offset = x < 0.08 ? x - 6.25 * x * x : 0.04;
  let c = rgb.map((v) => v - offset);
  const peak = Math.max(...c);
  const start = 0.8 - 0.04;
  if (peak >= start) {
    const d = 1 - start;
    const newPeak = 1 - (d * d) / (peak + d - start);
    c = c.map((v) => (v * newPeak) / peak);
    const g = 1 - 1 / (0.15 * (peak - newPeak) + 1);
    c = c.map((v) => v + (newPeak - v) * g);
  }
  const srgb = (v: number) => (v <= 0.0031308 ? 12.92 * v : 1.055 * v ** (1 / 2.4) - 0.055);
  return c.map((v) => Math.round(255 * srgb(Math.min(1, Math.max(0, v))))) as [number, number, number];
}

/** OKLab of an sRGB byte colour. */
export function oklab(c: readonly number[]): [number, number, number] {
  const [r, g, b] = c.map((v) => { const u = v / 255; return u <= 0.04045 ? u / 12.92 : ((u + 0.055) / 1.055) ** 2.4; });
  const l = Math.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b);
  const m = Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b);
  const s = Math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b);
  return [0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s, 1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s,
    0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s];
}

/** How far apart two sRGB byte colours look: the OKLab distance (about 0.02 is just noticeable). */
export function colourDistance(a: readonly number[], b: readonly number[]): number {
  const [p, q] = [oklab(a), oklab(b)];
  return Math.hypot(p[0] - q[0], p[1] - q[1], p[2] - q[2]);
}
