import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, test } from 'vitest';
import { SUMMIT, VALLEY } from '../../../src/snow/params';
import { sunAt } from '../../../src/snow/solar';
import {
  SAT, SKY, coverMap, driftAt, parseCloudBaseCsv, satelliteHint, skyAt, trimSkyRows, windAt,
  type CloudLayer, type SkyInputs, type SkyRow, type SkyState,
} from '../../../src/live/sky';

const HOUR = 3_600_000;
const MIN = 60_000;
const FIXTURES = join(__dirname, '../../fixtures/live');
/** 10:00 UTC on 5 December 2026: the sun is about 17° up over Garmisch. */
const DAY = Date.UTC(2026, 11, 5, 10);
/** 22:00 UTC the same day: night. */
const NIGHT = Date.UTC(2026, 11, 5, 22);

/** Small seeded generator (mulberry32) so the random checks are the same on every run. */
function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const iso = (ms: number): string => new Date(ms).toISOString().replace('.000Z', '+00:00');

/** A Bright Sky row with quiet, dry, clear defaults. */
function row(tMs: number, o: Partial<SkyRow> = {}): SkyRow {
  return {
    timestamp: iso(tMs), temperature: 0, dew_point: -10, relative_humidity: null, precipitation: 0, cloud_cover: 0,
    solar: null, sunshine: 0, wind_speed: 0, visibility: 50_000, wind_direction: 0, condition: 'dry', ...o,
  };
}

/** Both stations steady from t0 − 3 h to t0 + 3 h. */
function steady(t0: number, valley: Partial<SkyRow>, summit: Partial<SkyRow>, extra: Partial<SkyInputs> = {}): SkyInputs {
  const hours = Array.from({ length: 7 }, (_, i) => t0 + (i - 3) * HOUR);
  return {
    valley: hours.map((t) => row(t, valley)), summit: hours.map((t) => row(t, summit)),
    observedUntilMs: t0 + 3 * HOUR, ...extra,
  };
}

/** Every number in a state, for NaN checks. */
function numbers(s: SkyState): number[] {
  return [s.timeMs, s.valleyCover, s.summitCover, s.visibilityValleyM, s.visibilitySummitM, s.windValley.x, s.windValley.z,
    s.windSummit.x, s.windSummit.z, ...s.layers.flatMap((l) => [l.baseM, l.topM, l.cover])];
}

/** The rules' promises for a whole-hour state. */
function expectOrdered(layers: CloudLayer[]): void {
  expect(layers.length).toBeLessThanOrEqual(3);
  for (const [i, l] of layers.entries()) {
    expect(l.baseM).toBeLessThan(l.topM);
    expect(l.cover).toBeGreaterThanOrEqual(SKY.minCover);
    expect(l.cover).toBeLessThanOrEqual(1);
    if (i > 0) expect(l.baseM).toBeGreaterThanOrEqual(layers[i - 1].topM);
  }
}

interface WeatherFixture { recordedMs: number; observedUntilMs: number; valley: SkyRow[]; summit: SkyRow[] }
const fixtureNames = (prefix: string, ext: string): string[] =>
  existsSync(FIXTURES) ? readdirSync(FIXTURES).filter((f) => f.startsWith(prefix) && f.endsWith(ext)).sort() : [];
const loadWeather = (name: string): WeatherFixture => JSON.parse(readFileSync(join(FIXTURES, name), 'utf8')) as WeatherFixture;
const hoursOf = (f: WeatherFixture): number[] => {
  const ts = [...f.valley, ...f.summit].map((r) => Date.parse(r.timestamp));
  const a = Math.min(...ts), b = Math.max(...ts);
  return Array.from({ length: (b - a) / HOUR + 1 }, (_, i) => a + i * HOUR);
};

