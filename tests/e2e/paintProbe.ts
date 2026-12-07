import type { Page } from '@playwright/test';
import { readFileSync } from 'node:fs';
import { inflateSync } from 'node:zlib';
import { MASK_SAMPLES, SDF_UNIT, SDF_ZERO } from '../../src/data/formats';
import { PAINT_FRAGMENT, PAINT_INFO_WIDTH } from '../../src/terrain/paint';

/**
 * Runs the terrain material's own paint stage (PAINT_FRAGMENT, terrainPaint) on a mask of our making, in the browser's
 * WebGL2, seen square from above, and reads back what it draws: the shader's code, its fetches and its filtering, not a
 * model of them. A blank page; the app is not loaded.
 *
 * The mask is one finest-level tile (5 m pixels; the node blends with no other level), its pixels given as an
 * infrastructure kind and a distance (m) each; no snow paint. pixelAt(c, r) is pixel (c, r), centred in the world at
 * (c + 0.5, r + 0.5) * 5 m from the tile's corner at (0, 0); c and r from 0 to 255.
 */
export interface ProbeMask {
  pixelAt(c: number, r: number): { kind: number; d: number };
}
/** The region drawn (world x0, z0 to x1, z1, m) on a w x h image, row 0 at z0: so a pixel spans (x1 - x0) / w m. */
export interface ProbeView {
  x0: number; z0: number; x1: number; z1: number; w: number; h: number;
  /** The camera's height above the ground (m): only how far away the paint is seen (the streets' reach). */
  height?: number;
}
/** What the paint drew: per image pixel, its colour (0 to 1, over white ground) and the infrastructure's cover. */
export interface ProbeImage { w: number; h: number; rgb: Float32Array; cover: Float32Array }

/** The mask's bytes as the tile file holds them (formats.ts), with the apron: kind in b1's high nibble, distance in b3. */
export function maskBytes(mask: ProbeMask): Uint8Array {
  const out = new Uint8Array(MASK_SAMPLES * MASK_SAMPLES * 4);
  for (let r = -1; r < MASK_SAMPLES - 1; r++) {
    for (let c = -1; c < MASK_SAMPLES - 1; c++) {
      const { kind, d } = mask.pixelAt(c, r);
      const o = ((r + 1) * MASK_SAMPLES + c + 1) * 4;
      out[o + 1] = kind << 4;
      out[o + 2] = 0;
      out[o + 3] = Math.min(255, Math.max(0, Math.round(d / SDF_UNIT) + SDF_ZERO));
    }
  }
  return out;
}

/**
 * The real finest masks (level 2, public/data/terrain/2, formats.ts) around world point (x, z) as a probe mask: the tile
 * of our making is the 256 x 256 pixels of the map's own grid whose middle lies nearest (x, z), read from whichever real
 * tiles hold them (none where no tile does: missing() counts the pixels so read). ox, oz: the world position of its
 * corner, so that world (x, z) lies at (x - ox, z - oz) in the probe's view.
 */
export function realMask(x: number, z: number, data = 'public/data'): { mask: ProbeMask; ox: number; oz: number; missing: () => number } {
  const [west, north, s, tile] = [-10240, -12800, 5, 1280];
  const ox = west + s * Math.round((x - 640 - west) / s);
  const oz = north + s * Math.round((z - 640 - north) / s);
  const tiles = new Map<string, Uint8Array | null>();
  const bytes = (tx: number, tz: number) => {
    const key = `${tx}_${tz}`;
    if (!tiles.has(key)) {
      try { tiles.set(key, inflateSync(readFileSync(`${data}/terrain/2/${key}.mask.zl`))); } catch { tiles.set(key, null); }
    }
    return tiles.get(key)!;
  };
  let missing = 0;
  return {
    // How many pixels drawn so far lay in no tile (the data is not there): a test reading none is not testing.
    ox, oz, missing: () => missing, mask: {
      pixelAt: (c, r) => {
        const wx = ox + s * (c + 0.5), wz = oz + s * (r + 0.5);
        const tx = Math.floor((wx - west) / tile), tz = Math.floor((wz - north) / tile);
        const b = bytes(tx, tz);
        if (!b) { missing++; return { kind: 0, d: -32 }; }
        const cc = Math.floor((wx - west - tx * tile) / s), rr = Math.floor((wz - north - tz * tile) / s);
        const o = ((rr + 1) * MASK_SAMPLES + cc + 1) * 4;
        return { kind: b[o + 1] >> 4, d: (b[o + 3] - SDF_ZERO) * SDF_UNIT };
      },
    },
  };
}

const VERTEX = `#version 300 es
in vec2 aPos;
uniform vec4 uRect;
uniform vec3 cameraPosition;
out vec3 vTerrainPos;
out vec3 vViewPosition;
out float vMorph;
flat out vec4 vMaskF;
flat out vec4 vMaskC;
flat out vec3 vMaskP;
void main() {
  vec2 t = aPos * 0.5 + 0.5;
  vec2 xz = mix(uRect.xy, uRect.zw, t);
  vTerrainPos = vec3(xz.x, 0.0, xz.y);
  vViewPosition = cameraPosition - vTerrainPos;
  vMorph = 0.0;
  vMaskF = vec4(0.0, 0.0, 0.0, 5.0);
  vMaskC = vMaskF;
  vMaskP = vec3(1.0, 1.0, 0.0);
  gl_Position = vec4(aPos, 0.0, 1.0);
}`;

