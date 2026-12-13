import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import { ArrivalService, providerArrivals } from '../src/arrivals.mjs';
import { createFerryOverlay } from '../src/ferries.mjs';
import { departureRows } from '../src/ferry-status.mjs';
import { placeSearch, planJourney } from '../src/journey-api.mjs';
import { Router } from '../src/router.mjs';
import { timetable } from '../src/timetable.mjs';

const run = promisify(execFile);
const tsim = [114.1694, 22.2937], central = [114.16114, 22.28694], wanChai = [114.177, 22.283];
const departure = '2026-12-14T10:00';
const hkt = text => Date.parse(text + '+08:00');

test('imports both Star Ferry crossings and routes to exact piers without inventing a sailing line', async () => {
  const features = [[7030, central, 101339], [7031, wanChai, 101118]].flatMap(([routeId, point, id]) =>
    [[[tsim, 101119], [point, id]], [[point, id], [tsim, 101119]]].flatMap((stops, bound) =>
      stops.map(([coordinates, stopId], index) => ({ geometry: { type: 'Point', coordinates },
        properties: { routeId, routeSeq: bound + 1, stopId, stopSeq: index + 1, journeyTime: 9, stopPickDrop: index ? 1 : 2 } }))));
  const overlay = createFerryOverlay({ feed: { features } });
  const planner = new Router(overlay);
  planner.calendar = { days: overlay.days, dateRules: overlay.dateRules, holidays: new Set() };
  const find = placeSearch(planner.stops);
  const [start] = await find(new URLSearchParams({ q: 'Tsim Sha Tsui Star Ferry Pier' }));
  assert.deepEqual(start.point, tsim);
  for (const [endPoint, service] of [[central, '7030'], [wanChai, '7031']]) {
    const end = planner.stops.find(stop => stop.point.join(',') === endPoint.join(','));
    const result = await planJourney(planner, { start, end, access: 0, egress: 0, transfers: [], departure }, new ArrivalService());
    const ferry = result.options[0].legs[1];
    assert.deepEqual([ferry.mode, ferry.operator, ferry.service, ferry.minutes, ferry.fare], ['ferry', 'Star Ferry', service, 9, 5]);
    assert.deepEqual(ferry.line, []);
    assert.equal(ferry.arrivals.length, 3);
  }
  const unsupported = planner.plan({ start: { point: [114.16, 22.286] }, end: start, access: 30, egress: 0, transfers: [] });
  assert.equal(unsupported.reason, 'outside-walking-network');
});

test('applies GTFS ferry direction, service dates, calendar exceptions and headways', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'jetlag-ferry-test-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const archive = join(directory, 'ferries.zip'), output = join(directory, 'data.json');
  const files = {
    'routes.txt': 'route_id,route_type,route_long_name\n7030,4,Star Ferry\n1001,3,Bus\n',
    'trips.txt': 'route_id,service_id,trip_id\n7030,weekday,7030-2-weekday-1000\n7030,event,7030-1-event-1000\n1001,weekday,1001-1-weekday-1030\n',
    'frequencies.txt': 'trip_id,start_time,end_time,headway_secs\n7030-2-weekday-1000,10:00:00,10:30:00,600\n',
    'calendar.txt': 'service_id,monday,tuesday,wednesday,thursday,friday,saturday,sunday,start_date,end_date\nweekday,1,1,1,1,1,0,0,20261201,20261231\n',
    'calendar_dates.txt': 'service_id,date,exception_type\nweekday,20261214,2\nevent,20261214,1\n',
    'stop_times.txt': 'trip_id,stop_id,stop_sequence\n7030-1-event-1000,1,1\n7030-1-event-1000,2,2\n',
    'stops.txt': 'stop_id,stop_name,stop_lat,stop_lon\n1,Central,22.28,114.16\n2,Kowloon,22.30,114.17\n'
  };
  await run('python3', ['-c', 'import sys, json, zipfile\nwith zipfile.ZipFile(sys.argv[1], "w") as z:\n for k,v in json.loads(sys.argv[2]).items(): z.writestr(k,v)', archive, JSON.stringify(files)]);
  await run('python3', ['-B', 'src/spatial_archive.py', 'ferry-gtfs', archive, output, '{}'], { cwd: new URL('../', import.meta.url) });
  const data = JSON.parse(await readFile(output, 'utf8'));
  assert.deepEqual(Object.keys(data.bands), ['7030/2', '7030/1']);
  assert.deepEqual(data.groups[0].stops.map(stop => stop.name), ['Central', 'Kowloon']);
  const departureAt = timetable({ ...data, holidays: new Set() });
  assert.equal(departureAt(data.bands['7030/2'], 0, hkt(departure)), null);
  assert.equal(departureAt(data.bands['7030/1'], 0, hkt(departure)), hkt(departure));
  assert.equal(departureAt(data.bands['7030/2'], 0, hkt('2026-12-15T10:01')), hkt('2026-12-15T10:10'));
});

