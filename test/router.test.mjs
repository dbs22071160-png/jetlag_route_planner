import assert from 'node:assert/strict';
import test from 'node:test';
import { compile, groupStops } from '../src/build-data.mjs';
import { project, roadFilter, stitch, unproject } from '../src/geo.mjs';
import { Router } from '../src/router.mjs';
import { hkGrid } from '../src/hk-grid.mjs';

const point = (x, y) => unproject([x, y]);
const line = (...points) => points.map(([x, y]) => point(x, y));
const stop = (name, x, y, rules = {}) => ({ name, point: point(x, y), pickup: true, dropoff: true, ...rules });
const path = (...coordinates) => ({ level: 0, line: line(...coordinates) });
const trip = (start, end, options) => ({ start, end, access: 0, egress: 0, transfers: [], ...options });
const bus = (service, shapes, ...stops) => ({ service, mode: 'bus', shapes: [shapes], stops });

const A = stop('A', 0, 0), B = stop('B', 300, 0), C = stop('C', 700, 0);

function planner(walking, services, roads = []) {
  return new Router(compile({ roads, walking, services }));
}

test('uses the published curve and keeps geographic waypoints in ride legs', () => {
  const curve = line([0, 0], [80, 120], [200, 120], [300, 0]);
  const router = planner([path([0, 0], [300, 0])], [bus('5', curve, A, B)]);
  const journey = router.plan(trip(A, B));
  assert.equal(journey.changes, 0);
  assert.equal(journey.legs[1].mode, 'bus');
  assert.deepEqual(journey.legs[1].line, curve);
});

test('rejects a strategic section a straight stop chord would miss and allows the same service elsewhere', () => {
  const curve = line([0, 0], [50, 60], [100, 60], [200, 60], [250, 60], [300, 0], [700, 0]);
  const roads = [{ number: 4, line: line([100, 60], [200, 60]) }];
  const router = planner([path([0, 0], [300, 0], [700, 0])], [bus('5', curve, A, B, C)], roads);
  assert.equal(router.data.stats.bus.blockedLegs, 1);
  assert.equal(router.plan(trip(B, C)).legs[1].service, '5');
  assert.equal(router.plan(trip(A, C)).reason, 'no-origin-stop');
});

test('keeps a transverse crossing and rejects a strategic overlap spanning two stop legs', () => {
  const middle = stop('Middle', 150, 0);
  const roads = [{ number: 1, line: line([145, 0], [155, 0]) }];
  const router = planner([path([0, 0], [300, 0])], [bus('6', line([0, 0], [150, 0], [300, 0]), A, middle, B)], roads);
  assert.equal(router.data.stats.bus.blockedLegs, 2);
  assert.equal(roadFilter(roads).usesRoad(line([150, -100], [150, 100]).map(project)), false);
});

test('rejects shapes with gaps or absent stops without inventing links', () => {
  const fragments = stitch([line([0, 0], [100, 0]), line([110, 0], [300, 0])]);
  assert.equal(fragments.length, 2);
  const grouped = groupStops([1, 3].map(stopSeq => ({ geometry: { type: 'Point', coordinates: [114.15, 22.35] },
    properties: { routeId: 1, routeSeq: 1, stopSeq, stopId: stopSeq } })), 'bus');
  assert.equal(grouped.length, 0);
  const router = planner([path([0, 0], [300, 0])], [bus('6', fragments[0], A, B)]);
  assert.equal(router.data.stats.bus.unmatched, 1);
});

test('respects individual walk limits, transfer count, and the pedestrian detour', () => {
  const X = stop('X', 160, 0);
  const Y = stop('Y', 220, 0);
  const walking = [path([-120, 0], [0, 0], [160, 0], [160, 90], [220, 90], [220, 0], [300, 0], [420, 0])];
  const router = planner(walking, [bus('1', line([0, 0], [160, 0]), A, X), bus('2', line([220, 0], [300, 0]), Y, B)]);
  const start = stop('Home', -120, 0), end = stop('Office', 420, 0);
  assert.equal(router.plan(trip(start, end, { access: 1, egress: 2, transfers: [3] })).reason, 'no-origin-stop');
  assert.equal(router.plan(trip(start, end, { access: 2, egress: 1, transfers: [3] })).reason, 'no-destination-stop');
  assert.equal(router.plan(trip(start, end, { access: 2, egress: 2 })).reason, 'no-route');
  assert.equal(router.plan(trip(start, end, { access: 2, egress: 2, transfers: [2] })).reason, 'no-route');
  const journey = router.plan(trip(start, end, { access: 2, egress: 2, transfers: [3] }));
  assert.equal(journey.changes, 1);
  assert.deepEqual(journey.legs.map(leg => leg.mode), ['walk', 'bus', 'walk', 'bus', 'walk']);
  assert.ok(Math.abs(journey.legs[2].metres - 240) < 0.001);
});

test('does not connect mapped footpaths that cross at different heights', () => {
  const low = path([0, 0], [100, 0], [200, 0]);
  const upper = { level: 3, line: line([100, -100], [100, 0], [100, 100]) };
  const X = stop('X', 200, 0), Y = stop('Y', 100, 100), Z = stop('Z', 100, -100);
  const router = planner([low, upper], [bus('7', line([0, 0], [200, 0]), A, X), bus('9', line([100, 100], [100, -100]), Y, Z)]);
  assert.equal(router.plan(trip(A, Z, { transfers: [20] })).reason, 'no-route');
});

test('converts the EPSG:2326 published centre to its WGS84 coordinates', () => {
  const [lng, lat] = hkGrid([831936.99, 823933.87]);
  assert.ok(Math.abs(lng - 114.135) < 0.000001);
  assert.ok(Math.abs(lat - 22.355) < 0.000001);
});