describe('sky state', () => {
  test('clear day', () => {
    const s = skyAt(steady(DAY, { cloud_cover: 0 }, { cloud_cover: 0, sunshine: 60 }), DAY);
    expect(s.layers).toEqual([]);
    expect(s.seaOfFog).toBe(false);
    expect(s.summitInCloud).toBe(false);
    expect(s.basis).toBe('reconstruction');
    expect(s.amountSource).toBe('observed');
  });

  test('sea of fog', () => {
    const inp = steady(DAY,
      { cloud_cover: 100, temperature: -2, dew_point: -2, visibility: 300 },
      { cloud_cover: 0, temperature: -5, dew_point: -20, sunshine: 60, visibility: 75_000 });
    expect(sunAt(DAY).elevation).toBeGreaterThan(SKY.dayMinSunRad);
    const s = skyAt(inp, DAY);
    expect(s.layers).toEqual([{ kind: 'fog', baseM: 719, topM: 1169, cover: 1 }]);
    expect(s.seaOfFog).toBe(true);
    expect(s.summitInCloud).toBe(false);
    expect(s.valleyCover).toBe(1);
    expect(s.summitCover).toBe(0);
  });

  test('sea of fog by day needs a sunny summit', () => {
    const inp = steady(DAY,
      { cloud_cover: 100, temperature: -2, dew_point: -2, visibility: 300 },
      { cloud_cover: 0, temperature: -5, dew_point: -20, sunshine: 10, visibility: 75_000 });
    expect(skyAt(inp, DAY).seaOfFog).toBe(false);
    expect(skyAt({ ...inp, valley: inp.valley.map((r) => ({ ...r, timestamp: iso(Date.parse(r.timestamp) + 12 * HOUR) })),
      summit: inp.summit.map((r) => ({ ...r, timestamp: iso(Date.parse(r.timestamp) + 12 * HOUR) })) }, DAY + 12 * HOUR).seaOfFog)
      .toBe(true);   // the same reports at night
  });

  test('summit in cloud', () => {
    const s = skyAt(steady(NIGHT,
      { cloud_cover: 100, temperature: 2, dew_point: 0 },
      { cloud_cover: 100, temperature: -5, dew_point: -5, relative_humidity: 100, visibility: 200 }), NIGHT);
    expect(s.summitInCloud).toBe(true);
    expect(s.layers.some((l) => l.baseM < SUMMIT.elev && l.topM > SUMMIT.elev)).toBe(true);
    expectOrdered(s.layers);
  });

  test('summit in cold cloud: humidity counts against ice below 0 °C', () => {
    // Zugspitze, 20 November 2026 12:00 UTC: −8.6 °C, dew point −9.2 °C, 95 % (over water), visibility 30 m.
    const summit = { cloud_cover: 87, temperature: -8.6, dew_point: -9.2, relative_humidity: 95, visibility: 30 };
    const valley = { cloud_cover: 100, temperature: 7.1, dew_point: 3.4, relative_humidity: 77, visibility: 73_190 };
    const s = skyAt(steady(DAY, valley, summit), DAY);
    expect(s.summitInCloud).toBe(true);
    expect(s.layers[0].baseM).toBeLessThan(SUMMIT.elev);
    expect(s.layers[0].topM).toBeGreaterThan(SUMMIT.elev);
    // a forecast row has no humidity: the dew point gives it
    const f = skyAt(steady(DAY, valley, { ...summit, relative_humidity: null }), DAY);
    expect(f.summitInCloud).toBe(true);
    // the same humidity in warm air is not saturated
    expect(skyAt(steady(DAY, valley, { ...summit, temperature: 2, dew_point: 1.3, relative_humidity: 95 }), DAY).summitInCloud)
      .toBe(false);
  });

  test('summit cover of 7 octas counts as overcast, reported as 87 or 88 %', () => {
    for (const cover of [87, 88]) {
      const s = skyAt(steady(NIGHT, { cloud_cover: 100, dew_point: -1 },
        { cloud_cover: cover, temperature: -8, dew_point: -9, relative_humidity: 92, visibility: 2500 }), NIGHT);
      expect(s.summitInCloud).toBe(true);
    }
  });

  test('hysteresis: in cloud stays in cloud, a thin layer stays, both from the rows alone', () => {
    const t0 = NIGHT - 3 * HOUR;
    const at = (i: number): number => t0 + i * HOUR;
    // summit humidity against ice: ~100 % for two hours, then ~95 %, then ~91 %
    const rhs = [92, 92, 87.5, 87.5, 84];
    const inp: SkyInputs = {
      valley: rhs.map((_, i) => row(at(i), { cloud_cover: [100, 100, 100, 15, 15][i], temperature: 1, dew_point: 0 })),
      summit: rhs.map((rh, i) => row(at(i), { cloud_cover: 100, temperature: -8, dew_point: -12, relative_humidity: rh, visibility: 500 })),
      observedUntilMs: at(5),
    };
    expect([0, 1, 2, 3, 4].map((i) => skyAt(inp, at(i)).summitInCloud)).toEqual([true, true, true, true, false]);
    // the same 95 % without the hours before is not enough to enter
    const late: SkyInputs = { ...inp, valley: inp.valley.slice(2), summit: inp.summit.slice(2) };
    expect(skyAt(late, at(2)).summitInCloud).toBe(false);
    // the valley's 15 % keeps the layer that was there (hour 4), and is not enough to make a new one
    expect(skyAt(inp, at(4)).layers.map((l) => [l.kind, l.cover])).toEqual([['low', 0.15], ['high', 1]]);
    const fresh: SkyInputs = { ...inp, valley: inp.valley.slice(4), summit: inp.summit.slice(4) };
    expect(skyAt(fresh, at(4)).layers.map((l) => l.kind)).toEqual(['high']);
  });

  test('the summit reports the sky above it, not the valley cloud below', () => {
    // Valley stratus with a measured base and an overcast summit that is dry: the summit's cloud is above it.
    const s = skyAt(steady(NIGHT,
      { cloud_cover: 100, temperature: 2.8, dew_point: 1.6, visibility: 30_000 },
      { cloud_cover: 100, temperature: -4, dew_point: -8.5, visibility: 75_000 }), NIGHT);
    expect(s.summitInCloud).toBe(false);
    expect(s.layers.map((l) => l.kind)).toEqual(['low', 'high']);
    expect(s.layers[0].topM).toBeLessThan(SUMMIT.elev);
    expect(s.layers[1].cover).toBe(1);
    expectOrdered(s.layers);
  });

  test('cloud above the summits from a dry valley', () => {
    const s = skyAt(steady(NIGHT, { cloud_cover: 60, temperature: 10, dew_point: -8 }, { cloud_cover: 60, dew_point: -20 }), NIGHT);
    expect(s.layers).toEqual([{ kind: 'mid', baseM: 3300, topM: 3900, cover: 0.6 }]);
  });

  test('measured base beats the estimate, and expires', () => {
    // valley 50 % at T − Td = 3 K: the estimate is 719 + 375 = 1094 m; the reading says 60 m above the station.
    const inp = steady(NIGHT, { cloud_cover: 50, temperature: 0, dew_point: -3 }, { cloud_cover: 0, dew_point: -20 },
      { cloudBase: [{ timeMs: NIGHT, aboveStationM: 60 }] });
    const atReading = skyAt(inp, NIGHT);
    expect(atReading.baseSource).toBe('measured');
    expect(atReading.layers[0].baseM).toBe(779);
    expect(skyAt(inp, NIGHT + HOUR).layers[0].baseM).toBe(779);              // 60 min old
    const at80 = skyAt(inp, NIGHT + 80 * MIN);
    expect(at80.baseSource).toBe('measured');
    expect(at80.layers[0].baseM).toBeCloseTo(779 + (1094 - 779) / 3, 6);   // on its way, not jumping
    expect(skyAt(inp, NIGHT + 100 * MIN).baseSource).toBe('estimated');
    expect(skyAt(inp, NIGHT + 2 * HOUR).layers[0].baseM).toBe(1094);        // 120 min old: expired
    expect(skyAt(inp, NIGHT - HOUR).layers[0].baseM).toBe(1094);            // a reading is never used before its time
    expect(skyAt({ ...inp, cloudBase: undefined }, NIGHT).baseSource).toBe('estimated');
  });

  test('contradictions', () => {
    const rand = rng(7);
    const maybe = (v: number): number | null => (rand() < 0.15 ? null : v);
    const t0 = Date.UTC(2026, 11, 1);
    const n = 250;
    const mk = (i: number, warm: number): SkyRow => {
      const t = warm - 20 * rand();
      return row(t0 + i * HOUR, {
        temperature: maybe(t), dew_point: maybe(t - 12 * rand() ** 2), relative_humidity: rand() < 0.5 ? null : maybe(100 * rand()),
        cloud_cover: maybe(Math.round(100 * rand())), visibility: maybe(rand() < 0.3 ? 2000 * rand() : 75_000 * rand()),
        sunshine: maybe(Math.round(60 * rand())), wind_speed: maybe(80 * rand()), wind_direction: maybe(360 * rand()),
      });
    };
    const inp: SkyInputs = {
      valley: Array.from({ length: n }, (_, i) => mk(i, 12)),
      summit: Array.from({ length: n }, (_, i) => mk(i, 2)),
      observedUntilMs: t0 + 100 * HOUR,
      cloudBase: Array.from({ length: 60 }, () => ({ timeMs: t0 + Math.floor(rand() * n) * HOUR, aboveStationM: 3000 * rand() ** 2 })),
    };
    for (let i = 0; i < n; i++) {
      const s = skyAt(inp, t0 + i * HOUR);
      expect(numbers(s).every(Number.isFinite)).toBe(true);
      expectOrdered(s.layers);
      for (const c of [s.valleyCover, s.summitCover]) expect(c >= 0 && c <= 1).toBe(true);
      expect(s.amountSource).toBe(t0 + i * HOUR < inp.observedUntilMs ? 'observed' : 'forecast');
    }
    for (let k = 0; k < 2000; k++) {
      const s = skyAt(inp, t0 + (rand() * (n + 4) - 2) * HOUR);
      expect(numbers(s).every(Number.isFinite)).toBe(true);
      expect(s.layers.length).toBeLessThanOrEqual(SKY.maxLayersBetweenHours);
      for (const [j, l] of s.layers.entries()) {
        expect(l.baseM).toBeLessThan(l.topM);
        expect(l.cover >= 0 && l.cover <= 1).toBe(true);
        if (j > 0) expect(l.baseM).toBeGreaterThanOrEqual(s.layers[j - 1].baseM);
      }
    }
    // nothing at all
    const empty = skyAt({ valley: [], summit: [], observedUntilMs: t0 }, t0);
    expect(empty.layers).toEqual([]);
    expect(numbers(empty).every(Number.isFinite)).toBe(true);
  });

  test('a big change crossfades instead of sliding through the terrain', () => {
    // sea of fog (719–1169 m) at night, then the summit is in cloud an hour later (719–3600 m)
    const fog = { cloud_cover: 100, temperature: -2, dew_point: -2, visibility: 300 };
    const t0 = NIGHT;
    const inp: SkyInputs = {
      valley: [row(t0 - HOUR, fog), row(t0, fog), row(t0 + HOUR, fog), row(t0 + 2 * HOUR, fog)],
      summit: [
        row(t0 - HOUR, { dew_point: -20 }), row(t0, { dew_point: -20 }),
        row(t0 + HOUR, { cloud_cover: 100, temperature: -5, dew_point: -5, relative_humidity: 100, visibility: 100 }),
        row(t0 + 2 * HOUR, { cloud_cover: 100, temperature: -5, dew_point: -5, relative_humidity: 100, visibility: 100 }),
      ],
      observedUntilMs: t0 + 3 * HOUR,
    };
    expect(skyAt(inp, t0).layers).toEqual([{ kind: 'fog', baseM: 719, topM: 1169, cover: 1 }]);
    expect(skyAt(inp, t0 + HOUR).layers).toEqual([{ kind: 'low', baseM: 719, topM: 3600, cover: 1 }]);
    const mid = skyAt(inp, t0 + HOUR / 2).layers;
    expect(mid).toHaveLength(2);
    expect(mid.find((l) => l.kind === 'fog')).toEqual({ kind: 'fog', baseM: 719, topM: 1169, cover: 0.5 });
    expect(mid.find((l) => l.kind === 'low')).toEqual({ kind: 'low', baseM: 719, topM: 3600, cover: 0.5 });
  });

  /** Every 2 minutes from `from` to `to`: no layer jumps in cover, height or kind, and the station covers glide. */
  function expectSmooth(inp: SkyInputs, from: number, to: number, label: string): void {
    const step = 2 * MIN;
    const slack = SKY.crossfadeJumpM / 30 + 1e-6;
    const deck = (a: string, b: string): boolean => a === b || (a !== 'mid' && a !== 'high' && b !== 'mid' && b !== 'high');
    let prev = skyAt(inp, from);
    for (let t = from + step; t <= to; t += step) {
      const s = skyAt(inp, t);
      // every layer continues one of the step before (fog may become low), or is (dis)appearing at almost no cover
      for (const [a, b] of [[prev.layers, s.layers], [s.layers, prev.layers]]) {
        const used = new Set<number>();
        for (const l of a) {
          const j = b.findIndex((m, k) => !used.has(k) && deck(m.kind, l.kind)
            && Math.abs(m.baseM - l.baseM) <= slack && Math.abs(m.topM - l.topM) <= slack && Math.abs(m.cover - l.cover) <= 0.04);
          if (j >= 0) used.add(j);
          else expect(l.cover, `${label} ${new Date(t).toISOString()} ${l.kind}`).toBeLessThanOrEqual(0.04);
        }
      }
      for (const k of ['valleyCover', 'summitCover'] as const) expect(Math.abs(s[k] - prev[k])).toBeLessThanOrEqual(0.04);
      prev = s;
    }
  }

  test('no jumps between hours', () => {
    const names = fixtureNames('weather-', '.json');
    expect(names.length).toBeGreaterThan(0);
    for (const name of names) {
      const f = loadWeather(name);
      const hours = hoursOf(f);
      const first = hours[0], last = hours[hours.length - 1];
      expectSmooth({ valley: f.valley, summit: f.summit, observedUntilMs: f.observedUntilMs }, first, last, name);
      // with gaps: every 7th hour missing (not the same hours at both stations) and fields nulled here and there
      const holes = (rows: SkyRow[], offset: number): SkyRow[] => rows
        .filter((_, i) => (i + offset) % 7 !== 3)
        .map((r, i) => ({
          ...r,
          visibility: i % 5 === 1 ? null : r.visibility, cloud_cover: i % 6 === 2 ? null : r.cloud_cover,
          relative_humidity: i % 4 === 0 ? null : r.relative_humidity, dew_point: i % 9 === 4 ? null : r.dew_point,
          sunshine: i % 8 === 5 ? null : r.sunshine, wind_direction: i % 10 === 7 ? null : r.wind_direction,
        }));
      expectSmooth({ valley: holes(f.valley, 0), summit: holes(f.summit, 4), observedUntilMs: f.observedUntilMs }, first, last, `${name} with gaps`);
    }
    // with the measured cloud base
    const now = fixtureNames('weather-20261205', '.json')[0];
    const csv = fixtureNames('cloudbase-20261205', '.csv')[0];
    if (now && csv) {
      const f = loadWeather(now);
      const hours = hoursOf(f);
      const cloudBase = parseCloudBaseCsv(readFileSync(join(FIXTURES, csv), 'latin1'));
      expect(cloudBase.length).toBeGreaterThan(0);
      expectSmooth({ valley: f.valley, summit: f.summit, observedUntilMs: f.observedUntilMs, cloudBase },
        hours[0], hours[hours.length - 1], `${now} with cloud base`);
    }
  });

  test('the answer does not depend on where the rows start, given 12 hours before', () => {
    const csv = fixtureNames('cloudbase-20261205', '.csv')[0];
    const cloudBase = csv ? parseCloudBaseCsv(readFileSync(join(FIXTURES, csv), 'latin1')) : undefined;
    for (const name of fixtureNames('weather-', '.json')) {
      const f = loadWeather(name);
      const hours = hoursOf(f);
      const from = (k: number): SkyInputs => {
        const keep = (r: SkyRow): boolean => Date.parse(r.timestamp) >= hours[k];
        return { valley: f.valley.filter(keep), summit: f.summit.filter(keep), observedUntilMs: f.observedUntilMs, cloudBase };
      };
      const full = from(0);
      // every later start, over the 12 hours from the earliest time it promises an answer for
      for (let k = 1; k + 12 < hours.length; k++) {
        const cut = from(k);
        const t0 = hours[k] + 12 * HOUR;                                  // the documented look-back
        for (let t = t0; t <= Math.min(t0 + 12 * HOUR, hours[hours.length - 1]); t += 15 * MIN) {
          expect(skyAt(cut, t), `${name} from ${new Date(hours[k]).toISOString()} at ${new Date(t).toISOString()}`).toEqual(skyAt(full, t));
        }
      }
    }
    // a summit that stays in the hysteresis band (about 95 % against ice) for a day after two hours in cloud
    const t0 = NIGHT - 40 * HOUR;
    const band: SkyInputs = {
      valley: Array.from({ length: 34 }, (_, i) => row(t0 + i * HOUR, { cloud_cover: 100, temperature: 1, dew_point: 0 })),
      summit: Array.from({ length: 34 }, (_, i) => row(t0 + i * HOUR,
        { cloud_cover: 100, temperature: -8, dew_point: -12, relative_humidity: i < 2 ? 92 : 87.5, visibility: 500 })),
      observedUntilMs: t0 + 34 * HOUR,
    };
    const later = { ...band, valley: band.valley.slice(5), summit: band.summit.slice(5) };
    for (let h = 17; h < 34; h++) expect(skyAt(later, t0 + h * HOUR), `hour ${h}`).toEqual(skyAt(band, t0 + h * HOUR));
    expect(skyAt(band, t0 + 5 * HOUR).summitInCloud).toBe(true);    // remembered within the look-back
    // 19 November: rows from 04:00 (the summit then just below the entry threshold) or from 00:00 give the same
    // answer from 16:00 on; before the look-back is over they may differ (the reviewer's case: 05:00–06:30)
    const front = fixtureNames('weather-20261119', '.json')[0];
    if (front) {
      const f = loadWeather(front);
      const full: SkyInputs = { valley: f.valley, summit: f.summit, observedUntilMs: f.observedUntilMs };
      const cut = (r: SkyRow): boolean => Date.parse(r.timestamp) >= Date.UTC(2026, 10, 19, 4);
      const late: SkyInputs = { valley: f.valley.filter(cut), summit: f.summit.filter(cut), observedUntilMs: f.observedUntilMs };
      for (let t = Date.UTC(2026, 10, 19, 16); t <= Date.UTC(2026, 10, 20, 23); t += 30 * MIN) {
        expect(skyAt(late, t)).toEqual(skyAt(full, t));
        expect(skyAt(full, t).summitInCloud).toBe(true);
      }
    }
  });

  test('recorded days look like what the stations saw', () => {
    const get = (name: string): WeatherFixture | null => (existsSync(join(FIXTURES, name)) ? loadWeather(name) : null);
    const inputs = (f: WeatherFixture, cloudBase?: SkyInputs['cloudBase']): SkyInputs =>
      ({ valley: f.valley, summit: f.summit, observedUntilMs: f.observedUntilMs, cloudBase });
    const front = get('weather-20261119T0000.json');
    if (front) {
      // a front: the summit in thick cloud at −8 °C (visibility 0–100 m, 91–95 % over water) from 07:00 on the 19th
      for (let t = Date.UTC(2026, 10, 19, 7); t <= Date.UTC(2026, 10, 20, 23); t += HOUR) {
        const s = skyAt(inputs(front), t);
        expect(s.summitInCloud, new Date(t).toISOString()).toBe(true);
        expect(s.layers[0].baseM).toBeLessThan(1400);
        expect(s.layers[0].topM).toBeGreaterThan(SUMMIT.elev);
      }
    }
    const fog = get('weather-20261105T0000.json');
    if (fog) {
      // valley fog (visibility 130–960 m) under a dry, sunny summit on the morning of 6 November
      for (let t = Date.UTC(2026, 10, 6, 1); t <= Date.UTC(2026, 10, 6, 9); t += HOUR) {
        expect(skyAt(inputs(fog), t).layers, new Date(t).toISOString()).toEqual([{ kind: 'fog', baseM: 719, topM: 1169, cover: 1 }]);
      }
      // a clear afternoon on the 5th
      expect(skyAt(inputs(fog), Date.UTC(2026, 10, 5, 12)).layers).toEqual([]);
    }
    const now = get('weather-20261205T0140.json');
    const csv = fixtureNames('cloudbase-20261205', '.csv')[0];
    if (now && csv) {
      const inp = inputs(now, parseCloudBaseCsv(readFileSync(join(FIXTURES, csv), 'latin1')));
      // valley stratus with a measured base 40 m above the station under a clear, dry summit, 4 December 18:00
      const s = skyAt(inp, Date.UTC(2026, 11, 4, 18));
      expect(s.baseSource).toBe('measured');
      expect(s.seaOfFog).toBe(true);
      expect(s.layers).toEqual([{ kind: 'low', baseM: 759, topM: 1209, cover: 1 }]);
      expect(skyAt(inp, Date.UTC(2026, 11, 6, 12)).amountSource).toBe('forecast');
    }
  });

  test('the valley deck keeps its top whatever the summit sees', () => {
    // the same valley stratus under a clear summit (sea of fog) and under a half-covered one
    const valley = { cloud_cover: 100, temperature: 2.8, dew_point: 1.4, visibility: 30_000 };
    const clearAbove = skyAt(steady(DAY, valley, { cloud_cover: 0, dew_point: -10, sunshine: 60 }), DAY);
    const cloudAbove = skyAt(steady(DAY, valley, { cloud_cover: 50, dew_point: -10, sunshine: 60 }), DAY);
    expect(clearAbove.seaOfFog).toBe(true);
    expect(cloudAbove.seaOfFog).toBe(false);
    expect(cloudAbove.layers[0]).toEqual(clearAbove.layers[0]);
    // 6 November 2026: valley overcast all day, cloud arriving above the summit from 12:00
    const name = fixtureNames('weather-20261105', '.json')[0];
    if (name) {
      const f = loadWeather(name);
      const inp: SkyInputs = { valley: f.valley, summit: f.summit, observedUntilMs: f.observedUntilMs };
      const top = (h: number): number => skyAt(inp, Date.UTC(2026, 10, 6, h)).layers[0].topM;
      const tops = [9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20].map(top);
      // 12:00–20:00 the valley reports hardly change (100 %, T − Td 1.2–1.4 K, 26–37 km): the top within 60 m
      expect(Math.max(...tops.slice(3)) - Math.min(...tops.slice(3))).toBeLessThanOrEqual(60);
      // from 09:00 the fog lifts into stratus: the top rises, never by more than 100 m in an hour
      for (let i = 1; i < tops.length; i++) expect(Math.abs(tops[i] - tops[i - 1])).toBeLessThanOrEqual(100);
    }
  });

  test('fog lifting into stratus slides as one deck', () => {
    const name = fixtureNames('weather-20261105', '.json')[0];
    if (!name) return;
    const f = loadWeather(name);
    const inp: SkyInputs = { valley: f.valley, summit: f.summit, observedUntilMs: f.observedUntilMs };
    // 09:00 fog 719–1169 m, 10:00 stratus 819–1269 m (visibility 910 m → 2.9 km)
    expect(skyAt(inp, Date.UTC(2026, 10, 6, 9)).layers).toEqual([{ kind: 'fog', baseM: 719, topM: 1169, cover: 1 }]);
    expect(skyAt(inp, Date.UTC(2026, 10, 6, 10)).layers[0].kind).toBe('low');
    const early = skyAt(inp, Date.UTC(2026, 10, 6, 9, 20)).layers;
    const late = skyAt(inp, Date.UTC(2026, 10, 6, 9, 40)).layers;
    expect(early).toHaveLength(1);
    expect(late).toHaveLength(1);
    expect(early[0].kind).toBe('fog');
    expect(late[0].kind).toBe('low');
    expect(early[0].cover).toBe(1);
    expect(early[0].baseM).toBeCloseTo(719 + 100 / 3, 6);
    expect(late[0].topM).toBeCloseTo(1169 + 200 / 3, 6);
  });

  test('wind points where the air goes', () => {
    const w = skyAt(steady(NIGHT, { wind_direction: 270, wind_speed: 36 }, { wind_direction: 0, wind_speed: 18 }), NIGHT);
    expect(w.windValley.x).toBeCloseTo(10, 9);
    expect(w.windValley.z).toBeCloseTo(0, 9);
    expect(w.windSummit.x).toBeCloseTo(0, 9);
    expect(w.windSummit.z).toBeCloseTo(5, 9);    // from the north: towards the south, +z
    expect(windAt(w, VALLEY.elev)).toEqual(w.windValley);
    expect(windAt(w, 0)).toEqual(w.windValley);
    expect(windAt(w, 8000)).toEqual(w.windSummit);
    const half = windAt(w, (VALLEY.elev + SUMMIT.elev) / 2);
    expect(half.x).toBeCloseTo(5, 9);
    expect(half.z).toBeCloseTo(2.5, 9);
  });

  test('drift is continuous and repeatable', () => {
    const t0 = NIGHT;
    const inp: SkyInputs = {
      valley: [0, 1, 2].map((i) => row(t0 + i * HOUR, { wind_direction: 270, wind_speed: 36 * (i + 1) })),
      summit: [0, 1, 2].map((i) => row(t0 + i * HOUR, { wind_direction: 180, wind_speed: 36 })),
      observedUntilMs: t0,
    };
    expect(driftAt(inp, 2000, t0)).toEqual({ x: 0, z: 0 });
    // valley wind 10 → 20 m/s east over the first hour: 15 m/s on average
    expect(driftAt(inp, VALLEY.elev, t0 + HOUR).x).toBeCloseTo(15 * 3600, 6);
    expect(driftAt(inp, SUMMIT.elev, t0 + HOUR).z).toBeCloseTo(-10 * 3600, 6);   // from the south: towards the north
    for (const t of [t0 + 10 * MIN, t0 + 70 * MIN, t0 + 3 * HOUR, t0 - HOUR]) {
      const d = 1000;
      const a = driftAt(inp, VALLEY.elev, t);
      const b = driftAt(inp, VALLEY.elev, t + d);
      const w = windAt(skyAt(inp, t + d / 2), VALLEY.elev);
      expect((b.x - a.x) / (d / 1000)).toBeCloseTo(w.x, 4);
      expect((b.z - a.z) / (d / 1000)).toBeCloseTo(w.z, 4);
    }
    expect(driftAt(inp, 1500, t0 + 95 * MIN)).toEqual(driftAt(inp, 1500, t0 + 95 * MIN));
    expect(driftAt({ ...inp }, 1500, t0 + 95 * MIN)).toEqual(driftAt(inp, 1500, t0 + 95 * MIN));
  });

  test('cloud-base csv', () => {
    const header = [
      'surface observations;Parameter description;cloud_cover_total;height_of_base_of_lowest_cloud_above_station;horizontal_visibility',
      '10963;Unit;%;m;km',
      'Datum;Uhrzeit (UTC);Wolkenbedeckung;Wolkenuntergrenze;Sichtweite',
    ];
    const csv = [...header, '05.12.26;01:00;100;---;2,4', '05.12.26;00:00;88;30;26,4', '04.12.26;23:00;100;1234,5;5', '04.12.26;22:00;100;-5;5', '04.12.26;21:00;100;n/a;5', ''].join('\r\n');
    expect(parseCloudBaseCsv(csv)).toEqual([
      { timeMs: Date.UTC(2026, 11, 4, 23), aboveStationM: 1234.5 },
      { timeMs: Date.UTC(2026, 11, 5, 0), aboveStationM: 30 },
    ]);
    expect(parseCloudBaseCsv('nonsense')).toEqual([]);
    expect(parseCloudBaseCsv(header.join('\n'))).toEqual([]);
    for (const name of fixtureNames('cloudbase-', '.csv')) {
      const got = parseCloudBaseCsv(readFileSync(join(FIXTURES, name), 'latin1'));
      expect(got.length, name).toBeGreaterThan(0);
      for (let i = 0; i < got.length; i++) {
        expect(got[i].aboveStationM >= 0 && got[i].aboveStationM < 15_000).toBe(true);
        if (i > 0) expect(got[i].timeMs).toBeGreaterThan(got[i - 1].timeMs);
      }
    }
  });

  test('satellite hint', () => {
    const { cols, rows } = SAT;
    const pic = (fill: (c: number, r: number) => [number, number, number]): Uint8Array => {
      const out = new Uint8Array(cols * rows * 4);
      for (let r = 0; r < rows; r++) for (let c = 0; c < cols; c++) out.set([...fill(c, r), 255], (r * cols + c) * 4);
      return out;
    };
    const sunUp = (20 * Math.PI) / 180;
    const green = satelliteHint(pic(() => [0, 192, 0]), cols, rows, DAY, sunUp);
    expect(green?.cover.every((v) => v === 0)).toBe(true);
    expect(green?.timeMs).toBe(DAY);
    const ne = satelliteHint(pic((c, r) => (c >= cols / 2 && r < rows / 2 ? [250, 250, 250] : [10, 190, 5])), cols, rows, DAY, sunUp)!;
    expect(ne.cover[0 * cols + cols - 1]).toBe(1);       // north-east corner: cloud
    expect(ne.cover[(rows - 1) * cols]).toBe(0);          // south-west corner: clear
    expect(satelliteHint(pic(() => [255, 255, 255]), cols, rows, DAY, (5 * Math.PI) / 180)).toBeNull();   // night
    expect(satelliteHint(pic(() => [0, 192, 0]), cols - 1, rows, DAY, sunUp)).toBeNull();                 // wrong size
    expect(satelliteHint(new Uint8Array(10), cols, rows, DAY, sunUp)).toBeNull();
    const rand = rng(3);
    const photo = pic(() => [Math.floor(256 * rand()), Math.floor(256 * rand()), Math.floor(256 * rand())]);
    expect(satelliteHint(photo, cols, rows, DAY, sunUp)).toBeNull();
    // 15 % of pixels in other colours (borders, labels): accepted, and they count as the mean
    const mixed = satelliteHint(pic((c, r) => (r === 0 && c < 0.15 * cols * rows ? [200, 0, 0] : c < cols / 2 ? [255, 255, 255] : [0, 192, 0])),
      cols, rows, DAY, sunUp);
    expect(mixed).not.toBeNull();
    for (const name of fixtureNames('satellite-', '.json')) {
      const f = JSON.parse(readFileSync(join(FIXTURES, name), 'utf8')) as { timeMs: number; cols: number; rows: number; rgba: string };
      const rgba = Buffer.from(f.rgba, 'base64');
      expect(rgba.length, name).toBe(f.cols * f.rows * 4);
      const h = satelliteHint(rgba, f.cols, f.rows, f.timeMs, sunUp);   // as if by day: the recorded colours are understood
      expect(h, name).not.toBeNull();
    }
  });

  test('cover map keeps the amount', () => {
    const { cols, rows } = SAT;
    // a deep layer through the summit: the picture places it
    const state = (cover: number, baseM = 1000, topM = 3600): SkyState => ({
      ...skyAt(steady(NIGHT, {}, {}), NIGHT), layers: [{ kind: 'low', baseM, topM, cover }],
    });
    const hintPic = new Uint8Array(cols * rows * 4);
    for (let i = 0; i < cols * rows; i++) hintPic.set(i % cols < 6 ? [255, 255, 255, 255] : [0, 192, 0, 255], i * 4);
    const hint = satelliteHint(hintPic, cols, rows, DAY, 0.4)!;
    const mean = (a: Float32Array): number => a.reduce((s, v) => s + v, 0) / a.length;
    for (const [oc, or] of [[18, 14], [64, 48], [5, 3]]) {
      const out = new Float32Array(oc * or);
      for (const cover of [0, 0.05, 0.3, 0.5, 0.87, 1]) {
        coverMap(state(cover), 0, null, oc, or, out);
        expect(out.every((v) => v === cover || Math.abs(v - cover) < 1e-6)).toBe(true);
        coverMap(state(cover), 0, hint, oc, or, out);
        expect(Math.abs(mean(out) - cover)).toBeLessThanOrEqual(0.01);
        expect(out.every((v) => v >= 0 && v <= 1)).toBe(true);
        if (cover === 0.5) expect(out[0]).toBeGreaterThan(out[oc - 1]);   // more cloud in the west, where the picture has it
      }
    }
    const out = new Float32Array(18 * 14);
    coverMap(state(0.5, 5000, 5600), 0, hint, 18, 14, out);                 // high cloud: the picture is not used
    expect(out.every((v) => v === 0.5)).toBe(true);
    coverMap(state(0.5), 3, hint, 18, 14, out);                             // no such layer
    expect(out.every((v) => v === 0)).toBe(true);
  });

  test('the satellite picture places only cloud that reaches above the summit', () => {
    const { cols, rows } = SAT;
    const base = skyAt(steady(NIGHT, {}, {}), NIGHT);
    const out = new Float32Array(cols * rows);
    const uniform = (l: CloudLayer, hint: Parameters<typeof coverMap>[2]): boolean => {
      coverMap({ ...base, layers: [l] }, 0, hint, cols, rows, out);
      return out.every((v) => Math.abs(v - l.cover) < 1e-6);
    };
    // synthetic: cloud in the western third of the picture
    const pic = new Uint8Array(cols * rows * 4);
    for (let i = 0; i < cols * rows; i++) pic.set(i % cols < 6 ? [255, 255, 255, 255] : [0, 192, 0, 255], i * 4);
    const west = satelliteHint(pic, cols, rows, DAY, 0.4)!;
    expect(uniform({ kind: 'fog', baseM: 719, topM: 1169, cover: 0.5 }, west)).toBe(true);
    expect(uniform({ kind: 'low', baseM: 900, topM: 1600, cover: 0.5 }, west)).toBe(true);           // valley stratus
    expect(uniform({ kind: 'low', baseM: 900, topM: 3600, cover: 0.5 }, west)).toBe(false);          // through the summit
    expect(uniform({ kind: 'mid', baseM: 3300, topM: 3900, cover: 0.5 }, west)).toBe(false);
    expect(uniform({ kind: 'high', baseM: 6000, topM: 6800, cover: 0.5 }, west)).toBe(true);
    // recorded: 4 December 11:00, the valley pixel clear while the valley station reported 100 % stratus 60 m above it
    const name = fixtureNames('satellite-20261204T1100', '.json')[0];
    if (name) {
      const f = JSON.parse(readFileSync(join(FIXTURES, name), 'utf8')) as { timeMs: number; cols: number; rows: number; rgba: string };
      const real = satelliteHint(Buffer.from(f.rgba, 'base64'), f.cols, f.rows, f.timeMs, sunAt(f.timeMs - HOUR / 2).elevation);
      expect(real).not.toBeNull();
      const valleyPixel = 6 * cols + 8;                                   // Garmisch: column 8.5, row 6.7
      expect(real!.cover[valleyPixel]).toBe(0);
      expect(uniform({ kind: 'low', baseM: 779, topM: 1229, cover: 0.5 }, real)).toBe(true);
      expect(out[valleyPixel]).toBe(0.5);                                 // not pushed out of the valley
      expect(uniform({ kind: 'low', baseM: 779, topM: 3600, cover: 0.5 }, real)).toBe(false);
    }
  });

  test('recorded rows trim and keep what the sky needs', () => {
    const json = {
      weather: [
        { timestamp: '2026-12-05T00:00:00+00:00', source_id: 1, temperature: -9.4, dew_point: -10.9, relative_humidity: 89,
          precipitation: 0, cloud_cover: 0, solar: null, sunshine: 0, wind_speed: 2.2, wind_direction: 190, visibility: 31_800,
          condition: 'dry', icon: 'clear-night' },
        { timestamp: '2026-12-05T01:00:00+00:00', source_id: 2, temperature: -9.4, dew_point: -10.9, relative_humidity: null,
          precipitation: 0, cloud_cover: 4, solar: 0, sunshine: 0, wind_speed: 3.7, wind_direction: 228, visibility: 22_600,
          condition: 'dry', icon: 'clear-night' },
      ],
      sources: [{ id: 1, observation_type: 'current' }, { id: 2, observation_type: 'forecast' }],
    };
    const t = trimSkyRows(json);
    expect(t.forecastFromMs).toBe(Date.UTC(2026, 11, 5, 1));
    expect(t.rows[0]).toEqual({
      timestamp: '2026-12-05T00:00:00+00:00', temperature: -9.4, dew_point: -10.9, relative_humidity: 89, precipitation: 0,
      cloud_cover: 0, solar: null, sunshine: 0, wind_speed: 2.2, wind_direction: 190, visibility: 31_800, condition: 'dry',
    });
    expect(trimSkyRows({ weather: [json.weather[0]], sources: [] }).forecastFromMs).toBe(Infinity);
    expect(() => trimSkyRows({ weather: [{ ...json.weather[0], visibility: 'far' }] })).toThrow();
    expect(() => trimSkyRows({})).toThrow();
  });
});
