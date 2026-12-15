import { project, SegmentGrid } from './geo.mjs';

// The low bit marks a ride whose published alignment is missing.
export const incompleteDistricts = 1;

export function districtCount(mask) {
  let count = 0;
  for (let bits = mask >>> 1; bits; bits &= bits - 1) count++;
  return count;
}

const cross = (ax, ay, bx, by) => ax * by - ay * bx;

function ringContains(ring, x, y) {
  let inside = false;
  const tolerance = 1e-7;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const [ax, ay] = ring[j], [bx, by] = ring[i];
    if (x >= Math.min(ax, bx) - tolerance && x <= Math.max(ax, bx) + tolerance
      && y >= Math.min(ay, by) - tolerance && y <= Math.max(ay, by) + tolerance
      && Math.abs(cross(bx - ax, by - ay, x - ax, y - ay)) <= tolerance * Math.hypot(bx - ax, by - ay)) return -1;
    if ((ay > y) !== (by > y) && x < ax + (y - ay) * (bx - ax) / (by - ay)) inside = !inside;
  }
  return inside ? 1 : 0;
}

export class DistrictIndex {
  constructor(map) {
    this.features = map.layers.find(layer => layer.name === 'Divisions').features.filter(feature => feature.rings);
    if (this.features.length > 30) throw new Error('Too many game districts for the route index.');
    this.edges = new SegmentGrid(500);
    this.cellMasks = new Map();
    this.polygons = this.features.map(({ rings }, i) => {
      const bounds = [Infinity, Infinity, -Infinity, -Infinity];
      const projected = rings.map(ring => {
        const points = ring.map(project);
        for (const [x, y] of points) {
          bounds[0] = Math.min(bounds[0], x); bounds[1] = Math.min(bounds[1], y);
          bounds[2] = Math.max(bounds[2], x); bounds[3] = Math.max(bounds[3], y);
        }
        for (let j = 0; j < points.length; j++) {
          const a = points[j], b = points[(j + 1) % points.length];
          if (a[0] !== b[0] || a[1] !== b[1]) this.edges.add(a, b, { a, b });
        }
        return points;
      });
      return { rings: projected, bounds, bit: 1 << (i + 1) };
    });
  }

  cell([x, y]) {
    return `${Math.floor(x / this.edges.size)},${Math.floor(y / this.edges.size)}`;
  }

  point(point) {
    return this.projectedPoint(project(point));
  }

  projectedPoint([x, y], key = this.cell([x, y])) {
    const cached = this.cellMasks.get(key);
    if (cached !== undefined) return cached;
    let mask = 0;
    for (const { bounds, rings, bit } of this.polygons) {
      if (x < bounds[0] || x > bounds[2] || y < bounds[1] || y > bounds[3]) continue;
      if (ringContains(rings[0], x, y) === 1 && rings.slice(1).every(ring => ringContains(ring, x, y) === 0)) mask |= bit;
    }
    if (!this.edges.cells.has(key)) this.cellMasks.set(key, mask);
    return mask;
  }

  segment(a, b) {
    const key = this.cell(a);
    const edges = key === this.cell(b) ? this.edges.cells.get(key) : this.edges.near(a, b);
    if (!edges) return this.projectedPoint(a, key);
    const dx = b[0] - a[0], dy = b[1] - a[1];
    const cuts = [0, 1];
    for (const { a: c, b: d } of edges) {
      const ex = d[0] - c[0], ey = d[1] - c[1];
      const denominator = cross(dx, dy, ex, ey);
      if (!denominator) continue;
      const x = c[0] - a[0], y = c[1] - a[1];
      const t = cross(x, y, ex, ey) / denominator;
      const u = cross(x, y, dx, dy) / denominator;
      if (t > 0 && t < 1 && u >= -1e-10 && u <= 1 + 1e-10) cuts.push(t);
    }
    cuts.sort((a, b) => a - b);
    let mask = 0;
    for (let i = 1; i < cuts.length; i++) {
      if (cuts[i] - cuts[i - 1] < 1e-10) continue;
      const t = (cuts[i] + cuts[i - 1]) / 2;
      mask |= this.projectedPoint([a[0] + t * dx, a[1] + t * dy]);
    }
    return mask;
  }

  line(points) {
    if (!points.length) return 0;
    let previous = project(points[0]);
    let mask = this.projectedPoint(previous);
    for (let i = 1; i < points.length; i++) {
      const next = project(points[i]);
      mask |= this.segment(previous, next);
      previous = next;
    }
    return mask;
  }

  names(mask) {
    return this.features.filter((_, i) => mask & (1 << (i + 1))).map(feature => feature.name);
  }

  rideHops(pattern, shape, stops) {
    return pattern.stops.slice(1).map((id, i) => shape[i]?.length >= 2 ? this.line(shape[i])
      : this.point(stops[pattern.stops[i]].point) | this.point(stops[id].point) | incompleteDistricts);
  }
}
