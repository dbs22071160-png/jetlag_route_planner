import { insideHK } from './geo.mjs';
import { hkGrid } from './hk-grid.mjs';
import { rankings } from './options.mjs';
import { MAX_TRANSFERS, MAX_WALK } from './router.mjs';
import { hongKong, isHoliday, routingWait, timetable } from './timetable.mjs';

export class RequestError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

const normal = text => text.normalize('NFKC').toLocaleLowerCase().trim().replace(/\s+/g, ' ');

function validPoint(value) {
  return value && Array.isArray(value.point) && value.point.length === 2 && value.point.every(Number.isFinite) && insideHK(value.point)
    && typeof value.name === 'string' && value.name.length <= 200;
}

function validPlan({ start, end, access, egress, transfers }) {
  const limit = value => Number.isInteger(value) && value >= 0 && value <= MAX_WALK;
  return validPoint(start) && validPoint(end) && limit(access) && limit(egress) && Array.isArray(transfers)
    && transfers.length <= MAX_TRANSFERS && transfers.every(limit);
}

function parseDeparture(value) {
  if (typeof value === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(value)) {
    const time = Date.parse(`${value}:00+08:00`);
    if (Number.isFinite(time) && new Date(time + hongKong).toISOString().slice(0, 16) === value) return time;
  }
  throw new RequestError(400, 'Choose a valid departure date and time in Hong Kong.');
}

export function routingStatus(router) {
  if (!router) return { ready: false };
  const { prepared, stats, sources } = router.data;
  return { ready: true, prepared, stats, sources, stops: router.stops.length };
}

export async function planJourney(router, plan, arrivals, { deferGeometry = false } = {}) {
  if (!validPlan(plan)) throw new RequestError(400, 'Check the Hong Kong coordinates and walking limits.');
  const sort = plan.sort ?? 'time';
  if (!rankings.includes(sort)) throw new RequestError(400, 'Unknown route ranking.');
  if (sort === 'districts' && !router.districts) throw new RequestError(503, 'Game district data is unavailable.');
  const now = Date.now();
  const scheduledOnly = plan.departure !== undefined;
  const departureAt = scheduledOnly ? parseDeparture(plan.departure) : now;
  const calendar = router.calendar ?? { days: {}, holidays: new Set() };
  const departures = timetable(calendar);
  const wait = routingWait(departures, departureAt);
  const holiday = isHoliday(calendar, departureAt);
  const weekend = holiday || new Date(departureAt + hongKong).getUTCDay() === 6;
  const found = router.planOptions(plan, { sort, wait, deferGeometry, holiday, weekend, limit: sort === 'time' ? 10 : 5 });
  if (found.reason) return found.limited ? { ...found, reason: 'search-limited' } : found;
  const options = await arrivals.estimate(found.options, { now, departureAt, scheduledOnly, sort, calendar, departures });
  return { options, sort, departureAt, scheduledOnly, computedAt: now, computationMs: found.computationMs, limited: found.limited };
}

export function placeSearch(stops) {
  const entries = stops.map(place => ({ place,
    names: [place.name, place.zh, place.simplified, ...(place.aliases ?? [])].filter(name => typeof name === 'string' && name).map(normal) }));
  const cache = new Map();
  let lastGeocode = 0;
  return async params => {
    const q = (params.get('q') ?? '').trim().slice(0, 100);
    const needle = normal(q);
    if (!needle) return [];
    const exact = [], starts = [], partial = [];
    const seen = new Set();
    for (const { place, names } of entries) {
      const priority = names.includes(needle) ? exact : names.some(name => name.startsWith(needle)) ? starts
        : names.some(name => name.includes(needle)) ? partial : null;
      if (!priority || priority.length >= 8) continue;
      const key = `${place.name}/${place.point.map(p => p.toFixed(4)).join(',')}`;
      if (!seen.has(key)) { priority.push(place); seen.add(key); }
    }
    const local = [...exact, ...starts, ...partial].slice(0, 8);
    if (params.get('places') !== '1') return local;
    if (cache.has(needle)) return [...cache.get(needle), ...local].slice(0, 10);
    if (Date.now() - lastGeocode < 550) throw new RequestError(429, 'Try the address search again in a moment.');
    lastGeocode = Date.now();
    try {
      const lookup = new URL('https://www.map.gov.hk/gs/api/v1.0.0/locationSearch');
      lookup.searchParams.set('q', q);
      const remote = await fetch(lookup, { signal: AbortSignal.timeout(4500) });
      if (!remote.ok) throw new Error(`Location search returned ${remote.status}`);
      const response = await remote.json();
      const places = response.filter(item => Number.isFinite(item.x) && Number.isFinite(item.y)).slice(0, 8).map(item => ({
        name: (/[\u3400-\u9fff]/.test(q) ? item.nameZH || item.nameEN : item.nameEN || item.nameZH)?.trim(),
        zh: item.nameZH, point: hkGrid([item.x, item.y]), detail: item.addressEN?.trim() || item.districtEN
      })).filter(validPoint);
      cache.set(needle, places);
      if (cache.size > 300) cache.delete(cache.keys().next().value);
      return [...places, ...local].slice(0, 10);
    } catch {
      if (local.length) return local;
      throw new RequestError(502, 'Address search is unavailable. Use coordinates or a map pin.');
    }
  };
}
