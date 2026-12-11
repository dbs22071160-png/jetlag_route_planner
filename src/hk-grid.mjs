// Inverse transverse Mercator and EPSG:1825 position-vector datum transform.
const rad = Math.PI / 180;
const a = 6378388;
const f = 1 / 297;
const e2 = f * (2 - f);
const ep2 = e2 / (1 - e2);
const meridian = phi => a * ((1 - e2 / 4 - 3 * e2 ** 2 / 64 - 5 * e2 ** 3 / 256) * phi
  - (3 * e2 / 8 + 3 * e2 ** 2 / 32 + 45 * e2 ** 3 / 1024) * Math.sin(2 * phi)
  + (15 * e2 ** 2 / 256 + 45 * e2 ** 3 / 1024) * Math.sin(4 * phi) - 35 * e2 ** 3 / 3072 * Math.sin(6 * phi));

export function hkGrid([east, north]) {
  const arc = meridian(22.3121333333333 * rad) + north - 819069.8;
  let phi = arc / a;
  for (let i = 0; i < 5; i++) phi += (arc - meridian(phi)) / a;
  const sin = Math.sin(phi), cos = Math.cos(phi), tan = Math.tan(phi);
  const v = a / Math.sqrt(1 - e2 * sin ** 2);
  const r = v * (1 - e2) / (1 - e2 * sin ** 2);
  const t = tan ** 2, c = ep2 * cos ** 2, d = (east - 836694.05) / v;
  const lat = phi - v * tan / r * (d ** 2 / 2 - (5 + 3 * t + 10 * c - 4 * c ** 2 - 9 * ep2) * d ** 4 / 24);
  const lon = 114.178555555556 * rad + (d - (1 + 2 * t + c) * d ** 3 / 6 + (5 - 2 * c + 28 * t - 3 * c ** 2 + 8 * ep2 + 24 * t ** 2) * d ** 5 / 120) / cos;
  const n = a / Math.sqrt(1 - e2 * Math.sin(lat) ** 2);
  const x = n * Math.cos(lat) * Math.cos(lon), y = n * Math.cos(lat) * Math.sin(lon), z = n * (1 - e2) * Math.sin(lat);
  const [rx, ry, rz] = [-0.067753, 2.243648, 1.158828].map(value => value * rad / 3600);
  const scale = 1 - 1.094246e-6;
  const X = -162.619 + scale * (x - rz * y + ry * z);
  const Y = -276.959 + scale * (rz * x + y - rx * z);
  const Z = -161.764 + scale * (-ry * x + rx * y + z);
  const p = Math.hypot(X, Y), wgsE2 = 0.00669437999014;
  let result = Math.atan2(Z, p * (1 - wgsE2));
  for (let i = 0; i < 5; i++) result = Math.atan2(Z + wgsE2 * 6378137 * Math.sin(result) / Math.sqrt(1 - wgsE2 * Math.sin(result) ** 2), p);
  return [Math.atan2(Y, X) / rad, result / rad];
}

export function wgs(point) {
  if (!Array.isArray(point) || point.length < 2 || !point.slice(0, 2).every(Number.isFinite)) return null;
  if (Math.abs(point[0]) <= 180 && Math.abs(point[1]) <= 90) return point;
  if (point[0] > 780000 && point[0] < 890000 && point[1] > 780000 && point[1] < 890000) {
    return [...hkGrid(point), ...point.slice(2)];
  }
  return null;
}
