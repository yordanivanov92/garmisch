/**
 * The resort's lift, piste and car-park status, read from its two public web pages, and the matching of those items
 * to the map's features by name.
 *
 * The pages are HTML for people, not an interface: they can change at any time. The parsers therefore read only a few
 * class names and ids, check what they read against the page's own counters (the "<n> von <m>" above each list) and
 * refuse the whole page (`ok: false` with a reason) as soon as anything does not add up. A refused page means "status
 * unavailable"; a wrong "open" on a closed lift is the one thing this module must never produce.
 *
 * Structure read (as of December 2026). On the lift/piste page each list is a `section.status-group` whose
 * `aria-labelledby` names its area and its group ("facilities-<area> <area>-<lifts|slopes|infrastructure>"); on the
 * parking page it names the area only ("parking-<area>"). A list starts with a counter (`.label`: "<n> von <m> …") and
 * holds rows `li.status-list__row`, each with a dot whose modifier is the state (`status-list__dot--open|limited|
 * closed|unknown`), the name (`.status-list__name`), on the lift/piste page the kind of lift or piste
 * (`.status-list__area`), and either the hours (`.status-list__time`, with screen-reader text in a `.visually-hidden`
 * span) or a note (`.status-list__note`, with a state modifier when not open). Parking rows say "verfügbar" or
 * "belegt" and carry no counts of spaces.
 *
 * Beyond the counters, a page is refused when it does not end in `</html>` after its last list (cut off), and when a
 * dot or a note carries a state marker this parser does not know. A row whose dot says open or limited while any text
 * in the row (note, time, name, hidden text …) says closed ("geschlossen", "gesperrt", "außer Betrieb", in any wording
 * around them) is kept with state `unknown`.
 * Text in the time element that holds a clock time but is not a valid range of opening hours is dropped.
 *
 * The scan is a hand-written, single-pass tokenizer (no regular expression runs over the page as a whole, so nothing
 * can backtrack), on pages up to MAX_PAGE_CHARS long. It never throws.
 *
 * Pure: no network, no clock. The pages are fetched by the caller (and by tools/live/record.ts for the tests).
 */

export const FACILITIES_URL = 'https://zugspitze.de/anlagen';
export const PARKING_URL = 'https://zugspitze.de/parken';
export const STATUS_CREDIT = 'Lift, piste and parking status: zugspitze.de (Bayerische Zugspitzbahn)';
/** Longest page scanned, in UTF-16 units. The real pages are about 270 000; anything this long is not one of them
 *  (and the scan of a page this long holds at most a few tens of MB on a phone). */
export const MAX_PAGE_CHARS = 1_000_000;
/** Longest name, type, hours or note accepted; the real ones are under 50. A longer one means the page is not understood. */
const MAX_FIELD_CHARS = 200;

export type Area = 'zugspitze' | 'garmisch-classic' | 'wank';
export type State = 'open' | 'limited' | 'closed' | 'unknown';
export interface StatusItem {
  area: Area;
  group: 'lifts' | 'slopes' | 'infrastructure' | 'parking';
  name: string;
  /** The kind of lift or piste as the page words it ("6er Sesselbahn", "Piste"); '' for car parks. */
  type: string;
  state: State;
  /** Opening hours as "HH:MM–HH:MM", or ''. */
  hours: string;
  /** The page's note ("geschlossen", "verfügbar", a route "A – B" shown where hours would be), or ''. */
  note: string;
  /** Piste number, taken from a trailing "(3)" on a piste's name (which is then left out of `name`), or ''. */
  ref: string;
}
export type ResortResult =
  | { ok: true; items: StatusItem[]; counters: { area: Area; group: string; open: number; total: number }[] }
  | { ok: false; reason: string };

/** The areas, in the order the pages list them. */
export const AREAS: readonly Area[] = Object.freeze(['zugspitze', 'garmisch-classic', 'wank'] as Area[]);
const FACILITY_GROUPS = ['lifts', 'slopes', 'infrastructure'] as const;
const STATES: readonly State[] = ['open', 'limited', 'closed', 'unknown'];

