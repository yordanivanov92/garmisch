/** Whether a tap meets a building: the drawn meshes (BuildingView.meshesMade) against the tap's ray. */
import { Raycaster, type Intersection, type Mesh } from 'three';

/** Distance from origin along dir (a unit vector) to the first building the shown meshes hold there, m; Infinity: none. */
export function buildingDistance(meshes: readonly Mesh[], origin: readonly [number, number, number], dir: readonly [number, number, number]): number {
  const ray = new Raycaster();
  ray.ray.origin.set(...origin);
  ray.ray.direction.set(...dir);
  const hits: Intersection[] = [];
  for (const m of meshes) if (m.visible) m.raycast(ray, hits);
  return hits.reduce((d, h) => Math.min(d, h.distance), Infinity);
}
