/**
 * Runs in headless Chromium (bakeImpostors.ts serves it through Vite): renders each tree variant's mesh, as the app
 * ships it (assets/treeMeshes.zl, read by the app's own loader), from every impostor frame direction (frames.ts), with
 * the app's own surface functions (treeMaterials.ts SURFACE_GLSL), and returns the frames' channels: the frame-space
 * normal (hemi-octahedral), the snow catch, coverage, brightness / 2, needle-ness and depth (the nearest surface's
 * distance from the bounding sphere's centre towards the viewer, over the radius, as 0.5 + 0.5 x that). Each frame is
 * rendered at SUPERSAMPLE times
 * its size and averaged down: coverage is the share of covered samples, the other channels the mean over covered
 * samples.
 */
import {
  ClampToEdgeWrapping, DataTexture, DoubleSide, LinearFilter, LinearMipmapLinearFilter, Mesh, NoColorSpace, OrthographicCamera,
  RedFormat, RepeatWrapping, Scene, ShaderMaterial, Vector2, Vector3, WebGLRenderer, WebGLRenderTarget,
} from 'three';
import { FRAME_COUNT, frameBasis } from '../../../src/forest/trees/frames';
import { boxMipChain, coverageMipChain } from '../../../src/forest/trees/mips';
import { loadTreeMeshData } from '../../../src/forest/trees/treeAssetData';
import { MESHES_URL, treeMeshGeometry } from '../../../src/forest/trees/treeAssets';
import { FRAME_PX } from '../../../src/forest/trees/textureMemory';
import { TREE_VARIANTS } from '../../../src/forest/trees/variants';
import { createTreeUniforms, FRAME_CONTENT, HEMI_OCT_GLSL, SURFACE_GLSL, TREE_ALPHA_CUT } from '../../../src/forest/trees/treeMaterials';

export const SUPERSAMPLE = 4;

const VERTEX = /* glsl */ `
attribute vec3 treeVertex;
varying vec3 vObjPos;
varying vec3 vObjNormal;
varying vec3 vTreeVertex;
varying vec2 vUv;
void main() {
  vObjPos = position;
  vObjNormal = normal;
  vTreeVertex = treeVertex;
  vUv = uv;
  gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
}`;

const FRAGMENT = /* glsl */ `
${SURFACE_GLSL}
${HEMI_OCT_GLSL}
uniform sampler2D uTreeNeedleMask;
uniform sampler2D uTreeBarkTex;
uniform vec3 uFrameRight;
uniform vec3 uFrameUp;
uniform vec3 uFrameDir;
uniform vec2 uSphere;
uniform int uPass;
varying vec3 vObjPos;
varying vec3 vObjNormal;
varying vec3 vTreeVertex;
varying vec2 vUv;
void main() {
  bool leaf = vTreeVertex.z > 0.5;
  if (leaf && texture2D(uTreeNeedleMask, vUv).r < ${TREE_ALPHA_CUT.toFixed(3)}) discard;
  float shade = vTreeVertex.x * treeOcclusionShade(vTreeVertex.y);
  float bright = leaf ? shade : 2.0 * texture2D(uTreeBarkTex, vUv).r * shade;
  // The normal turned to the viewer, as the mesh lights it.
  vec3 n = normalize(vObjNormal) * (gl_FrontFacing ? 1.0 : -1.0);
  vec3 nf = vec3(dot(n, uFrameRight), dot(n, uFrameUp), dot(n, uFrameDir));
  gl_FragColor = uPass == 0 ? vec4(treeHemiOctEncode(nf), treeSnowCatch(n, vObjPos, bright), 1.0)
    : vec4(0.5 * bright, leaf ? 1.0 : 0.0, 0.5 + 0.5 * dot(vObjPos - vec3(0.0, uSphere.x, 0.0), uFrameDir) / uSphere.y, 1.0);
}`;

function r8(levels: { data: Uint8Array; width: number; height: number }[], repeat: boolean): DataTexture {
  const t = new DataTexture(levels[0].data, levels[0].width, levels[0].height, RedFormat);
  t.mipmaps = levels as unknown as ImageData[];
  t.minFilter = LinearMipmapLinearFilter;
  t.magFilter = LinearFilter;
  t.wrapS = t.wrapT = repeat ? RepeatWrapping : ClampToEdgeWrapping;
  t.generateMipmaps = false;
  t.colorSpace = NoColorSpace;
  t.unpackAlignment = 1;
  t.needsUpdate = true;
  return t;
}

const toBase64 = (b: Uint8Array) => {
  let s = '';
  for (let i = 0; i < b.length; i += 0x8000) s += String.fromCharCode(...b.subarray(i, i + 0x8000));
  return btoa(s);
};

