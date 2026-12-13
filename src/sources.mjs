import { execFile } from 'node:child_process';
import { createWriteStream } from 'node:fs';
import { access, mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { randomUUID } from 'node:crypto';
import { featuresFromFile, featuresFromResponse } from './feature-stream.mjs';
import { readShapeStore, writeShapeStore } from './shape-store.mjs';

const command = promisify(execFile);
export const dataDirectory = resolve(process.env.JETLAG_DATA_DIR || 'data');
export const graphFile = join(dataDirectory, 'network.json');
const raw = join(dataDirectory, 'raw');
const refresh = process.argv.includes('--refresh');
const portal = 'https://portal.csdi.gov.hk';
const td = 'https://static.data.gov.hk/td/routes-fares-geojson';
const waypoints = ['https://hkbus.github.io/route-waypoints', 'https://waypoints.hkbuseta.com/waypoints'];

export function parse(text) { return JSON.parse(text.replace(/^\uFEFF/, '')); }
export async function readJSON(path) { return parse(await readFile(path, 'utf8')); }
export async function atomicWrite(path, value) {
  const pending = `${path}.${randomUUID()}.tmp`;
  try {
    await writeFile(pending, JSON.stringify(value));
    await rename(pending, path);
  } finally {
    await rm(pending, { force: true });
  }
}

async function response(url, ms = 90000) {
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(ms) });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return res;
  } catch (error) {
    const code = error.cause?.code;
    throw new Error(`${new URL(url).hostname}: ${code || error.message}`, { cause: error });
  }
}

async function json(url, timeout) { return parse(await (await response(url, timeout)).text()); }

export async function pool(items, size, work) {
  const result = [];
  let index = 0;
  await Promise.all(Array.from({ length: Math.min(size, items.length) }, async () => {
    while (index < items.length) {
      const next = index++;
      result[next] = await work(items[next]);
    }
  }));
  return result;
}

function features(value) {
  if (!Array.isArray(value?.features) || !value.features.length) throw new Error('No features returned');
  return value;
}

async function cached(name, get, validate = value => value) {
  const path = join(raw, `${name}.json`);
  if (!refresh) {
    try { return validate(await readJSON(path)); }
    catch (error) { if (error.code !== 'ENOENT') throw new Error(`${path}: ${error.message}`); }
  }
  const data = validate(await get());
  await mkdir(dirname(path), { recursive: true });
  await atomicWrite(path, data);
  return data;
}

const spatial = {
  roads: { id: 'td_rcd_1638949160594_2844', names: ['CENTERLINE'], fields: ['ROUTE_NUM'],
    properties: 'ROUTE_NUM', archive: 'https://static.data.gov.hk/td/road-network-v2/RdNet_IRNP.gdb.zip',
    where: 'ROUTE_NUM >= 1 AND ROUTE_NUM <= 10', source: 'Transport Department Road Network' },
  walking: { id: 'landsd_rcd_1637222018065_52265', names: ['PedestrianRoute'], fields: [],
    properties: '*', source: 'Lands Department 3D Pedestrian Network' },
  'bus-shapes': { id: 'td_rcd_1638844988873_41214', names: ['BusRoute', 'BUS_ROUTE'], fields: ['ROUTE_ID', 'ROUTE_SEQ'],
    properties: 'ROUTE_ID,ROUTE_SEQ', layer: 0, source: 'Transport Department Bus Route' },
  'minibus-shapes': { id: 'td_rcd_1697082463580_57453', names: ['GMBRoute', 'GMB_ROUTE'], fields: ['ROUTE_ID', 'ROUTE_SEQ'],
    properties: 'ROUTE_ID,ROUTE_SEQ', layer: 0, source: 'Transport Department Green Minibus Route' }
};
const pythonScript = fileURLToPath(new URL('./spatial_archive.py', import.meta.url));
const archivePackages = { spatial: 'fiona==1.10.1', osm: 'osmium==4.4.0', 'mtr-bus': 'osmium==4.4.0' };
const normalize = value => value.toLowerCase().replace(/[^a-z0-9]/g, '');

function validateSpatial(config, value) {
  const collection = features(value);
  const first = collection.features.find(feature => ['LineString', 'MultiLineString'].includes(feature.geometry?.type));
  if (!first) throw new Error('No line geometry in the spatial layer');
  const fields = new Set(Object.keys(first.properties ?? {}).map(normalize));
  if (config.fields.some(field => !fields.has(normalize(field)))) throw new Error('The spatial layer is missing its route attributes');
  return collection;
}

function layerId(config, layers) {
  const names = config.names.map(normalize);
  return layers.find(layer => names.includes(normalize(layer.name)))?.id
    ?? layers.find(layer => /polyline/i.test(layer.geometryType) && normalize(layer.name).includes('route'))?.id;
}