/** The fragment program: the paint stage as the terrain material has it, and what it needs of the material around it. */
export function probeFragment(paint = PAINT_FRAGMENT, main = 'outColour = vec4(terrainPaint(vec3(1.0), vec3(0.0, 1.0, 0.0), 0.0), paintInfraCover);'): string {
  return `#version 300 es
#define varying in
precision highp float;
precision highp int;
precision highp sampler2DArray;
in vec3 vViewPosition;
in float vMorph;
in vec3 vTerrainPos;
uniform vec3 cameraPosition;
uniform float uNow;
float terrainNoise(vec2 p) { return 0.5; }
float terrainFbm(vec2 p) { return 0.5; }
${paint}
out vec4 outColour;
void main() {
  ${main}
}`;
}

/**
 * Draws the mask's paint over the view's region (see ProbeMask, ProbeView). The program is compiled once per page and
 * fragment (the paint stage takes seconds to compile in software GL) and kept on the page for the next call; the mask
 * and the image cross to and from the page as base64.
 */
export async function probePaint(page: Page, mask: ProbeMask, view: ProbeView, fragment = probeFragment()): Promise<ProbeImage> {
  const bytes = Buffer.from(maskBytes(mask)).toString('base64');
  const res = await page.evaluate(({ bytes, view, vertex, fragment, samples, infoWidth }) => {
    type Probe = { gl: WebGL2RenderingContext; progs: Map<string, WebGLProgram> };
    const W = window as unknown as { __paintProbe?: Probe };
    if (!W.__paintProbe) {
      const canvas = document.createElement('canvas');
      const gl = canvas.getContext('webgl2', { antialias: false })!;
      const masks = gl.createTexture();
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D_ARRAY, masks);
      gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
      const plain = (unit: number, w: number, internal: number, format: number, type: number, data: ArrayBufferView) => {
        const t = gl.createTexture();
        gl.activeTexture(gl.TEXTURE0 + unit);
        gl.bindTexture(gl.TEXTURE_2D, t);
        gl.texImage2D(gl.TEXTURE_2D, 0, internal, w, 1, 0, format, type, data);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
      };
      plain(1, infoWidth, gl.RGBA8, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array(infoWidth * 4));
      plain(2, 2, gl.RGBA32F, gl.RGBA, gl.FLOAT, new Float32Array(8));
      const buf = gl.createBuffer();
      gl.bindBuffer(gl.ARRAY_BUFFER, buf);
      gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW);
      gl.enableVertexAttribArray(0);
      gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
      gl.bindFramebuffer(gl.FRAMEBUFFER, gl.createFramebuffer());
      gl.bindRenderbuffer(gl.RENDERBUFFER, gl.createRenderbuffer());
      W.__paintProbe = { gl, progs: new Map() };
    }
    const { gl, progs } = W.__paintProbe;
    let prog = progs.get(fragment);
    if (!prog) {
      const compile = (type: number, src: string) => {
        const s = gl.createShader(type)!;
        gl.shaderSource(s, src);
        gl.compileShader(s);
        if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(s) ?? 'compile');
        return s;
      };
      prog = gl.createProgram()!;
      gl.attachShader(prog, compile(gl.VERTEX_SHADER, vertex));
      gl.attachShader(prog, compile(gl.FRAGMENT_SHADER, fragment));
      gl.bindAttribLocation(prog, 0, 'aPos');
      gl.linkProgram(prog);
      if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(prog) ?? 'link');
      progs.set(fragment, prog);
    }
    gl.useProgram(prog);
    const raw = atob(bytes);
    const data = new Uint8Array(raw.length);
    for (let i = 0; i < raw.length; i++) data[i] = raw.charCodeAt(i);
    gl.activeTexture(gl.TEXTURE0);
    gl.texImage3D(gl.TEXTURE_2D_ARRAY, 0, gl.RGBA8, samples, samples, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, data);
    const u = (n: string) => gl.getUniformLocation(prog, n);
    gl.uniform1i(u('uMasks'), 0);
    gl.uniform1i(u('uPaintInfo'), 1);
    gl.uniform1i(u('uFreeride'), 2);
    gl.uniform1i(u('uFreerideCount'), 0);
    gl.uniform1f(u('uPaintDetail'), 0);
    gl.uniform1f(u('uPaintNight'), 0);
    gl.uniform2f(u('uStreetReach'), 1e6, 2e6);
    gl.uniform1f(u('uNow'), 1e3);
    gl.uniform4f(u('uRect'), view.x0, view.z0, view.x1, view.z1);
    gl.uniform3f(u('cameraPosition'), 0.5 * (view.x0 + view.x1), view.height ?? 100, 0.5 * (view.z0 + view.z1));
    gl.renderbufferStorage(gl.RENDERBUFFER, gl.RGBA8, view.w, view.h);
    gl.framebufferRenderbuffer(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.RENDERBUFFER, gl.getParameter(gl.RENDERBUFFER_BINDING));
    gl.viewport(0, 0, view.w, view.h);
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
    const px = new Uint8Array(view.w * view.h * 4);
    gl.readPixels(0, 0, view.w, view.h, gl.RGBA, gl.UNSIGNED_BYTE, px);
    let out = '';
    for (let i = 0; i < px.length; i += 0x8000) out += String.fromCharCode(...px.subarray(i, i + 0x8000));
    return btoa(out);
  }, { bytes, view, vertex: VERTEX, fragment, samples: MASK_SAMPLES, infoWidth: PAINT_INFO_WIDTH });
  const px = Buffer.from(res, 'base64');
  const rgb = new Float32Array(view.w * view.h * 3);
  const cover = new Float32Array(view.w * view.h);
  // readPixels' row 0 is the bottom of the viewport, which the vertex program put at z0.
  for (let i = 0; i < view.w * view.h; i++) {
    for (let k = 0; k < 3; k++) rgb[i * 3 + k] = px[i * 4 + k] / 255;
    cover[i] = px[i * 4 + 3] / 255;
  }
  return { w: view.w, h: view.h, rgb, cover };
}
