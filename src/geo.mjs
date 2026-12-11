const origin = [114.15, 22.35];
const units = [111195 * Math.cos(origin[1] * Math.PI / 180), 111195];
export const bounds = [113.76, 22.13, 114.51, 22.58];
export const project = ([lon, lat]) => [(lon - origin[0]) * units[0], (lat - origin[1]) * units[1]];
export const unproject = ([x, y]) => [x / units[0] + origin[0], y / units[1] + origin[1]];
export const distance = (a, b) => Math.hypot(b[0] - a[0], b[1] - a[1]);
export const insideHK = ([lon, lat]) => lon >= bounds[0] && lon <= bounds[2] && lat >= bounds[1] && lat <= bounds[3];
export const interpolate = (a, b, t) => a.map((v, i) => v + (b[i] - v) * t);

export function nearest(point, a, b) {
  const x = b[0] - a[0];
  const y = b[1] - a[1];
  const t = Math.max(0, Math.min(1, ((point[0] - a[0]) * x + (point[1] - a[1]) * y) / (x * x + y * y) || 0));
  const p = [a[0] + x * t, a[1] + y * t];
  return { t, p, gap: distance(p, point) };
}

export class SegmentGrid {
  constructor(size = 100) {
    this.size = size;
    this.cells = new Map();
  }

  visit(a, b, pad, fn) {
    const s = this.size;
    for (let x = Math.floor((Math.min(a[0], b[0]) - pad) / s); x <= Math.floor((Math.max(a[0], b[0]) + pad) / s); x++) {
      for (let y = Math.floor((Math.min(a[1], b[1]) - pad) / s); y <= Math.floor((Math.max(a[1], b[1]) + pad) / s); y++) {
        fn(`${x},${y}`);
      }
    }
  }

  add(a, b, value) {
    // Divide long diagonals so their bounding boxes do not index large empty areas.
    const pieces = Math.max(1, Math.ceil(distance(a, b) / this.size));
    for (let i = 0; i < pieces; i++) {
      this.visit(interpolate(a, b, i / pieces), interpolate(a, b, (i + 1) / pieces), 0, key => {
        const items = this.cells.get(key);
        if (items) items.push(value);
        else this.cells.set(key, [value]);
      });
    }
  }

  near(a, b = a, pad = 0) {
    const found = new Set();
    this.visit(a, b, pad, key => {
      for (const item of this.cells.get(key) ?? []) found.add(item);
    });
    return found;
  }
}

export function geometryLines(geometry) {
  if (geometry?.type === 'LineString') return [geometry.coordinates];
  if (geometry?.type === 'MultiLineString') return geometry.coordinates;
  if (geometry?.type === 'Feature') return geometryLines(geometry.geometry);
  if (geometry?.type === 'FeatureCollection') return geometry.features.flatMap(geometryLines);
  if (geometry?.type === 'GeometryCollection') return geometry.geometries.flatMap(geometryLines);
  return [];
}

export function intersects(a, b, c, d) {
  const cross = (u, v, w) => (v[0] - u[0]) * (w[1] - u[1]) - (v[1] - u[1]) * (w[0] - u[0]);
  const inBox = (u, v, w) => w.every((n, i) => n >= Math.min(u[i], v[i]) - 1e-6 && n <= Math.max(u[i], v[i]) + 1e-6);
  const s = cross(a, b, c), t = cross(a, b, d), u = cross(c, d, a), v = cross(c, d, b);
  if ((s > 0) !== (t > 0) && (u > 0) !== (v > 0) && s && t && u && v) return true;
  return Math.abs(s) < 1e-6 && inBox(a, b, c) || Math.abs(t) < 1e-6 && inBox(a, b, d)
    || Math.abs(u) < 1e-6 && inBox(c, d, a) || Math.abs(v) < 1e-6 && inBox(c, d, b);
}