async function* arcGISFeatures(config, base) {
  const id = config.layer ?? layerId(config, (await json(`${base}?f=pjson`, 12000)).layers ?? []);
  if (id === undefined) throw new Error('The ArcGIS service did not list the target layer');
  const at = `${base}/${id}/query?`;
  const query = args => json(at + new URLSearchParams({ ...args, f: 'json' }), 30000);
  const { objectIds } = await query({ where: config.where || '1=1', returnIdsOnly: 'true' });
  if (!objectIds?.length) throw new Error('The ArcGIS layer did not return object IDs');
  const pageSize = 400;
  for (let i = 0; i < objectIds.length; i += pageSize * 4) {
    const pages = [];
    for (let j = i; j < Math.min(i + pageSize * 4, objectIds.length); j += pageSize) pages.push(objectIds.slice(j, j + pageSize));
    const batch = await Promise.all(pages.map(async ids => {
      const result = await query({ objectIds: ids.join(','), outFields: config.properties, outSR: 4326, returnGeometry: 'true', returnZ: 'true' });
      if (result.exceededTransferLimit || result.features?.length !== ids.length) throw new Error('Incomplete ArcGIS page');
      return result.features.map(feature => ({ type: 'Feature', properties: feature.attributes,
        geometry: feature.geometry?.paths ? { type: 'MultiLineString', coordinates: feature.geometry.paths } : null }));
    }));
    for (const page of batch) yield* page;
  }
}

export async function fetchArcGIS(config, base) {
  const features = [];
  for await (const feature of arcGISFeatures(config, base)) features.push(feature);
  return { type: 'FeatureCollection', source: config.source, features };
}

function fileURL(config, layer) {
  return `${portal}/csdi-webpage/file-api?${new URLSearchParams({ dataset_id: config.id, format: 'geojson', layer_name: layer })}`;
}

async function csdiArchive(config) {
  const metadata = await json(`${portal}/geoportal/rest/metadata/item/${config.id}`, 12000);
  const uuid = metadata._source?.fileid?.replaceAll('-', '');
  if (!/^[a-f0-9]{32}$/i.test(uuid ?? '')) throw new Error('No CSDI archive identifier');
  return `https://static.csdi.gov.hk/csdi-webpage/download/${uuid}/fgdb`;
}

async function publishedArchive(config) {
  const url = `${portal}/csdi-webpage/metadata/${config.id}/html`;
  const html = await (await response(url, 12000)).text();
  const links = [...html.matchAll(/https:\/\/static\.csdi\.gov\.hk\/csdi-webpage\/download\/common\/[a-f\d]{64}/gi)];
  for (const [index, link] of links.entries()) {
    const following = html.slice(link.index + link[0].length, links[index + 1]?.index).slice(0, 2500);
    const format = following.match(/Application profile(?:(?!Name:)[\s\S])*?\bFGDB\b/i);
    if (format) return link[0];
  }
  throw new Error('No File Geodatabase download in CSDI metadata');
}

async function convertArchive(kind, input, output, config) {
  const args = [pythonScript, kind, input, output, JSON.stringify(config)];
  const pack = archivePackages[kind];
  try { await command('python3', ['-B', ...args]); return; }
  catch (error) {
    const detail = error.stderr?.trim() || error.message;
    if (!pack || (error.code !== 'ENOENT' && !detail.includes('No module named'))) throw new Error(detail);
  }
  try { await command('uv', ['run', '--no-project', '--python', '3.12', '--no-build', '--with', pack, 'python', ...args]); }
  catch (error) {
    throw new Error(error.code === 'ENOENT' ? `Install uv, or install ${pack} for Python 3, to read this archive.` : error.stderr?.trim() || error.message);
  }
}

async function fromArchive({ url, filename, kind = 'spatial', config = {}, local, consume = readJSON }) {
  const directory = await mkdtemp(join(tmpdir(), 'jetlag-'));
  try {
    const output = join(directory, 'layer.json');
    const input = local ?? join(directory, filename);
    if (!local) {
      const res = await response(url, 300000);
      await pipeline(res.body, createWriteStream(input));
    }
    await convertArchive(kind, input, output, config);
    return await consume(output);
  } finally { await rm(directory, { recursive: true, force: true }); }
}

let waypointZIP;
function mirroredArchive() {
  waypointZIP ??= (async () => {
    const path = join(raw, 'csdi-waypoints.zip');
    if (!refresh) {
      try { await access(path); return path; }
      catch (error) { if (error.code !== 'ENOENT') throw error; }
    }
    const pending = `${path}.${randomUUID()}.tmp`;
    try {
      const res = await response('https://codeload.github.com/hkbus/route-waypoints/zip/refs/heads/gh-pages', 300000);
      await pipeline(res.body, createWriteStream(pending, { flags: 'wx' }));
      await rename(pending, path);
      return path;
    } finally { await rm(pending, { force: true }); }
  })();
  return waypointZIP;
}

