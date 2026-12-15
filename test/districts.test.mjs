import assert from 'node:assert/strict';
import test from 'node:test';
import { ArrivalService } from '../src/arrivals.mjs';
import { compile } from '../src/build-data.mjs';
import { DistrictIndex } from '../src/districts.mjs';
import { unproject } from '../src/geo.mjs';
import { planJourney } from '../src/journey-api.mjs';
import { Router } from '../src/router.mjs';

const point = (x, y = 0) => unproject([x, y]);
const ring = (left, bottom, right, top) => [point(left, bottom), point(right, bottom), point(right, top), point(left, top), point(left, bottom)];
const box = (name, ...bounds) => ({ name, rings: [ring(...bounds)] });
const map = (...features) => ({ layers: [{ name: 'Divisions', features }, { name: 'Bonus layer', features }] });
const stop = (name, x) => ({ name, point: point(x), pickup: true, dropoff: true });
const road = (...line) => ({ line, level: 0 });
const service = (name, minutes, stops, line = stops.map(stop => stop.point)) => ({
  id: name, seq: '1', service: name, minutes, mode: 'bus', operator: 'KMB', fullFare: 5, stops, shapes: [line]
});
const router = (gameMap, walking, services) => new Router(compile({ roads: [], walking, services }), undefined, gameMap);

test('recognizes a district crossed between vertices, skips holes and ignores a boundary-only touch', () => {
  const district = { name: 'Rings', rings: [ring(0, 0, 100, 100), ring(20, 20, 80, 80)] };
  const index = new DistrictIndex(map(district, { name: 'Marker', point: point(0) }));
  assert.deepEqual(index.names(index.line([point(-50, 50), point(150, 50)])), ['Rings']);
  assert.equal(index.line([point(-50, 0), point(150, 0)]), 0);
  assert.equal(index.line([point(30, 50), point(70, 50)]), 0);
});

test('prefers a slower service that crosses fewer districts and flags a missing alignment', async () => {
  const start = stop('Start', 0), end = stop('End', 400);
  const gameMap = map(box('Start district', -30, -30, 30, 30), box('Detour', 170, 70, 230, 130), box('End district', 370, -30, 430, 30));
  const planner = router(gameMap, [road(start.point, end.point)], [
    service('FAST', 2, [start, end], [start.point, point(150, 100), point(250, 100), end.point]),
    service('SLOW', 10, [start, end]), service('MISSING', 1, [start, end])
  ]);
  planner.patterns.find(pattern => pattern.service === 'MISSING').legs = [[]];
  const result = await planJourney(planner, { start, end, access: 0, egress: 0, transfers: [], sort: 'districts', departure: '2026-12-15T10:00' }, new ArrivalService());
  assert.deepEqual(result.options.map(option => [option.legs[1].service, option.districtCount, option.districtsPartial]),
    [['SLOW', 2, false], ['FAST', 3, false], ['MISSING', 2, true]]);
  assert.deepEqual(result.options[1].districts, ['Start district', 'Detour', 'End district']);
});

test('includes the actual access, transfer and destination walks and counts each district once', () => {
  const start = stop('Start', 0), a = stop('Board', 200), b = stop('Alight', 500);
  const c = stop('Transfer', 750), d = stop('Last stop', 1050), end = stop('End', 1250);
  const gameMap = map(box('Access walk', 85, 80, 115, 120), box('Transfer walk', 600, 80, 650, 120),
    box('Destination walk', 1120, 80, 1180, 120), box('Boarding and ride', 190, -30, 510, 30));
  const walking = [road(start.point, point(100, 100), a.point), road(b.point, point(625, 100), c.point),
    road(d.point, point(1150, 100), end.point)];
  const planner = router(gameMap, walking, [service('A', 3, [a, b]), service('B', 3, [c, d])]);
  const { options } = planner.planOptions({ start, end, access: 4, egress: 4, transfers: [5] }, { sort: 'districts' });
  assert.equal(options[0].districtCount, 4);
  assert.deepEqual(options[0].districts, ['Access walk', 'Transfer walk', 'Destination walk', 'Boarding and ride']);
  const index = new DistrictIndex(gameMap);
  assert.deepEqual(index.names(options[0].legs.reduce((mask, leg) => mask | index.line(leg.line), 0)), options[0].districts);
});
