import { compile, groupStops } from './build-data.mjs';
import { geometryLines, insideHK, stitch } from './geo.mjs';
import { rideLine } from './router.mjs';
import { matchStops } from './transit-metadata.mjs';
import { supplementalFerries } from './ferry-special.mjs';

const operators = new Map([
  ['Star Ferry', ['7030', '7031']],
  ['Sun Ferry', ['7005', '7006', '7015', '7019', '7020', '7000008', '7000009', '7000010', 'joss-house-bay']],
  ['Hong Kong & Kowloon Ferry', ['7007', '7008', '7009', '7014', 'KF4']],
  ['Fortune Ferry', ['7021', '7025', '7056', '7059', '7000003', '7000004']],
  ['Discovery Bay Transportation', ['7010', '7000023']],
  ['Peng Chau Kaito', ['7041', '7000016']],
  ['Park Island Transport', ['7017', '7018']],
  ['Coral Sea Ferry', ['7022', '7023']],
  ['Hong Kong Water Taxi', ['7000037', '7000038', '7000039', '7000040']],
  ['Tsui Wah Ferry', ['7001', '7004', '7016', '7026', '7027', '7032', '7055', '7057', '7058', '7000013', '7000014', '7000031']],
  ['Chuen Kee Ferry', ['7003']]
].flatMap(([name, ids]) => ids.map(id => [id, name])));

const hkkfRoutes = { 7008: 1, 7009: 2, 7007: 3, KF4: 4 };
const sunRoutes = { 7005: ['CECC', 'CCCE'], 7006: ['CEMW', 'MWCE'], 7019: ['NPHH', 'HHNP'], 7020: ['NPKC', 'KCNP'] };
const sunInterIsland = {
  '101109/101107': 'IIPECMUW', '101107/101109': 'IIMUWPEC',
  '101107/101115': 'IIMUWCMW', '101115/101107': 'IICMWMUW',
  '101115/101101': 'IICMWCHC', '101101/101115': 'IICHCCMW',
  '101101/101107': 'IICHCMUW', '101107/101101': 'IIMUWCHC'
};
const fortuneLegs = {
  '101358/101357': 'CLHH', '101357/101358': 'HHCL', '101349/101320': 'NPKT', '101320/101349': 'KTNP',
  '101320/101355': 'KTKTK', '101355/101320': 'KTKKT', '101113/101114': 'TMTC', '101114/101113': 'TCTM',
  '101114/101117': 'TCSLW', '101117/101114': 'SLWTC', '101117/101120': 'SLWTO', '101120/101117': 'TOSLW'
};
const starPiers = { 101339: 'Central Star Ferry Pier (Pier 7)', 101119: 'Tsim Sha Tsui Star Ferry Pier', 101118: 'Wan Chai Star Ferry Pier' };

function boardingRefs(group) {
  const bound = Number(group.seq) - 1;
  return group.stops.map((stop, i) => {
    if (i === group.stops.length - 1) return [];
    if (i === 0 && hkkfRoutes[group.id] && (bound === 0 || bound === 1)) {
      return [{ co: 'hkkf', routeId: hkkfRoutes[group.id], bound: bound === 0 ? 'outbound' : 'inbound' }];
    }
    const leg = `${stop.id}/${group.stops[i + 1].id}`;
    if (operators.get(group.id) === 'Fortune Ferry' && fortuneLegs[leg]) return [{ co: 'fortuneferry', route: fortuneLegs[leg] }];
    const route = sunRoutes[group.id]?.[bound] ?? (['7015', '7000008', '7000009', '7000010'].includes(group.id) ? sunInterIsland[leg] : undefined);
    return route ? [{ co: 'sunferry', route }] : [];
  });
}

export const ferryDays = {
  'ferry:weekdays': [0, 1, 1, 1, 1, 1, 0], 'ferry:weekend': [1, 0, 0, 0, 0, 0, 1],
  'ferry:mon-sat': [0, 1, 1, 1, 1, 1, 1], 'ferry:sun-holiday': [1, 0, 0, 0, 0, 0, 0],
  'ferry:daily': [1, 1, 1, 1, 1, 1, 1], 'ferry:tin-hau': [0, 0, 0, 0, 0, 0, 0], 'ferry:tin-hau-eve': [0, 0, 0, 0, 0, 0, 0]
};

