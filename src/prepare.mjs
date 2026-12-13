import { performance } from 'node:perf_hooks';
import { getFerryAlignments, getFerryDetails, getFerryTimetables, getRail, getSpatial, getStops, getTransitShapes, getTramWays, getWaypoints, graphFile, pool } from './sources.mjs';
import { groupStops, lineFeatures } from './build-data.mjs';
import { geometryLines, stitch } from './geo.mjs';
import { saveNetwork } from './snapshot.mjs';
import { updateMtrBus } from './mtr-bus.mjs';

async function supplement(label, load) {
  try { return await load(); }
  catch (error) { console.warn(`${label}: ${error.message}`); return null; }
}

function railServices(data) {
  if (!data) return [];
  const services = [];
  for (const row of Object.values(data.routeList)) {
    for (const company of ['mtr', 'lightRail']) {
      const sequence = row.stops?.[company];
      if (!sequence?.length) continue;
      const stops = sequence.map(id => {
        const { location, name } = data.stopList[id] ?? {};
        return { id, name: name?.en ?? id, zh: name?.zh, point: [+location?.lng, +location?.lat], pickup: true, dropoff: true };
      });
      if (!stops.every(stop => stop.point.every(Number.isFinite))) continue;
      const mode = company === 'mtr' ? 'mtr' : 'lightRail';
      const bound = row.bound?.[company]?.[0];
      const code = String(row.route);
      const codes = mode === 'mtr' ? [code] : [`${code}_${bound}`, `${code}-${bound}`, code];
      services.push({ mode, codes, service: code, operator: 'MTR', headsign: row.dest?.en ?? stops.at(-1).name,
        minutes: Number(row.jt), stops, reverse: true });
    }
  }
  return services;
}

function tramShapes(osm, kind) {
  if (!osm) return [];
  const tracks = geometry => geometry?.map(point => [point.lon, point.lat]) ?? [];
  if (kind === 'peak') return stitch(osm.elements.filter(item => item.tags?.railway === 'funicular').map(item => tracks(item.geometry)));
  return osm.elements.filter(item => item.tags?.route === 'tram').flatMap(relation =>
    stitch((relation.members ?? []).filter(member => member.type === 'way' && !/platform|stop/.test(member.role)).map(member => tracks(member.geometry))));
}

async function prepare() {
  const began = performance.now();
  console.log('Reading Transport Department files and CSDI route, road and pedestrian layers…');
  async function readServices(mode, code) {
    const feed = await getStops(code);
    const groups = groupStops(feed.features, mode);
    if (!groups.length) throw new Error(`No usable ${mode} stops were found.`);
    const shapes = await getTransitShapes(`${mode}-shapes`, groups);
    return { source: shapes.source, services: groups.map(group => ({ ...group, reverse: true, shapes: shapes.lines(group.id, group.seq) })) };
  }
  const core = await Promise.allSettled([
    getSpatial('roads'), getSpatial('walking'), readServices('bus', 'BUS'), readServices('minibus', 'GMB')
  ]);
  const errors = core.filter(result => result.status === 'rejected');
  if (errors.length) throw new Error(errors.map(error => error.reason.message).join('\n'));
  const [roadData, walkData, bus, minibus] = core.map(result => result.value);
  const roads = lineFeatures(roadData.features).flatMap(({ line, properties }) => {
    const number = Number(properties.ROUTE_NUM ?? properties.route_num ?? properties.routeNum);
    return Number.isInteger(number) && number >= 1 && number <= 10 ? [{ number, line: line.map(point => point.slice(0, 2)) }] : [];
  });
  const missing = Array.from({ length: 10 }, (_, i) => i + 1).filter(number => !roads.some(road => road.number === number));
  if (missing.length) throw new Error(`The road layer is missing Strategic Route numbers ${missing.join(', ')}.`);
  const walking = lineFeatures(walkData.features).map(({ line, properties }) => ({
    line, onRoad: properties.ON_ROAD === true || undefined, level: Number(properties.ELEVATION) || 0,
    nodeRefs: properties.NODE_REFS?.length === line.length ? properties.NODE_REFS : undefined
  }));
  if (!walking.length) throw new Error('The pedestrian layer contained no usable lines.');
  const services = [...bus.services, ...minibus.services];

  console.log('Reading supplemental MTR Bus, railway, tram and ferry alignments…');
  const mtrBus = supplement('MTR Bus', () => updateMtrBus(roads));
  const ferryTimetables = supplement('Ferry timetables', getFerryTimetables);
  const ferryAlignments = supplement('Mapped ferry alignments', getFerryAlignments);
  const ferryDetails = supplement('Ferry route and pier details', getFerryDetails);
  const [ferry, tram, peak, rail, osm] = await Promise.all([
    supplement('Ferry stop feed', () => getStops('FERRY')), supplement('Tram stop feed', () => getStops('TRAM')),
    supplement('Peak Tram stop feed', () => getStops('PTRAM')), supplement('Rail routes', getRail), supplement('Tram geometry', getTramWays)
  ]);
  const supplemental = railServices(rail);
  if (ferry) {
    for (const group of groupStops(ferry.features, 'ferry')) supplemental.push({ ...group, codes: [group.id], reverse: true });
  }
  // Fetch each published shape at most once, even when it serves both directions.
  const shapeFiles = new Map();
  await pool([...new Set(supplemental.flatMap(service => service.codes))], 8, async id => {
    const geometry = await getWaypoints(id);
    if (geometry) shapeFiles.set(id, stitch(geometryLines(geometry)));
  });
  for (const service of supplemental) services.push({ ...service, shapes: service.codes.flatMap(id => shapeFiles.get(id) ?? []) });
  for (const [mode, feed] of [['tram', tram], ['peak', peak]]) {
    if (!feed) continue;
    const shapes = tramShapes(osm, mode);
    for (const group of groupStops(feed.features, mode)) services.push({ ...group, shapes, reverse: true });
  }
  console.log('Matching stops to alignments and excluding Strategic Route sections…');
  const sources = { roads: roadData.source, walking: walkData.source, bus: bus.source, minibus: minibus.source };
  const network = await saveNetwork(graphFile, { roads, walking, services }, sources);
  await Promise.all([mtrBus, ferryTimetables, ferryAlignments, ferryDetails]);
  console.table(network.stats);
  console.log(`Wrote ${network.patterns.length} safe service sections and ${network.stops.length} stops in ${Math.round((performance.now() - began) / 1000)}s.`);
}

try { await prepare(); }
catch (error) {
  console.error(`Route data could not be prepared. Existing snapshots are kept.\n${error.message}`);
  process.exitCode = 1;
}
