/**
 * A small streaming reader for CityGML 1.0 and 2.0 LoD2 buildings. It scans the text tag by tag and matches element
 * local names only (any prefix, any namespace), so a tile of tens of megabytes never becomes a DOM. Every step moves
 * forward through the text; broken input (a cut-off file, mismatched tags, a bad coordinate list) throws an Error that
 * says what and where, and the caller adds the file name.
 *
 * What it keeps: per bldg:Building its gml:id, measuredHeight, function code, name and every LoD2 polygon,
 * BuildingParts merged in. A polygon
 * takes its kind from the boundary surface that contains it or points at it with xlink:href (RoofSurface, WallSurface,
 * GroundSurface); polygons of other outer surfaces and polygons with no boundary surface are 'other'. Closure, interior
 * (LoD4) and opening surfaces are left out: they are never drawn. Geometry under lod0/lod1/lod3/lod4 elements is ignored.
 */

export interface ParsedBuilding {
  gmlId: string;
  measuredHeight: number | null;
  /** The Building's own bldg:function (an ALKIS code such as "31001_1000"; bridges are "53001_1800"), null if none. */
  function: string | null;
  /** The Building's own gml:name, null if none. */
  name: string | null;
  /** One entry per polygon. Rings are [UTM E, N, height] without the closing repeat; ring 0 is the outer ring. */
  surfaces: { kind: 'roof' | 'wall' | 'ground' | 'other'; rings: [number, number, number][][] }[];
}

type Kind = ParsedBuilding['surfaces'][number]['kind'];
type SurfaceKind = Kind | 'skip';

const SURFACE_KINDS = new Map<string, SurfaceKind>([
  ['RoofSurface', 'roof'], ['WallSurface', 'wall'], ['GroundSurface', 'ground'],
  ['OuterCeilingSurface', 'other'], ['OuterFloorSurface', 'other'],
  ['ClosureSurface', 'skip'], ['InteriorWallSurface', 'skip'], ['CeilingSurface', 'skip'], ['FloorSurface', 'skip'],
  ['Door', 'skip'], ['Window', 'skip'],
]);
const OTHER_LOD = /^lod[0134]/;

interface RawPolygon { id: string | null; rings: [number, number, number][][]; context: SurfaceKind | null }
interface Open {
  gmlId: string;
  measuredHeight: number | null;
  partHeight: number | null;
  function: string | null;
  name: string | null;
  polygons: RawPolygon[];
  refs: Map<string, SurfaceKind>;   // polygon id -> kind of the boundary surface pointing at it
}

/** XML white space: space, tab, carriage return, line feed. */
const isSpace = (c: number): boolean => c === 32 || c === 9 || c === 10 || c === 13;

/** Local name of a qualified XML name: "bldg:Building" -> "Building". */
const localName = (q: string): string => q.slice(q.indexOf(':') + 1);

function decodeEntities(s: string): string {
  if (s.indexOf('&') < 0) return s;
  return s.replace(/&(amp|lt|gt|quot|apos|#\d+|#x[0-9a-fA-F]+);/g, (_, e: string) => {
    switch (e) {
      case 'amp': return '&';
      case 'lt': return '<';
      case 'gt': return '>';
      case 'quot': return '"';
      case 'apos': return "'";
      default: return String.fromCodePoint(e[1] === 'x' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10));
    }
  });
}