// Operator headways are estimates. Use the longer interval where the published range varies.
const starHeadways = {
  '7030/1': { weekdays: [[630, 715, 12], [715, 945, 6], [945, 2030, 8], [2030, 2330, 12]],
    weekend: [[630, 715, 12], [715, 2230, 8], [2230, 2330, 12]] },
  '7030/2': { weekdays: [[630, 725, 12], [725, 955, 6], [955, 2040, 8], [2040, 2330, 12]],
    weekend: [[630, 725, 12], [725, 2240, 8], [2240, 2330, 12]] },
  '7031/1': { 'mon-sat': [[720, 730, 10], [730, 741, 11], [741, 900, 8], [900, 1636, 12],
    [1636, 1812, 8], [1812, 1936, 12], [1936, 2230, 14], [2230, 2250, 20]],
    'sun-holiday': [[730, 1250, 20], [1250, 1900, 12], [1900, 2230, 14], [2230, 2250, 20]] },
  '7031/2': { 'mon-sat': [[730, 752, 11], [752, 912, 8], [912, 1648, 12], [1648, 1824, 8],
    [1824, 2000, 12], [2000, 2220, 14], [2220, 2300, 20]],
    'sun-holiday': [[740, 1300, 20], [1300, 1900, 12], [1900, 2220, 14], [2220, 2300, 20]] }
};

function starTimetable(key) {
  const days = starHeadways[key];
  if (!days) return undefined;
  return Object.fromEntries(Object.entries(days).map(([day, bands]) => [
    `ferry:${day}`, Object.fromEntries([...bands.map(([from, to, minutes]) => [from, [to, minutes * 60]]), [bands.at(-1)[1], null]])
  ]));
}

function operatorSchedules(directory, id) {
  return Object.values(directory?.routeList ?? {}).filter(row =>
    String(row.gtfsId) === id || (id === 'KF4' && row.route === id)).flatMap(row => row.co.flatMap(operator => {
    const ids = row.stops[operator];
    if (!ids) return [];
    const stops = ids.map(stop => {
      const { location, name } = directory.stopList[stop] ?? {};
      return { id: stop, name: name?.en, zh: name?.zh, point: location && [Number(location.lng), Number(location.lat)] };
    });
    return [{ row, stops, operator }];
  }));
}

function shortHeiLingChau(groups, directory) {
  const local = groups.find(group => group.id === '7014' && group.seq === '1');
  if (!local) return [];
  const piers = local.stops.slice(-2);
  const direct = operatorSchedules(directory, 'KF4');
  const minutes = direct.find(({ row }) => Number(row.jt) > 0)?.row.jt ?? 6.5;
  const monSat = [[945, 1115, 1245, 1415, 1545, 1830, 2000, 2145, 2500], [705, 945, 1115, 1245, 1415, 1545, 1840, 2010, 2155]];
  const sun = [[730, 910, 1050, 1230, 1410, 1550, 1730, 1910, 2050, 2230, 2410], [610, 740, 920, 1100, 1240, 1420, 1600, 1740, 1920, 2100, 2240]];
  const times = starts => Object.fromEntries(starts.map(start => [start, null]));
  return [piers, piers.toReversed()].map((stops, i) => ({ mode: 'ferry', id: 'KF4', seq: String(i + 1), minutes,
    name: 'Peng Chau – Hei Ling Chau', stops: stops.map((stop, index) => ({ ...stop, pickup: index === 0, dropoff: index === 1 })),
    fullFare: 21, schedule: { 'ferry:mon-sat': times(monSat[i]), 'ferry:sun-holiday': times(sun[i]) }, note: 'Runs at selected times' }));
}

