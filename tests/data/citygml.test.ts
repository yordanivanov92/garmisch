// The CityGML reader (tools/bake/buildings/citygml.ts) on small inline documents: CityGML 2.0 and 1.0, a Building with a
// BuildingPart, typed and untyped surfaces, geometry inline in the boundary surfaces or in the solid, broken input.
import { describe, expect, test } from 'vitest';
import { parseCityGml, type ParsedBuilding } from '../../tools/bake/buildings/citygml';
import { buildBuilding, drawnKind, newellNormal } from '../../tools/bake/buildings/mesh';

type P = [number, number, number];
type Kind = 'roof' | 'wall' | 'ground';
interface Poly { id: string; kind: Kind; rings: P[][] }

// A 10 m x 8 m house with a gable roof (ridge along E at 709 m) and a 4 m x 4 m flat-roofed garage (BuildingPart) to its
// east. Rings are counter-clockwise seen from outside, as CityGML has them; E0, N0 is the south-west corner.
const E0 = 656000;
const N0 = 5260000;
const p = (e: number, n: number, h: number): P => [E0 + e, N0 + n, h];
const HOUSE: Poly[] = [
  { id: 'g1', kind: 'ground', rings: [[p(0, 0, 700), p(0, 8, 700), p(10, 8, 700), p(10, 0, 700)]] },
  { id: 'r1', kind: 'roof', rings: [[p(0, 0, 706), p(10, 0, 706), p(10, 4, 709), p(0, 4, 709)]] },
  { id: 'r2', kind: 'roof', rings: [[p(0, 4, 709), p(10, 4, 709), p(10, 8, 706), p(0, 8, 706)]] },
  { id: 'w1', kind: 'wall', rings: [[p(0, 0, 700), p(10, 0, 700), p(10, 0, 706), p(0, 0, 706)]] },
  { id: 'w2', kind: 'wall', rings: [[p(10, 8, 700), p(0, 8, 700), p(0, 8, 706), p(10, 8, 706)]] },
  { id: 'w3', kind: 'wall', rings: [[p(10, 0, 700), p(10, 8, 700), p(10, 8, 706), p(10, 4, 709), p(10, 0, 706)],
    // a window-sized hole in the east gable, clockwise seen from outside
    [p(10, 3, 702), p(10, 3, 704), p(10, 5, 704), p(10, 5, 702)]] },
  { id: 'w4', kind: 'wall', rings: [[p(0, 8, 700), p(0, 0, 700), p(0, 0, 706), p(0, 4, 709), p(0, 8, 706)]] },
];
const GARAGE: Poly[] = [
  { id: 'g2', kind: 'ground', rings: [[p(10, 0, 700), p(10, 4, 700), p(14, 4, 700), p(14, 0, 700)]] },
  { id: 'r3', kind: 'roof', rings: [[p(10, 0, 703), p(14, 0, 703), p(14, 4, 703), p(10, 4, 703)]] },
  { id: 'w5', kind: 'wall', rings: [[p(10, 0, 700), p(14, 0, 700), p(14, 0, 703), p(10, 0, 703)]] },
  { id: 'w6', kind: 'wall', rings: [[p(14, 0, 700), p(14, 4, 700), p(14, 4, 703), p(14, 0, 703)]] },
  { id: 'w7', kind: 'wall', rings: [[p(14, 4, 700), p(10, 4, 700), p(10, 4, 703), p(14, 4, 703)]] },
];
const SURFACE = { roof: 'RoofSurface', wall: 'WallSurface', ground: 'GroundSurface' } as const;

const posList = (ring: P[], gml: string): string =>
  `<${gml}:posList srsDimension="3">${[...ring, ring[0]].map((q) => q.join(' ')).join(' ')}</${gml}:posList>`;
const pos = (ring: P[], gml: string): string => [...ring, ring[0]].map((q) => `<${gml}:pos>${q.join(' ')}</${gml}:pos>`).join('\n');

