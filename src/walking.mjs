import { distance, measure, nearest, project, SegmentGrid, unproject } from './geo.mjs';
import { MinHeap } from './heap.mjs';

const round = value => Math.round(value * 5);

export class WalkingNetwork {
  constructor(lines, stops, filter) {
    this.filter = filter;
    this.nodes = [];
    this.edges = [];
    this.index = new SegmentGrid(90);
    this.ferrySnaps = new Map();
    const byCoordinates = new Map();
    const add = (point, level, nodeRef) => {
      const xy = project(point);
      const z = Number.isFinite(point[2]) ? point[2] : level;
      const key = nodeRef === undefined ? `${round(xy[0])},${round(xy[1])},${round(z)}` : `osm:${nodeRef}`;
      if (!byCoordinates.has(key)) {
        byCoordinates.set(key, this.nodes.length);
        this.nodes.push({ xy, z, edges: [], stops: [] });
      }
      return byCoordinates.get(key);
    };
    for (const { line, level, nodeRefs, onRoad } of lines) {
      const shape = measure(line);
      const barriers = filter.overlaps(shape.points, !onRoad);
      let barrier = 0;
      let a = add(line[0], level, nodeRefs?.[0]);
      for (let i = 1; i < line.length; i++) {
        const b = add(line[i], level, nodeRefs?.[i]);
        if (a !== b) {
          const u = this.nodes[a], v = this.nodes[b];
          const horizontal = distance(u.xy, v.xy);
          const len = Math.hypot(horizontal, (u.z - v.z) * 1.6);
          while (barriers[barrier]?.[1] <= shape.offsets[i - 1] + 0.01) barrier++;
          const blocked = barriers[barrier]?.[0] < shape.offsets[i] - 0.01;
          if (len && !blocked) {
            const edge = { a, b, len, horizontal, stops: [] };
            this.nodes[a].edges.push([b, len]);
            this.nodes[b].edges.push([a, len]);
            if (horizontal > 0.05) {
              this.index.add(u.xy, v.xy, edge);
              this.edges.push(edge);
            }
          }
        }
        a = b;
      }
    }
    this.stopSnaps = stops.map((stop, id) => {
      const snap = stop.mode === 'ferry' ? this.ferrySnap(stop.point) : this.snap(stop.point, stop.mode === 'mtr' ? 105 : 65);
      if (snap) {
        for (const [node, cost] of this.seeds(snap)) this.nodes[node].stops.push([id, cost]);
        snap.edge.stops.push([id, snap]);
      }
      return snap;
    });
    this.costs = new Float64Array(this.nodes.length);
    this.visited = new Uint32Array(this.nodes.length);
    this.generation = 0;
  }

  ferrySnap(point) {
    const key = point.join(',');
    if (this.ferrySnaps.has(key)) return this.ferrySnaps.get(key);
    let snap = this.snap(point, 105);
    if (!snap) {
      // An isolated pier can be an endpoint or a same-pier transfer. It has no invented footpath.
      const xy = project(point), node = this.nodes.length;
      this.nodes.push({ xy, edges: [], stops: [] });
      snap = { xy, p: xy, gap: 0, t: 0, edge: { a: node, b: node, len: 0, stops: [] } };
    }
    this.ferrySnaps.set(key, snap);
    return snap;
  }

  endpoint(point) {
    return this.ferrySnaps.get(point.join(',')) ?? this.snap(point);
  }

  snap(point, max = 85) {
    const xy = project(point);
    let best = null;
    for (const edge of this.index.near(xy, xy, max)) {
      const match = nearest(xy, this.nodes[edge.a].xy, this.nodes[edge.b].xy);
      if (match.gap > max || (best && match.gap >= best.gap) || this.filter.connectorCrosses(xy, match.p)) continue;
      best = { edge, xy, ...match };
    }
    return best;
  }

  seeds({ edge, gap, t }) {
    return [[edge.a, gap + edge.len * t], [edge.b, gap + edge.len * (1 - t)]];
  }

  walk(snap, limit, visit, target = null, districts = null) {
    if (target && distance(snap.xy, target.xy) < 0.01) return { metres: 0, line: [unproject(snap.xy)] };
    const turn = ++this.generation;
    const { costs, visited } = this;
    const queue = new MinHeap();
    const predecessors = target ? new Map() : null;
    const masks = districts && (this.walkDistricts ??= new Uint32Array(this.nodes.length));
    const relax = (node, cost, from, edge) => {
      if (cost > limit + 1e-7 || (visited[node] === turn && cost >= costs[node])) return;
      visited[node] = turn;
      costs[node] = cost;
      predecessors?.set(node, from);
      if (masks) {
        const xy = this.nodes[node].xy;
        masks[node] = from === -1 ? districts.segment(snap.xy, snap.p) | districts.segment(snap.p, xy)
          : masks[from] | (edge[2] ??= districts.segment(this.nodes[from].xy, xy));
      }
      queue.push(node, cost);
    };
    const end = target ? new Map(this.seeds(target)) : null;
    let best = snap.edge === target?.edge ? this.direct(snap, target) : Infinity;
    let last = -1;
    for (const [node, cost] of this.seeds(snap)) relax(node, cost, -1);
    let entry;
    while ((entry = queue.pop())) {
      const [node, cost] = entry;
      if (cost >= best) break;
      if (cost !== costs[node]) continue;
      if (end?.has(node) && cost + end.get(node) < best) {
        best = cost + end.get(node);
        last = node;
      }
      if (visit) for (const [stop, tail] of this.nodes[node].stops) {
        if (cost + tail <= limit + 1e-7) visit(stop, cost + tail, node, masks?.[node]);
      }
      for (const edge of this.nodes[node].edges) relax(edge[0], cost + edge[1], node, edge);
    }
    if (!target || best > limit + 1e-7) return null;
    const coordinates = [snap.xy, snap.p];
    if (last !== -1) {
      const path = [];
      for (let node = last; node !== -1; node = predecessors.get(node)) path.push(this.nodes[node].xy);
      coordinates.push(...path.reverse());
    }
    coordinates.push(target.p, target.xy);
    return { metres: best, line: coordinates.filter((p, i) => !i || distance(coordinates[i - 1], p) > 0.01).map(unproject) };
  }

  direct(a, b) {
    if (distance(a.xy, b.xy) < 0.01) return 0;
    return a.gap + b.gap + Math.abs(a.t - b.t) * a.edge.len;
  }

  reachable(snap, limit, districts = null, masks = null) {
    const result = new Map();
    if (!snap) return result;
    const record = (stop, cost, node, mask) => {
      if (cost >= (result.get(stop) ?? Infinity)) return;
      result.set(stop, cost);
      if (masks) {
        const target = this.stopSnaps[stop];
        masks.set(stop, node === undefined
          ? districts.segment(snap.xy, snap.p) | districts.segment(snap.p, target.p) | districts.segment(target.p, target.xy)
          : mask | districts.segment(this.nodes[node].xy, target.p) | districts.segment(target.p, target.xy));
      }
    };
    for (const [stop, other] of snap.edge.stops) {
      const cost = this.direct(snap, other);
      if (cost <= limit + 1e-7) record(stop, cost);
    }
    this.walk(snap, limit, record, null, districts);
    return result;
  }
}