export function createFerryOverlay({ feed, details, directory, timetables, waypoints = new Map(), mapped = {}, additionalShapes = new Map() }) {
  const groups = groupStops(feed?.features ?? [], 'ferry');
  const recorded = new Set(groups.map(group => `${group.id}/${group.seq}`));
  groups.push(...groupStops(details?.features ?? [], 'ferry').filter(group => !recorded.has(`${group.id}/${group.seq}`)));
  const known = new Set(groups.map(group => `${group.id}/${group.seq}`));
  const extra = (timetables?.groups ?? []).filter(group => !known.has(`${group.id}/${group.seq}`)
    && group.stops.length > 1 && group.stops.every(stop => stop.point.every(Number.isFinite) && insideHK(stop.point)));
  const supplemental = supplementalFerries([...groups, ...extra]);
  const schedules = new Map();
  const services = [...groups, ...extra, ...shortHeiLingChau(groups, directory), ...supplemental.services].map(group => {
    const key = `${group.id}/${group.seq}`;
    if (!schedules.has(group.id)) schedules.set(group.id, operatorSchedules(directory, group.id));
    const candidates = schedules.get(group.id).flatMap(({ row, stops }) => {
      if (stops.length !== group.stops.length) return [];
      const match = matchStops(group.stops, stops, 160);
      return match ? [{ row, score: match.score }] : [];
    }).sort((a, b) => a.score - b.score);
    const row = candidates[0]?.row;
    const shapes = [...geometryLines(waypoints.get(group.id)), ...(mapped[group.id] ?? [])];
    const operator = operators.get(group.id) ?? (group.operator === 'FERRY' ? undefined : group.operator) ?? (/water taxi/i.test(group.name) ? 'Hong Kong Water Taxi'
      : /joss house bay/i.test(group.name) ? 'Sun Ferry' : group.district === 'KAITO' ? 'Kaito ferry' : 'Ferry');
    const stops = group.stops.map(stop => starPiers[stop.id] ? { ...stop, aliases: [stop.name], name: starPiers[stop.id] } : stop);
    return { ...group, stops, mode: 'ferry', service: group.id, headsign: stops.at(-1).name,
      operator, arrivalRefs: boardingRefs(group),
      shapes: [...stitch(shapes), ...(additionalShapes.get(group.id) ?? [])], stopOnly: true, reverse: true,
      schedule: timetables?.bands?.[key] ?? group.schedule ?? starTimetable(key) ?? row?.freq,
      weekendFare: group.id === '7030' || group.id === '7031' ? 6.5 : undefined,
      weekdayFare: group.id === '7030' || group.id === '7031' ? 5 : undefined,
      fullFare: group.fullFare ?? row?.fares?.[0] ?? null };
  });
  const overlay = compile({ roads: [], walking: [], services });
  return { ...overlay, days: { ...ferryDays, ...timetables?.days }, dateRules: { ...supplemental.dateRules, ...timetables?.dateRules } };
}

export function installFerries(network, { feed, details, directory, timetables, waypoints, mapped, readGeometry }) {
  const additionalShapes = new Map();
  for (const pattern of network.patterns.filter(pattern => pattern.mode === 'ferry' && pattern.feed?.id)) {
    const legs = pattern.legs ?? readGeometry?.(pattern.geometry);
    if (!legs?.length) continue;
    const line = rideLine(legs, 0, legs.length);
    if (line.length < 2) continue;
    const id = pattern.feed.id;
    if (!additionalShapes.has(id)) additionalShapes.set(id, []);
    additionalShapes.get(id).push(line);
  }
  const ferries = createFerryOverlay({ feed, details, directory, timetables, waypoints, mapped, additionalShapes });
  if (!ferries.patterns.length) return null;
  const key = stop => `${stop.name}/${stop.point.join(',')}`;
  const existing = new Map(network.stops.flatMap((stop, i) => stop.mode === 'ferry' ? [[key(stop), i]] : []));
  const stopIds = ferries.stops.map(stop => {
    const name = key(stop);
    if (!existing.has(name)) { existing.set(name, network.stops.length); network.stops.push(stop); }
    return existing.get(name);
  });
  network.patterns = network.patterns.filter(pattern => pattern.mode !== 'ferry');
  network.patterns.push(...ferries.patterns.map(pattern => ({ ...pattern, stops: pattern.stops.map(id => stopIds[id]) })));
  network.stats.ferry = { ...ferries.stats.ferry, routes: new Set(ferries.patterns.map(pattern => pattern.feed.id)).size,
    scheduled: ferries.patterns.filter(pattern => pattern.schedule && Object.keys(pattern.schedule.bands).length).length };
  return { days: ferries.days, dateRules: ferries.dateRules };
}