function polygon(poly: Poly, gml: string, usePos = false): string {
  const ring = (r: P[]) => `<${gml}:LinearRing>${usePos ? pos(r, gml) : posList(r, gml)}</${gml}:LinearRing>`;
  const holes = poly.rings.slice(1).map((r) => `<${gml}:interior>${ring(r)}</${gml}:interior>`).join('');
  return `<${gml}:Polygon ${gml}:id="${poly.id}"><${gml}:exterior>${ring(poly.rings[0])}</${gml}:exterior>${holes}</${gml}:Polygon>`;
}

/** CityGML 2.0: the solid holds the geometry; the boundary surfaces point at it with xlink:href. */
function doc20(): string {
  const solid = (polys: Poly[]) => `<bldg:lod2Solid><gml:Solid><gml:exterior><gml:CompositeSurface>
${polys.map((q) => `<gml:surfaceMember>${polygon(q, 'gml')}</gml:surfaceMember>`).join('\n')}
</gml:CompositeSurface></gml:exterior></gml:Solid></bldg:lod2Solid>`;
  const bounded = (polys: Poly[]) => polys.map((q) => `<bldg:boundedBy><bldg:${SURFACE[q.kind]} gml:id="s_${q.id}">
<bldg:lod2MultiSurface><gml:MultiSurface><gml:surfaceMember xlink:href="#${q.id}"/></gml:MultiSurface></bldg:lod2MultiSurface>
</bldg:${SURFACE[q.kind]}></bldg:boundedBy>`).join('\n');
  return `<?xml version="1.0" encoding="UTF-8"?>
<!-- CityGML 2.0 sample with <tags> in a comment -->
<core:CityModel xmlns:core="http://www.opengis.net/citygml/2.0" xmlns:bldg="http://www.opengis.net/citygml/building/2.0"
  xmlns:gml="http://www.opengis.net/gml" xmlns:xlink="http://www.w3.org/1999/xlink">
<gml:boundedBy><gml:Envelope srsName="EPSG:25832" srsDimension="3"><gml:lowerCorner>0 0 0</gml:lowerCorner><gml:upperCorner>1 1 1</gml:upperCorner></gml:Envelope></gml:boundedBy>
<core:cityObjectMember>
<bldg:Building gml:id="DEBY_TEST_1">
<bldg:measuredHeight uom="m">9</bldg:measuredHeight>
${solid(HOUSE)}
${bounded(HOUSE)}
<bldg:consistsOfBuildingPart><bldg:BuildingPart gml:id="DEBY_TEST_1_part">
<bldg:measuredHeight uom="m">3</bldg:measuredHeight>
${solid(GARAGE)}
${bounded(GARAGE)}
</bldg:BuildingPart></bldg:consistsOfBuildingPart>
</bldg:Building>
</core:cityObjectMember>
</core:CityModel>
`;
}

/** CityGML 1.0, Bavarian style: the boundary surfaces hold the geometry, the solid points at it; other prefixes, a
 *  default namespace, one ring written as gml:pos points. */