// ---------------------------------------------------------------- tokenizer

interface Tok {
  kind: 'open' | 'close' | 'text';
  /** Lower-case tag name ('' for text). */
  name: string;
  /** Classes of an opening tag. */
  cls: readonly string[];
  /** `aria-labelledby` of an opening tag, or ''. */
  label: string;
  /** Raw text (entities not yet decoded). */
  text: string;
}

const NO_CLASSES: readonly string[] = [];
const VOID = new Set(['area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta', 'source', 'track', 'wbr']);
const RAW_TEXT = new Set(['script', 'style', 'textarea', 'title']);

const isSpace = (c: number): boolean => c === 32 || c === 9 || c === 10 || c === 13 || c === 12;
const isAlpha = (c: number): boolean => (c >= 65 && c <= 90) || (c >= 97 && c <= 122);
const isNameChar = (c: number): boolean => isAlpha(c) || (c >= 48 && c <= 57) || c === 45 || c === 95 || c === 58;

/**
 * Splits a page into opening tags, closing tags and text, in one pass. Comments, doctype and the contents of script
 * and style elements are skipped. A tag interrupted by another "<" is dropped (its characters become text); a quote
 * or a comment that never closes ends the scan there, as does a page that ends inside a tag. Every character is
 * looked at a bounded number of times.
 */
function tokenize(html: string): Tok[] {
  const toks: Tok[] = [];
  const n = html.length;
  let p = 0;
  let textFrom = 0;
  const text = (end: number): void => {
    if (end > textFrom) toks.push({ kind: 'text', name: '', cls: NO_CLASSES, label: '', text: html.slice(textFrom, end) });
  };
  scan: while (p < n) {
    const lt = html.indexOf('<', p);
    if (lt < 0) break;
    const c1 = html.charCodeAt(lt + 1);
    if (c1 === 33 || c1 === 63) {                                     // <! or <?
      const comment = html.startsWith('<!--', lt);
      const end = comment ? html.indexOf('-->', lt + 4) : html.indexOf('>', lt + 2);
      text(lt);
      if (end < 0) { textFrom = n; break; }
      p = textFrom = end + (comment ? 3 : 1);
      continue;
    }
    let i = lt + 1;
    const close = c1 === 47;                                          // </
    if (close) i++;
    const nameFrom = i;
    if (!isAlpha(html.charCodeAt(i))) { p = lt + 1; continue; }       // "<" in text
    while (i < n && isNameChar(html.charCodeAt(i))) i++;
    const name = html.slice(nameFrom, i).toLowerCase();
    let cls = '';
    let label = '';
    for (;;) {
      while (i < n && (isSpace(html.charCodeAt(i)) || html.charCodeAt(i) === 47)) i++;
      if (i >= n) { text(lt); textFrom = n; break scan; }             // page ends inside a tag
      const c = html.charCodeAt(i);
      if (c === 62) { i++; break; }                                   // >
      if (c === 60) { p = i; continue scan; }                         // "<" inside a tag: not a tag after all
      const attrFrom = i;
      while (i < n) {
        const d = html.charCodeAt(i);
        if (isSpace(d) || d === 61 || d === 62 || d === 47 || d === 60) break;
        i++;
      }
      if (i === attrFrom) { i++; continue; }                          // a stray "=": skip it
      const attr = html.slice(attrFrom, i).toLowerCase();
      let j = i;
      while (j < n && isSpace(html.charCodeAt(j))) j++;
      if (html.charCodeAt(j) !== 61) continue;                        // attribute without a value
      j++;
      while (j < n && isSpace(html.charCodeAt(j))) j++;
      let value: string;
      const q = html.charCodeAt(j);
      if (q === 34 || q === 39) {
        const end = html.indexOf(q === 34 ? '"' : "'", j + 1);
        if (end < 0) { text(lt); textFrom = n; break scan; }          // a quote that never closes
        value = html.slice(j + 1, end);
        i = end + 1;
      } else {
        i = j;
        while (i < n) {
          const d = html.charCodeAt(i);
          if (isSpace(d) || d === 62 || d === 60) break;
          i++;
        }
        value = html.slice(j, i);
      }
      if (attr === 'class') cls = value;
      else if (attr === 'aria-labelledby') label = value;
    }
    text(lt);
    toks.push(close
      ? { kind: 'close', name, cls: NO_CLASSES, label: '', text: '' }
      : { kind: 'open', name, cls: cls ? cls.split(/[ \t\n\r\f]+/).filter(Boolean) : NO_CLASSES, label, text: '' });
    p = textFrom = i;
    if (!close && RAW_TEXT.has(name)) {                               // skip to the element's end tag
      const re = new RegExp(`</${name}`, 'gi');
      re.lastIndex = i;
      const m = re.exec(html);
      if (!m) { textFrom = n; break; }
      if (name === 'title' || name === 'textarea') text(m.index);
      p = textFrom = m.index;
    }
  }
  text(n);
  return toks;
}

