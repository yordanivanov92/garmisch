/**
 * ETRS89 / UTM zone 32N (EPSG:25832): transverse Mercator on the GRS80 ellipsoid, central meridian 9° E,
 * scale 0.9996, false easting 500 000 m, northern hemisphere only.
 *
 * Krüger's n-series to sixth order (coefficients as in Karney, "Transverse Mercator with an accuracy of a few
 * nanometres", J. Geodesy 85, 2011). Within a few degrees of the central meridian the series error is far below
 * a millimetre; the inverse recovers the geodetic latitude from the conformal one by iteration to full precision.
 *
 * The app's copy of the bake's conversion (tools/bake/lib/utm.ts): the two must give the same values.
 */

const A_AXIS = 6378137;
const F = 1 / 298.257222101;
const K0 = 0.9996;
const FALSE_EASTING = 500000;
const LON0 = (9 * Math.PI) / 180;

const N = F / (2 - F);
const E = Math.sqrt(F * (2 - F));          // first eccentricity
const N2 = N * N, N3 = N2 * N, N4 = N3 * N, N5 = N4 * N, N6 = N5 * N;
/** Rectifying radius times the scale factor: metres per radian of the series' ξ and η. */
const KA = K0 * (A_AXIS / (1 + N)) * (1 + N2 / 4 + N4 / 64 + N6 / 256);

/** Forward coefficients α1..α6 (geodetic conformal coordinates -> rectifying ones). */
const ALPHA = [
  N / 2 - (2 / 3) * N2 + (5 / 16) * N3 + (41 / 180) * N4 - (127 / 288) * N5 + (7891 / 37800) * N6,
  (13 / 48) * N2 - (3 / 5) * N3 + (557 / 1440) * N4 + (281 / 630) * N5 - (1983433 / 1935360) * N6,
  (61 / 240) * N3 - (103 / 140) * N4 + (15061 / 26880) * N5 + (167603 / 181440) * N6,
  (49561 / 161280) * N4 - (179 / 168) * N5 + (6601661 / 7257600) * N6,
  (34729 / 80640) * N5 - (3418889 / 1995840) * N6,
  (212378941 / 319334400) * N6,
];
/** Inverse coefficients β1..β6. */
const BETA = [
  N / 2 - (2 / 3) * N2 + (37 / 96) * N3 - (1 / 360) * N4 - (81 / 512) * N5 + (96199 / 604800) * N6,
  (1 / 48) * N2 + (1 / 15) * N3 - (437 / 1440) * N4 + (46 / 105) * N5 - (1118711 / 3870720) * N6,
  (17 / 480) * N3 - (37 / 840) * N4 - (209 / 4480) * N5 + (5569 / 90720) * N6,
  (4397 / 161280) * N4 - (11 / 504) * N5 - (830251 / 7257600) * N6,
  (4583 / 161280) * N5 - (108847 / 3991680) * N6,
  (20648693 / 638668800) * N6,
];

const DEG = Math.PI / 180;

/** Geodetic latitude / longitude in degrees (ETRS89) to UTM 32N easting and northing in metres. */
export function toUtm(lat: number, lon: number): { E: number; N: number } {
  const phi = lat * DEG;
  const lambda = lon * DEG - LON0;
  const sinPhi = Math.sin(phi);
  // Conformal latitude χ through t = tan χ.
  const t = Math.sinh(Math.atanh(sinPhi) - E * Math.atanh(E * sinPhi));
  const xiP = Math.atan2(t, Math.cos(lambda));
  const etaP = Math.atanh(Math.sin(lambda) / Math.sqrt(1 + t * t));
  let xi = xiP;
  let eta = etaP;
  for (let j = 1; j <= 6; j++) {
    const a = ALPHA[j - 1];
    xi += a * Math.sin(2 * j * xiP) * Math.cosh(2 * j * etaP);
    eta += a * Math.cos(2 * j * xiP) * Math.sinh(2 * j * etaP);
  }
  return { E: FALSE_EASTING + KA * eta, N: KA * xi };
}

/** UTM 32N easting and northing in metres to geodetic latitude / longitude in degrees (ETRS89). */
export function fromUtm(easting: number, northing: number): { lat: number; lon: number } {
  const xi = northing / KA;
  const eta = (easting - FALSE_EASTING) / KA;
  let xiP = xi;
  let etaP = eta;
  for (let j = 1; j <= 6; j++) {
    const b = BETA[j - 1];
    xiP -= b * Math.sin(2 * j * xi) * Math.cosh(2 * j * eta);
    etaP -= b * Math.cos(2 * j * xi) * Math.sinh(2 * j * eta);
  }
  const chi = Math.asin(Math.sin(xiP) / Math.cosh(etaP));
  const lambda = Math.atan2(Math.sinh(etaP), Math.cos(xiP));
  // Geodetic latitude from the conformal one: fixed-point iteration, converges to machine precision in a few steps.
  const base = Math.tan(Math.PI / 4 + chi / 2);
  let phi = chi;
  for (let i = 0; i < 20; i++) {
    const es = E * Math.sin(phi);
    const next = 2 * Math.atan(base * ((1 + es) / (1 - es)) ** (E / 2)) - Math.PI / 2;
    if (Math.abs(next - phi) < 1e-15) { phi = next; break; }
    phi = next;
  }
  return { lat: phi / DEG, lon: (lambda + LON0) / DEG };
}