async function bakeVariant(index: number): Promise<{ name: string; a: string; b: string }> {
  const data = await loadTreeMeshData(MESHES_URL);
  const v = data.variants[index];
  // A variant with a middle level (the bare tree) shows that level on its card: the card takes over from it on screen,
  // so the two must show the same limbs (its full mesh's finer twigs are under a pixel by then). Framed by v's sphere,
  // which the runtime places the card with.
  const middle = TREE_VARIANTS.findIndex((t) => t.middleOf === index);
  const shape = middle >= 0 ? data.variants[middle] : v;
  const renderer = new WebGLRenderer({ antialias: false, preserveDrawingBuffer: false });
  const S = FRAME_PX * SUPERSAMPLE;
  renderer.setSize(S, S);
  const target = new WebGLRenderTarget(S, S, { depthBuffer: true });
  target.texture.colorSpace = NoColorSpace;

  const n = data.needleMask.size;
  const rgba = new Uint8Array(n * n * 4);
  for (let i = 0; i < n * n; i++) rgba[i * 4 + 3] = data.needleMask.data[i];
  const needle = r8(coverageMipChain({ a: rgba, b: null, width: n, height: n }, n, Math.log2(n))
    .map((l) => ({ data: Uint8Array.from({ length: l.width * l.height }, (_, i) => l.a[i * 4 + 3]), width: l.width, height: l.height })), false);
  const bark = r8(boxMipChain(data.bark[shape.barkIndex].data, data.bark[shape.barkIndex].size), true);
  const material = new ShaderMaterial({
    vertexShader: VERTEX, fragmentShader: FRAGMENT, side: DoubleSide,
    uniforms: {
      ...createTreeUniforms(), uTreeNeedleMask: { value: needle }, uTreeBarkTex: { value: bark },
      uFrameRight: { value: new Vector3() }, uFrameUp: { value: new Vector3() }, uFrameDir: { value: new Vector3() }, uPass: { value: 0 },
      uSphere: { value: new Vector2(v.sphereCentreY, v.sphereRadius) },
    },
  });
  const scene = new Scene();
  scene.add(new Mesh(treeMeshGeometry(shape), material));
  const half = v.sphereRadius / FRAME_CONTENT;
  const camera = new OrthographicCamera(-half, half, half, -half, 0.01, 10);
  const centre = new Vector3(0, v.sphereCentreY, 0);
  const F = FRAME_PX;
  const outA = new Uint8Array(FRAME_COUNT * F * F * 4);
  const outB = new Uint8Array(FRAME_COUNT * F * F * 3);
  const pass = [new Uint8Array(S * S * 4), new Uint8Array(S * S * 4)];
  renderer.setClearColor(0x000000, 0);
  for (let f = 0; f < FRAME_COUNT; f++) {
    const { dir, right, up } = frameBasis(f);
    camera.position.set(centre.x + dir[0] * 4, centre.y + dir[1] * 4, centre.z + dir[2] * 4);
    camera.up.set(up[0], up[1], up[2]);
    camera.lookAt(centre);
    camera.updateMatrixWorld();
    material.uniforms.uFrameRight.value.set(...right);
    material.uniforms.uFrameUp.value.set(...up);
    material.uniforms.uFrameDir.value.set(...dir);
    for (let p = 0; p < 2; p++) {
      material.uniforms.uPass.value = p;
      renderer.setRenderTarget(target);
      renderer.clear();
      renderer.render(scene, camera);
      renderer.readRenderTargetPixels(target, 0, 0, S, S, pass[p]);
    }
    // Average each SUPERSAMPLE² block; rows from the bottom (the frame's -up side) as WebGL reads them.
    for (let y = 0; y < F; y++) {
      for (let x = 0; x < F; x++) {
        let cov = 0;
        const sum = [0, 0, 0, 0, 0, 0];
        for (let j = 0; j < SUPERSAMPLE; j++) {
          for (let i = 0; i < SUPERSAMPLE; i++) {
            const o = ((y * SUPERSAMPLE + j) * S + x * SUPERSAMPLE + i) * 4;
            if (pass[0][o + 3] === 0) continue;
            cov++;
            sum[0] += pass[0][o]; sum[1] += pass[0][o + 1]; sum[2] += pass[0][o + 2]; sum[3] += pass[1][o]; sum[4] += pass[1][o + 1]; sum[5] += pass[1][o + 2];
          }
        }
        const o = (f * F * F + y * F + x);
        if (cov > 0) {
          outA[o * 4] = Math.round(sum[0] / cov);
          outA[o * 4 + 1] = Math.round(sum[1] / cov);
          outA[o * 4 + 2] = Math.round(sum[2] / cov);
          for (let k = 0; k < 3; k++) outB[o * 3 + k] = Math.round(sum[3 + k] / cov);
        }
        outA[o * 4 + 3] = Math.round((cov / (SUPERSAMPLE * SUPERSAMPLE)) * 255);
      }
    }
  }
  renderer.setRenderTarget(null);
  renderer.dispose();
  target.dispose();
  return { name: v.name, a: toBase64(outA), b: toBase64(outB) };
}

(window as unknown as { bakeVariant: typeof bakeVariant; bakeReady: boolean }).bakeVariant = bakeVariant;
(window as unknown as { bakeReady: boolean }).bakeReady = true;
