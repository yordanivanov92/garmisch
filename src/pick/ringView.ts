/**
 * The ring round a picked hut or station: a closed ribbon of its own (two draw calls, only while something is
 * picked), independent of the terrain's shader.
 *
 * Shape: a circle in a plane through the centre's ground point that leans as the ground round it does (ringPlane, on
 * the logic grid, at most FOLLOW.maxTiltDeg): on a slope a circle lying on the slope, and an even ellipse on screen
 * whatever the ground does: a crag, a gorge's wall or a cliff edge cannot bend it out of shape. Its points follow the
 * terrain as drawn (TerrainRenderer.heightAt) over and under that plane by FOLLOW's metre at most (ringHeights), and are
 * drawn pulled towards the eye so the ground between two points never covers it; a wall that rises higher hides that
 * part, which the faint pass still shows.
 *
 * Look: a ribbon of constant width on screen (RING_PX: the ring colour inside a dark rim, antialiased), drawn twice:
 * faintly with no depth test (what a building or a ridge hides of it still shows, so the ring is never cut), then
 * fully where it is in view. Not lit, not hazed: it is a marker, read the same by day and night.
 */
import {
  BufferAttribute, BufferGeometry, Color, DoubleSide, Group, Mesh, ShaderMaterial, Vector2,
} from 'three';
import { PICK_COLOURS } from '../terrain/paint';

/** Points round the ring. */
export const RING_SEGMENTS = 256;
/** Half the ring's width and its rim's width, CSS pixels. */
export const RING_PX = { half: 1.6, rim: 1 } as const;
/** Its points stand this far over its plane, m, and are drawn this far nearer the eye (m, and per m of distance). */
const LIFT_M = 0.5;
const TOWARD_EYE = { m: 1.5, perM: 0.004 } as const;
/** How strongly the hidden part of the ring shows. */
const HIDDEN_OPACITY = 0.35;
/**
 * The ring follows the drawn ground over and under its plane by at most this, m (a small bump or hollow, never a crag:
 * more would bend it out of shape), its offsets smoothed over this many points each side; its plane leans at most this
 * steeply, degrees.
 */
const FOLLOW = { upM: 1, downM: 1, smooth: 10, maxTiltDeg: 35 } as const;

/** Circular moving average of v over 2w + 1 values. */
function circularMean(v: Float32Array, w: number): Float32Array {
  const n = v.length;
  const out = new Float32Array(n);
  for (let k = 0; k < n; k++) {
    let sum = 0;
    for (let j = -w; j <= w; j++) sum += v[(k + j + n) % n];
    out[k] = sum / (2 * w + 1);
  }
  return out;
}

/**
 * The plane the ring lies in: through the centre's ground point (cx, heightAt(cx, cz), cz), leaning as the ground
 * within r does (least squares over a 9 x 9 grid of the disc), at most FOLLOW.maxTiltDeg. Returns its height's
 * gradient (dy/dx, dy/dz) and the centre's height.
 */
export function ringPlane(cx: number, cz: number, r: number, heightAt: (x: number, z: number) => number): { gx: number; gz: number; y: number } {
  let sxx = 0, szz = 0, sxz = 0, sxy = 0, szy = 0, sy = 0, n = 0;
  const pts: [number, number, number][] = [];
  for (let i = -4; i <= 4; i++) {
    for (let j = -4; j <= 4; j++) {
      const dx = (i / 4) * r;
      const dz = (j / 4) * r;
      if (dx * dx + dz * dz > r * r) continue;
      pts.push([dx, dz, heightAt(cx + dx, cz + dz)]);
    }
  }
  for (const [, , y] of pts) { sy += y; n++; }
  const my = sy / n;
  for (const [dx, dz, y] of pts) {
    sxx += dx * dx; szz += dz * dz; sxz += dx * dz; sxy += dx * (y - my); szy += dz * (y - my);
  }
  // The grid is symmetric about the centre: the mean offsets are 0, so the 2 x 2 normal equations suffice.
  const det = sxx * szz - sxz * sxz;
  let gx = det > 1e-9 ? (sxy * szz - szy * sxz) / det : 0;
  let gz = det > 1e-9 ? (szy * sxx - sxy * sxz) / det : 0;
  const max = Math.tan((FOLLOW.maxTiltDeg * Math.PI) / 180);
  const g = Math.hypot(gx, gz);
  if (g > max) { gx *= max / g; gz *= max / g; }
  return { gx, gz, y: heightAt(cx, cz) };
}

