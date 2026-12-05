/**
 * The directions a tree's impostor is baked from, and which of them a view blends. Pure maths, no rendering imports;
 * frameWeightsGlsl() is the same choice for the shaders.
 *
 * Directions are given in the tree's own frame (before its yaw), pointing from the tree towards the viewer: azimuth
 * a measured from +z towards +x, elevation e above the horizon, dir = (cos e sin a, sin e, cos e cos a). Frames lie on
 * rows of equal elevation, from the horizon to straight down, each row with its own number of azimuths: many near the
 * horizon, where turning round a tree changes its picture most, few near the top, where neighbouring views differ
 * mostly by a turn of the picture, which the card's own orientation takes care of. Alternate rows are offset by half
 * an azimuth step. A view blends the two frames either side of its azimuth on the rows either side of its elevation,
 * bilinearly in eased fractions: each fraction crosses from 0 to 1 over the middle FRAME_BLEND_SPAN of its step
 * (smoothstep), so the weights change continuously with the view (orbiting or pitching never pops) while most views
 * show one or two frames, not four. Blending frames averages their coverage, which thins whatever does not line up in
 * them (a bare tree's twigs); the easing keeps that to the crossings. Straight down is the top row's single frame. Views from below the horizon (a tree high on a slope seen from the valley) use the horizon
 * row.
 *
 * Each frame is an orthographic picture of the tree's bounding sphere: right = (cos a, 0, −sin a) (horizontal), up =
 * dir × right (the tree's axis seen from the side; for the top frame, −z turned by the frame's azimuth).
 */

/** Rows of frames, from the horizon up. Their azimuths add up to the atlas's 8 x 8 slots. */
export const FRAME_ROWS: readonly { elevationDeg: number; azimuths: number }[] = [
  { elevationDeg: 0, azimuths: 16 },
  { elevationDeg: 12, azimuths: 16 },
  { elevationDeg: 25, azimuths: 12 },
  { elevationDeg: 40, azimuths: 9 },
  { elevationDeg: 56, azimuths: 6 },
  { elevationDeg: 73, azimuths: 4 },
  { elevationDeg: 90, azimuths: 1 },
];
/** Frames per side of a variant's square atlas. */
export const ATLAS_FRAMES_PER_SIDE = 8;
export const FRAME_COUNT = FRAME_ROWS.reduce((s, r) => s + r.azimuths, 0);
/** First frame of each row. */
const ROW_START = FRAME_ROWS.map((_, k) => FRAME_ROWS.slice(0, k).reduce((s, r) => s + r.azimuths, 0));
/** Azimuth offset of each row, in steps of its own azimuths. */
const rowOffset = (k: number) => (k % 2) * 0.5;

const DEG = Math.PI / 180;
const TWO_PI = 2 * Math.PI;

/** Share of each azimuth or elevation step over which a view crosses from one frame to the next. */
export const FRAME_BLEND_SPAN = 0.5;
const ease = (x: number) => {
  const u = Math.min(Math.max((x - 0.5) / FRAME_BLEND_SPAN + 0.5, 0), 1);
  return u * u * (3 - 2 * u);
};

export interface FrameWeights {
  /** Four frame indices (they may repeat: the top row has one frame) and their weights, summing to 1. */
  frames: [number, number, number, number];
  weights: [number, number, number, number];
}

export type Vec3 = [number, number, number];

/** Row and azimuth index of frame f. */
function rowOf(f: number): { row: number; index: number } {
  let row = FRAME_ROWS.length - 1;
  while (ROW_START[row] > f) row--;
  return { row, index: f - ROW_START[row] };
}

/** Frame f's direction towards the viewer, and its picture's right and up, in the tree's frame. */
export function frameBasis(f: number): { dir: Vec3; right: Vec3; up: Vec3 } {
  const { row, index } = rowOf(f);
  const e = FRAME_ROWS[row].elevationDeg * DEG;
  const a = ((index + rowOffset(row)) / FRAME_ROWS[row].azimuths) * TWO_PI;
  const dir: Vec3 = [Math.cos(e) * Math.sin(a), Math.sin(e), Math.cos(e) * Math.cos(a)];
  const right: Vec3 = [Math.cos(a), 0, -Math.sin(a)];
  const up: Vec3 = [dir[1] * right[2] - dir[2] * right[1], dir[2] * right[0] - dir[0] * right[2], dir[0] * right[1] - dir[1] * right[0]];
  return { dir, right, up };
}

/** Column and row of frame f's slot in the atlas (row 0 at the top of the image). */
export function frameSlot(f: number): [number, number] {
  return [f % ATLAS_FRAMES_PER_SIDE, Math.floor(f / ATLAS_FRAMES_PER_SIDE)];
}

