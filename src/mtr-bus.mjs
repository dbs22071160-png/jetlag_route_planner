import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { atomicWrite, dataDirectory, getMtrBusFile, getMtrBusShapes, getRail, getSpatial, getStops } from './sources.mjs';
import { compile, groupStops, lineFeatures } from './build-data.mjs';
import { insideHK, stitch } from './geo.mjs';
import { fareNumber, matchStops } from './transit-metadata.mjs';

export const mtrBusFile = directory => join(directory, 'mtr-bus.json');

function parseCsv(text) {
  const rows = [];
  let row = [], cell = '', quoted = false;
  for (let i = 0; i <= text.length; i++) {
    const char = text[i] ?? '\n';
    if (char === '"') {
      if (quoted && text[i + 1] === '"') { cell += '"'; i++; }
      else quoted = !quoted;
    } else if (!quoted && (char === ',' || char === '\n')) {
      row.push(cell.trim()); cell = '';
      if (char === '\n') { if (row.some(Boolean)) rows.push(row); row = []; }
    } else cell += char;
  }
  return rows.slice(1);
}

function officialStops(csv) {
  const groups = new Map();
  if (!csv) return groups;
  for (const [route, bound, seq, id, lat, lng, zh, name] of parseCsv(csv)) {
    const point = [+lng, +lat];
    if (!route || !id || !Number.isInteger(+seq) || !insideHK(point)) continue;
    const key = `${route}/${bound}`;
    if (!groups.has(key)) groups.set(key, { service: route, seq: bound, stops: [] });
    groups.get(key).stops.push({ id, etaId: id, order: +seq, point, name: name || zh, zh, pickup: true, dropoff: true });
  }
  for (const row of groups.values()) row.stops.sort((a, b) => a.order - b.order);
  return groups;
}

export function createMtrBusServices({ feed, directory, official, fares, alignments }) {
  const routeFares = new Map(fares ? parseCsv(fares).map(([route, adult]) => [route, fareNumber(adult)]) : []);
  const stopGroups = officialStops(official);
  const tdGroups = groupStops(feed.features, 'bus').filter(row => row.operator?.toLowerCase() === 'lrtfeeder');
  const rows = Object.values(directory?.routeList ?? {}).filter(row => row.stops?.lrtfeeder?.length > 1);
  const relationWays = new Map();
  for (const { line, properties } of lineFeatures(alignments.features)) {
    const key = `${properties.ref}/${properties.relation}`;
    if (!relationWays.has(key)) relationWays.set(key, []);
    relationWays.get(key).push(line);
  }
  const tracks = new Map();
  for (const [key, parts] of relationWays) {
    const route = key.split('/')[0];
    if (!tracks.has(route)) tracks.set(route, []);
    tracks.get(route).push(...stitch(parts));
  }
  const services = [];
  for (const row of rows) {
    const service = row.route;
    const bound = row.bound?.lrtfeeder;
    const ops = row.stops.lrtfeeder.map((id, i) => {
      const item = directory.stopList[id];
      return { id, etaId: id, order: i + 1, point: [+item?.location?.lng, +item?.location?.lat], name: item?.name?.en, zh: item?.name?.zh, pickup: true, dropoff: true };
    });
    if (!ops.every(stop => insideHK(stop.point))) continue;
    const officialStops = stopGroups.get(`${service}/${bound}`)?.stops;
    const published = officialStops && matchStops(ops, officialStops);
    if (published) {
      ops.forEach((stop, i) => { stop.etaId = officialStops[published.indices[i]].etaId; });
      if (published.indices.length === officialStops.length) stopGroups.delete(`${service}/${bound}`);
    }
    const td = tdGroups.filter(group => group.id === String(row.gtfsId)).map(group => ({ group, match: matchStops(ops, group.stops) }))
      .filter(item => item.match).sort((a, b) => a.match.score - b.match.score)[0]?.group;
    services.push({ mode: 'mtrBus', operator: 'MTR Bus', id: row.gtfsId ?? `mtrbus:${service}`, seq: td?.seq ?? bound,
      service, headsign: row.dest?.en ?? ops.at(-1).name, note: td?.note, minutes: Number(row.jt),
      fullFare: routeFares.get(service) ?? fareNumber(row.fares?.[0]) ?? td?.fullFare, stops: ops, shapes: tracks.get(service) ?? [], reverse: true });
  }
  for (const group of tdGroups) {
    if (services.some(service => service.id === group.id && service.seq === group.seq)) continue;
    const official = [...stopGroups.values()].filter(row => row.service === group.service).map(row => ({ row, match: matchStops(group.stops, row.stops) }))
      .filter(item => item.match).sort((a, b) => a.match.score - b.match.score)[0];
    if (official && official.match.indices.length === official.row.stops.length) stopGroups.delete(`${group.service}/${official.row.seq}`);
    services.push({ ...group, mode: 'mtrBus', operator: 'MTR Bus', fullFare: routeFares.get(group.service) ?? group.fullFare,
      stops: group.stops.map((stop, i) => ({ ...stop, etaId: official?.row.stops[official.match.indices[i]].etaId })), shapes: tracks.get(group.service) ?? [], reverse: true });
  }
  for (const { service, seq, stops } of stopGroups.values()) {
    if (stops.length < 2 || new Set(stops.map(stop => stop.order)).size !== stops.length) continue;
    services.push({ mode: 'mtrBus', operator: 'MTR Bus', id: `mtrbus:${service}`, seq, service,
      headsign: stops.at(-1).name, fullFare: routeFares.get(service), stops, shapes: tracks.get(service) ?? [], reverse: true });
  }
  return services;
}

export async function updateMtrBus(roads) {
  const optional = promise => promise.catch(() => null);
  const [feed, directory, official, fares] = await Promise.all([getStops('BUS'), optional(getRail()), optional(getMtrBusFile('stops')), optional(getMtrBusFile('fares'))]);
  const routeNumbers = [...new Set([
    ...[...officialStops(official).values()].map(row => row.service),
    ...feed.features.filter(feature => feature.properties?.companyCode?.toLowerCase() === 'lrtfeeder').map(feature => feature.properties.routeNameE),
    ...Object.values(directory?.routeList ?? {}).filter(row => row.stops?.lrtfeeder).map(row => row.route)
  ].filter(Boolean))];
  if (!routeNumbers.length) throw new Error('No MTR Bus services in the stop feeds.');
  const alignments = await getMtrBusShapes(routeNumbers);
  const services = createMtrBusServices({ feed, directory, official, fares, alignments });
  const result = compile({ roads, walking: [], services });
  if (!result.patterns.length) throw new Error('No MTR Bus service has a usable mapped alignment with the current stops.');
  await atomicWrite(mtrBusFile(dataDirectory), { patterns: result.patterns, stops: result.stops, stats: result.stats.mtrBus });
  console.log(`MTR Bus: ${result.patterns.length} eligible sections across ${new Set(result.patterns.map(pattern => pattern.service)).size} routes.`);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try {
    const { features } = await getSpatial('roads');
    const roads = lineFeatures(features).filter(({ properties }) => +properties.ROUTE_NUM >= 1 && +properties.ROUTE_NUM <= 10);
    if (new Set(roads.map(({ properties }) => +properties.ROUTE_NUM)).size !== 10) throw new Error('All 10 Strategic Routes are required.');
    await updateMtrBus(roads);
  } catch (error) { console.error(`MTR Bus update failed: ${error.message}`); process.exitCode = 1; }
}
