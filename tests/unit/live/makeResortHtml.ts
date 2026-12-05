/**
 * Builds test pages shaped like the resort's lift/piste page and parking page, from a short spec. The structure
 * (elements, nesting, class names, ids and the counter's wording) follows the real pages; every text in them is
 * whatever the spec says, and the surrounding markup is invented. The real pages are all rights reserved and are
 * never committed: tests that read them are skipped when `.cache/live/` has none.
 */

export interface RowSpec {
  name: string;
  /** The type line under the name (lifts, pistes and the rest; parking rows have none). */
  type?: string;
  /** The dot's modifier: 'open' | 'limited' | 'closed' | 'unknown', anything else to test refusal, '' for none. */
  state: string;
  /** Opening hours or a route, in the time element; when absent, a note is written. */
  time?: string;
  /** The note's text; defaults to the page's word for the state. */
  note?: string;
  /** The note's state modifier (`status-list__note--<x>`); defaults to the state when it is not open; '' for none. */
  noteMod?: string;
}

export interface GroupSpec {
  area: string;
  group: 'lifts' | 'slopes' | 'infrastructure' | 'parking';
  /** The counter's text; default "<open or limited> von <rows> geöffnet" ("frei" on the parking page); null: none. */
  counter?: string | null;
  rows: RowSpec[];
}

export interface HtmlOptions {
  quote?: '"' | "'";
  /** Write each tag's attributes in reverse order. */
  reverseAttrs?: boolean;
  /** Add unrelated classes before and after the ones the parser reads. */
  extraClasses?: boolean;
  /** 'pretty': newlines and indentation as a template engine leaves them; 'none': no whitespace between tags;
   *  'wide': extra spaces and newlines inside tags and around texts. */
  whitespace?: 'pretty' | 'none' | 'wide';
  /** Write non-ASCII letters and dashes as named and numeric entities. */
  entities?: boolean;
  /** Wrap the lists in about 5 KB of unrelated markup, styles and a script that mention the same class names. */
  wrap?: boolean;
}

const NOTE: Record<string, string> = { open: 'geöffnet', closed: 'geschlossen', limited: 'eingeschränkt', unknown: 'unbekannt' };
const PARKING_NOTE: Record<string, string> = { open: 'verfügbar', closed: 'belegt' };
const TITLE: Record<string, string> = { lifts: 'Lifts &amp; lines', slopes: 'Runs', infrastructure: 'Other' };

const NAMED: Record<string, string> = { ä: '&auml;', ö: '&ouml;', ü: '&uuml;', Ä: '&Auml;', Ö: '&Ouml;', Ü: '&Uuml;', ß: '&szlig;' };

/** Dashes written so far, so that entity pages alternate between the decimal and the hexadecimal reference. */
let dash = 0;

function escapeText(s: string, entities: boolean): string {
  return s.replace(/[&<>]/g, (c) => (c === '&' ? '&amp;' : c === '<' ? '&lt;' : '&gt;'))
    .replace(/[äöüÄÖÜß–]/g, (c) => {
      if (!entities) return c;
      if (c === '–') return dash++ % 2 === 0 ? '&#8211;' : '&#x2013;';
      return NAMED[c];
    });
}