// ---------------------------------------------------------------- text

const ENTITIES: Readonly<Record<string, string>> = {
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', shy: '', ndash: '–', mdash: '—', hellip: '…',
  szlig: 'ß', auml: 'ä', ouml: 'ö', uuml: 'ü', Auml: 'Ä', Ouml: 'Ö', Uuml: 'Ü',
  aacute: 'á', agrave: 'à', acirc: 'â', eacute: 'é', egrave: 'è', ecirc: 'ê', iacute: 'í', oacute: 'ó', ocirc: 'ô',
  uacute: 'ú', ccedil: 'ç', ntilde: 'ñ', lsquo: '‘', rsquo: '’', sbquo: '‚', ldquo: '“', rdquo: '”', bdquo: '„',
  middot: '·', deg: '°', bull: '•', euro: '€', copy: '©', reg: '®',
};

/** Decodes character references; an unknown named one is left as it is. */
function decodeEntities(s: string): string {
  if (!s.includes('&')) return s;
  return s.replace(/&(?:#(\d{1,7})|#[xX]([0-9a-fA-F]{1,6})|([a-zA-Z][a-zA-Z0-9]{1,31}));/g, (all, dec?: string, hex?: string, named?: string) => {
    if (named !== undefined) return Object.hasOwn(ENTITIES, named) ? ENTITIES[named] : all;
    const cp = dec !== undefined ? Number(dec) : parseInt(hex as string, 16);
    return cp > 0 && cp <= 0x10ffff && !(cp >= 0xd800 && cp <= 0xdfff) ? String.fromCodePoint(cp) : '�';
  });
}

/** Decoded, with invisible characters dropped and runs of white space made one space, trimmed. */
const clean = (s: string): string => decodeEntities(s).replace(/[\u00ad\u200b-\u200d\u2060\ufeff]/g, '').replace(/\s+/g, ' ').trim();

/**
 * The text inside the element opened at toks[at], searching no further than `end`; tags are dropped, and so is the
 * content of `.visually-hidden` elements (screen-reader text in front of the hours).
 */
function textOf(toks: Tok[], at: number, end: number): string {
  const root = toks[at].name;
  if (VOID.has(root)) return '';
  let depth = 0;
  let hidden: { name: string; depth: number } | null = null;
  let out = '';
  for (let j = at + 1; j < end; j++) {
    const t = toks[j];
    if (t.kind === 'text') {
      if (!hidden) out += t.text;
    } else if (t.kind === 'open') {
      if (VOID.has(t.name)) continue;
      if (t.name === root) depth++;
      if (hidden) { if (t.name === hidden.name) hidden.depth++; } else if (t.cls.includes('visually-hidden')) hidden = { name: t.name, depth: 0 };
    } else {
      if (hidden && t.name === hidden.name) { if (hidden.depth === 0) hidden = null; else hidden.depth--; }
      if (t.name === root) { if (depth === 0) break; depth--; }
    }
  }
  return clean(out);
}

/** First opening tag in [from, end) that has class `c`, or -1. */
function find(toks: Tok[], from: number, end: number, c: string): number {
  for (let j = from; j < end; j++) if (toks[j].kind === 'open' && toks[j].cls.includes(c)) return j;
  return -1;
}

