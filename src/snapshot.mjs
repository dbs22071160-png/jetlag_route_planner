import { closeSync, openSync, writeFileSync } from 'node:fs';
import { mkdir, rm } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { dirname, join } from 'node:path';
import { compile, version } from './build-data.mjs';
import { Router } from './router.mjs';
import { readRecord } from './shape-store.mjs';
import { atomicWrite, readJSON } from './sources.mjs';
import { attachTransitMetadata } from './transit-metadata.mjs';
import { mtrBusFile } from './mtr-bus.mjs';
import { installFerries } from './ferries.mjs';

export async function saveNetwork(path, input, sources) {
  const directory = dirname(path);
  await mkdir(directory, { recursive: true });
  const geometryFile = `transit-${randomUUID()}.jsonl`;
  const geometryPath = join(directory, geometryFile);
  const fd = openSync(geometryPath, 'wx');
  let offset = 0;
  try {
    let network;
    try {
      network = compile(input, legs => {
        const record = Buffer.from(`${JSON.stringify(legs)}\n`);
        const location = [offset, record.length - 1];
        writeFileSync(fd, record);
        offset += record.length;
        return location;
      });
    } finally { closeSync(fd); }
    if (!network.stats.bus?.usable || !network.stats.minibus?.usable) {
      throw new Error('The import did not produce both usable bus and minibus routes. Check the geometry, route IDs and directions.');
    }
    await atomicWrite(path, { ...network, geometryFile, sources });
    return network;
  } catch (error) {
    await rm(geometryPath, { force: true });
    throw error;
  }
}

export async function loadNetwork(path) {
  const data = await readJSON(path);
  if (data.version !== version) throw new Error('Snapshot version changed. Run npm run setup.');
  const directory = dirname(path);
  const optional = async filename => {
    try { return await readJSON(filename); }
    catch (error) {
      if (error.code !== 'ENOENT') console.warn(`Could not read ${filename}: ${error.message}`);
      return null;
    }
  };
  const raw = join(directory, 'raw');
  const [mtrBus, bus, minibus, ferries, rail, ferryTimetables, ferryAlignments, ferryDetails] = await Promise.all([optional(mtrBusFile(directory)),
    optional(join(raw, 'JSON_BUS.json')), optional(join(raw, 'JSON_GMB.json')),
    optional(join(raw, 'JSON_FERRY.json')), optional(join(raw, 'rail-services.json')), optional(join(raw, 'ferry-timetables.json')),
    optional(join(raw, 'ferry-alignments.json')), optional(join(raw, 'ferry-details.json'))]);
  if (mtrBus?.patterns?.length) {
    const offset = data.stops.length;
    data.stops.push(...mtrBus.stops);
    data.patterns.push(...mtrBus.patterns.map(pattern => ({ ...pattern, stops: pattern.stops.map(stop => stop + offset) })));
    data.stats.mtrBus = mtrBus.stats;
  }
  const calendar = attachTransitMetadata(data, [['bus', bus], ['minibus', minibus], ['ferry', ferries]], rail);
  for (const pattern of data.patterns) {
    if (pattern.mode === 'bus' && String(pattern.operator).toUpperCase() === 'LRTFEEDER') pattern.mode = 'mtrBus';
  }
  let readGeometry;
  if (data.geometryFile) {
    if (!/^transit-[0-9a-f-]{36}\.jsonl$/i.test(data.geometryFile)) throw new Error('Invalid transit geometry filename.');
    const geometryPath = join(directory, data.geometryFile);
    closeSync(openSync(geometryPath, 'r'));
    readGeometry = ([offset, length]) => {
      const fd = openSync(geometryPath, 'r');
      try { return readRecord(fd, offset, length); }
      finally { closeSync(fd); }
    };
  }
  if (ferries || ferryDetails || ferryTimetables?.groups?.length) {
    const ids = new Set([...(ferries?.features ?? []), ...(ferryDetails?.features ?? [])]
      .map(feature => String(feature.properties?.routeId)).filter(id => /^\d+$/.test(id)));
    const waypoints = new Map(await Promise.all([...ids].map(async id => [id, await optional(join(raw, 'waypoints', `${id}.json`))])));
    const ferryCalendar = installFerries(data, { feed: ferries, details: ferryDetails, directory: rail, timetables: ferryTimetables, waypoints,
      mapped: ferryAlignments ?? {}, readGeometry });
    if (ferryCalendar) {
      Object.assign(calendar.days, ferryCalendar.days);
      calendar.dateRules = ferryCalendar.dateRules;
    }
  }
  return { data, calendar, readGeometry };
}

export async function loadRouter(path) {
  const [{ data, calendar, readGeometry }, gameMap] = await Promise.all([
    loadNetwork(path), readJSON(new URL('../public/game-map.json', import.meta.url))
  ]);
  const router = new Router(data, readGeometry, gameMap);
  router.calendar = calendar;
  return router;
}
