import assert from 'node:assert/strict';
import test from 'node:test';
import { ArrivalService, addTiming, providerArrivals } from '../src/arrivals.mjs';
import { compile } from '../src/build-data.mjs';
import { unproject } from '../src/geo.mjs';
import { planJourney } from '../src/journey-api.mjs';
import { createMtrBusServices } from '../src/mtr-bus.mjs';
import { Router } from '../src/router.mjs';
import { app } from '../src/server.mjs';
import { isHoliday, scheduledBoarding } from '../src/timetable.mjs';
import { Readable } from 'node:stream';

const now = Date.parse('2026-12-11T10:00:00+08:00');
const minute = 60000;
const point = (x, y = 0) => unproject([x, y]);
const stop = (name, x) => ({ name, point: point(x), pickup: true, dropoff: true });
const A = stop('A', 0), X = stop('X', 150), B = stop('B', 400);
const calendar = { days: { every: [1, 1, 1, 1, 1, 1, 1] }, holidays: new Set() };
const checkpoints = (service, minutes, fullFare, stops, operator = 'KMB') => ({ service, operator, mode: 'bus', minutes,
  id: service, seq: '1', fullFare, shapes: [stops.map(stop => stop.point)], stops });
const createRouter = services => new Router(compile({ roads: [], walking: [{ line: [A.point, X.point, B.point], level: 0 }], services }));
const request = { start: A, end: B, access: 0, egress: 0, transfers: [0] };
const boarded = option => option.legs.filter(leg => leg.mode !== 'walk').map(leg => leg.service);

test('presents up to five distinct journeys ordered by the selected criterion through the API', async () => {
  const router = createRouter(Array.from({ length: 7 }, (_, i) => checkpoints(`R${i + 1}`, i + 2, 9 - i, [A, B])));
  const server = app(router);
  const plan = sort => new Promise(resolve => {
    const input = Object.assign(Readable.from([JSON.stringify({ ...request, sort })]), { method: 'POST', url: '/api/plan' });
    server.emit('request', input, { writeHead(code) { assert.equal(code, 200); }, end(text) { resolve(JSON.parse(text)); } });
  });
  const fastest = await plan('time'), cheapest = await plan('fare');
  assert.deepEqual(fastest.options.map(boarded), [['R1'], ['R2'], ['R3'], ['R4'], ['R5']]);
  assert.deepEqual(cheapest.options.map(boarded), [['R7'], ['R6'], ['R5'], ['R4'], ['R3']]);
  assert.equal(cheapest.options[0].fare, 3);
});

test('does not change to another vehicle on the same service and honors the interchange ranking', () => {
  const planner = createRouter([checkpoints('12', 1, 1, [A, X]), checkpoints('12', 1, 1, [X, B], 'KMB+CTB'),
    checkpoints('21', 9, 3, [A, B]), checkpoints('18', 2, 2, [X, B])]);
  const ordered = planner.planOptions(request, { sort: 'transfers', limit: 5 });
  assert.deepEqual(ordered.options.map(boarded), [['21'], ['12', '18']]);
  const direct = createRouter([checkpoints('12', 1, 1, [A, X]), checkpoints('12', 1, 1, [X, B])]);
  assert.equal(direct.planOptions(request).reason, 'no-route');
});

test('counts both waits and uses the first catchable bus at each boarding point', () => {
  const result = addTiming({ legs: [{ mode: 'walk', minutes: 5 }, { mode: 'bus', minutes: 10, arrivalRefs: ['first'] },
    { mode: 'walk', minutes: 3 }, { mode: 'mtrBus', minutes: 4, arrivalRefs: ['connection'] }, { mode: 'walk', minutes: 2 }] },
    now, calendar, ref => (ref === 'first' ? [26, 8, 2, 8, 14, 20] : [19, 24]).map(t => ({ time: now + t * minute, kind: 'live' })));
  assert.equal(result.legs[1].nextArrivalAt, now + 2 * minute);
  assert.deepEqual(result.legs[1].arrivals.map(row => row.time), [8, 14, 20].map(t => now + t * minute));
  assert.equal(result.legs[1].boardAt, now + 8 * minute);
  assert.equal(result.legs[3].boardAt, now + 24 * minute);
  assert.deepEqual([result.minutes, result.waiting, result.unknownWaits], [30, 6, 0]);
});

