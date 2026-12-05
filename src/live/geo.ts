/**
 * Coordinates for the live data: lon/lat (ETRS89/WGS84, degrees) <-> the map's world frame, and lon/lat <-> the
 * DWD radar composite's polar-stereographic grid.
 *
 * World frame: ETRS89 / UTM zone 32N (transverse Mercator on GRS80, central meridian 9° E, scale 0.9996, false
 * easting 500 000 m), then x = E − 656240, z = 5259800 − N in metres; north is −z.
 * The UTM conversion is Krüger's series in n to fourth order, whose truncation error is far below a millimetre within
 * a few degrees of the central meridian.
 */

const DEG = Math.PI / 180;

// ---------------------------------------------------------------- UTM 32N (GRS80)

const GRS80_A = 6378137;
const GRS80_F = 1 / 298.257222101;
const UTM_K0 = 0.9996;
const UTM_E0 = 500000;
const UTM_LON0 = 9 * DEG;
const WORLD_E = 656240;
const WORLD_N = 5259800;

const n = GRS80_F / (2 - GRS80_F);
const n2 = n * n, n3 = n2 * n, n4 = n3 * n;
const ECC = Math.sqrt(GRS80_F * (2 - GRS80_F));
/** k0 times the rectifying radius: metres per radian of ξ and η. */
const K0A = UTM_K0 * (GRS80_A / (1 + n)) * (1 + n2 / 4 + n4 / 64);

/** Conformal sphere -> transverse Mercator (forward series). */
const ALPHA = [
  n / 2 - (2 / 3) * n2 + (5 / 16) * n3 + (41 / 180) * n4,
  (13 / 48) * n2 - (3 / 5) * n3 + (557 / 1440) * n4,
  (61 / 240) * n3 - (103 / 140) * n4,
  (49561 / 161280) * n4,
];
/** Transverse Mercator -> conformal sphere (inverse series). */
const BETA = [
  n / 2 - (2 / 3) * n2 + (37 / 96) * n3 - (1 / 360) * n4,
  (1 / 48) * n2 + (1 / 15) * n3 - (437 / 1440) * n4,
  (17 / 480) * n3 - (37 / 840) * n4,
  (4397 / 161280) * n4,
];
/** Conformal latitude -> geodetic latitude. */
const DELTA = [
  2 * n - (2 / 3) * n2 - 2 * n3 + (116 / 45) * n4,
  (7 / 3) * n2 - (8 / 5) * n3 - (227 / 45) * n4,
  (56 / 15) * n3 - (136 / 35) * n4,
  (4279 / 630) * n4,
];

function toUtm(lonDeg: number, latDeg: number): { e: number; n: number } {
  const phi = latDeg * DEG;
  const lam = lonDeg * DEG - UTM_LON0;
  const s = Math.sin(phi);
  const t = Math.sinh(Math.atanh(s) - ECC * Math.atanh(ECC * s));   // tan of the conformal latitude
  const xi0 = Math.atan2(t, Math.cos(lam));
  const eta0 = Math.atanh(Math.sin(lam) / Math.sqrt(1 + t * t));
  let xi = xi0, eta = eta0;
  for (let j = 1; j <= 4; j++) {
    xi += ALPHA[j - 1] * Math.sin(2 * j * xi0) * Math.cosh(2 * j * eta0);
    eta += ALPHA[j - 1] * Math.cos(2 * j * xi0) * Math.sinh(2 * j * eta0);
  }
  return { e: UTM_E0 + K0A * eta, n: K0A * xi };
}

