import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, test } from 'vitest';
import {
  MAX_PAGE_CHARS, RESORT_ALIASES, matchToMap, normaliseName, parseFacilities, parseParking,
  type MapName, type ResortResult, type StatusItem,
} from '../../../src/live/resort';
import { makeResortHtml, type GroupSpec, type HtmlOptions } from './makeResortHtml';

const CACHE = join(__dirname, '../../../.cache/live');
const realPages = existsSync(join(CACHE, 'anlagen.html')) && existsSync(join(CACHE, 'parken.html'));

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

function ok(r: ResortResult): Extract<ResortResult, { ok: true }> {
  if (!r.ok) throw new Error(`refused: ${r.reason}`);
  return r;
}

function refused(r: ResortResult): string {
  expect(r.ok).toBe(false);
  return r.ok ? '' : r.reason;
}

/** The Zugspitze lifts and pistes (names as the resort lists them; states and hours invented). */
const ZUGSPITZE: GroupSpec[] = [
  {
    area: 'zugspitze', group: 'lifts', rows: [
      { name: 'Seilbahn Zugspitze', type: 'Pendelbahn', state: 'open', time: '08:30 – 16:45 Uhr' },
      { name: 'Zahnradbahn', type: 'Zahnradbahn', state: 'open', time: 'Tal – Berg' },
      { name: 'Zahnradbahn-Talstrecke', type: 'Zahnradbahn', state: 'open', time: 'Ort A – Ort B' },
      { name: 'Gletscherbahn', type: 'Pendelbahn', state: 'open', time: '08:40 – 16:20 Uhr' },
      { name: 'Sonnenkar (6er-Sesselbahn)', type: '6er Sesselbahn', state: 'open', time: '09:00 – 16:00 Uhr' },
      { name: 'Wetterwandeck (6er-Sesselbahn)', type: '6er Sesselbahn', state: 'limited', time: '9:15 – 15:30 Uhr' },
      { name: 'Skilift Weißes Tal', type: 'Schlepplift', state: 'closed' },
      { name: 'Brunntallift', type: 'Schlepplift', state: 'closed' },
    ],
  },
  {
    area: 'zugspitze', group: 'slopes', rows: [
      ['Aspen Run (1)', 'closed'], ['Sonnenkar (2)', 'open'], ['Weißes Tal (3)', 'open'], ['Oberes Weißes Tal (4)', 'closed'],
      ['Weißes Tal Süd (5)', 'closed'], ['Zufahrt Sonnalpin (6)', 'open'], ['Wetterwandeck West (7)', 'closed'],
      ['Wetterwandeck (8)', 'closed'], ['Panoramaabfahrt (9)', 'closed'], ['Super-G (10)', 'closed'], ['Brunntal (11)', 'closed'],
      ['Abfahrt Riffelriß (30)', 'closed'],
    ].map(([name, state]) => ({ name, type: 'Piste', state })),
  },
];

const OTHER_AREAS: GroupSpec[] = [
  {
    area: 'garmisch-classic', group: 'lifts', rows: [
      { name: 'Kreuzeckbahn', type: 'Umlaufbahn', state: 'open', time: '08:30 – 16:30 Uhr' },
      { name: 'Kandahar-Express (4er-Sesselbahn)', type: '4er Sesselbahn', state: 'closed' },
      { name: 'Rimmlermoos-Lift I', type: 'Schlepplift', state: 'closed' },
    ],
  },
  {
    area: 'garmisch-classic', group: 'slopes', rows: [
      { name: 'Längenfelder-Abfahrt I', type: 'Piste', state: 'closed' },
      { name: 'Längenfelder-Abfahrt II', type: 'Piste', state: 'open' },
      { name: 'Olympia Oben', type: 'Piste', state: 'closed' },
    ],
  },
  { area: 'garmisch-classic', group: 'infrastructure', rows: [{ name: 'Hütte & Co', type: 'Gastronomie', state: 'unknown' }] },
  { area: 'wank', group: 'lifts', rows: [{ name: 'Wankbahn', type: 'Umlaufbahn', state: 'closed' }] },
];

const FULL = [...ZUGSPITZE, ...OTHER_AREAS];