test('reports a lower bound when the operator and the timetable have no usable departure', () => {
  const plan = addTiming({ legs: [{ mode: 'bus', minutes: 8 }] }, now, calendar, () => []);
  assert.equal(plan.minutes, 8);
  assert.equal(plan.unknownWaits, 1);
  assert.equal(plan.legs[0].waitMinutes, null);
  assert.deepEqual(plan.legs[0].arrivals, []);
  assert.equal(plan.legs[0].mayNotRun, false);
  assert.equal(scheduledBoarding({ bands: { every: { 1000: ['1100', '600'] } }, offset: 4 }, now + 6 * minute, calendar), now + 14 * minute);
  assert.equal(isHoliday(calendar, Date.parse('2026-12-13T10:00:00+08:00')), true);
});

test('ranks weekday services lower on weekends and uses the requested Hong Kong time', async () => {
  const planner = createRouter([checkpoints('WEEKDAY', 1, 1, [A, B]), checkpoints('DAILY', 6, 5, [A, B])]);
  planner.calendar = { ...calendar, days: { ...calendar.days, weekdays: [0, 1, 1, 1, 1, 1, 0] } };
  for (const pattern of planner.patterns) {
    const day = pattern.service === 'WEEKDAY' ? 'weekdays' : 'every';
    pattern.schedule = { bands: { [day]: { '1000': ['1100', '600'] } }, offsets: pattern.times };
  }
  const arrivals = new ArrivalService();
  for (const departure of ['2026-12-12T10:00', '2026-12-13T10:00']) {
    const result = await planJourney(planner, { ...request, departure, sort: 'fare' }, arrivals);
    assert.equal(result.departureAt, Date.parse(`${departure}+08:00`));
    assert.equal(result.scheduledOnly, true);
    assert.deepEqual(result.options.map(boarded), [['DAILY'], ['WEEKDAY']]);
    assert.equal(result.options[1].unavailable, 1);
    assert.equal(result.options[1].legs[1].mayNotRun, true);
    assert.deepEqual(result.options[1].legs[1].arrivals, []);
  }
  const monday = await planJourney(planner, { ...request, departure: '2026-12-14T10:00', sort: 'fare' }, arrivals);
  assert.deepEqual(monday.options.map(boarded), [['WEEKDAY'], ['DAILY']]);
  assert.deepEqual(monday.options[0].legs[1].arrivals.map(({ time, kind }) => [time - monday.departureAt, kind]),
    [0, 10, 20].map(t => [t * minute, 'scheduled']));
  await assert.rejects(planJourney(planner, { ...request, departure: '2026-02-30T10:00' }, arrivals), { status: 400 });
});

test('checks the service day at the transfer and keeps after-midnight departures on their original service day', () => {
  const days = { ...calendar, days: { ...calendar.days, weekdays: [0, 1, 1, 1, 1, 1, 0] } };
  const friday = Date.parse('2026-12-11T23:50:00+08:00');
  const access = { mode: 'walk', minutes: 25 };
  const ride = { mode: 'bus', minutes: 10 };
  const overnight = addTiming({ legs: [access, { ...ride, schedule: { bands: { weekdays: { '2420': null } }, offset: 0 } }] }, friday, days, () => []);
  assert.equal(overnight.legs[1].boardAt, Date.parse('2026-12-12T00:20:00+08:00'));
  assert.equal(overnight.unavailable, 0);
  const missed = addTiming({ legs: [access, { ...ride, schedule: { bands: { weekdays: { '2355': null } }, offset: 0 } }] }, friday, days, () => []);
  assert.equal(missed.unavailable, 1);
  assert.deepEqual(missed.legs[1].arrivals, []);
});

test('continues past unavailable direct services when ranking by interchanges', async () => {
  const direct = Array.from({ length: 5 }, (_, i) => checkpoints(`D${i}`, 1, 1, [A, B]));
  const planner = createRouter([...direct, checkpoints('FIRST', 5, 2, [A, X]), checkpoints('SECOND', 5, 2, [X, B])]);
  planner.calendar = { ...calendar, days: { ...calendar.days, weekdays: [0, 1, 1, 1, 1, 1, 0] } };
  for (const pattern of planner.patterns) {
    const day = pattern.service.startsWith('D') ? 'weekdays' : 'every';
    pattern.schedule = { bands: { [day]: { '1000': ['1100', '600'] } }, offsets: pattern.times };
  }
  const result = await planJourney(planner, { ...request, departure: '2026-12-13T10:00', sort: 'transfers' }, new ArrivalService());
  assert.equal(result.options.length, 5);
  assert.deepEqual(boarded(result.options[0]), ['FIRST', 'SECOND']);
  assert.equal(result.options[0].unavailable, 0);
  assert.ok(result.options.slice(1).every(option => option.changes === 0 && option.unavailable === 1));
});