export function makeResortHtml(spec: GroupSpec[], opt: HtmlOptions = {}): string {
  const q = opt.quote ?? '"';
  const ws = opt.whitespace ?? 'pretty';
  const ent = opt.entities ?? false;
  const parking = spec.length > 0 && spec.every((g) => g.group === 'parking');
  if (!parking && spec.some((g) => g.group === 'parking')) throw new Error('makeResortHtml: parking and facilities groups on one page');

  const nl = ws === 'none' ? '' : '\n';
  const ind = (n: number): string => (ws === 'pretty' ? '    '.repeat(n) : ws === 'wide' ? '  ' : '');
  const text = (s: string): string => (ws === 'wide' ? `\n   ${escapeText(s, ent)}  \n` : escapeText(s, ent));

  /** One opening tag; `cls` is the list of classes the parser reads, other attributes follow. */
  const open = (name: string, cls: string[] | null, attrs: [string, string][] = []): string => {
    const all: [string, string][] = [];
    if (cls) {
      const classes = opt.extraClasses ? ['js-x', ...cls, 'u-extra'] : cls;
      all.push(['class', classes.join(ws === 'wide' ? '  ' : ' ')]);
    }
    all.push(...attrs);
    if (opt.reverseAttrs) all.reverse();
    const sp = ws === 'wide' ? '  ' : ' ';
    const eq = ws === 'wide' ? ' = ' : '=';
    return `<${name}${all.map(([k, v]) => `${sp}${k}${eq}${q}${v}${q}`).join('')}${ws === 'wide' ? ' ' : ''}>`;
  };

  const row = (r: RowSpec, depth: number): string => {
    const dot = ['status-list__dot', ...(r.state ? [`status-list__dot--${r.state}`] : [])];
    const icon = `${open('span', ['icon', 'icon-x', 'status-list__icon'], [['aria-hidden', 'true']])}</span>`;
    const name = `${open('div', ['status-list__name'])}${nl}${ind(depth + 2)}${icon}${text(r.name)}${nl}${ind(depth + 1)}</div>`;
    let status: string;
    if (r.time !== undefined) {
      status = `${open('div', ['status-list__time'])}${open('span', ['visually-hidden'])}hidden, </span>${text(r.time)}</div>`;
    } else {
      const words = parking ? PARKING_NOTE : NOTE;
      const modWord = r.noteMod ?? (r.state && r.state !== 'open' && r.state in NOTE ? r.state : '');
      const mod = modWord ? [`status-list__note--${modWord}`] : [];
      status = `${open('div', ['status-list__note', ...mod])}${text(r.note ?? words[r.state] ?? '')}</div>`;
    }
    const lines = [
      open('li', ['status-list__row']),
      `${ind(1)}${open('span', dot, [['aria-hidden', 'true']])}</span>`,
      ...(parking
        ? [`${ind(1)}${name}`]
        : [`${ind(1)}<div>`, `${ind(2)}${name}`,
          ...(r.type !== undefined ? [`${ind(2)}${open('div', ['status-list__area'])}${text(r.type)}</div>`] : []), `${ind(1)}</div>`]),
      `${ind(1)}${open('div', ['status-list__status'])}`, `${ind(2)}${status}`, `${ind(1)}</div>`,
      '</li>',
    ];
    return lines.map((l) => ind(depth) + l).join(nl);
  };

  const group = (g: GroupSpec, depth: number): string => {
    const label = parking ? `parking-${g.area}` : `facilities-${g.area} ${g.area}-${g.group}`;
    const titleId = parking ? `parking-${g.area}` : `${g.area}-${g.group}`;
    const open_ = g.rows.filter((r) => r.state === 'open' || r.state === 'limited').length;
    const counter = g.counter === undefined ? `${open_} von ${g.rows.length} ${parking ? 'frei ' : 'geöffnet'}` : g.counter;
    const lines = [
      open('section', ['status-group'], [['aria-labelledby', label]]),
      `${ind(1)}${open('div', ['status-group__head'])}`,
      `${ind(2)}${open('h3', ['status-group__title'], [['id', titleId]])}${parking ? escapeText(g.area, false) : TITLE[g.group]}</h3>`,
      ...(counter === null ? [] : [`${ind(2)}${open('span', ['label', 'text-muted'])}${text(counter)}</span>`]),
      `${ind(1)}</div>`,
      `${ind(1)}${open('ul', ['status-list'])}`,
      ...g.rows.map((r) => row(r, 2)),
      `${ind(1)}</ul>`,
      '</section>',
    ];
    return lines.map((l) => ind(depth) + l).join(nl);
  };

  let body: string;
  if (parking) {
    body = [
      open('section', ['content-block', 'container'], [['aria-labelledby', 'parking-title']]),
      `${open('div', ['title-block'])}<h2 class=${q}title-block__title${q}><span id=${q}parking-title${q}>Car parks</span></h2></div>`,
      open('div', ['facilities']), ...spec.map((g) => group(g, 1)), '</div>', '</section>',
    ].join(nl);
  } else {
    const areas = [...new Set(spec.map((g) => g.area))];
    body = areas.map((a) => [
      open('section', ['content-block', 'container', 'anchor-section'], [['aria-labelledby', `facilities-${a}`]]),
      `${ind(1)}${open('div', ['title-block'])}${open('div', ['title-block__head'])}${open('h2', ['title-block__title'], [['id', `facilities-${a}`]])}Area ${a}</h2></div></div>`,
      `${ind(1)}${open('div', ['facilities'])}`,
      ...spec.filter((g) => g.area === a).map((g) => group(g, 2)),
      `${ind(1)}</div>`,
      '</section>',
    ].join(nl)).join(nl);
  }

  if (!opt.wrap) return `<!DOCTYPE html>${nl}<html lang="de"><head><title>Test</title></head><body>${nl}${body}${nl}</body></html>`;
  const style = '.status-list__row{display:grid}.status-list__dot--open{background:green}.status-list__dot--limited{background:orange}'
    + '.status-list__dot--closed{background:red}.status-list__dot--unknown{border:1px solid}'
    + '.status-group{gap:1rem}/* <section class="status-group" aria-labelledby="facilities-wank wank-lifts"> */';
  const script = 'var tpl = \'<section class="status-group" aria-labelledby="facilities-wank wank-lifts"><li class="status-list__row">'
    + '<span class="status-list__dot status-list__dot--open"></span></li></section>\'; if (a < b && b > c) { run(tpl); }';
  const filler = (n: number): string => Array.from({ length: n }, (_, i) =>
    `<div class="teaser teaser--${i}"><a href="/page-${i}?a=1&amp;b=2">Link ${i}</a><p>Some unrelated text, number ${i} &ndash; more &nbsp; text.</p></div>`).join(nl);
  return [
    '<!DOCTYPE html>', '<html lang="de">', '<head>', '<meta charset="utf-8">', `<style>${style}</style>`,
    `<script>${script}</script>`, '</head>', '<body>', '<!-- a comment with <li class="status-list__row"> inside -->',
    filler(20), body, filler(20), '<footer><p>Footer</p></footer>', '</body>', '</html>',
  ].join(nl);
}
