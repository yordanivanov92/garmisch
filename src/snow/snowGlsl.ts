/**
 * The snow frames in the shaders: one include for every material that shows snow (terrain and its paint, trees, buildings,
 * lifts), over one set of uniforms they all share (SNOW_UNIFORMS; app.ts gives them to the SnowLayer, which fills them).
 * Until it does, and without frames, everything reads as deep snow: the map as drawn without the snow model.
 * uSnowModel alone says whether there is a model (0: none, and no frame is read); no quantity in a frame stands for that.
 *
 *   vec4 snowAt(vec2 xz)       natural water content, piste water content, new snow of the last 48 h, natural depth (mm) at
 *                              world (x, z): two texture reads (one while the mix is 0, none without a model). Works in the vertex stage too.
 *   float coverShare(float sweMm, float noise), treeSnow(freshMm), roofSnow(sweMm)
 *                              the drawing rule, cover.ts line for line.
 *   float coverDrawn(float sweMm, float noise, float soft)
 *                              coverShare with its patchy band narrowed to `soft` of its width about its middle: patches
 *                              with crisp edges close up (small soft), the share itself where a pixel spans many (1).
 *
 * A frame's codes are rounded up (frames.ts), which would raise the cover drawn round the threshold by up to 0.13; the
 * shader reads each code as the middle of the quantities it stands for (snowQuantity).
 */
import { COVER } from './cover';
import { FRAME_MAX } from './frames';
import { deepSnowUniforms, type SnowUniforms } from './snowLayer';

/** The one set of snow uniforms, shared by every material that takes the include. */
export const SNOW_UNIFORMS: SnowUniforms = deepSnowUniforms();

const f = (v: number): string => (Number.isInteger(v) ? v.toFixed(1) : String(+v.toFixed(6)));
/** The patchy band's middle and half width, in thresholds. */
const MIDDLE = (COVER.lo + COVER.hi) / 2;
const HALF = (COVER.hi - COVER.lo) / 2;

export const snowGlsl = /* glsl */ `
uniform sampler2D uSnowA;
uniform sampler2D uSnowB;
uniform float uSnowMix;
uniform float uSnowModel; // how far the snow model draws: 0 without frames, 1 with them
uniform vec4 uSnowRect;

// The quantity code / 255 stands for (its middle: codes are rounded up), for a channel of full scale top.
float snowQuantity(float code, float top) {
  float v = max(code - ${f(0.5 / 255)}, 0.0);
  return v * v * top;
}
vec4 snowDecode(vec4 c) {
  vec4 v = max(c - ${f(0.5 / 255)}, 0.0);
  return v * v * vec4(${f(FRAME_MAX.sweMm)}, ${f(FRAME_MAX.sweMm)}, ${f(FRAME_MAX.freshMm)}, ${f(FRAME_MAX.depthMm)});
}
vec4 snowAt(vec2 xz) {
  if (uSnowModel <= 0.0) return vec4(${f(FRAME_MAX.sweMm)}, ${f(FRAME_MAX.sweMm)}, ${f(FRAME_MAX.freshMm)}, ${f(FRAME_MAX.depthMm)});
  vec2 uv = (xz - uSnowRect.xy) * uSnowRect.zw;
  vec4 a = snowDecode(textureLod(uSnowA, uv, 0.0));
  if (uSnowMix <= 0.0) return a;
  return mix(a, snowDecode(textureLod(uSnowB, uv, 0.0)), uSnowMix);
}

float coverDrawn(float sweMm, float noise, float soft) {
  float T = ${f(COVER.thresholdMm)} * (0.5 + clamp(noise, 0.0, 1.0));
  return max(smoothstep((${f(MIDDLE)} - ${f(HALF)} * soft) * T, (${f(MIDDLE)} + ${f(HALF)} * soft) * T, sweMm),
    smoothstep(${f(0.6 * COVER.deepMm)}, ${f(COVER.deepMm)}, sweMm));
}
float coverShare(float sweMm, float noise) { return coverDrawn(sweMm, noise, 1.0); }
float treeSnow(float freshMm) { return smoothstep(${f(COVER.freshOnTreesFromMm)}, ${f(COVER.freshOnTreesFullMm)}, freshMm); }
float roofSnow(float sweMm) { return smoothstep(${f(COVER.roofFromMm)}, ${f(COVER.roofFullMm)}, sweMm); }
`;