test('fills a short live arrival list with later scheduled arrivals and skips live lookups for a chosen departure', async () => {
  const ref = { co: 'kmb', stop: 'X', route: '1' };
  const leg = { mode: 'bus', minutes: 5, arrivalRefs: [ref], schedule: { bands: { every: { '1000': ['1100', '600'] } }, offset: 0 } };
  const journey = { legs: [leg], changes: 0, walked: 0 };
  const live = addTiming(journey, now, calendar, () => [{ time: now + 7 * minute, kind: 'live' }]);
  assert.deepEqual(live.legs[0].arrivals.map(({ time, kind }) => [(time - now) / minute, kind]),
    [[7, 'live'], [10, 'scheduled'], [20, 'scheduled']]);
  let requests = 0;
  const scheduled = await new ArrivalService().estimate([journey], { now, departureAt: now + 30 * minute, scheduledOnly: true, sort: 'time', calendar,
    fetcher: async () => { requests++; return Response.json({}); } });
  assert.equal(requests, 0);
  assert.equal(scheduled[0].legs[0].boardAt, now + 30 * minute);
});

test('uses the official MTR Bus stop identifier, arrival or departure seconds and scheduled flag', async () => {
  const ref = { co: 'lrtfeeder', route: 'K51', stop: 'K51-U010' };
  const payload = { busStop: [{ busStopId: 'K51-D010', bus: [{ arrivalTimeInSecond: '120' }] },
    { busStopId: 'K51-U010', bus: [{ arrivalTimeInSecond: '108000', departureTimeInSecond: '480', isScheduled: '1' }] }] };
  assert.deepEqual(providerArrivals(ref, payload, now), [{ time: now + 8 * minute, kind: 'scheduled' }]);
  const estimates = await new ArrivalService().estimate([{ legs: [{ mode: 'mtrBus', minutes: 3, arrivalRefs: [ref] }], changes: 0, walked: 0 }],
    { now, sort: 'time', calendar, fetcher: async (url, options) => {
      assert.match(url, /mtr\/bus\/getSchedule$/);
      assert.equal(options.method, 'POST');
      assert.equal(JSON.parse(options.body).routeName, 'K51');
      return Response.json({ busStop: [] });
    } });
  assert.equal(estimates[0].unknownWaits, 1);
});

test('imports MTR Bus fares and stop IDs with a mapped shape and excludes its forbidden portion', () => {
  const geometry = { type: 'LineString', coordinates: [A.point, point(60, 100), point(110, 100), X.point, B.point] };
  const bus = { feed: { features: [] }, directory: null,
    official: `route,bound,seq,id,lat,lng,zh,en\n${[A, X, B].map((s, i) => `K51,O,${i + 1},K51-U0${i}0,${s.point[1]},${s.point[0]},站,${s.name}`).join('\n')}`,
    fares: 'route,adult\nK51,5.1', alignments: { features: [{ geometry, properties: { ref: 'K51', relation: 1 } }] } };
  const services = createMtrBusServices(bus);
  const segment = { number: 4, line: geometry.coordinates.slice(1, 3) };
  const compiled = compile({ roads: [segment], walking: [], services });
  assert.equal(compiled.stats.mtrBus.blockedLegs, 1);
  assert.equal(compiled.patterns[0].mode, 'mtrBus');
  assert.equal(compiled.patterns[0].feed.fullFare, 5.1);
  assert.equal(compiled.patterns[0].arrivalRefs[0][0].stop, 'K51-U010');
  assert.equal(compiled.stops[compiled.patterns[0].stops[0]].name, 'X');
});

test('filters KMB predictions by direction, stop sequence and service variant', () => {
  const ref = { co: 'kmb', route: '1', bound: 'O', stop: 'STOP', seq: 3, serviceType: 1 };
  const target = { route: '1', dir: 'O', seq: 3, service_type: 1, eta: new Date(now + minute).toISOString() };
  const data = [target, { ...target, dir: 'I' }, { ...target, seq: 4 }, { ...target, service_type: 2 }];
  assert.deepEqual(providerArrivals(ref, { data }, now), [{ time: now + minute, kind: 'live' }]);
});