/**
 * The ring as a circle of radius r in its plane round (cx, cz): n points, flat x, y, z (y on the plane), first along
 * the plane's level line.
 */
export function ringCircle(cx: number, cz: number, r: number, plane: { gx: number; gz: number; y: number }, n = RING_SEGMENTS): Float32Array {
  // The plane's level direction (u) and its steepest direction within the plane (v), unit vectors.
  const g = Math.hypot(plane.gx, plane.gz);
  const [lx, lz] = g > 1e-9 ? [-plane.gz / g, plane.gx / g] : [1, 0];
  const [sx, sz] = g > 1e-9 ? [plane.gx / g, plane.gz / g] : [0, 1];
  const vl = Math.hypot(1, g);
  const out = new Float32Array(3 * n);
  for (let k = 0; k < n; k++) {
    const a = (2 * Math.PI * k) / n;
    const cu = r * Math.cos(a);
    const cv = (r * Math.sin(a)) / vl;
    const x = cx + cu * lx + cv * sx;
    const z = cz + cu * lz + cv * sz;
    out[3 * k] = x;
    out[3 * k + 1] = plane.y + plane.gx * (x - cx) + plane.gz * (z - cz);
    out[3 * k + 2] = z;
  }
  return out;
}

/**
 * Heights along the ring: its plane's (planeY), moved towards the drawn ground (ground, NaN: not known) by at most
 * FOLLOW.upM up and FOLLOW.downM down, those offsets smoothed round the ring; then LIFT_M over.
 */
export function ringHeights(planeY: Float32Array, ground: Float32Array): Float32Array {
  const n = planeY.length;
  const off = new Float32Array(n);
  for (let k = 0; k < n; k++) {
    const d = ground[k] - planeY[k];
    off[k] = Number.isFinite(d) ? Math.max(-FOLLOW.downM, Math.min(FOLLOW.upM, d)) : 0;
  }
  const smooth = circularMean(off, FOLLOW.smooth);
  const out = new Float32Array(n);
  for (let k = 0; k < n; k++) out[k] = planeY[k] + smooth[k] + LIFT_M;
  return out;
}

const VERTEX = /* glsl */ `
attribute vec3 aPrev;
attribute vec3 aNext;
attribute float aSide;
uniform vec2 uResolution;
uniform float uHalf;
uniform float uRim;
varying float vEdge;
vec4 toClip(vec3 p) {
  // Pulled towards the eye: the ground between two of the ring's points never rises over it.
  vec3 toEye = cameraPosition - p;
  float d = length(toEye);
  return projectionMatrix * viewMatrix * vec4(p + toEye / max(d, 1e-3) * min(${TOWARD_EYE.m.toFixed(1)} + ${TOWARD_EYE.perM} * d, 0.5 * d), 1.0);
}
void main() {
  vec4 clip = toClip(position);
  vec2 half_ = 0.5 * uResolution;
  vec4 a = toClip(aPrev);
  vec4 b = toClip(aNext);
  vec2 dir = (b.xy / b.w - a.xy / a.w) * half_;
  dir = length(dir) > 1e-9 ? normalize(dir) : vec2(1.0, 0.0);
  float out_ = uHalf + uRim + 1.0;
  vEdge = aSide * out_;
  clip.xy += vec2(-dir.y, dir.x) * aSide * out_ / half_ * clip.w;
  gl_Position = clip;
}`;

const FRAGMENT = /* glsl */ `
uniform vec3 uRing;
uniform vec3 uRimColour;
uniform float uHalf;
uniform float uRim;
uniform float uOpacity;
varying float vEdge;
void main() {
  float e = abs(vEdge);
  float cover = clamp(uHalf + uRim + 0.5 - e, 0.0, 1.0);
  if (cover < 0.004) discard;
  gl_FragColor = vec4(mix(uRing, uRimColour, smoothstep(uHalf - 0.5, uHalf + 0.5, e)), cover * uOpacity);
  #include <colorspace_fragment>
}`;

function ringMaterial(depthTest: boolean, opacity: number, shared: Record<string, { value: unknown }>): ShaderMaterial {
  return new ShaderMaterial({
    uniforms: { ...shared, uOpacity: { value: opacity } },
    vertexShader: VERTEX, fragmentShader: FRAGMENT,
    // Both faces: a ribbon's winding on screen depends on which way it runs round.
    transparent: true, depthTest, depthWrite: false, toneMapped: false, side: DoubleSide,
  });
}