async function spatialMethods(name, config, archive, geojson, arcgis) {
  const methods = [];
  const local = join(raw, `${name}.zip`);
  try { await access(local); methods.push(['local archive', () => archive({ local })]); }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
  if (config.archive) methods.push(['Transport Department archive', () => archive({ url: config.archive })]);
  methods.push(['CSDI catalogue archive', async () => archive({ url: await csdiArchive(config) })]);
  methods.push(['CSDI published archive', async () => archive({ url: await publishedArchive(config) })]);
  methods.push(['CSDI GeoJSON', () => geojson(fileURL(config, config.names[0]))]);
  for (const service of ['FeatureServer', 'MapServer']) {
    methods.push([`CSDI ${service}`, () => arcgis(`${portal}/server/rest/services/common/${config.id}/${service}`)]);
  }
  return methods;
}

async function firstSpatial(name, methods, validate, count) {
  const errors = [];
  for (const [label, get] of methods) {
    try {
      const value = validate(await get());
      console.log(`  ${name}: ${label} (${count(value).toLocaleString()} records)`);
      return value;
    } catch (error) { errors.push(`${label} — ${error.message}`); }
  }
  throw new Error(`${name}:\n  ${errors.join('\n  ')}`);
}

export async function getSpatial(name) {
  const config = spatial[name];
  const validate = value => validateSpatial(config, value);
  return cached(name, async () => {
    const methods = await spatialMethods(name, config,
      options => fromArchive({ filename: `${name}.zip`, config, ...options }),
      url => json(url, 35000), base => fetchArcGIS(config, base));
    if (name === 'walking') methods.push(['OpenStreetMap extract', () => fromArchive({
      url: 'https://download.geofabrik.de/asia/china/hong-kong-latest.osm.pbf', filename: 'hong-kong.osm.pbf', kind: 'osm'
    })]);
    const value = await firstSpatial(name, methods, validate, value => value.features.length);
    return { ...value, source: value.source ?? config.source };
  }, validate);
}

export async function getTransitShapes(name, groups) {
  const config = spatial[name];
  const expected = new Set(groups.map(group => `${group.id}/${group.seq}`));
  const path = join(raw, `${name}.jsonl`);
  const legacy = join(raw, `${name}.json`);
  const save = (input, source = config.source) => writeShapeStore(path, input, source, expected);
  if (!refresh) {
    try { await access(path); return await readShapeStore(path); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
  }
  await mkdir(raw, { recursive: true });
  const archive = (options, source = config.source) => fromArchive({ filename: `${name}.zip`,
    config: { ...config, expected: [...expected] }, consume: output => save(featuresFromFile(output), source), ...options });
  const methods = await spatialMethods(name, config, archive,
    async url => save(featuresFromResponse(await response(url, 300000))),
    async base => save(arcGISFeatures(config, base)));
  if (!refresh) {
    try { await access(legacy); methods.unshift(['existing GeoJSON cache', () => save(featuresFromFile(legacy))]); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
  }
  methods.push(['HK Bus Crawling mirror of CSDI', async () => archive({ local: await mirroredArchive(), kind: 'waypoints' }, 'HK Bus Crawling CSDI waypoints')]);
  return firstSpatial(name, methods, value => value, value => value.records);
}

const stopDownloads = new Map();
export function getStops(code) {
  if (!stopDownloads.has(code)) stopDownloads.set(code, cached(`JSON_${code}`, () => json(`${td}/JSON_${code}.json`), features));
  return stopDownloads.get(code);
}

export const getRail = () => cached('rail-services', () => json('https://data.hkbus.app/routeFareList.min.json'), value => {
  if (!value?.routeList || !value.stopList) throw new Error('The rail source has no route and stop lists');
  return value;
});

export function getFerryTimetables() {
  return cached('ferry-timetables', async () => {
    const local = join(raw, 'ferry-gtfs.zip');
    const hasLocal = await access(local).then(() => true, () => false);
    return fromArchive({ filename: 'gtfs.zip', kind: 'ferry-gtfs', local: hasLocal ? local : undefined,
      url: 'https://static.data.gov.hk/td/pt-headway-en/gtfs.zip' });
  }, value => {
    if (!Object.keys(value?.bands ?? {}).length || !value.days) throw new Error('No ferry schedules found in GTFS.');
    return value;
  });
}

export function getFerryDetails() {
  return cached('ferry-details', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'jetlag-ferry-'));
    try {
      for (const name of ['ROUTE', 'RSTOP', 'STOP']) {
        const file = `${name}_FERRY.xml`;
        const text = await readFile(join(raw, file), 'utf8').catch(async error => {
          if (error.code !== 'ENOENT') throw error;
          return (await response(`https://static.data.gov.hk/td/routes-fares-xml/${file}`, 20000)).text();
        });
        await writeFile(join(directory, file), text);
      }
      const output = join(directory, 'details.json');
      await convertArchive('ferry-xml', directory, output, {});
      return await readJSON(output);
    } finally { await rm(directory, { recursive: true, force: true }); }
  }, features);
}

