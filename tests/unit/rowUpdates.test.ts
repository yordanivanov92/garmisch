import { BufferAttribute, BufferGeometry, DataTexture, MeshBasicMaterial, RGBAFormat, UnsignedByteType, Vector4, type WebGLRenderer } from 'three';
import { WebGLProperties } from 'three/src/renderers/webgl/WebGLProperties.js';
import { WebGLTextures } from 'three/src/renderers/webgl/WebGLTextures.js';
import { expect, test } from 'vitest';
import { RowBatchedMesh, RowUpdates } from '../../src/rowUpdates';

// Textures that go up by the rows that changed (src/rowUpdates.ts): three's update ranges, one per changed row, handed
// over just before the draw that uploads them, and only where the texture is already on the graphics chip in this
// context and waits for an upload: its first upload (and its first after a lost context is restored) is whole.

/** three's per-texture properties as the renderer keeps them: on the chip or not, and the version uploaded. */
function fakeRenderer() {
  const props = new Map<unknown, { __webglTexture?: unknown; __version?: number }>();
  const renderer = { properties: { get: (t: unknown) => props.get(t) ?? {} } } as unknown as WebGLRenderer;
  /** As three's upload leaves it: on the chip at the texture's version; its ranges consumed. */
  const upload = (t: DataTexture) => {
    props.set(t, { __webglTexture: {}, __version: t.version });
    t.clearUpdateRanges();
  };
  /** A lost context, restored: nothing on the chip. */
  const restore = () => props.clear();
  return { renderer, upload, restore };
}

const texture = () => new DataTexture(new Uint8Array(8 * 4 * 4), 8, 4, RGBAFormat, UnsignedByteType);

test('marked rows go up as one range each; a texture not on the chip yet, or restored, goes up whole', () => {
  const { renderer, upload, restore } = fakeRenderer();
  const t = texture();
  const rows = new RowUpdates();
  // Not on the chip: whole.
  rows.mark(t, 9);
  rows.flush(renderer, t);
  expect(t.updateRanges).toEqual([]);
  upload(t);
  // On the chip: texels 3 (row 0), 9 and 10 (row 1), 30 (row 3), and a run across rows 1 and 2: rows 0 to 3, each once.
  const v = t.version;
  rows.mark(t, 3);
  rows.mark(t, 9);
  rows.mark(t, 10);
  rows.mark(t, 30);
  expect(t.version).toBeGreaterThan(v);
  rows.flush(renderer, t);
  expect(t.updateRanges).toEqual([0, 1, 3].map((r) => ({ start: 4 * 8 * r, count: 4 * 8 })));
  upload(t);
  rows.mark(t, 12, 8);
  rows.flush(renderer, t);
  expect(t.updateRanges).toEqual([1, 2].map((r) => ({ start: 4 * 8 * r, count: 4 * 8 })));
  upload(t);
  // Sent whole meanwhile (initTexture): nothing left over for a later upload.
  rows.mark(t, 5);
  upload(t);
  rows.flush(renderer, t);
  expect(t.updateRanges).toEqual([]);
  // A lost context restored: whole again, ranges or not.
  rows.mark(t, 20);
  restore();
  rows.flush(renderer, t);
  expect(t.updateRanges).toEqual([]);
  // Marks are cleared by a flush: the next one hands over only what was marked since.
  upload(t);
  rows.mark(t, 0);
  rows.flush(renderer, t);
  upload(t);
  rows.mark(t, 31);
  rows.flush(renderer, t);
  expect(t.updateRanges).toEqual([{ start: 4 * 8 * 3, count: 4 * 8 }]);
});

