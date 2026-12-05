/**
 * The terrain's vertex program, shared by the colour material and the shadow caster's depth material. It places one
 * vertex of an instanced node grid exactly as cdlod.ts's nodeHeightAt does: the grid vertex morphs towards its parent's
 * grid (odd vertices slide onto their even neighbour by the morph of vertexMorph), then takes the height of its data
 * tile and of its parent's data tile where it now is, blended by the morph at that point. Heights are read with
 * texelFetch from the R16UI height array (decimetres) and blended by hand, bilinear as tileHeight is: no hardware
 * filtering, no half floats.
 *
 * The node grid (see terrainRenderer.ts) has (grid + 1)² surface vertices and one skirt ring: a top and a bottom vertex
 * under every edge vertex. `position` holds (i, j, side): grid column and row, and 0 for the surface, 1..4 for the top
 * and 5..8 for the bottom of the skirt below the north, east, south or west edge. On a side that lies on the map
 * boundary the skirt is the block's wall: its bottom drops to the floor. Elsewhere it stays on the edge, and its
 * triangles have no area.
 */
import { FADE_SECONDS } from './cdlod';

/**
 * Per-instance attributes, one node each (terrainRenderer.ts writes them):
 * - aNode: x0, z0, size, mapEdge bits (N 1, E 2, S 4, W 8)
 * - aMorph: the level's range, morph start, edge ramp width, and the node's bornAt (s)
 * - aEdge: edgeMorph N, E, S, W; aCorner: cornerMorph NE, SE, SW, NW
 * - aData, aParent: texture layer, sample column and row of the node's north-west corner in that tile, and samples
 *   per grid cell
 */
export const CDLOD_NORMAL_PARS = /* glsl */ `
uniform highp sampler2DArray uNormals;
// Unit normal at sample coordinates f of a tile layer: east and south components stored as RG, the up one rebuilt.
vec3 cdlodDecodeNormal(vec2 rg) {
  vec2 xz = rg * 2.0 - 1.0;
  return vec3(xz.x, sqrt(max(1.0 - dot(xz, xz), 0.0)), xz.y);
}
vec2 cdlodNormalUv(vec2 f) { return (f + 1.5) / 259.0; }
`;