/**
 * The time element's text: valid opening hours ("08:30 – 16:45 Uhr", "8.30-16.45" …) as "08:30–16:45"; text without
 * any clock time (a route) as `route`; anything else that holds a clock time but is not valid hours (24:30, an end
 * before the start, two equal times, more than a range) as neither: it is dropped, never shown as text.
 */
function timeOf(s: string): { hours: string; route: string } {
  const m = s.length > 40 ? null : /^(\d{1,2})[:.](\d{2}) ?(?:–|—|-|bis) ?(\d{1,2})[:.](\d{2})(?: ?Uhr)?$/i.exec(s);
  if (m) {
    const [h1, m1, h2, m2] = [m[1], m[2], m[3], m[4]].map(Number);
    const from = h1 * 60 + m1, to = h2 * 60 + m2;
    if (m1 <= 59 && m2 <= 59 && to <= 24 * 60 && from < to) {
      const hm = (h: number, mi: number): string => `${String(h).padStart(2, '0')}:${String(mi).padStart(2, '0')}`;
      return { hours: `${hm(h1, m1)}–${hm(h2, m2)}`, route: '' };
    }
  }
  return /\d[:.]\d\d/.test(s) ? { hours: '', route: '' } : { hours: '', route: s };
}

/** Words that, anywhere in a row's text, say a lift, piste or car park is not running, compared after `foldNote`. */
const CLOSING_WORDS = ['geschlossen', 'gesperrt', 'ausser betrieb'];

/** Text for comparing words: NFC, lower case, ß as ss. */
const foldNote = (s: string): string => s.normalize('NFC').toLowerCase().replace(/ß/g, 'ss');

/** A piste's trailing "(3)" or "(5a)" as its number. */
function splitRef(name: string): { name: string; ref: string } {
  if (!name.endsWith(')')) return { name, ref: '' };
  const open = name.lastIndexOf('(');
  const inner = name.slice(open + 1, -1).trim();
  const rest = name.slice(0, Math.max(open, 0)).trim();
  return open > 0 && rest && /^\d{1,3}[a-z]?$/i.test(inner) ? { name: rest, ref: inner } : { name, ref: '' };
}

// ---------------------------------------------------------------- the pages

type Kind = 'facilities' | 'parking';
const fail = (reason: string): ResortResult => ({ ok: false, reason });

/** Area and group a list is labelled with; null when it belongs to the other page; a string when it is not understood. */
function groupOf(label: string, kind: Kind): { area: Area; group: StatusItem['group'] } | null | string {
  const words = label.split(/[ \t\n\r\f]+/).filter(Boolean);
  const own = words.filter((w) => w.startsWith(kind === 'facilities' ? 'facilities-' : 'parking-'));
  if (own.length === 0) return null;
  const unknown = `a group this parser does not know: "${label.slice(0, 80)}"`;
  if (own.length > 1) return unknown;
  const area = own[0].slice(own[0].indexOf('-') + 1) as Area;
  if (!AREAS.includes(area)) return unknown;
  if (kind === 'parking') return { area, group: 'parking' };
  const rest = words.filter((w) => w !== own[0]);
  const group = rest.length === 1 && rest[0].startsWith(`${area}-`) ? rest[0].slice(area.length + 1) : '';
  return (FACILITY_GROUPS as readonly string[]).includes(group) ? { area, group: group as StatusItem['group'] } : unknown;
}