test('joins published ferry XML pier coordinates to the ordered stops and fares', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'jetlag-ferry-xml-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const row = values => '<ROW>' + Object.entries(values).map(([name, value]) => `<${name}>${value}</${name}>`).join('') + '</ROW>';
  const files = {
    ROUTE: [row({ ROUTE_ID: 7000038, ROUTE_NAMEE: 'Water Taxi', COMPANY_CODE: 'FERRY', JOURNEY_TIME: 15, FULL_FARE: 50 })],
    RSTOP: [row({ ROUTE_ID: 7000038, ROUTE_SEQ: 1, STOP_ID: 12, STOP_SEQ: 2, STOP_PICK_DROP: 1, STOP_NAMEE: 'WestK Quay' }),
      row({ ROUTE_ID: 7000038, ROUTE_SEQ: 1, STOP_ID: 11, STOP_SEQ: 1, STOP_PICK_DROP: 2, STOP_NAMEE: 'Tsim Sha Tsui East' })],
    STOP: [row({ STOP_ID: 11, X: 836000, Y: 818000 }), row({ STOP_ID: 12, X: 835100, Y: 818700 })]
  };
  await Promise.all(Object.entries(files).map(([key, rows]) => writeFile(join(directory, `${key}_FERRY.xml`), `<ROWS>${rows.join('')}</ROWS>`)));
  const output = join(directory, 'data.json');
  await run('python3', ['-B', 'src/spatial_archive.py', 'ferry-xml', directory, output, '{}'], { cwd: new URL('../', import.meta.url) });
  const details = JSON.parse(await readFile(output, 'utf8'));
  const overlay = createFerryOverlay({ details });
  const route = overlay.patterns.find(pattern => pattern.service === '7000038');
  assert.equal(route.feed.fullFare, 50);
  assert.deepEqual(route.stops.map(id => overlay.stops[id].name), ['Tsim Sha Tsui East', 'WestK Quay']);
  assert.deepEqual([route.pickup, route.dropoff], [[true, false], [false, true]]);
});

test('uses ferry departure fields for boarding and reads the Marine Department display feed', () => {
  const now = hkt(departure);
  const row = providerArrivals({ co: 'hkkf', routeId: 3, bound: 'inbound' }, { data: [
    { route_id: 3, direction: 'inbound', date: '2026-12-14', session_time: '10:10:00', ETA: '2026-12-14T10:50:00+08:00' }
  ] }, now);
  assert.deepEqual(row, [{ time: hkt('2026-12-14T10:10'), kind: 'scheduled' }]);
  assert.deepEqual(departureRows('Departure Time|Destination|Operator|Terminal|Berth|Status\n2026-12-14 10:30|TAIPA, MACAO|COTAI WATER JET|MFT|3|SCHEDULED', now),
    [{ time: hkt('2026-12-14T10:30'), destination: 'TAIPA, MACAO', operator: 'COTAI WATER JET', terminal: 'Hong Kong–Macao Ferry Terminal', berth: '3', status: 'SCHEDULED' }]);
});