test('a batched mesh\'s instances mark their rows: an instance added, its matrix and its colour; its colours are there from the start', () => {
  const template = new BufferGeometry();
  template.setAttribute('position', new BufferAttribute(new Float32Array(0), 3));
  const mesh = new RowBatchedMesh(100, 30, 0, new MeshBasicMaterial(), template);
  const [matrices, , colours] = mesh.instanceTextures() as DataTexture[];
  expect(colours, 'the colours texture, made with the mesh').toBeDefined();
  const { renderer, upload } = fakeRenderer();
  for (const t of mesh.instanceTextures()) upload(t);
  const g = new BufferGeometry();
  g.setAttribute('position', new BufferAttribute(new Float32Array(9), 3));
  const geometry = mesh.addGeometry(g);
  const ids = Array.from({ length: 40 }, () => mesh.addInstance(geometry));
  expect(ids[0]).toBe(0);
  mesh.setColorAt(ids[39], new Vector4(0.5, 0, 0, 1));
  // (the flush before a draw)
  (mesh as unknown as { flush(r: WebGLRenderer): void }).flush(renderer);
  // matrices: 4 texels an instance, 20 a row (the texture is 20 x 20): instances 0 to 39 fill rows 0 to 7
  expect(matrices.image.width).toBe(20);
  expect(matrices.updateRanges.map((r) => r.start / (4 * 20))).toEqual([0, 1, 2, 3, 4, 5, 6, 7]);
  // colours: 1 texel an instance, 10 a row: rows 0 to 3
  expect(colours.updateRanges.map((r) => r.start / (4 * 10))).toEqual([0, 1, 2, 3]);
});

// three merges a texture's update ranges before it sends them, and sends what is left as one row each (height 1): a
// range that crossed into the next row would be sent as one row too wide. Ours are whole rows, so rows next to each
// other touch: they must stay a range each. three's own uploader (0.187's WebGLTextures.updateTexture), its graphics
// calls recorded: a three that merged across rows, or read the ranges otherwise, fails here before it draws wrong.
test('three sends each marked row as a row of its own, rows next to each other included', () => {
  const sent: { x: number; y: number; width: number; height: number; skip: number[] }[] = [];
  const unpack: Record<string, number> = {};
  /** Anything asked of the graphics context: its constants by name, its calls doing nothing. */
  const gl = new Proxy({}, { get: (_, name) => (/^[A-Z0-9_]+$/.test(String(name)) ? name : () => null) });
  const state = new Proxy({
    pixelStorei: (name: string, v: number) => { unpack[name] = v; },
    getParameter: (name: string) => unpack[name] ?? 0,
    texSubImage2D: (_target: unknown, _level: number, x: number, y: number, width: number, height: number) => {
      sent.push({ x, y, width, height, skip: [unpack.UNPACK_SKIP_PIXELS ?? 0, unpack.UNPACK_SKIP_ROWS ?? 0, unpack.UNPACK_ROW_LENGTH ?? 0] });
    },
  } as Record<string, unknown>, { get: (o, name) => o[String(name)] ?? (() => null) });
  const properties = new WebGLProperties();
  const textures = new (WebGLTextures as unknown as new (...a: unknown[]) => { setTexture2D(t: DataTexture, slot: number): void })(
    gl, { has: () => false }, state, properties, { maxTextureSize: 4096 }, { convert: () => 1 }, { memory: { textures: 0 } });
  const renderer = { properties } as unknown as WebGLRenderer;
  const t = texture();
  const rows = new RowUpdates();
  // The first upload is whole.
  rows.mark(t, 0);
  rows.flush(renderer, t);
  textures.setTexture2D(t, 0);
  expect(sent.map((s) => [s.y, s.height])).toEqual([[0, 4]]);
  sent.length = 0;
  // Rows 0, 1 and 3: each sent as itself, from its own place in the data.
  rows.mark(t, 3);
  rows.mark(t, 9);
  rows.mark(t, 30);
  rows.flush(renderer, t);
  textures.setTexture2D(t, 0);
  expect(sent).toEqual([0, 1, 3].map((r) => ({ x: 0, y: r, width: 8, height: 1, skip: [0, r, 8] })));
});