function parseRow(toks: Tok[], from: number, end: number, kind: Kind, where: string): { item: Omit<StatusItem, 'area' | 'group'>; dot: State } | string {
  const dots = new Set<string>();
  for (let j = from; j < end; j++) {
    if (toks[j].kind !== 'open') continue;
    for (const c of toks[j].cls) if (c.startsWith('status-list__dot--')) dots.add(c.slice('status-list__dot--'.length));
  }
  const dot = dots.size === 1 ? [...dots][0] as State : null;
  if (!dot || !STATES.includes(dot)) return `${where}: no recognised state (dot ${dots.size ? [...dots].join('+').slice(0, 40) : 'missing'})`;

  const at = (c: string): string => { const j = find(toks, from, end, c); return j < 0 ? '' : textOf(toks, j, end); };
  const name = at('status-list__name');
  if (!name) return `${where}: a row without a name`;
  const type = at('status-list__area');
  const time = at('status-list__time');
  let note = at('status-list__note');
  if (Math.max(name.length, type.length, time.length, note.length) > MAX_FIELD_CHARS) return `${where}: a text too long for a row`;
  for (let j = from; j < end; j++) {
    if (toks[j].kind !== 'open') continue;
    for (const c of toks[j].cls) {
      if (!c.startsWith('status-list__note--')) continue;
      const s = c.slice('status-list__note--'.length) as State;
      if (!STATES.includes(s)) return `${where} "${name}": a note marker this parser does not know (${s.slice(0, 40)})`;
      if (s !== dot) return `${where} "${name}": note (${s}) and dot (${dot}) contradict each other`;
    }
  }
  // Every text node of the row, whichever element holds it and hidden or not (name, type, time, note, screen-reader
  // text, and any text the fields above do not read). With an open or limited dot, a closing word anywhere in it makes
  // this row's state unknown; the counter, which counts dots, is still checked as it stands. Not looked at: attribute
  // values, comments and script/style contents, none of which is shown as text.
  let all = '';
  for (let j = from; j < end; j++) if (toks[j].kind === 'text') all += toks[j].text;
  const rowText = foldNote(clean(all));
  const saysClosed = (dot === 'open' || dot === 'limited') && CLOSING_WORDS.some((w) => rowText.includes(w));
  const word = foldNote(note);
  if (kind === 'parking') {
    const state: State = saysClosed ? 'unknown'
      : dot === 'open' && word === 'verfügbar' ? 'open' : dot === 'closed' && word === 'belegt' ? 'closed' : 'unknown';
    return { item: { name, type: '', state, hours: '', note, ref: '' }, dot };
  }
  if (word === 'geöffnet' && dot === 'closed') return `${where} "${name}": note "${note}" and dot (${dot}) contradict each other`;
  const { hours, route } = timeOf(time);
  if (route) note = note ? `${route}, ${note}` : route;               // a route where hours would be
  return { item: { name, type, state: saysClosed ? 'unknown' : dot, hours, note, ref: '' }, dot };
}

function parsePage(html: unknown, kind: Kind): ResortResult {
  if (typeof html !== 'string') return fail('the page is not text');
  if (html.length === 0) return fail('empty page');
  if (html.length > MAX_PAGE_CHARS) return fail(`page too long (${html.length} characters, at most ${MAX_PAGE_CHARS} are read)`);
  const toks = tokenize(html);

  const starts: number[] = [];
  for (let j = 0; j < toks.length; j++) if (toks[j].kind === 'open' && toks[j].name === 'section' && toks[j].cls.includes('status-group')) starts.push(j);

  const items: StatusItem[] = [];
  const counters: { area: Area; group: string; open: number; total: number }[] = [];
  const seen = new Set<string>();
  for (let g = 0; g < starts.length; g++) {
    const s = starts[g];
    const which = groupOf(toks[s].label, kind);
    if (which === null) continue;
    if (typeof which === 'string') return fail(which);
    const { area, group } = which;
    const key = `${area}/${group}`;
    if (seen.has(key)) return fail(`group ${key} appears twice`);
    seen.add(key);

    const limit = g + 1 < starts.length ? starts[g + 1] : toks.length;
    let end = limit;
    for (let j = s + 1; j < limit; j++) if (toks[j].kind === 'close' && toks[j].name === 'section') { end = j; break; }

    const rows: number[] = [];
    for (let j = s + 1; j < end; j++) if (toks[j].kind === 'open' && toks[j].name === 'li' && toks[j].cls.includes('status-list__row')) rows.push(j);

    const labelAt = find(toks, s + 1, rows.length ? rows[0] : end, 'label');
    const count = labelAt < 0 ? null : /^(\d{1,4}) ?von ?(\d{1,4})(?!\d)/.exec(textOf(toks, labelAt, end));
    if (!count) return fail(`group ${key} has no counter`);
    const said = { open: Number(count[1]), total: Number(count[2]) };

    let open = 0;
    for (let r = 0; r < rows.length; r++) {
      const row = parseRow(toks, rows[r], r + 1 < rows.length ? rows[r + 1] : end, kind, `group ${key} row ${r + 1}`);
      if (typeof row === 'string') return fail(row);
      if (row.dot === 'open' || row.dot === 'limited') open++;
      const item: StatusItem = { area, group, ...row.item };
      if (group === 'slopes') Object.assign(item, splitRef(item.name));
      items.push(item);
    }
    if (said.total !== rows.length || said.open !== open) {
      return fail(`group ${key}: counter says ${said.open} of ${said.total} open, the rows say ${open} of ${rows.length}`);
    }
    counters.push({ area, group, open, total: rows.length });
  }
  if (counters.length === 0) return fail(`none of the areas ${AREAS.join(', ')} found on the ${kind} page`);
  if (items.length === 0) return fail('no rows in any group');
  // A page cut off between two lists would otherwise parse with only the lists before the cut.
  let complete = false;
  for (let j = starts[starts.length - 1] + 1; j < toks.length && !complete; j++) complete = toks[j].kind === 'close' && toks[j].name === 'html';
  if (!complete) return fail('the page ends before its closing </html>: cut off');
  return { ok: true, items, counters };
}

