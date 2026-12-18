import { existsSync, readFileSync } from 'node:fs';
import type { Lift, LiftType, MapFeatures, Support } from '../../src/data/formats';

// Lifts for the lift tests: made-up ones, and the real map's (public/data/features.json) when it is there.

/** A lift along the given supports (x, z, groundY, height above ground); bottom and top are stations. */
export function lift(type: LiftType, supports: [number, number, number, number][], id = `lift:${type}`): Lift {
  const s: Support[] = supports.map(([x, z, groundY, h], i) => ({
    x, z, groundY, topY: groundY + h, kind: i === 0 || i === supports.length - 1 ? 'station' : 'pylon', osmId: null,
  }));
  let lengthM = 0;
  for (let i = 1; i < s.length; i++) lengthM += Math.hypot(s[i].x - s[i - 1].x, s[i].groundY - s[i - 1].groundY, s[i].z - s[i - 1].z);
  return { id, name: id, ref: null, type, occupancy: null, capacityPerHour: null, durationMin: null,
    path: s.flatMap((p) => [p.x, p.groundY, p.z]), supports: s, lengthM, riseM: s[s.length - 1].groundY - s[0].groundY,
    stationIds: [`${id}-a`, `${id}-b`] };
}

const FEATURES = new URL('../../public/data/features.json', import.meta.url);

/** The real map's lifts, or none where the baked map is not in public/data. */
export function realLifts(): Lift[] {
  return existsSync(FEATURES) ? (JSON.parse(readFileSync(FEATURES, 'utf8')) as MapFeatures).lifts : [];
}