/** Vertex declarations; with CDLOD_NORMALS defined (and CDLOD_NORMAL_PARS before it) it also sets cdlodNormal. */
export const CDLOD_VERTEX_PARS = /* glsl */ `
uniform highp usampler2DArray uHeights;
uniform vec3 uEye;
uniform float uEyeLift;
uniform float uNow;
uniform float uGrid;
uniform float uFloorY;
attribute vec4 aNode;
attribute vec4 aMorph;
attribute vec4 aEdge;
attribute vec4 aCorner;
attribute vec4 aData;
attribute vec4 aParent;
varying vec3 vTerrainPos;
// Sample coordinates of the fragment in the data and parent tiles, and their layers.
varying vec2 vDataSample;
varying vec2 vParentSample;
flat varying vec2 vLayers;
// The morph the heights were blended with (normals blend with it the same way).
varying float vMorph;
// 1 on the map's wall, with the wall's outward normal.
flat varying float vWall;
flat varying vec3 vWallNormal;

// The vertex's normal: the tiles' normals blended as the heights are, or the wall's.
vec3 cdlodNormal = vec3(0.0, 1.0, 0.0);

float cdlodClamp01(float v) { return clamp(v, 0.0, 1.0); }

// vertexMorph of cdlod.ts at world (x, z) = p.
float cdlodMorph(vec2 p) {
  float r = aMorph.x;
  float s = aMorph.y;
  vec2 d = abs(p - uEye.xz);
  float h = max(d.x, d.y);
  float m = cdlodClamp01((sqrt(h * h + uEyeLift * uEyeLift) - s) / (r - s));
  float w = aMorph.z;
  float tn = (p.y - aNode.y) / w;
  float te = (aNode.x + aNode.z - p.x) / w;
  float ts = (aNode.y + aNode.z - p.y) / w;
  float tw = (p.x - aNode.x) / w;
  m = max(m, aEdge.x * cdlodClamp01(1.0 - tn));
  m = max(m, aEdge.y * cdlodClamp01(1.0 - te));
  m = max(m, aEdge.z * cdlodClamp01(1.0 - ts));
  m = max(m, aEdge.w * cdlodClamp01(1.0 - tw));
  m = max(m, aCorner.x * cdlodClamp01(1.0 - max(te, tn)));
  m = max(m, aCorner.y * cdlodClamp01(1.0 - max(te, ts)));
  m = max(m, aCorner.z * cdlodClamp01(1.0 - max(tw, ts)));
  m = max(m, aCorner.w * cdlodClamp01(1.0 - max(tw, tn)));
  return max(m, cdlodClamp01(1.0 - (uNow - aMorph.w) / ${FADE_SECONDS.toFixed(3)}));
}

// tileHeight of cdlod.ts: metres at sample coordinates f (column, row) of a tile layer.
float cdlodHeight(float layer, vec2 f) {
  vec2 c = clamp(floor(f), 0.0, 255.0);
  vec2 uv = f - c;
  ivec3 b = ivec3(int(c.x) + 1, int(c.y) + 1, int(layer + 0.5));
  float h00 = float(texelFetch(uHeights, b, 0).r);
  float h10 = float(texelFetch(uHeights, b + ivec3(1, 0, 0), 0).r);
  float h01 = float(texelFetch(uHeights, b + ivec3(0, 1, 0), 0).r);
  float h11 = float(texelFetch(uHeights, b + ivec3(1, 1, 0), 0).r);
  float top = h00 + (h10 - h00) * uv.x;
  float bottom = h01 + (h11 - h01) * uv.x;
  return (top + (bottom - top) * uv.y) / 10.0;
}

// The vertex in world space; sets the varyings.
vec3 cdlodVertex() {
  vec2 grid = position.xy;
  float side = position.z;
  float cell = aNode.z / uGrid;
  float m = cdlodMorph(aNode.xy + grid * cell);
  vec2 odd = mod(grid, 2.0);
  vec2 g = grid - odd * m;
  vec2 p = aNode.xy + g * cell;
  float mh = odd.x + odd.y > 0.0 ? cdlodMorph(p) : m;
  vDataSample = aData.yz + g * aData.w;
  vParentSample = aParent.yz + g * aParent.w;
  vLayers = vec2(aData.x, aParent.x);
  vMorph = mh;
  float hd = cdlodHeight(aData.x, vDataSample);
  float hp = cdlodHeight(aParent.x, vParentSample);
  float y = hd + (hp - hd) * mh;
  vWall = 0.0;
  vWallNormal = vec3(0.0, 1.0, 0.0);
  if (side > 0.5) {
    // Skirt: sides 1..4 are the top and 5..8 the bottom of the skirt below the N, E, S and W edge.
    int k = (int(side + 0.5) - 1) % 4;
    if ((int(aNode.w + 0.5) & (1 << k)) != 0) {
      vWall = 1.0;
      if (side > 4.5) y = uFloorY;
    }
    vWallNormal = k == 0 ? vec3(0.0, 0.0, -1.0) : k == 1 ? vec3(1.0, 0.0, 0.0) : k == 2 ? vec3(0.0, 0.0, 1.0) : vec3(-1.0, 0.0, 0.0);
  }
  #ifdef CDLOD_NORMALS
  vec3 nd = cdlodDecodeNormal(textureLod(uNormals, vec3(cdlodNormalUv(vDataSample), aData.x), 0.0).rg);
  vec3 np = cdlodDecodeNormal(textureLod(uNormals, vec3(cdlodNormalUv(vParentSample), aParent.x), 0.0).rg);
  cdlodNormal = vWall > 0.5 ? vWallNormal : normalize(mix(nd, np, mh));
  #endif
  vTerrainPos = vec3(p.x, y, p.y);
  return vTerrainPos;
}
`;

/**
 * The shadow caster's grid is coarser than the surface it shades: across a gully its flat cells lie above the real
 * ground and would shade the gully's own floor, most visibly under the grazing moon. The caster therefore sits this
 * fraction of a grid cell below the surface it stands for.
 */
export const CASTER_DROP = 0.25;

/** Replaces three's begin_vertex in the shadow caster's depth material, in world space. */
export const CDLOD_BEGIN_VERTEX = /* glsl */ `
vec3 transformed = cdlodVertex();
transformed.y -= ${CASTER_DROP.toFixed(3)} * aNode.z / uGrid;
`;

/** Replace three's beginnormal_vertex and begin_vertex in a lit material (CDLOD_NORMALS defined). */
export const CDLOD_BEGIN_NORMAL_LIT = /* glsl */ `
vec3 cdlodWorld = cdlodVertex();
vec3 objectNormal = cdlodNormal;
`;
export const CDLOD_BEGIN_VERTEX_LIT = /* glsl */ `
vec3 transformed = cdlodWorld;
`;

/** Fragment declarations matching CDLOD_VERTEX_PARS's varyings. */
export const CDLOD_FRAGMENT_PARS = /* glsl */ `
varying vec3 vTerrainPos;
varying vec2 vDataSample;
varying vec2 vParentSample;
flat varying vec2 vLayers;
varying float vMorph;
flat varying float vWall;
flat varying vec3 vWallNormal;
`;

/** The per-node instance attributes and their sizes, in the order terrainRenderer.ts packs them. */
export const CDLOD_INSTANCE_ATTRIBUTES = ['aNode', 'aMorph', 'aEdge', 'aCorner', 'aData', 'aParent'] as const;