/** The frames a view from direction (x, y, z) (towards the viewer, in the tree's frame, any length) blends. */
export function frameWeights(x: number, y: number, z: number): FrameWeights {
  const last = FRAME_ROWS.length - 1;
  const el = Math.min(Math.max(Math.atan2(y, Math.hypot(x, z)) / DEG, 0), 90);
  let az = Math.atan2(x, z);
  if (az < 0) az += TWO_PI;
  let row = 0;
  while (row < last - 1 && el >= FRAME_ROWS[row + 1].elevationDeg) row++;
  const t = ease(Math.min((el - FRAME_ROWS[row].elevationDeg) / (FRAME_ROWS[row + 1].elevationDeg - FRAME_ROWS[row].elevationDeg), 1));
  const pick = (k: number): [number, number, number] => {
    const n = FRAME_ROWS[k].azimuths;
    const u = (az / TWO_PI) * n - rowOffset(k);
    const i = Math.floor(u);
    const s = ease(u - i);
    const i0 = ((i % n) + n) % n;
    return [ROW_START[k] + i0, ROW_START[k] + ((i0 + 1) % n), s];
  };
  const [a0, a1, sa] = pick(row);
  const [b0, b1, sb] = pick(row + 1);
  return { frames: [a0, a1, b0, b1], weights: [(1 - t) * (1 - sa), (1 - t) * sa, t * (1 - sb), t * sb] };
}

/**
 * GLSL for frameWeights: `void treeFrames(vec3 d, out ivec4 frames, out vec4 weights)`, and `vec3 treeFrameDir(int f)`
 * etc. for the bases, all from FRAME_ROWS.
 */
export function frameWeightsGlsl(): string {
  const n = FRAME_ROWS.length;
  const f = (v: number) => v.toFixed(6);
  const arr = (vals: number[], type: string) => `${type}[${vals.length}](${vals.map((v) => (type === 'int' ? String(v) : f(v))).join(', ')})`;
  return /* glsl */ `
const int TREE_ROWS = ${n};
const float TREE_ROW_EL[${n}] = ${arr(FRAME_ROWS.map((r) => r.elevationDeg * DEG), 'float')};
const int TREE_ROW_N[${n}] = ${arr(FRAME_ROWS.map((r) => r.azimuths), 'int')};
const int TREE_ROW_START[${n}] = ${arr(ROW_START, 'int')};
const float TREE_ROW_OFFSET[${n}] = ${arr(FRAME_ROWS.map((_, k) => rowOffset(k)), 'float')};

float treeEase(float x) {
  return smoothstep(${f(0.5 - FRAME_BLEND_SPAN / 2)}, ${f(0.5 + FRAME_BLEND_SPAN / 2)}, x);
}

void treeRowPick(int k, float az, out int f0, out int f1, out float s) {
  float n = float(TREE_ROW_N[k]);
  float u = az / ${f(TWO_PI)} * n - TREE_ROW_OFFSET[k];
  float i = floor(u);
  s = treeEase(u - i);
  int i0 = int(mod(i, n));
  f0 = TREE_ROW_START[k] + i0;
  f1 = TREE_ROW_START[k] + int(mod(float(i0 + 1), n));
}

// The frames a view from direction d (towards the viewer, in the tree's frame) blends; see frames.ts.
void treeFrames(vec3 d, out ivec4 frames, out vec4 weights) {
  float el = clamp(atan(d.y, length(d.xz)), 0.0, ${f(Math.PI / 2)});
  float az = atan(d.x, d.z);
  if (az < 0.0) az += ${f(TWO_PI)};
  int row = 0;
  for (int k = 0; k < TREE_ROWS - 2; k++) if (el >= TREE_ROW_EL[k + 1]) row = k + 1;
  float t = treeEase(min((el - TREE_ROW_EL[row]) / (TREE_ROW_EL[row + 1] - TREE_ROW_EL[row]), 1.0));
  int a0; int a1; float sa; int b0; int b1; float sb;
  treeRowPick(row, az, a0, a1, sa);
  treeRowPick(row + 1, az, b0, b1, sb);
  frames = ivec4(a0, a1, b0, b1);
  weights = vec4((1.0 - t) * (1.0 - sa), (1.0 - t) * sa, t * (1.0 - sb), t * sb);
}

// Frame f's direction towards the viewer and its picture's right and up, in the tree's frame.
void treeFrameBasis(int f, out vec3 dir, out vec3 right, out vec3 up) {
  int row = 0;
  for (int k = 1; k < TREE_ROWS; k++) if (f >= TREE_ROW_START[k]) row = k;
  float e = TREE_ROW_EL[row];
  float a = (float(f - TREE_ROW_START[row]) + TREE_ROW_OFFSET[row]) / float(TREE_ROW_N[row]) * ${f(TWO_PI)};
  dir = vec3(cos(e) * sin(a), sin(e), cos(e) * cos(a));
  right = vec3(cos(a), 0.0, -sin(a));
  up = cross(dir, right);
}

// Column and row of frame f's slot in the atlas.
vec2 treeFrameSlot(int f) {
  return vec2(float(f % ${ATLAS_FRAMES_PER_SIDE}), float(f / ${ATLAS_FRAMES_PER_SIDE}));
}
`;
}