describe('lift and piste page', () => {
  test('parses lifts, pistes and hours', () => {
    const r = ok(parseFacilities(makeResortHtml(ZUGSPITZE)));
    expect(r.items).toHaveLength(20);
    expect(r.counters).toEqual([
      { area: 'zugspitze', group: 'lifts', open: 6, total: 8 },
      { area: 'zugspitze', group: 'slopes', open: 3, total: 12 },
    ]);
    const seilbahn = r.items.find((i) => i.name === 'Seilbahn Zugspitze');
    expect(seilbahn).toEqual({
      area: 'zugspitze', group: 'lifts', name: 'Seilbahn Zugspitze', type: 'Pendelbahn', state: 'open',
      hours: '08:30–16:45', note: '', ref: '',
    } satisfies StatusItem);
    // a single-digit hour is written with two digits; a route in the time element is a note, not hours
    expect(r.items.find((i) => i.name.startsWith('Wetterwandeck'))).toMatchObject({ state: 'limited', hours: '09:15–15:30' });
    expect(r.items.find((i) => i.name === 'Zahnradbahn')).toMatchObject({ hours: '', note: 'Tal – Berg' });
    // brackets on a lift are part of its name, not a number
    expect(r.items.find((i) => i.name.startsWith('Sonnenkar') && i.group === 'lifts'))
      .toMatchObject({ name: 'Sonnenkar (6er-Sesselbahn)', ref: '', type: '6er Sesselbahn' });
    const weissesTal = r.items.find((i) => i.ref === '3');
    expect(weissesTal).toMatchObject({ name: 'Weißes Tal', group: 'slopes', state: 'open', type: 'Piste', note: 'geöffnet' });
    expect(r.items.find((i) => i.ref === '30')).toMatchObject({ name: 'Abfahrt Riffelriß', state: 'closed', note: 'geschlossen' });
    expect(r.items.filter((i) => i.group === 'slopes').map((i) => i.ref)).toEqual(['1', '2', '3', '4', '5', '6', '7', '8', '9', '10', '11', '30']);
    // nothing from the screen-reader text leaks into a field
    expect(r.items.some((i) => Object.values(i).some((v) => v.includes('hidden')))).toBe(false);
  });

  test('tolerates markup variations and entities', () => {
    const plain = ok(parseFacilities(makeResortHtml(FULL)));
    expect(plain.items.find((i) => i.name === 'Hütte & Co')).toMatchObject({ state: 'unknown', group: 'infrastructure' });
    const variants: HtmlOptions[] = [
      { quote: "'" }, { reverseAttrs: true }, { extraClasses: true }, { whitespace: 'none' }, { whitespace: 'wide' },
      { entities: true }, { wrap: true },
      { quote: "'", reverseAttrs: true, extraClasses: true, whitespace: 'wide', entities: true, wrap: true },
    ];
    for (const v of variants) expect(ok(parseFacilities(makeResortHtml(FULL, v))), JSON.stringify(v)).toEqual(plain);
    const html = makeResortHtml(FULL, { entities: true });
    expect(html).toContain('&szlig;');
    expect(html).toContain('&#8211;');
    expect(html).toContain('&#x2013;');
    // tags inside a name are stripped, upper-case tag names and unquoted attributes are read
    const tagged = makeResortHtml(FULL).replace('Gletscherbahn', '<b>Gletscher</b><wbr>bahn').replace(/<li class="status-list__row">/g, '<LI CLASS=status-list__row>');
    expect(ok(parseFacilities(tagged))).toEqual(plain);
  });

  test('a changed page is refused', () => {
    const page = (spec: GroupSpec[]): ResortResult => parseFacilities(makeResortHtml(spec));
    const lifts = ZUGSPITZE[0];
    expect(refused(parseFacilities('<html><body><p>Nothing here</p></body></html>'))).toMatch(/none of the areas/);
    // counter says 6 of 8 but there are 7 rows
    expect(refused(page([{ ...lifts, counter: '6 von 8 geöffnet', rows: lifts.rows.slice(0, 7) }]))).toMatch(/counter/);
    // right number of rows, wrong number open
    expect(refused(page([{ ...lifts, counter: '5 von 8 geöffnet' }]))).toMatch(/counter/);
    // no counter at all
    expect(refused(page([{ ...lifts, counter: null }]))).toMatch(/counter/);
    // a dot this parser does not know, a dot without a state, a row without a dot
    const withRow = (state: string): GroupSpec[] => [{ ...lifts, rows: [...lifts.rows.slice(0, 7), { name: 'Neu', type: 'X', state }] }];
    expect(refused(page(withRow('maintenance')))).toMatch(/state/);
    expect(refused(page(withRow('')))).toMatch(/state/);
    expect(refused(parseFacilities(makeResortHtml(ZUGSPITZE).replace(/<span class="status-list__dot[^>]*><\/span>/, '')))).toMatch(/state/);
    // two dots that disagree, a note marker that contradicts the dot or that this parser does not know, a closed dot
    // beside "geöffnet", a row without a name
    expect(refused(parseFacilities(makeResortHtml(ZUGSPITZE).replace('status-list__dot--closed', 'status-list__dot--closed status-list__dot--open'))))
      .toMatch(/state/);
    expect(refused(page([{ ...lifts, rows: [...lifts.rows.slice(0, 7), { name: 'Brunntallift', state: 'open', note: 'Wartung', noteMod: 'maintenance' }] }])))
      .toMatch(/marker/);
    expect(refused(page([{ ...lifts, rows: [...lifts.rows.slice(0, 7), { name: 'Brunntallift', state: 'closed', noteMod: 'maintenance' }] }])))
      .toMatch(/marker/);
    expect(refused(page([{ ...lifts, rows: [...lifts.rows.slice(0, 7), { name: 'Brunntallift', state: 'closed', note: 'geöffnet' }] }])))
      .toMatch(/contradict/);
    expect(refused(parseFacilities(makeResortHtml(ZUGSPITZE).replace('status-list__note--closed', 'status-list__note--limited'))))
      .toMatch(/contradict/);
    expect(refused(page([{ ...lifts, rows: [...lifts.rows.slice(0, 7), { name: '  ', state: 'closed' }] }]))).toMatch(/name/);
    // an area or a group this parser does not know, a group twice, a page cut off in the middle of a list
    expect(refused(page([{ ...lifts, area: 'eibsee' }]))).toMatch(/group/);
    expect(refused(parseFacilities(makeResortHtml(ZUGSPITZE).replace('zugspitze-slopes', 'zugspitze-toboggans')))).toMatch(/group/);
    expect(refused(page([lifts, lifts]))).toMatch(/twice/);
    const full = makeResortHtml(FULL);
    expect(refused(parseFacilities(full.slice(0, full.indexOf('Weißes Tal (3)'))))).toBeTruthy();
    expect(refused(parseFacilities(full.slice(0, full.lastIndexOf('<li', full.indexOf('Weißes Tal (3)')))))).toMatch(/counter/);
    // a name no lift has: some text that is not a list
    expect(refused(page([{ ...lifts, rows: [...lifts.rows.slice(0, 7), { name: 'x'.repeat(500), state: 'closed' }] }]))).toMatch(/long/);
    // nothing at all, a maintenance page, a parking page, random text, a page over the size limit
    expect(refused(parseFacilities(''))).toMatch(/empty|none/);
    expect(refused(parseFacilities('<html>Wartungsarbeiten</html>'))).toMatch(/none of the areas/);
    expect(refused(parseFacilities(makeResortHtml([{ area: 'wank', group: 'parking', rows: [{ name: 'P', state: 'open' }] }])))).toMatch(/none of the areas/);
    const rnd = rng(7);
    const noise = Array.from({ length: 300_000 }, () => String.fromCharCode(32 + Math.floor(rnd() * 95))).join('');
    expect(() => parseFacilities(noise)).not.toThrow();
    refused(parseFacilities(noise));
    expect(refused(parseFacilities(makeResortHtml(FULL) + ' '.repeat(MAX_PAGE_CHARS)))).toMatch(/too long/);
    // all rows of every group absent but the counters say "0 von 0"
    expect(refused(page([{ area: 'wank', group: 'lifts', rows: [] }]))).toMatch(/no rows/);
    // never a throw on anything
    for (const bad of [null, undefined, 42, {}] as unknown as string[]) expect(parseFacilities(bad).ok).toBe(false);
  });

  test('hostile input returns quickly', () => {
    // each input just under the length cap, so the whole of it is scanned
    const size = MAX_PAGE_CHARS - 1000;   // room for the prefixes below
    expect(size).toBeLessThanOrEqual(1_000_000);
    const fill = (unit: string): string => unit.repeat(Math.ceil(size / unit.length)).slice(0, size);
    const group = '<section class="status-group" aria-labelledby="facilities-wank wank-lifts"><span class="label">1 von 1</span>';
    const cases: [string, string][] = [
      ['100 000 unclosed tags', fill('<div class')],
      ['unclosed quotes', fill('<a b="')],
      ['unclosed comments', fill('<!--')],
      ['endless attributes', `<section class="status-group" ${fill('a=b ')}`],
      ['groups without end', fill(group)],
      ['rows without dots', group + fill('<li class="status-list__row"><div class="status-list__name">')],
      ['nested names', `${group}<li class="status-list__row"><span class="status-list__dot--open"></span>${fill('<div class="status-list__name">x')}`],
      ['open script', `<script>${fill('<li ')}`],
    ];
    const times: string[] = [];
    for (const [what, html] of cases) {
      const t0 = performance.now();
      const r = parseFacilities(html);
      const ms = performance.now() - t0;
      times.push(`${what} ${ms.toFixed(0)} ms`);
      expect(html.length, what).toBeLessThanOrEqual(MAX_PAGE_CHARS);
      expect(html.length, what).toBeGreaterThanOrEqual(MAX_PAGE_CHARS - 1000);
      expect(r.ok, what).toBe(false);
      if (!r.ok) expect(r.reason, what).not.toMatch(/page too long/);
      expect(ms, what).toBeLessThan(1000);
    }
    // over the cap (2 MB, 5 MB): refused before any scan
    for (const mb of [2, 5]) {
      const t0 = performance.now();
      expect(refused(parseFacilities('<a>'.repeat(mb * 1024 * 1024 / 3)))).toMatch(/too long/);
      expect(performance.now() - t0).toBeLessThan(50);
    }
    expect(times).toHaveLength(cases.length);
    if (process.env.RESORT_TIMES) console.log(times.join('\n'));
  });

  test('a note that says closed is never open', () => {
    const lifts = ZUGSPITZE[0];
    const notes = ['vorübergehend geschlossen', 'außer Betrieb', 'AUSSER BETRIEB', 'Außer Betrieb wegen Wind', 'Gesperrt', 'geschlossen',
      'heute GESCHLOSSEN!'];
    for (const note of notes) {
      for (const state of ['open', 'limited']) {
        const r = ok(parseFacilities(makeResortHtml([{ ...lifts, rows: [...lifts.rows.slice(0, 6), { name: 'Brunntallift', type: 'Schlepplift', state, note },
          lifts.rows[7]], counter: '7 von 8 geöffnet' }], { entities: true })));
        expect(r.items[6], `${state} ${note}`).toMatchObject({ name: 'Brunntallift', state: 'unknown', note });
        expect(r.counters[0]).toEqual({ area: 'zugspitze', group: 'lifts', open: 7, total: 8 });
      }
    }
    // a closing word in the time element (where routes are) counts too; an open note stays open
    const route = ok(parseFacilities(makeResortHtml([{ ...lifts, rows: [...lifts.rows.slice(0, 7), { name: 'Neu', state: 'open', time: 'Tal – Berg gesperrt' }],
      counter: '7 von 8 geöffnet' }])));
    expect(route.items[7]).toMatchObject({ state: 'unknown', hours: '', note: 'Tal – Berg gesperrt' });
    expect(ok(parseFacilities(makeResortHtml(ZUGSPITZE))).items.filter((i) => i.state === 'unknown')).toEqual([]);
    // a closing word beside clock times in the time element (that text is dropped from hours and note, but still read)
    for (const time of ['geschlossen ab 12:00', '08:30 – 16:45 Uhr, gesperrt', '08:30–16:45 außer Betrieb']) {
      for (const state of ['open', 'limited']) {
        const r = ok(parseFacilities(makeResortHtml([{ ...lifts, rows: [...lifts.rows.slice(0, 7), { name: 'Neu', state, time }],
          counter: '7 von 8 geöffnet' }])));
        expect(r.items[7], `${state} ${time}`).toMatchObject({ state: 'unknown', hours: '' });
      }
    }
    // anywhere else in the row: an element the parser does not read, the screen-reader text, the type, the name
    const base = makeResortHtml(ZUGSPITZE);
    const firstRowEnd = base.indexOf('</li>');
    const inRow = (from: string, to: string): StatusItem => {
      const at = base.indexOf(from);
      expect(at).toBeGreaterThan(-1);
      expect(at).toBeLessThanOrEqual(firstRowEnd);
      return ok(parseFacilities(base.slice(0, at) + to + base.slice(at + from.length))).items[0];
    };
    expect(inRow('</li>', '<div class="status-list__extra">Heute gesperrt</div></li>')).toMatchObject({ name: 'Seilbahn Zugspitze', state: 'unknown' });
    expect(inRow('hidden, ', 'geschlossen, ')).toMatchObject({ state: 'unknown', hours: '08:30–16:45' });
    expect(inRow('>Pendelbahn<', '>Pendelbahn (au&szlig;er Betrieb)<')).toMatchObject({ state: 'unknown' });
    expect(inRow('Seilbahn Zugspitze', 'Seilbahn Zugspitze <small>GESPERRT</small>')).toMatchObject({ state: 'unknown' });
    expect(inRow('</li>', '<!-- gesperrt --><span data-x="gesperrt"></span></li>')).toMatchObject({ state: 'open' });
    // a closed dot beside a closing word stays closed
    expect(ok(parseFacilities(base)).items[6]).toMatchObject({ state: 'closed', note: 'geschlossen' });
  });

  test('a closing word in a car park row is never open', () => {
    const page = makeResortHtml([{ area: 'zugspitze', group: 'parking', rows: [{ name: 'Parkplatz Eibsee', state: 'open' },
      { name: 'Parkplatz Kreuzeck', state: 'open' }] }]);
    expect(ok(parseParking(page)).items.map((i) => i.state)).toEqual(['open', 'open']);
    const changed = page.replace('Parkplatz Eibsee', 'Parkplatz Eibsee <em>gesperrt</em>');
    expect(ok(parseParking(changed)).items.map((i) => i.state)).toEqual(['unknown', 'open']);
  });

  test('opening hours are valid or dropped', () => {
    const lifts = ZUGSPITZE[0];
    const hoursOf = (time: string): { hours: string; note: string } => {
      const r = ok(parseFacilities(makeResortHtml([{ ...lifts, rows: [{ name: 'Neu', type: 'X', state: 'open', time }, ...lifts.rows.slice(1)] }])));
      return { hours: r.items[0].hours, note: r.items[0].note };
    };
    expect(hoursOf('08:00 – 24:00 Uhr')).toEqual({ hours: '08:00–24:00', note: '' });
    expect(hoursOf('0:00-23.59')).toEqual({ hours: '00:00–23:59', note: '' });
    expect(hoursOf('9:15 bis 15:30 Uhr')).toEqual({ hours: '09:15–15:30', note: '' });
    // nonsense that looks like hours is neither hours nor a note
    for (const bad of ['08:30 – 24:30 Uhr', '16:45 – 08:30 Uhr', '09:00 – 09:00 Uhr', '08:00 – 25:00 Uhr', '08:60 – 16:00', '25:00',
      'ab 09:00 Uhr', '08:30 – 12:00, 13:00 – 16:00 Uhr']) {
      expect(hoursOf(bad), bad).toEqual({ hours: '', note: '' });
    }
    // a route stays a note
    expect(hoursOf('Tal – Berg')).toEqual({ hours: '', note: 'Tal – Berg' });
  });

  test('a page cut off between lists is refused', () => {
    for (const opt of [{}, { wrap: true }] as HtmlOptions[]) {
      const full = makeResortHtml(FULL, opt);
      expect(parseFacilities(full).ok).toBe(true);
      const cuts: number[] = [];
      for (let i = full.indexOf('</section>'); i >= 0; i = full.indexOf('</section>', i + 1)) cuts.push(i, i + '</section>'.length);
      for (let i = full.indexOf('<section'); i >= 0; i = full.indexOf('<section', i + 1)) cuts.push(i);
      cuts.push(full.indexOf('</html>'), full.indexOf('</body>'));
      expect(cuts.length).toBeGreaterThan(20);
      for (const at of cuts) expect(parseFacilities(full.slice(0, at)).ok, `cut at ${at}`).toBe(false);
    }
    const parking = makeResortHtml([{ area: 'zugspitze', group: 'parking', rows: [{ name: 'P1', state: 'open' }] },
      { area: 'wank', group: 'parking', rows: [{ name: 'P2', state: 'closed' }] }]);
    expect(parseParking(parking).ok).toBe(true);
    expect(refused(parseParking(parking.slice(0, parking.indexOf('<section', parking.indexOf('P1')))))).toMatch(/cut off/);
  });

  test('one area missing is accepted', () => {
    const r = ok(parseFacilities(makeResortHtml([...ZUGSPITZE, ...OTHER_AREAS.filter((g) => g.area === 'wank')])));
    expect(new Set(r.items.map((i) => i.area))).toEqual(new Set(['zugspitze', 'wank']));
    expect(r.counters.map((c) => `${c.area}/${c.group}`)).toEqual(['zugspitze/lifts', 'zugspitze/slopes', 'wank/lifts']);
  });
});

describe('parking page', () => {
  const PARKING: GroupSpec[] = [
    {
      area: 'zugspitze', group: 'parking', rows: [
        { name: 'Parkplatz Eibsee', state: 'open' },
        { name: 'Parkplatz Kreuzeck', state: 'closed' },
        { name: 'Parkplatz Neu', state: 'open', note: 'teilweise' },
        { name: 'Parkplatz Widerspruch', state: 'closed', note: 'verfügbar' },
      ],
    },
    { area: 'wank', group: 'parking', rows: [{ name: 'Parkplatz Wankbahn', state: 'unknown', note: 'verfügbar' }] },
  ];

  test('parking is two-state', () => {
    const r = ok(parseParking(makeResortHtml(PARKING, { wrap: true })));
    expect(r.items.map((i) => [i.area, i.group, i.name, i.state])).toEqual([
      ['zugspitze', 'parking', 'Parkplatz Eibsee', 'open'],
      ['zugspitze', 'parking', 'Parkplatz Kreuzeck', 'closed'],
      ['zugspitze', 'parking', 'Parkplatz Neu', 'unknown'],
      ['zugspitze', 'parking', 'Parkplatz Widerspruch', 'unknown'],
      ['wank', 'parking', 'Parkplatz Wankbahn', 'unknown'],
    ]);
    expect(r.items[0]).toMatchObject({ type: '', hours: '', ref: '', note: 'verfügbar' });
    expect(r.items[1].note).toBe('belegt');
    expect(r.counters).toEqual([{ area: 'zugspitze', group: 'parking', open: 2, total: 4 }, { area: 'wank', group: 'parking', open: 0, total: 1 }]);
    for (const v of [{ quote: "'" }, { reverseAttrs: true, extraClasses: true }, { whitespace: 'wide' }, { entities: true }] as HtmlOptions[]) {
      expect(ok(parseParking(makeResortHtml(PARKING, v))), JSON.stringify(v)).toEqual(ok(parseParking(makeResortHtml(PARKING))));
    }
  });

  test('a changed parking page is refused', () => {
    expect(refused(parseParking(makeResortHtml(ZUGSPITZE)))).toMatch(/none of the areas/);
    expect(refused(parseParking(makeResortHtml([{ ...PARKING[0], counter: '3 von 4 frei' }])))).toMatch(/counter/);
    expect(refused(parseParking(makeResortHtml([{ ...PARKING[0], area: 'eibsee' }])))).toMatch(/group/);
    expect(refused(parseParking('<html>Wartungsarbeiten</html>'))).toMatch(/none of the areas/);
    expect(refused(parseParking(makeResortHtml([{ area: 'wank', group: 'parking', rows: [{ name: 'P', state: 'busy' }] }])))).toMatch(/state/);
  });
});

describe('names', () => {
  test('names normalise', () => {
    expect(normaliseName('Kandahar-Express (4er-Sesselbahn)')).toBe(normaliseName('Kandahar Express'));
    expect(normaliseName('Kandahar-Express (4er-Sesselbahn)')).toBe('kandaharexpress');
    expect(normaliseName('C2 Rimmler-Moos-Lift I')).not.toBe(normaliseName('Rimmlermoos-Lift II'));
    expect(normaliseName('C2 Rimmler-Moos-Lift I')).toBe(normaliseName('Rimmlermoos-Lift I'));
    expect(normaliseName('Weißes Tal (3)')).toBe('weissestal');
    expect(normaliseName('3 Weißes Tal')).toBe('weissestal');
    // a lift code is a letter with digits; a lone first letter is part of the name
    expect(normaliseName('H2 Hausbergbahn')).toBe('hausbergbahn');
    expect(normaliseName('H Hausbergbahn')).toBe('hhausbergbahn');
    expect(normaliseName('X-Press')).toBe('xpress');
    expect(normaliseName('I Rimmlermoos')).not.toBe(normaliseName('Rimmlermoos'));
    expect(normaliseName('Längenfelder-Abfahrt I')).toBe('laengenfelderi');
    expect(normaliseName('Längenfelder-Abfahrt II')).toBe('laengenfelderii');
    expect(normaliseName('Kreuzwankl-Abfahrten')).toBe('kreuzwankl');
    expect(normaliseName('Übungslift')).toBe('uebungslift');
    expect(normaliseName('Piste Hexenkessel')).toBe('hexenkessel');
    expect(normaliseName('Kreuzjoch-Hexenkessel Skiweg')).toBe('kreuzjochhexenkesselskiweg');
    expect(normaliseName('6er Sesselbahn Sonnenkar')).toBe('sonnenkar');
    expect(normaliseName('Kandahar 5a Oben')).toBe('kandahar5aoben');
    expect(normaliseName('Panorama 2962')).toBe('panorama2962');
    expect(normaliseName('Weißes Tal Süd (5)')).not.toBe(normaliseName('Weißes Tal (3)'));
    // a decomposed umlaut is the same name; a name that is only a number is kept
    expect(normaliseName('Längenfelder')).toBe('laengenfelder');
    expect(normaliseName('5a')).toBe('5a');
    expect(normaliseName('')).toBe('');
  });

  test('names on the real lists stay apart', () => {
    // Every lift and every piste of one area, as the resort lists them: none may collide with another of its kind.
    const lifts = ['Alpspitzbahn', 'Hochalmbahn', 'Kreuzeckbahn', 'Adamswiesenlift', 'Kreuzwankl (8er-Sesselbahn)', 'Hausbergbahn',
      'Übungslift', 'Rimmlermoos-Lift I', 'Rimmlermoos-Lift II', 'Zauberteppich Kinderland', 'Trögllift',
      'Kandahar-Express (4er-Sesselbahn)', 'Hexenkesselbahn (2er-Sesselbahn)', 'Kreuzeckzubringer', 'Bernadeinlift',
      'Längenfelderbahn (2er-Sesselbahn)', 'Osterfelderkopflift'];
    const pistes = ['Kochelberg-Abfahrt Oben', 'Kochelberg-Abfahrt Unten', 'Horn-Abfahrt', 'Skiroute Standard-Tonihütte', 'Olympia Oben',
      'Olympia Unten', 'Kandahar 5a Oben', 'Kandahar 5a Unten', 'Kandahar 5b Oben', 'Kandahar 5b Unten', 'Bayernhaus-Abfahrt',
      'Kreuzwankl-Abfahrten', 'Trögllifthang', 'Kreuzwankl-Umfahrung', 'Kreuzjoch-Hexenkessel Skiweg', 'Hexenkessel', 'Oberer Skiweg',
      'Rimmlermoos', 'Mittlerer Skiweg', 'Osterfelder-Abfahrt', 'Bernadein-Abfahrt', 'Längenfelder-Abfahrt I', 'Längenfelder-Abfahrt II',
      'Hochalmweg'];
    for (const list of [lifts, pistes]) expect(new Set(list.map(normaliseName)).size).toBe(list.length);
  });

  test('alias table is normalised', () => {
    expect(RESORT_ALIASES[normaliseName('Skiroute Standard-Tonihütte')]).toBe(normaliseName('Standard-Tonihütten-Abfahrt'));
    expect(RESORT_ALIASES[normaliseName('Zauberteppich Kinderland')]).toBe('kinderland');
    for (const [k, v] of Object.entries(RESORT_ALIASES)) {
      expect(normaliseName(k)).toBe(k);
      expect(normaliseName(v)).toBe(v);
    }
    expect(Object.isFrozen(RESORT_ALIASES)).toBe(true);
  });
});

describe('matching to the map', () => {
  const item = (group: StatusItem['group'], name: string, area: StatusItem['area'] = 'garmisch-classic', ref = ''): StatusItem =>
    ({ area, group, name, type: '', state: 'open', hours: '', note: '', ref });

  const MAP: MapName[] = [
    { id: 'w1', kind: 'lift', name: 'Kreuzeckbahn', ref: '', area: 'garmisch-classic' },
    { id: 'w2', kind: 'lift', name: 'Hausbergbahn', ref: '', area: 'garmisch-classic' },
    { id: 'w3', kind: 'lift', name: 'Kandahar-Express', ref: '', area: 'garmisch-classic' },
    { id: 'w4', kind: 'lift', name: 'Rimmler-Moos-Lift I', ref: 'C2', area: 'garmisch-classic' },
    { id: 'w5', kind: 'lift', name: 'Rimmler-Moos-Lift II', ref: 'C3', area: 'garmisch-classic' },
    { id: 'w6', kind: 'lift', name: 'Kinderland', ref: '', area: 'garmisch-classic' },
    { id: 'p1', kind: 'piste', name: 'Olympia-Abfahrt oben', ref: '', area: 'garmisch-classic' },
    { id: 'p2', kind: 'piste', name: 'Längenfelder I', ref: '', area: 'garmisch-classic' },
    { id: 'p3', kind: 'piste', name: 'Längenfelder II', ref: '', area: 'garmisch-classic' },
    { id: 'p4', kind: 'piste', name: 'Standard-Tonihütten-Abfahrt', ref: '', area: 'garmisch-classic' },
    { id: 'p5', kind: 'piste', name: 'Weißes Tal', ref: '3', area: 'zugspitze' },
    { id: 'p6', kind: 'piste', name: 'Kandahar', ref: '5a', area: 'garmisch-classic' },
    { id: 'p7', kind: 'piste', name: 'Kreuzwankl', ref: '', area: 'garmisch-classic' },
    { id: 'k1', kind: 'parking', name: 'Parkplatz Hausberg', ref: '', area: '' },
  ];

  test('matching: alias, number, name', () => {
    const items = [
      item('lifts', 'Kreuzeckbahn'),                       // 0 name
      item('lifts', 'Kandahar-Express (4er-Sesselbahn)'),  // 1 name
      item('lifts', 'Rimmlermoos-Lift II'),                // 2 alias
      item('lifts', 'Zauberteppich Kinderland'),           // 3 alias
      item('slopes', 'Olympia Oben'),                      // 4 alias
      item('slopes', 'Skiroute Standard-Tonihütte'),       // 5 alias
      item('slopes', 'Weißes Tal', 'zugspitze', '3'),      // 6 ref
      item('slopes', 'Längenfelder-Abfahrt II'),           // 7 name
      item('parking', 'Parkplatz Hausberg'),               // 8 name, the map's area unknown
      item('infrastructure', 'Kreuzeckbahn'),              // 9 no kind on the map
    ];
    expect(matchToMap(items, MAP)).toEqual([
      { item: 0, id: 'w1', how: 'name' },
      { item: 1, id: 'w3', how: 'name' },
      { item: 2, id: 'w5', how: 'alias' },
      { item: 3, id: 'w6', how: 'alias' },
      { item: 4, id: 'p1', how: 'alias' },
      { item: 5, id: 'p4', how: 'alias' },
      { item: 6, id: 'p5', how: 'ref' },
      { item: 7, id: 'p3', how: 'name' },
      { item: 8, id: 'k1', how: 'name' },
      { item: 9, id: null, how: 'none' },
    ]);
    expect(matchToMap([], MAP)).toEqual([]);
    expect(matchToMap(items.slice(0, 2), [])).toEqual([{ item: 0, id: null, how: 'none' }, { item: 1, id: null, how: 'none' }]);
  });

  test('no wrong matches', () => {
    const at = (items: StatusItem[], map: MapName[] = MAP) => matchToMap(items, map).map((m) => m.id);
    // a new lift that is not on the map
    expect(at([item('lifts', 'Neue Gondelbahn')])).toEqual([null]);
    // two resort items that would hit one map feature: both unmatched
    expect(at([item('lifts', 'Hausbergbahn'), item('lifts', 'Hausberg-Bahn')])).toEqual([null, null]);
    expect(at([item('parking', 'Parkplatz Hausberg', 'zugspitze'), item('parking', 'Parkplatz Hausberg', 'wank')])).toEqual([null, null]);
    // I and II never swap, in either order
    expect(at([item('slopes', 'Längenfelder-Abfahrt II'), item('slopes', 'Längenfelder-Abfahrt I')])).toEqual(['p3', 'p2']);
    expect(at([item('lifts', 'Rimmlermoos-Lift I'), item('lifts', 'Rimmlermoos-Lift II')])).toEqual(['w4', 'w5']);
    // another area: same name or same number in the wrong area matches nothing
    expect(at([item('lifts', 'Kreuzeckbahn', 'zugspitze')])).toEqual([null]);
    expect(at([item('slopes', 'Irgendwas', 'garmisch-classic', '3')])).toEqual([null]);
    // another kind: the Kreuzwankl chair lift is not the Kreuzwankl piste, a piste named like a lift is not that lift
    expect(at([item('lifts', 'Kreuzwankl (8er-Sesselbahn)')])).toEqual([null]);
    expect(at([item('slopes', 'Kreuzwankl-Abfahrten')])).toEqual(['p7']);
    expect(at([item('slopes', 'Kreuzeckbahn')])).toEqual([null]);
    // a number shared by two map pistes of one area is not unique: no match by number, and no match by a guessed name
    const twice: MapName[] = [...MAP, { id: 'p8', kind: 'piste', name: 'Kandahar unten', ref: '5a', area: 'garmisch-classic' }];
    expect(at([item('slopes', 'Kandahar 5a Oben', 'garmisch-classic', '5a')], twice)).toEqual([null]);
    // two map features with one name: not unique, no match
    const dup: MapName[] = [...MAP, { id: 'w9', kind: 'lift', name: 'Kreuzeck-Bahn', ref: '', area: 'garmisch-classic' }];
    expect(at([item('lifts', 'Kreuzeckbahn')], dup)).toEqual([null]);
    // an alias whose target is not on the map falls through and matches nothing
    expect(at([item('lifts', 'Zauberteppich Kinderland')], MAP.filter((m) => m.id !== 'w6'))).toEqual([null]);
    // an empty name never matches an empty name
    expect(at([item('lifts', '(4er)')], [{ id: 'e', kind: 'lift', name: '', ref: '', area: 'garmisch-classic' }])).toEqual([null]);
  });
});

test.skipIf(!realPages)('the real pages parse', () => {
  const facilities = ok(parseFacilities(readFileSync(join(CACHE, 'anlagen.html'), 'utf8')));
  const parking = ok(parseParking(readFileSync(join(CACHE, 'parken.html'), 'utf8')));
  for (const r of [facilities, parking]) {
    expect(new Set(r.items.map((i) => i.area))).toEqual(new Set(['zugspitze', 'garmisch-classic', 'wank']));
    for (const c of r.counters) {
      const rows = r.items.filter((i) => i.area === c.area && i.group === c.group);
      expect(rows).toHaveLength(c.total);
      expect(rows.filter((i) => i.state === 'open' || i.state === 'limited').length).toBe(c.open);
      expect(rows.every((i) => i.name.length > 0 && !/[<>]|&\w+;/.test(i.name))).toBe(true);
    }
  }
  const lines = [facilities, parking].flatMap((r) => [
    `areas ${new Set(r.items.map((i) => i.area)).size}, groups ${r.counters.length}, items ${r.items.length}`,
    ...r.counters.map((c) => `  ${c.area}/${c.group}: ${c.open}/${c.total}`)]);
  console.log(`real pages:\n${lines.join('\n')}`);
});