function doc10(): string {
  const solid = (polys: Poly[]) => `<b:lod2Solid><g:Solid srsDimension="3"><g:exterior><g:CompositeSurface>
${polys.map((q) => `<g:surfaceMember xlink:href="#${q.id}"/>`).join('\n')}
</g:CompositeSurface></g:exterior></g:Solid></b:lod2Solid>`;
  const bounded = (polys: Poly[]) => polys.map((q) => `<b:boundedBy><b:${SURFACE[q.kind]} g:id="s_${q.id}">
<gen:stringAttribute name="Flaeche"><gen:value>1.0</gen:value></gen:stringAttribute>
<b:lod2MultiSurface><g:MultiSurface srsDimension="3"><g:surfaceMember>${polygon(q, 'g', q.id === 'r1')}</g:surfaceMember></g:MultiSurface></b:lod2MultiSurface>
</b:${SURFACE[q.kind]}></b:boundedBy>`).join('\n');
  return `<?xml version="1.0" encoding="UTF-8"?>
<CityModel xmlns="http://www.opengis.net/citygml/1.0" xmlns:b="http://www.opengis.net/citygml/building/1.0"
  xmlns:g="http://www.opengis.net/gml" xmlns:gen="http://www.opengis.net/citygml/generics/1.0" xmlns:xlink="http://www.w3.org/1999/xlink">
<g:name>LoD2_32_656_5260_2_BY</g:name>
<cityObjectMember>
<b:Building g:id="DEBY_TEST_1">
<creationDate>2019-12-09</creationDate>
<b:function>31001_2000</b:function>
<externalReference><informationSystem>x</informationSystem><externalObject><name>DEBYvAAAAAAxLWfd</name></externalObject></externalReference>
<g:name>Haus &amp; Hof</g:name>
<b:measuredHeight uom="urn:adv:uom:m">9.000</b:measuredHeight>
${solid([...HOUSE, ...GARAGE])}
${bounded(HOUSE)}
<b:consistsOfBuildingPart><b:BuildingPart g:id="DEBY_TEST_1_part"><b:function>51009_1610</b:function><g:name>Garage</g:name>
${bounded(GARAGE)}
</b:BuildingPart></b:consistsOfBuildingPart>
<b:address><Address><xalAddress><xAL:AddressDetails xmlns:xAL="urn:oasis:names:tc:ciq:xsdschema:xAL:2.0"><xAL:Locality Type="Town"><xAL:LocalityName>Garmisch-Partenkirchen &amp; Umgebung</xAL:LocalityName></xAL:Locality></xAL:AddressDetails></xalAddress></Address></b:address>
</b:Building>
</cityObjectMember>
<cityObjectMember>
<b:Building g:id="DEBY_TEST_2"><b:lod2Solid><g:Solid/></b:lod2Solid></b:Building>
</cityObjectMember>
</CityModel>
`;
}

const canonical = (b: ParsedBuilding): string[] => b.surfaces.map((s) => JSON.stringify(s)).sort();
const expected = (polys: Poly[]): string[] => polys.map((q) => JSON.stringify({ kind: q.kind, rings: q.rings })).sort();