export class RingView {
  readonly object = new Group();
  private readonly geometry = new BufferGeometry();
  private readonly pos = new Float32Array(3 * 2 * RING_SEGMENTS);
  private readonly prev = new Float32Array(3 * 2 * RING_SEGMENTS);
  private readonly next = new Float32Array(3 * 2 * RING_SEGMENTS);
  private readonly uniforms = {
    uResolution: { value: new Vector2(1, 1) }, uHalf: { value: 1 }, uRim: { value: 1 },
    uRing: { value: new Color(PICK_COLOURS.ring) }, uRimColour: { value: new Color(PICK_COLOURS.rim) },
  };
  private readonly materials: ShaderMaterial[];
  /** The ring's circle in its plane (ringCircle) and what it was made for. */
  private circle: Float32Array | null = null;
  private circleFor = { x: NaN, z: NaN, r: NaN };

  constructor() {
    this.object.name = 'pick-ring';
    this.object.matrixAutoUpdate = false;
    this.object.visible = false;
    const side = new Float32Array(2 * RING_SEGMENTS);
    const index: number[] = [];
    for (let k = 0; k < RING_SEGMENTS; k++) {
      side[2 * k] = -1;
      side[2 * k + 1] = 1;
      const a = 2 * k;
      const b = 2 * ((k + 1) % RING_SEGMENTS);
      index.push(a, a + 1, b + 1, a, b + 1, b);
    }
    const g = this.geometry;
    g.setAttribute('position', new BufferAttribute(this.pos, 3));
    g.setAttribute('aPrev', new BufferAttribute(this.prev, 3));
    g.setAttribute('aNext', new BufferAttribute(this.next, 3));
    g.setAttribute('aSide', new BufferAttribute(side, 1));
    g.setIndex(index);
    this.materials = [ringMaterial(false, HIDDEN_OPACITY, this.uniforms), ringMaterial(true, 1, this.uniforms)];
    this.materials.forEach((m, i) => {
      const mesh = new Mesh(g, m);
      mesh.name = i === 0 ? 'pick-ring-hidden' : 'pick-ring';
      mesh.frustumCulled = false;
      mesh.matrixAutoUpdate = false;
      // After everything else, the cables included; the faint pass first.
      mesh.renderOrder = 2 + i;
      this.object.add(mesh);
    });
  }

  /**
   * Places the ring for this frame, or hides it (null): centre (x, z) and radius r, m; the ground of the logic grid
   * (its shape) and as drawn (its height); the drawing buffer's size and the device pixel ratio.
   */
  update(ring: { x: number; z: number; r: number } | null, ground: (x: number, z: number) => number,
    drawn: (x: number, z: number) => number, width: number, height: number, pixelRatio: number): void {
    this.object.visible = ring !== null;
    if (!ring) return;
    const f = this.circleFor;
    if (!this.circle || f.x !== ring.x || f.z !== ring.z || Math.abs(ring.r - f.r) > 0.01 * f.r) {
      this.circle = ringCircle(ring.x, ring.z, ring.r, ringPlane(ring.x, ring.z, ring.r, ground));
      this.circleFor = { ...ring };
    }
    const c = this.circle;
    const n = RING_SEGMENTS;
    const planeY = new Float32Array(n);
    const own = new Float32Array(n);
    for (let k = 0; k < n; k++) {
      planeY[k] = c[3 * k + 1];
      own[k] = drawn(c[3 * k], c[3 * k + 2]);
    }
    const y = ringHeights(planeY, own);
    const put = (arr: Float32Array, k: number, j: number) => {
      const o = 6 * k;
      const x = c[3 * j];
      const z = c[3 * j + 2];
      arr[o] = x; arr[o + 1] = y[j]; arr[o + 2] = z;
      arr[o + 3] = x; arr[o + 4] = y[j]; arr[o + 5] = z;
    };
    for (let k = 0; k < n; k++) {
      put(this.pos, k, k);
      put(this.prev, k, (k + n - 1) % n);
      put(this.next, k, (k + 1) % n);
    }
    for (const name of ['position', 'aPrev', 'aNext']) (this.geometry.getAttribute(name) as BufferAttribute).needsUpdate = true;
    this.uniforms.uResolution.value.set(width, height);
    this.uniforms.uHalf.value = RING_PX.half * pixelRatio;
    this.uniforms.uRim.value = RING_PX.rim * pixelRatio;
  }

  /** Triangles drawn this frame (both passes), 0 while hidden. */
  get triangles(): number {
    return this.object.visible ? 2 * 2 * RING_SEGMENTS : 0;
  }
}