export function parseCityGml(xml: string): ParsedBuilding[] {
  const out: ParsedBuilding[] = [];
  const stack: string[] = [];          // local names of the open elements
  const where = (at: number): string => {
    let line = 1;
    for (let i = xml.indexOf('\n'); i >= 0 && i < at; i = xml.indexOf('\n', i + 1)) line++;
    return `line ${line} (offset ${at})`;
  };
  const fail = (msg: string, at: number): never => { throw new Error(`${msg} at ${where(at)}`); };

  let building: Open | null = null;
  let buildingDepth = -1;              // stack depth of the open Building element
  const surfaceStack: { depth: number; kind: SurfaceKind }[] = [];
  let otherLodDepth = -1;              // depth of an open lod0/1/3/4 element, -1 when none
  let polygon: RawPolygon | null = null;
  let polygonDepth = -1;
  let ring: number[] | null = null;
  let ringIsOuter = true;
  let ringDepth = -1;
  let textTarget: 'coords' | 'pos' | 'height' | 'function' | 'name' | null = null;
  let textStart = 0;
  let heightOwner: 'building' | 'part' = 'building';

  const parseNumbers = (text: string, what: string, at: number): number[] => {
    const parts = text.trim().split(/[\s,]+/);
    if (parts.length === 1 && parts[0] === '') return [];
    const nums = new Array<number>(parts.length);
    for (let i = 0; i < parts.length; i++) {
      const v = Number(parts[i]);
      if (!Number.isFinite(v)) fail(`${what}: "${parts[i].slice(0, 20)}" is not a number`, at);
      nums[i] = v;
    }
    return nums;
  };

  let pos = 0;
  const n = xml.length;
  while (pos < n) {
    const lt = xml.indexOf('<', pos);
    if (lt < 0) {
      if (stack.length === 0 && xml.slice(pos).trim() !== '') fail('text after the last element', pos);
      break;
    }
    if (xml.startsWith('<!--', lt)) {
      const end = xml.indexOf('-->', lt + 4);
      if (end < 0) fail('unterminated comment', lt);
      pos = end + 3;
      continue;
    }
    if (xml.startsWith('<![CDATA[', lt)) {
      const end = xml.indexOf(']]>', lt + 9);
      if (end < 0) fail('unterminated CDATA section', lt);
      pos = end + 3;
      continue;
    }
    if (xml.startsWith('<?', lt)) {
      const end = xml.indexOf('?>', lt + 2);
      if (end < 0) fail('unterminated processing instruction', lt);
      pos = end + 2;
      continue;
    }
    if (xml.startsWith('<!', lt)) {
      const end = xml.indexOf('>', lt + 2);
      if (end < 0) fail('unterminated declaration', lt);
      pos = end + 1;
      continue;
    }

    // End tag
    if (xml.charCodeAt(lt + 1) === 47 /* / */) {
      const gt = xml.indexOf('>', lt + 2);
      if (gt < 0) fail('unterminated end tag', lt);
      const name = localName(xml.slice(lt + 2, gt).trim());
      const top = stack.pop();
      if (top === undefined) fail(`</${name}> without an open element`, lt);
      if (top !== name) fail(`mismatched </${name}>, expected </${top}>`, lt);
      const depth = stack.length;   // depth the closed element had
      if (textTarget !== null) {
        const text = xml.slice(textStart, lt);
        if (textTarget === 'function' || textTarget === 'name') {
          if (building) building[textTarget] = decodeEntities(text.trim());
        } else if (textTarget === 'height') {
          const v = Number(text.trim());
          if (building && Number.isFinite(v) && text.trim() !== '') {
            if (heightOwner === 'building') building.measuredHeight = v;
            else building.partHeight = Math.max(building.partHeight ?? -Infinity, v);
          }
        } else if (ring) {
          const nums = parseNumbers(text, name, textStart);
          if (textTarget === 'pos' && nums.length !== 3) fail(`${name} with ${nums.length} numbers, expected 3`, textStart);
          if (nums.length % 3 !== 0) fail(`${name} with ${nums.length} numbers is not a list of 3D points`, textStart);
          for (const v of nums) ring.push(v);
        }
        textTarget = null;
      }
      if (depth === ringDepth && ring && polygon) {
        const pts: [number, number, number][] = [];
        for (let i = 0; i < ring.length; i += 3) pts.push([ring[i], ring[i + 1], ring[i + 2]]);
        const last = pts[pts.length - 1];
        if (pts.length > 1 && last[0] === pts[0][0] && last[1] === pts[0][1] && last[2] === pts[0][2]) pts.pop();
        if (ringIsOuter) polygon.rings.unshift(pts);
        else polygon.rings.push(pts);
        ring = null;
        ringDepth = -1;
      } else if (depth === polygonDepth && polygon) {
        if (building && polygon.rings.length > 0) building.polygons.push(polygon);
        polygon = null;
        polygonDepth = -1;
      } else if (surfaceStack.length && surfaceStack[surfaceStack.length - 1].depth === depth) {
        surfaceStack.pop();
      } else if (depth === otherLodDepth) {
        otherLodDepth = -1;
      } else if (depth === buildingDepth && building) {
        out.push(finish(building));
        building = null;
        buildingDepth = -1;
      }
      pos = gt + 1;
      continue;
    }

    // Start tag: name, attributes (quoted values may hold '>'), maybe self-closing.
    let i = lt + 1;
    for (let c = xml.charCodeAt(i); i < n && !isSpace(c) && c !== 47 && c !== 62; c = xml.charCodeAt(++i));
    const qname = xml.slice(lt + 1, i);
    if (qname === '') fail('empty element name', lt);
    let id: string | null = null;
    let href: string | null = null;
    let srsDim: string | null = null;
    let selfClosing = false;
    for (;;) {
      while (i < n && isSpace(xml.charCodeAt(i))) i++;
      if (i >= n) fail(`unterminated <${localName(qname)}> start tag`, lt);
      const c = xml[i];
      if (c === '>') { i++; break; }
      if (c === '/') {
        if (xml[i + 1] !== '>') fail(`stray "/" in <${localName(qname)}>`, i);
        selfClosing = true;
        i += 2;
        break;
      }
      const eq = xml.indexOf('=', i);
      if (eq < 0) fail(`unterminated <${localName(qname)}> start tag`, lt);
      const attr = localName(xml.slice(i, eq).trim());
      let q = eq + 1;
      while (q < n && isSpace(xml.charCodeAt(q))) q++;
      const quote = xml[q];
      if (quote !== '"' && quote !== "'") {
        if (q >= n) fail(`unterminated <${localName(qname)}> start tag`, lt);
        fail(`attribute ${attr} of <${localName(qname)}> is not quoted`, q);
      }
      const close = xml.indexOf(quote, q + 1);
      if (close < 0) fail(`unterminated <${localName(qname)}> start tag`, lt);
      const value = decodeEntities(xml.slice(q + 1, close));
      if (attr === 'id') id = value;
      else if (attr === 'href') href = value;
      else if (attr === 'srsDimension') srsDim = value;
      i = close + 1;
    }
    const name = localName(qname);
    const depth = stack.length;   // depth of this element once opened

    if (name === 'Building' && !building) {
      building = { gmlId: id ?? '', measuredHeight: null, partHeight: null, function: null, name: null, polygons: [], refs: new Map() };
      buildingDepth = depth;
      if (!id) fail('Building without gml:id', lt);
    } else if (building) {
      if (otherLodDepth < 0 && OTHER_LOD.test(name)) {
        otherLodDepth = depth;
      } else if (SURFACE_KINDS.has(name) && polygon === null) {
        surfaceStack.push({ depth, kind: SURFACE_KINDS.get(name)! });
      } else if ((name === 'function' || name === 'name') && depth === buildingDepth + 1) {
        textTarget = name;
      } else if (name === 'measuredHeight') {
        const parent = stack[stack.length - 1];
        if (parent === 'Building' || parent === 'BuildingPart') {
          textTarget = 'height';
          heightOwner = parent === 'Building' ? 'building' : 'part';
        }
      } else if (otherLodDepth < 0) {
        const surface = surfaceStack.length ? surfaceStack[surfaceStack.length - 1].kind : null;
        if (href && name === 'surfaceMember' && surface !== null) {
          building.refs.set(href.startsWith('#') ? href.slice(1) : href, surface);
        } else if (name === 'Polygon' && polygon === null) {
          polygon = { id, rings: [], context: surface };
          polygonDepth = depth;
        } else if (polygon && name === 'LinearRing' && ring === null) {
          const parent = stack[stack.length - 1];
          ringIsOuter = parent === 'exterior' || parent === 'outerBoundaryIs';
          ring = [];
          ringDepth = depth;
        } else if (ring && (name === 'posList' || name === 'pos' || name === 'coordinates')) {
          if (srsDim !== null && srsDim !== '3') fail(`${name} with srsDimension ${srsDim}, expected 3`, lt);
          textTarget = name === 'pos' ? 'pos' : 'coords';
        }
      }
    }

    if (selfClosing) {
      // A self-closing element opens and closes at once: undo what was started for it.
      if (textTarget !== null) textTarget = null;
      if (depth === ringDepth) { ring = null; ringDepth = -1; }
      if (depth === polygonDepth) { polygon = null; polygonDepth = -1; }
      if (surfaceStack.length && surfaceStack[surfaceStack.length - 1].depth === depth) surfaceStack.pop();
      if (depth === otherLodDepth) otherLodDepth = -1;
      if (depth === buildingDepth && building) {
        out.push(finish(building));
        building = null;
        buildingDepth = -1;
      }
    } else {
      stack.push(name);
      if (textTarget !== null) textStart = i;
    }
    pos = i;
  }
  if (stack.length) fail(`truncated: unclosed <${stack[stack.length - 1]}> (inside ${stack.slice(0, -1).map((s) => `<${s}>`).join(' ') || 'nothing'})`, n);
  return out;
}

function finish(b: Open): ParsedBuilding {
  const surfaces: ParsedBuilding['surfaces'] = [];
  for (const p of b.polygons) {
    let kind: SurfaceKind | null = p.context;
    if (kind === null && p.id !== null) kind = b.refs.get(p.id) ?? null;
    if (kind === 'skip') continue;
    surfaces.push({ kind: kind ?? 'other', rings: p.rings });
  }
  return { gmlId: b.gmlId, measuredHeight: b.measuredHeight ?? b.partHeight, function: b.function, name: b.name, surfaces };
}
