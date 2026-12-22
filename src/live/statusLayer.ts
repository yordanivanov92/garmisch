/**
 * The resort's status on the map: which lifts stand still, which pistes are closed and which car parks are full. It
 * reads the live client's status (LiveClient.status) through the one rule (shown.ts) and hands it to what draws it: the
 * lifts (lifts/liftRun.ts), the pistes' paint (paint.ts, the paint-info table), the car parks' labels; the app writes
 * the labels' texts and the cards from it.
 *
 * Unknown (switched off, nothing in yet, an old or refused page, a lift the page does not name) is drawn as if there
 * were no status at all, with no mark.
 *
 * update() runs on the client's tick (once a second) and asks for a frame only when something shown changed; step()
 * runs in every frame and fades the pistes' paint over PISTE_FADE_S, then rests.
 */
import type { MapFeatures } from '../data/formats';
import { parkingCandidates } from '../labels/labelModel';
import { paintIdsOf, type PickHit } from '../pick/pick';
import { PISTE_CLOSED_STEPS } from '../terrain/paint';
import type { LiveClient } from './client';
import { shownIn, type Shown, type StatusKind } from './shown';
import { statusCard } from './statusText';

export type { Shown } from './shown';
/** A car-park label's badge while the car-park layer is on. */
export type ParkingMark = 'free' | 'full' | 'unknown';

/** What the layer draws with (the app). */
export interface StatusHost {
  readonly features: MapFeatures | null;
  readonly liftView: { setShown(liftId: string, shown: Shown): void };
  readonly terrainView: { setClosed(paintIds: readonly number[], step: number): void };
  /** The badges of the car-park labels, by label id; those left out are as without a status. */
  setParkingMarks(marks: ReadonlyMap<string, ParkingMark>): void;
  requestFrame(): void;
}

/** Seconds a piste's paint takes to turn grey, and back. */
const PISTE_FADE_S = 1;

interface PistePaint { id: string; paintIds: number[]; closed: boolean; /** How far it has turned, 0..1, and as drawn. */ share: number; step: number }

export class StatusLayer {
  private readonly lifts: { id: string; shown: Shown }[];
  private readonly pistes: PistePaint[];
  /** Per station: its lifts, once by name (a lift of two sections meets itself at the station between them). */
  private readonly stations = new Map<string, { id: string; name: string }[]>();
  private readonly parking: { id: string; name: string; lots: readonly string[] }[];
  private marks = '';

  constructor(private readonly app: StatusHost, private readonly client: Pick<LiveClient, 'status'>) {
    const f = app.features;
    this.lifts = (f?.lifts ?? []).map((l) => ({ id: l.id, shown: 'unknown' }));
    this.pistes = f ? f.pistes.map((p) => ({ id: p.id, paintIds: paintIdsOf({ kind: 'piste', id: p.id }, f), closed: false, share: 0, step: 0 })) : [];
    for (const s of f?.stations ?? []) {
      const lifts: { id: string; name: string }[] = [];
      for (const id of s.liftIds) {
        const name = f!.lifts.find((l) => l.id === id)?.name;
        if (name && !lifts.some((l) => l.name === name)) lifts.push({ id, name });
      }
      if (lifts.length > 0) this.stations.set(s.id, lifts);
    }
    this.parking = f ? parkingCandidates(f).map((c) => ({ id: c.id, name: c.text.replace(/^P /, ''), lots: c.lots ?? [c.id] })) : [];
  }

  /** What a lift, a piste or a car park (its map id) is shown as now. */
  shown(kind: StatusKind, id: string): Shown {
    return shownIn(this.client.status(), kind, id);
  }

  /** Takes the status as of the client's last tick; asks for a frame if anything drawn changes. */
  update(): void {
    const status = this.client.status();
    let changed = false;
    for (const l of this.lifts) {
      const shown = shownIn(status, 'lift', l.id);
      if (shown === l.shown) continue;
      l.shown = shown;
      this.app.liftView.setShown(l.id, shown);
      changed = true;
    }
    for (const p of this.pistes) {
      const closed = shownIn(status, 'piste', p.id) === 'closed';
      if (closed === p.closed) continue;
      p.closed = closed;
      changed = true;
    }
    const marks = new Map<string, ParkingMark>();
    if (status?.carParksOn) for (const p of this.parking) marks.set(p.id, MARK[this.lotsShown(p.lots)]);
    const key = [...marks].join();
    if (key !== this.marks) {
      this.marks = key;
      this.app.setParkingMarks(marks);
    }
    if (changed) this.app.requestFrame();
  }

  /** Moves the pistes' paint on by a frame's dt (s; Infinity: at once); whether it is still on the way. */
  step(dt: number): boolean {
    let changing = false;
    for (const p of this.pistes) {
      const to = p.closed ? 1 : 0;
      if (p.share === to) continue;
      const by = Math.max(0, dt) / PISTE_FADE_S;
      p.share = to === 1 ? Math.min(1, p.share + by) : Math.max(0, p.share - by);
      const step = Math.round(p.share * PISTE_CLOSED_STEPS);
      if (step !== p.step) {
        p.step = step;
        this.app.terrainView.setClosed(p.paintIds, step);
      }
      changing ||= p.share !== to;
    }
    return changing;
  }

  /** The status lines of a picked feature's card (a station's: each of its lifts by name); null for what has no status, and
   *  while the status is switched off. */
  card(kind: PickHit['kind'], id: string): { facts: string[]; credit: string | null } | null {
    const status = this.client.status();
    if (!status) return null;
    if (kind === 'lift' || kind === 'piste') {
      return statusCard(kind, shownIn(status, kind, id), (kind === 'lift' ? status.lifts : status.pistes).get(id), status.facilities.ageMs);
    }
    if (kind === 'station') {
      const lifts = this.stations.get(id);
      if (!lifts) return null;
      const cards = lifts.map((l) => ({ name: l.name, ...statusCard('lift', shownIn(status, 'lift', l.id), status.lifts.get(l.id), status.facilities.ageMs) }));
      return { facts: cards.map((c) => `${c.name}: ${c.facts.join(' · ')}`), credit: cards.find((c) => c.credit)?.credit ?? null };
    }
    if (kind !== 'carPark' || !status.carParksOn) return null;
    const lots = this.parking.find((p) => p.id === id)?.lots ?? [id];
    const shown = this.lotsShown(lots);
    const lot = lots.find((q) => shownIn(status, 'carPark', q) === shown);
    return statusCard(kind, shown, lot === undefined ? undefined : status.carParks.get(lot), status.parking.ageMs);
  }

  /** A car park's name as its label gives it (label id), without the P; null where it has no label. */
  parkingName(id: string): string | null {
    return this.parking.find((p) => p.id === id)?.name ?? null;
  }

  /** The lots of one label together: room in any is room; else full where any is known to be. */
  private lotsShown(lots: readonly string[]): Shown {
    const all = lots.map((id) => this.shown('carPark', id));
    return all.find((s) => s === 'open' || s === 'limited') ?? all.find((s) => s === 'closed') ?? 'unknown';
  }
}

const MARK: Record<Shown, ParkingMark> = { open: 'free', limited: 'free', closed: 'full', unknown: 'unknown' };