function fromUtm(e: number, nn: number): { lonDeg: number; latDeg: number } {
  const xi = nn / K0A;
  const eta = (e - UTM_E0) / K0A;
  let xi0 = xi, eta0 = eta;
  for (let j = 1; j <= 4; j++) {
    xi0 -= BETA[j - 1] * Math.sin(2 * j * xi) * Math.cosh(2 * j * eta);
    eta0 -= BETA[j - 1] * Math.cos(2 * j * xi) * Math.sinh(2 * j * eta);
  }
  const chi = Math.asin(Math.sin(xi0) / Math.cosh(eta0));
  let phi = chi;
  for (let j = 1; j <= 4; j++) phi += DELTA[j - 1] * Math.sin(2 * j * chi);
  const lam = Math.atan2(Math.sinh(eta0), Math.cos(xi0));
  return { lonDeg: (lam + UTM_LON0) / DEG, latDeg: phi / DEG };
}

/** Lon/lat in degrees to world metres (x east, z south). */
export function lonLatToWorld(lonDeg: number, latDeg: number): { x: number; z: number } {
  const u = toUtm(lonDeg, latDeg);
  return { x: u.e - WORLD_E, z: WORLD_N - u.n };
}

/** UTM 32N easting and northing (m) to world metres (x east, z south). */
export function utmToWorld(e: number, n: number): { x: number; z: number } {
  return { x: e - WORLD_E, z: WORLD_N - n };
}

/** World metres to lon/lat in degrees. */
export function worldToLonLat(x: number, z: number): { lonDeg: number; latDeg: number } {
  return fromUtm(x + WORLD_E, WORLD_N - z);
}

// ---------------------------------------------------------------- DWD radar grid (polar stereographic)

// +proj=stere +lat_0=90 +lat_ts=60 +lon_0=10 +a=6378137 +b=6356752.3142451802
//   +x_0=543196.83521776402 +y_0=3622588.8619310018; cell (row r, col c) centre at x = 1000 c, y = −1000 r.
const ST_A = 6378137;
const ST_B = 6356752.3142451802;
const ST_E = Math.sqrt(1 - (ST_B * ST_B) / (ST_A * ST_A));
const ST_LON0 = 10 * DEG;
const ST_LATTS = 60 * DEG;
const ST_X0 = 543196.83521776402;
const ST_Y0 = 3622588.8619310018;
const CELL_M = 1000;

/** Snyder's t(φ) for the north polar aspect. */
function tsfn(phi: number): number {
  const es = ST_E * Math.sin(phi);
  return Math.tan(Math.PI / 4 - phi / 2) / ((1 - es) / (1 + es)) ** (ST_E / 2);
}
/** Metres of ρ per unit of t, so that the scale is true at lat_ts. */
const ST_AKM = (ST_A * Math.cos(ST_LATTS)) / Math.sqrt(1 - (ST_E * Math.sin(ST_LATTS)) ** 2) / tsfn(ST_LATTS);

/** Lon/lat in degrees to fractional full-grid radar cell coordinates (integers are cell centres). */
export function lonLatToRadar(lonDeg: number, latDeg: number): { col: number; row: number } {
  const rho = ST_AKM * tsfn(latDeg * DEG);
  const lam = lonDeg * DEG - ST_LON0;
  const x = ST_X0 + rho * Math.sin(lam);
  const y = ST_Y0 - rho * Math.cos(lam);
  return { col: x / CELL_M, row: -y / CELL_M };
}

/** Fractional full-grid radar cell coordinates to lon/lat in degrees. */
export function radarToLonLat(col: number, row: number): { lonDeg: number; latDeg: number } {
  const x = col * CELL_M - ST_X0;
  const y = -row * CELL_M - ST_Y0;
  const t = Math.hypot(x, y) / ST_AKM;
  let phi = Math.PI / 2 - 2 * Math.atan(t);
  for (let i = 0; i < 30; i++) {
    const es = ST_E * Math.sin(phi);
    const next = Math.PI / 2 - 2 * Math.atan(t * ((1 - es) / (1 + es)) ** (ST_E / 2));
    const done = Math.abs(next - phi) < 1e-15;
    phi = next;
    if (done) break;
  }
  return { lonDeg: (ST_LON0 + Math.atan2(x, -y)) / DEG, latDeg: phi / DEG };
}
