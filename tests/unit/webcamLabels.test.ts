import { describe, expect, test } from 'vitest';
import { LABEL_RULES, LIFT_PARKING_PRIORITY, WEBCAM_MAX, placeLabels, type LabelCandidate, type PlaceOptions } from '../../src/labels/labelModel';
import { WEBCAM_GROUP_M, WEBCAM_TAP_PX, tappedWebcam, webcamCandidates, webcamGroups } from '../../src/labels/webcamLabels';
import { WEBCAMS } from '../../src/live/webcams';

const REAL = { W: 2048, H: 2560, mPerPx: 10, originE: 656240, originN: 5259800 };
const groups = webcamGroups(REAL, () => 1000);

describe('markers', () => {
  test('every camera on the map belongs to one marker; the summit\'s five share one', () => {
    expect(groups.flatMap((g) => g.cams.map((c) => c.id)).sort()).toEqual(WEBCAMS.map((c) => c.id).sort());
    expect(groups.find((g) => g.cams.some((c) => c.id === 'zugspitze'))!.cams).toHaveLength(5);
    expect(groups.find((g) => g.cams.some((c) => c.id === 'meilerhuette'))!.cams).toHaveLength(2);
    expect(groups.find((g) => g.cams.some((c) => c.id === 'kreuzeck'))!.cams).toHaveLength(1);
    // markers of their own are too far apart to be one
    for (const a of groups) for (const b of groups) if (a !== b) expect(Math.hypot(a.x - b.x, a.z - b.z)).toBeGreaterThan(WEBCAM_GROUP_M);
  });

  test('a camera off the map has no marker', () => {
    expect(webcamGroups({ ...REAL, W: 200, H: 200 }, () => 0).length).toBeLessThan(groups.length);
    expect(webcamGroups({ ...REAL, originE: 0, originN: 0 }, () => 0)).toEqual([]);
  });

  test('they give way to every name, and show only from near enough', () => {
    const c = webcamCandidates(groups);
    expect(c).toHaveLength(groups.length);
    expect(new Set(c.map((x) => x.id)).size).toBe(c.length);
    const names = [LABEL_RULES.lift, LABEL_RULES.hut, LABEL_RULES.piste, LABEL_RULES.hamlet, LABEL_RULES.parking].map((r) => r.priority);
    for (const x of c) {
      expect(x.priority).toBeLessThan(Math.min(...names, LIFT_PARKING_PRIORITY));
      expect(x.maxDistance).toBeLessThanOrEqual(LABEL_RULES.lift.distance);
    }
  });
});

const view = (o: Partial<PlaceOptions> = {}): PlaceOptions => ({
  project: (x, _y, z) => ({ x, y: z, visible: true }), distance: () => 100, occluded: () => false,
  measure: (_t, kind) => (kind === 'webcam' ? { w: 28, h: 28 } : { w: 80, h: 17 }),
  width: 412, height: 915, safe: { top: 0, right: 0, bottom: 0, left: 0 }, obstacles: [], max: 18, ...o,
});
const cand = (id: string, kind: LabelCandidate['kind'], x: number, z: number, priority: number): LabelCandidate =>
  ({ id, kind, text: id, x, y: 0, z, priority, maxDistance: 1000 });

describe('placing', () => {
  test('a marker hangs under its point, so the name standing over the same point stays', () => {
    const out = placeLabels([cand('cam', 'webcam', 200, 400, LABEL_RULES.webcam.priority), cand('peak', 'peak', 200, 400, 90)], view());
    expect(out.map((l) => l.id)).toEqual(['peak', 'cam']);
    expect(out[0].y + out[0].h).toBeLessThan(400);
    expect(out[1].y).toBeGreaterThan(400);
  });

  test('markers take no name\'s place: the names\' number is theirs, the markers have their own', () => {
    const names = Array.from({ length: 18 }, (_, i) => cand(`n${i}`, 'piste', 60 + 100 * (i % 3), 60 + 60 * Math.floor(i / 3), 45));
    const cams = Array.from({ length: 12 }, (_, i) => cand(`c${i}`, 'webcam', 60 + 100 * (i % 3), 500 + 60 * Math.floor(i / 3), LABEL_RULES.webcam.priority));
    const out = placeLabels([...cams, ...names], view());
    expect(out.filter((l) => l.kind === 'piste')).toHaveLength(18);
    expect(out.filter((l) => l.kind === 'webcam')).toHaveLength(WEBCAM_MAX);
    // a marker where a name stands gives way
    expect(placeLabels([cand('n', 'piste', 200, 420, 45), cand('c', 'webcam', 200, 385, 10)], view()).map((l) => l.id)).toEqual(['n']);
  });
});

test('a marker takes taps over a thumb\'s width, but never a tap on a name', () => {
  const cam = { id: 'webcam:a', kind: 'webcam', text: '', x: 100, y: 100, w: 28, h: 28 };
  const name = { id: 'lift:a', kind: 'lift', text: '', x: 130, y: 104, w: 80, h: 17 };
  expect(tappedWebcam([cam], 114, 114)).toBe('webcam:a');
  expect(tappedWebcam([cam], 114 - WEBCAM_TAP_PX / 2 + 0.5, 114)).toBe('webcam:a');
  expect(tappedWebcam([cam], 114 - WEBCAM_TAP_PX / 2 - 1, 114)).toBeNull();
  expect(tappedWebcam([cam, name], 134, 112)).toBeNull();
  expect(tappedWebcam([name], 134, 112)).toBeNull();
  // between two markers: the nearer
  expect(tappedWebcam([cam, { ...cam, id: 'webcam:b', x: 136 }], 135, 114)).toBe('webcam:b');
});