/** The lift/piste page (FACILITIES_URL): lifts, pistes and the other offers ("infrastructure") of the three areas. */
export function parseFacilities(html: string): ResortResult {
  try {
    return parsePage(html, 'facilities');
  } catch (e) {
    return fail(`unreadable page (${String((e as Error)?.message ?? e)})`);
  }
}

/** The parking page (PARKING_URL): open = "verfügbar", closed = "belegt", anything else or a disagreeing dot = unknown. */
export function parseParking(html: string): ResortResult {
  try {
    return parsePage(html, 'parking');
  } catch (e) {
    return fail(`unreadable page (${String((e as Error)?.message ?? e)})`);
  }
}

// ---------------------------------------------------------------- names

const DROPPED_WORDS = new Set(['abfahrt', 'abfahrten', 'piste', 'lift', 'sesselbahn']);

/**
 * A name reduced for comparison: lower case; ä, ö, ü, ß as ae, oe, ue, ss; bracketed parts removed; the words
 * "abfahrt", "abfahrten", "piste", "lift", "sesselbahn" and seat counts ("6er") removed ("skiweg" and "bahn" stay);
 * a leading piste number or lift code ("3 ", "5a ", "C2 ": a letter needs digits after it, so "X-Press" keeps its "x")
 * removed when more follows; then only letters and digits,
 * run together. Roman numerals and trailing numbers stay ("…-Lift I" and "…-Lift II" differ).
 */
export function normaliseName(s: string): string {
  const t = String(s ?? '').normalize('NFC').toLowerCase()
    .replace(/ä/g, 'ae').replace(/ö/g, 'oe').replace(/ü/g, 'ue').replace(/ß/g, 'ss');
  let kept = '';
  let depth = 0;
  for (const c of t) {
    if (c === '(' || c === '[') depth++;
    else if (c === ')' || c === ']') depth = Math.max(0, depth - 1);
    else if (depth === 0) kept += c;
  }
  const words = kept.split(/[^\p{L}\p{N}]+/u).filter((w) => w && !DROPPED_WORDS.has(w) && !/^\d+er$/.test(w));
  if (words.length > 1 && /^(?:\d+[a-z]?|[a-z]\d+)$/.test(words[0])) words.shift();
  return words.join('');
}

export interface MapName {
  id: string; kind: 'lift' | 'piste' | 'parking'; name: string; ref: string; area: Area | '';
  /** A lift only: the map features it is drawn on, bottom first, when that is not just `id` (a lift mapped in
   *  sections); empty: the map has no geometry for it (matched and counted, never drawn). */
  sections?: readonly string[];
}
export interface Match { item: number; id: string | null; how: 'alias' | 'ref' | 'name' | 'none' }

