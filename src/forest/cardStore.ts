/**
 * A chunk's far cards on the graphics chip (forestView.ts): an InstancedMesh whose three instance attributes (its
 * matrix, 16 floats; its instanceColor, 3: rank, shade, seat; its window, treeInstance, 3: strip, from, to) are buffers
 * the forest owns. Each is made once, at the chunk's whole tree count, and empty (no bytes sent), and is written a range
 * of cards at a time (bufferSubData): a frame sends only the cards it wrote and the windows that changed, never a whole
 * buffer, and there is no copy of the cards in memory besides.
 *
 * Without a WebGL 2 context (the unit tests' renderer) the same attributes are arrays, written in place and sent by
 * three by their update ranges: what is written, and counted, is the same.
 */
import {
  GLBufferAttribute, InstancedBufferAttribute, type BufferAttribute, type InstancedMesh, type WebGLRenderer,
} from 'three';
import type { TreeAssets } from './trees/treeAssets';

/** Floats a card takes in each of its attributes: matrix, instanceColor, window. */
export const CARD_FLOATS = [16, 3, 3] as const;
/** Bytes a card takes on the graphics chip. */
export const CARD_BYTES = (16 + 3 + 3) * 4;

/** Which attribute: 0 the matrix, 1 the instanceColor, 2 the window. */
export type CardPart = 0 | 1 | 2;

export interface CardBuffers {
  readonly mesh: InstancedMesh;
  /** Cards it holds at most. */
  readonly capacity: number;
  /** Writes cards [from, from + n) of one attribute from src (n · CARD_FLOATS[part] floats). Returns the bytes sent. */
  write(part: CardPart, from: number, src: Float32Array, n: number): number;
  /** Copies the first n cards of another chunk's buffers into these (on the graphics chip: nothing is sent). */
  copyFrom(other: CardBuffers, n: number): void;
  /** Frees the mesh and its buffers. */
  dispose(): void;
  /** Its buffers, or its arrays where there is no context. */
  readonly store: WebGLBuffer[] | Float32Array[];
}

/** The WebGL 2 context the cards are written through, or null where there is none (unit tests). */
export function cardContext(renderer: WebGLRenderer): WebGL2RenderingContext | null {
  const gl = renderer.getContext() as Partial<WebGL2RenderingContext>;
  return typeof gl.bufferSubData === 'function' && typeof gl.createBuffer === 'function' ? gl as WebGL2RenderingContext : null;
}

/** Frees an InstancedMesh made by the tree assets: its own buffers only (treeAssets.ts: the rest are shared). */
export function releaseInstanced(m: InstancedMesh): void {
  const g = m.geometry;
  for (const name of Object.keys(g.attributes)) if (name !== 'treeInstance') g.deleteAttribute(name);
  g.setIndex(null);
  g.dispose();
  m.dispose();
}

/** A chunk's card mesh holding `capacity` cards, its buffers made empty (see the header). */
export function createCards(assets: TreeAssets, capacity: number, gl: WebGL2RenderingContext | null): CardBuffers {
  // (Made with no instances: its attributes are replaced below.)
  const mesh = assets.createImpostors(0);
  if (!gl) return arrayCards(mesh, capacity);
  const buffers: WebGLBuffer[] = [];
  const attrs = CARD_FLOATS.map((size) => {
    const b = gl.createBuffer()!;
    gl.bindBuffer(gl.ARRAY_BUFFER, b);
    gl.bufferData(gl.ARRAY_BUFFER, capacity * size * 4, gl.DYNAMIC_DRAW);
    buffers.push(b);
    const a = new GLBufferAttribute(b, gl.FLOAT, size, 4, capacity);
    // (three binds a GLBufferAttribute as an instanced one by these, as it does an InstancedBufferAttribute; the mesh's
    // dispose calls its attributes' dispose, and these buffers are deleted below, in the cards' dispose.)
    Object.assign(a, { isInstancedBufferAttribute: true, meshPerAttribute: 1, dispose() {} });
    return a;
  });
  gl.bindBuffer(gl.ARRAY_BUFFER, null);
  mesh.instanceMatrix = attrs[0] as unknown as InstancedBufferAttribute;
  mesh.instanceColor = attrs[1] as unknown as InstancedBufferAttribute;
  mesh.geometry.setAttribute('treeInstance', attrs[2] as unknown as BufferAttribute);
  return {
    mesh,
    capacity,
    write(part, from, src, n) {
      const size = CARD_FLOATS[part];
      gl.bindBuffer(gl.ARRAY_BUFFER, buffers[part]);
      gl.bufferSubData(gl.ARRAY_BUFFER, from * size * 4, src, 0, n * size);
      gl.bindBuffer(gl.ARRAY_BUFFER, null);
      return n * size * 4;
    },
    copyFrom(other, n) {
      const from = other.store as WebGLBuffer[];
      CARD_FLOATS.forEach((size, k) => {
        gl.bindBuffer(gl.COPY_READ_BUFFER, from[k]);
        gl.bindBuffer(gl.COPY_WRITE_BUFFER, buffers[k]);
        gl.copyBufferSubData(gl.COPY_READ_BUFFER, gl.COPY_WRITE_BUFFER, 0, 0, n * size * 4);
      });
      gl.bindBuffer(gl.COPY_READ_BUFFER, null);
      gl.bindBuffer(gl.COPY_WRITE_BUFFER, null);
    },
    store: buffers,
    dispose() {
      releaseInstanced(mesh);
      // (three deletes a buffer it has drawn from when the mesh goes; one never drawn it never knew.)
      for (const b of buffers) gl.deleteBuffer(b);
    },
  };
}

/** The same in arrays, sent by three by their update ranges (no WebGL 2 context). */
function arrayCards(mesh: InstancedMesh, capacity: number): CardBuffers {
  const attrs = CARD_FLOATS.map((size) => new InstancedBufferAttribute(new Float32Array(capacity * size), size));
  mesh.instanceMatrix = attrs[0];
  mesh.instanceColor = attrs[1];
  mesh.geometry.setAttribute('treeInstance', attrs[2]);
  return {
    mesh,
    capacity,
    write(part, from, src, n) {
      const a = attrs[part];
      const size = CARD_FLOATS[part];
      (a.array as Float32Array).set(src.subarray(0, n * size), from * size);
      a.addUpdateRange(from * size, n * size);
      a.needsUpdate = true;
      return n * size * 4;
    },
    copyFrom(other, n) {
      const from = other.store as Float32Array[];
      attrs.forEach((a, k) => {
        (a.array as Float32Array).set(from[k].subarray(0, n * CARD_FLOATS[k]));
        a.addUpdateRange(0, n * CARD_FLOATS[k]);
        a.needsUpdate = true;
      });
    },
    store: attrs.map((a) => a.array as Float32Array),
    dispose() {
      releaseInstanced(mesh);
    },
  };
}