describe('CityGML reader', () => {
  test('parses 2.0 and 1.0 alike', () => {
    const a = parseCityGml(doc20());
    const b = parseCityGml(doc10());
    expect(a.map((x) => x.gmlId)).toEqual(['DEBY_TEST_1']);
    expect(b.map((x) => x.gmlId)).toEqual(['DEBY_TEST_1', 'DEBY_TEST_2']);
    expect(a[0].measuredHeight).toBe(9);
    expect(b[0].measuredHeight).toBe(9);
    expect(b[1]).toEqual({ gmlId: 'DEBY_TEST_2', measuredHeight: null, function: null, name: null, surfaces: [] });
    // The Building's own function code and name; the part's and the external reference's <name> are not it.
    expect([a[0].function, a[0].name, b[0].function, b[0].name]).toEqual([null, null, '31001_2000', 'Haus & Hof']);
    // Rings come back without the closing repeat, outer ring first, coordinates as written (UTM E, N, height).
    expect(canonical(a[0])).toEqual(expected([...HOUSE, ...GARAGE]));
    expect(canonical(b[0])).toEqual(canonical(a[0]));
  });

  test('parts merge into their building', () => {
    for (const doc of [doc20(), doc10()]) {
      const [house] = parseCityGml(doc);
      const count = (k: string) => house.surfaces.filter((s) => s.kind === k).length;
      expect([count('roof'), count('wall'), count('ground'), count('other')]).toEqual([3, 7, 2, 0]);
      const garageRoof = house.surfaces.find((s) => s.kind === 'roof' && s.rings[0].every((q) => q[2] === 703));
      expect(garageRoof).toBeDefined();
      expect(house.surfaces.find((s) => s.rings.length === 2)?.kind).toBe('wall');
    }
  });

  test('untyped surfaces classified by normal', () => {
    // Geometry straight in the building's lod2MultiSurface: a pitched roof plane, a wall, a downward overhang soffit,
    // a gentle slope just above the roof threshold (ny 0.3) and a slightly tilted wall (ny 0.2).
    const polys: P[][] = [
      [p(0, 0, 706), p(10, 0, 706), p(10, 4, 709), p(0, 4, 709)],     // roof, ny 0.8
      [p(0, 0, 700), p(10, 0, 700), p(10, 0, 706), p(0, 0, 706)],     // wall, ny 0
      [p(0, 0, 706), p(0, 4, 706), p(10, 4, 706), p(10, 0, 706)],     // facing down, ny −1
    ];
    const tilt = (ny: number): P[] => {   // a 4 m x 4 m square facing south with normal height ny
      const run = 4 * ny;
      const rise = 4 * Math.sqrt(1 - ny * ny);
      return [p(20, 0, 700), p(24, 0, 700), p(24, run, 700 + rise), p(20, run, 700 + rise)];
    };
    polys.push(tilt(0.3), tilt(0.2));
    const xml = `<CityModel xmlns:gml="http://www.opengis.net/gml"><cityObjectMember><Building gml:id="U1"><lod2MultiSurface><gml:MultiSurface>
${polys.map((r, i) => `<gml:surfaceMember>${polygon({ id: `u${i}`, kind: 'wall', rings: [r] }, 'gml')}</gml:surfaceMember>`).join('\n')}
</gml:MultiSurface></lod2MultiSurface></Building></cityObjectMember></CityModel>`;
    const [b] = parseCityGml(xml);
    expect(b.surfaces.map((s) => s.kind)).toEqual(['other', 'other', 'other', 'other', 'other']);
    const kinds = b.surfaces.map((s) => drawnKind(s.kind, newellNormal(s.rings[0])[2]));   // UTM: index 2 is up
    expect(kinds).toEqual(['roof', 'wall', null, 'roof', 'wall']);
    // Typed surfaces keep their type whatever their normal; ground is never drawn.
    expect(drawnKind('roof', -0.5)).toBe('roof');
    expect(drawnKind('wall', 1)).toBe('wall');
    expect(drawnKind('ground', -1)).toBe(null);
    // Through the mesher, on flat ground at 700 m: the soffit is gone, roofs face up, walls are vertical-ish.
    const built = buildBuilding(b, { heightAt: () => 700 });
    if ('drop' in built) throw new Error(`dropped: ${built.drop}`);
    const { near } = built;
    let roofTris = 0;
    let wallTris = 0;
    for (let t = 0; t < near.indices.length; t += 3) {
      const v = near.indices[t];
      if (near.parts[v] === 1) {
        roofTris++;
        expect(near.normals[v * 3 + 1]).toBeGreaterThan(0.25);
      } else {
        wallTris++;
        expect(Math.abs(near.normals[v * 3 + 1])).toBeLessThanOrEqual(0.25);
      }
    }
    expect([roofTris, wallTris]).toEqual([4, 4]);
  });

  test('broken input fails with a clear error and never hangs', () => {
    const full = doc10();
    for (const cut of [100, 1200, Math.floor(full.length / 2), full.length - 20]) {
      expect(() => parseCityGml(full.slice(0, cut))).toThrow(/truncated|unclosed|unterminated/);
    }
    expect(() => parseCityGml('<CityModel><Building gml:id="x"></CityModel>')).toThrow(/<\/CityModel>.*<Building>|mismatched/);
    expect(() => parseCityGml('<CityModel><Building gml:id="x"><lod2MultiSurface><Polygon><exterior><LinearRing>'
      + '<posList>1 2 3 4 5</posList></LinearRing></exterior></Polygon></lod2MultiSurface></Building></CityModel>')).toThrow(/posList/);
    expect(() => parseCityGml('<CityModel><Building gml:id="x"><lod2MultiSurface><Polygon><exterior><LinearRing>'
      + '<posList>1 2 3 4 5 six 7 8 9</posList></LinearRing></exterior></Polygon></lod2MultiSurface></Building></CityModel>')).toThrow(/number/);
    // An empty tile (the provider ships those) and a document without buildings are fine.
    expect(parseCityGml('<?xml version="1.0"?>\n<core:CityModel xmlns:core="x"><gml:name>empty</gml:name></core:CityModel>\n')).toEqual([]);
  });
});