/**
 * Resort spelling -> map spelling, for names that normalise differently: the resort's lift and piste names as its page
 * gives them, against the map's (OpenStreetMap's, in the provisional bake of the extract of 31 May 2026). Check again
 * when the map is baked anew. A resort name with no map feature of its own, or with two (a lift mapped in two
 * sections), has no entry: it stays unmatched rather than colour the wrong feature.
 */
const ALIAS_PAIRS: readonly (readonly [string, string])[] = [
  // zugspitze
  ['Gletscherbahn', 'Zugspitz-Gletscherbahn'],
  ['Wetterwandeck (6er-Sesselbahn)', 'Wetterwandeckbahn'],
  ['Skilift Weißes Tal', 'Weisses Tal'],
  ['Brunntallift', 'Brunntal'],
  // garmisch-classic
  ['Kreuzwankl (8er-Sesselbahn)', 'Kreuzwankl Ski Express'],
  ['Rimmlermoos-Lift I', 'Rimmlermooslift 1'],
  ['Rimmlermoos-Lift II', 'Rimmlermooslift 2'],
  ['Zauberteppich Kinderland', 'Kinderland'],
  ['Olympia Oben', 'Olympia Abfahrt oben'],
  ['Olympia Unten', 'Olympia Abfahrt unten'],
  ['Skiroute Standard-Tonihütte', 'Standard-Tonihütten-Abfahrt'],
  ['Kreuzjoch-Hexenkessel Skiweg', 'Kreuzjoch-Hexenkessel'],
];

/** Normalised resort name -> normalised map name. */
export const RESORT_ALIASES: Readonly<Record<string, string>> = Object.freeze(
  Object.fromEntries(ALIAS_PAIRS.map(([resort, map]) => [normaliseName(resort), normaliseName(map)])));

const KIND_OF: Record<StatusItem['group'], MapName['kind'] | null> = { lifts: 'lift', slopes: 'piste', parking: 'parking', infrastructure: null };

/**
 * Which map feature each item is, by (1) the alias table, (2) the same piste number in the same area, (3) the same
 * normalised name; in each step the map feature must be of the item's kind, in its area (or of unknown area, except
 * for numbers), and the only one that fits. No fuzzy matching. Two items that land on one map feature are both left
 * unmatched: an item without a match stays in the list as unmatched, never on the wrong lift.
 */
export function matchToMap(items: StatusItem[], map: MapName[]): Match[] {
  const norm = map.map((m) => normaliseName(m.name));
  const refOf = (r: string): string => String(r ?? '').trim().toLowerCase();
  const found = items.map((it, k): Match => {
    const none: Match = { item: k, id: null, how: 'none' };
    const kind = KIND_OF[it.group];
    if (!kind) return none;
    const cands: number[] = [];
    for (let j = 0; j < map.length; j++) if (map[j].kind === kind && (map[j].area === it.area || map[j].area === '')) cands.push(j);
    const only = (js: number[]): string | null => (js.length === 1 ? map[js[0]].id : null);
    const n = normaliseName(it.name);
    if (n && Object.hasOwn(RESORT_ALIASES, n)) {
      const id = only(cands.filter((j) => norm[j] === RESORT_ALIASES[n]));
      if (id !== null) return { item: k, id, how: 'alias' };
    }
    const ref = refOf(it.ref);
    if (ref) {
      const id = only(cands.filter((j) => map[j].area === it.area && refOf(map[j].ref) === ref));
      if (id !== null) return { item: k, id, how: 'ref' };
    }
    if (n) {
      const id = only(cands.filter((j) => norm[j] === n));
      if (id !== null) return { item: k, id, how: 'name' };
    }
    return none;
  });
  const uses = new Map<string, number>();
  for (const m of found) if (m.id !== null) uses.set(m.id, (uses.get(m.id) ?? 0) + 1);
  return found.map((m) => (m.id !== null && (uses.get(m.id) ?? 0) > 1 ? { item: m.item, id: null, how: 'none' } : m));
}