export function getFerryAlignments() {
  return cached('ferry-alignments', async () => {
    // OpenStreetMap's Hong Kong ferry route index lists these alignments by way ID.
    const routes = Object.entries({ 7030: [224759247], 7031: [4187007], 7005: [306649135], 7006: [306649155],
      7007: [306649158], 7008: [306649159], 7019: [53204049], 7020: [53204050], 7022: [458952808],
      7023: [53204053], 7004: [54365881], 7015: [243861501, 129530115, 447935858] });
    const result = await pool(routes, 4, async ([route, ways]) => {
      const lines = await pool(ways, 2, async id => {
        try {
          const response = await json(`https://api.openstreetmap.org/api/0.6/way/${id}/full.json`, 9000);
          const way = response.elements.find(element => element.type === 'way' && element.id === id && element.tags?.route === 'ferry');
          if (!way) return [];
          const points = new Map(response.elements.filter(element => element.type === 'node').map(node => [node.id, [node.lon, node.lat]]));
          const line = way.nodes.map(node => points.get(node));
          return line.length > 1 && line.every(point => point?.every(Number.isFinite)) ? line : [];
        } catch { return []; }
      });
      return [route, lines.filter(line => line.length)];
    });
    const alignments = Object.fromEntries(result.filter(([, lines]) => lines.length));
    if (!Object.keys(alignments).length) throw new Error('No mapped ferry alignments were downloaded.');
    return alignments;
  });
}

export async function getWaypoints(id) {
  if (!/^[a-z0-9_-]+$/i.test(id)) return null;
  return cached(`waypoints/${id}`, async () => {
    for (const root of waypoints) {
      try { return await json(`${root}/${id}.json`, 6000); }
      catch { /* Check the next published mirror. */ }
    }
    throw new Error(`No waypoints for ${id}`);
  }).catch(() => null);
}

export async function getTramWays() {
  return cached('osm-trams', () => json(`https://overpass.kumi.systems/api/interpreter?${new URLSearchParams({
    data: '[out:json][timeout:60];(relation[route=tram](22.24,114.10,22.31,114.24);way[railway=funicular](22.25,114.13,22.30,114.18););out geom;'
  })}`), value => {
    if (!Array.isArray(value?.elements)) throw new Error('No tram geometry returned');
    return value;
  });
}

export function getMtrBusFile(kind) {
  if (!['routes', 'stops', 'fares'].includes(kind)) throw new Error('Unknown MTR Bus file.');
  return cached(`mtr-bus-${kind}`, async () => (await response(`https://opendata.mtr.com.hk/data/mtr_bus_${kind}.csv`, 12000)).text(), text => {
    if (typeof text !== 'string' || !text.includes(',') || /^\s*</.test(text)) throw new Error('Invalid MTR Bus CSV.');
    return text;
  });
}

export function getMtrBusShapes(routes) {
  return cached('mtr-bus-ways', async () => {
    const filter = `^(${routes.filter(ref => /^[A-Z0-9]+$/.test(ref)).join('|')})$`;
    const query = `[out:json][timeout:25];relation[type=route][route=bus][ref~"${filter}"](22.29,113.83,22.55,114.24);out geom;`;
    for (const host of ['https://overpass-api.de/api/interpreter', 'https://overpass.kumi.systems/api/interpreter']) {
      try {
        const data = await json(`${host}?${new URLSearchParams({ data: query })}`, 17000);
        const features = (data.elements ?? []).filter(relation => /mtr|港鐵|港铁|九廣鐵路|KCR|Kowloon.Canton/i.test(['operator', 'operator:en', 'operator:zh', 'network', 'network:en', 'network:zh', 'name'].map(key => relation.tags?.[key]).join(' ')))
          .flatMap(relation => (relation.members ?? []).filter(member => member.type === 'way' && !/platform|stop/.test(member.role))
            .map(member => member.geometry?.map(point => [point.lon, point.lat])).filter(line => line?.length > 1)
            .map(coordinates => ({ type: 'Feature', properties: { ref: relation.tags.ref, relation: relation.id }, geometry: { type: 'LineString', coordinates } })));
        if (features.length) return { type: 'FeatureCollection', features };
      } catch { /* Try a second public endpoint before reading a whole-region extract. */ }
    }
    return fromArchive({ url: 'https://download.geofabrik.de/asia/china/hong-kong-latest.osm.pbf',
      filename: 'hong-kong.osm.pbf', kind: 'mtr-bus', config: { routes } });
  }, features);
}