export function roadFilter(roads) {
  const index = new SegmentGrid();
  for (const { line } of roads) {
    const points = line.map(project);
    for (let i = 1; i < points.length; i++) {
      const a = points[i - 1], b = points[i], length = distance(a, b);
      if (length) index.add(a, b, { a, b, length });
    }
  }

  // Intersect a segment with the finite, heading-aligned strip around each road segment.
  function overlaps(points, pedestrian = false) {
    const radius = pedestrian ? 4 : 13;
    const minimum = pedestrian ? 8 : 10;
    const merged = [];
    let offset = 0;
    for (let i = 1; i < points.length; i++) {
      const a = points[i - 1], b = points[i], length = distance(a, b);
      if (!length) continue;
      const intervals = [];
      for (const road of index.near(a, b, radius)) {
        const x = (road.b[0] - road.a[0]) / road.length;
        const y = (road.b[1] - road.a[1]) / road.length;
        const dx = b[0] - a[0], dy = b[1] - a[1];
        const along = dx * x + dy * y;
        if (Math.abs(along) < 0.93 * length) continue;
        const ax = a[0] - road.a[0], ay = a[1] - road.a[1];
        const ranges = [[ax * x + ay * y, along, -1, road.length + 1], [ay * x - ax * y, dy * x - dx * y, -radius, radius]];
        let start = 0, end = 1;
        for (const [origin, slope, lower, upper] of ranges) {
          if (Math.abs(slope) < 1e-8) {
            if (origin < lower || origin > upper) { start = 1; end = 0; }
          } else {
            const left = (lower - origin) / slope, right = (upper - origin) / slope;
            start = Math.max(start, Math.min(left, right));
            end = Math.min(end, Math.max(left, right));
          }
        }
        if (start < end) intervals.push([offset + start * length, offset + end * length]);
      }
      intervals.sort((a, b) => a[0] - b[0]);
      for (const [start, end] of intervals) {
        const previous = merged.at(-1);
        if (previous && start <= previous[1] + 1.5) previous[1] = Math.max(previous[1], end);
        else merged.push([start, end]);
      }
      offset += length;
    }
    return merged.filter(([start, end]) => end - start >= minimum);
  }

  return {
    overlaps,
    usesRoad(points, pedestrian) { return overlaps(points, pedestrian).length > 0; },
    connectorCrosses(a, b) {
      if (distance(a, b) < 0.1) return false;
      return [...index.near(a, b)].some(road => intersects(a, b, road.a, road.b));
    }
  };
}

export function stitch(lines) {
  const remaining = lines.filter(line => line.length >= 2).map(line => [...line]);
  const result = [];
  const touches = (a, b) => distance(project(a), project(b)) < 0.08;
  while (remaining.length) {
    let chain = remaining.shift();
    let matched = true;
    while (matched) {
      matched = false;
      for (let i = 0; i < remaining.length; i++) {
        let other = remaining[i];
        if (touches(chain.at(-1), other.at(-1)) || touches(chain[0], other[0])) other = other.toReversed();
        if (touches(chain.at(-1), other[0])) chain = chain.concat(other.slice(1));
        else if (touches(chain[0], other.at(-1))) chain = other.concat(chain.slice(1));
        else continue;
        remaining.splice(i, 1);
        matched = true;
        break;
      }
    }
    result.push(chain);
  }
  return result;
}

export function measure(line) {
  const points = line.map(project);
  const offsets = [0];
  for (let i = 1; i < points.length; i++) offsets.push(offsets[i - 1] + distance(points[i - 1], points[i]));
  return { line, points, offsets, length: offsets.at(-1) };
}

export function alignStops(shape, stops, tolerance) {
  const { points, offsets, length } = shape;
  let previous = null;
  for (let step = 0; step < stops.length; step++) {
    const point = project(stops[step]);
    const matches = [];
    for (let j = 1; j < points.length; j++) {
      const match = nearest(point, points[j - 1], points[j]);
      if (match.gap <= tolerance) {
        const along = offsets[j - 1] + (offsets[j] - offsets[j - 1]) * match.t;
        matches.push({ along, gap: match.gap });
      }
    }
    matches.sort((a, b) => a.gap - b.gap);
    const next = [];
    for (const match of matches) {
      if (next.some(item => Math.abs(item.along - match.along) < 8)) continue;
      let score = Infinity, from = null;
      if (!previous) score = match.gap ** 2 + (match.along * 0.18) ** 2;
      else {
        for (const item of previous) {
          if (match.along < item.along + 0.01) continue;
          const value = item.score + match.gap ** 2;
          if (value < score) { score = value; from = item; }
        }
      }
      if (!Number.isFinite(score)) continue;
      if (step === stops.length - 1) score += ((length - match.along) * 0.18) ** 2;
      next.push({ ...match, score, from });
      if (next.length >= 18) break;
    }
    if (!next.length) return null;
    previous = next;
  }
  let current = previous.reduce((a, b) => a.score < b.score ? a : b);
  const score = current.score;
  const offsetsForStops = [];
  while (current) { offsetsForStops.push(current.along); current = current.from; }
  return { score, offsets: offsetsForStops.reverse() };
}

export function clip(shape, from, to) {
  const { offsets, line } = shape;
  const locate = value => {
    let lo = 1, hi = offsets.length - 1;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (offsets[mid] >= value) hi = mid;
      else lo = mid + 1;
    }
    return lo;
  };
  const start = locate(from), end = locate(to);
  const at = (i, value) => interpolate(line[i - 1], line[i], (value - offsets[i - 1]) / (offsets[i] - offsets[i - 1]) || 0).slice(0, 2);
  return [at(start, from), ...line.slice(start, end).map(point => point.slice(0, 2)), at(end, to)];
}
