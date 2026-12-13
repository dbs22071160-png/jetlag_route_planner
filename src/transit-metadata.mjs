import { distance, project } from './geo.mjs';
import { groupStops } from './build-data.mjs';

const operators = { KMB: 'kmb', LWB: 'kmb', CTB: 'ctb', NWFB: 'ctb', NLB: 'nlb', GMB: 'gmb', LRTFEEDER: 'lrtfeeder', 'MTR BUS': 'lrtfeeder' };
export const fareNumber = value => value != null && String(value).trim() && Number.isFinite(+value) && +value >= 0 ? +value : null;
const pointKey = ([x, y]) => `${x.toFixed(6)},${y.toFixed(6)}`;
const keys = (operator, route) => [...new Set(String(operator ?? '').toUpperCase().split('+').map(name => operators[name] ?? name))].map(co => `${co}/${String(route ?? '').toUpperCase()}`);

export function matchStops(stops, reference, tolerance = 75) {
  const targets = stops.map(stop => project(stop.point));
  const points = reference.map(stop => stop.point && project(stop.point));
  let best;
  for (let start = 0; start < points.length; start++) {
    if (!points[start] || distance(targets[0], points[start]) > tolerance) continue;
    let score = distance(targets[0], points[start]);
    const indices = [start];
    for (let i = 1; i < targets.length; i++) {
      const previous = indices[i - 1];
      let next = -1, cost = Infinity;
      for (let j = previous + 1; j < Math.min(previous + 5, points.length); j++) {
        if (!points[j]) continue;
        const gap = distance(targets[i], points[j]);
        if (gap <= tolerance && gap + (j - previous - 1) * 30 < cost) {
          cost = gap + (j - previous - 1) * 30; next = j;
        }
      }
      if (next === -1) break;
      indices.push(next); score += cost;
    }
    if (indices.length === stops.length && (!best || score < best.score)) best = { indices, score };
  }
  return best;
}

function publicPatterns(feeds) {
  const index = new Map();
  for (const [mode, feed] of feeds) {
    if (!feed) continue;
    for (const route of groupStops(feed.features, mode)) {
      const points = route.stops.map(stop => pointKey(stop.point));
      const base = `${mode}/${route.operator}/${route.service ?? ''}/${route.headsign}`;
      points.forEach((point, i) => {
        if (i === points.length - 1) return;
        const key = `${base}/${point}/${points[i + 1]}`;
        if (!index.has(key)) index.set(key, []);
        index.get(key).push({ route, points, i });
      });
    }
  }
  return index;
}

export function attachTransitMetadata(network, feeds, directory) {
  const published = publicPatterns(feeds);
  const variants = new Map();
  for (const row of Object.values(directory?.routeList ?? {})) {
    for (const co of row.co ?? []) {
      const ids = row.stops?.[co];
      if (!ids) continue;
      const key = `${co}/${String(row.route).toUpperCase()}`;
      if (!variants.has(key)) variants.set(key, []);
      const stops = ids.map(id => {
        const loc = directory.stopList[id]?.location;
        return { id, point: loc ? [+loc.lng, +loc.lat] : undefined };
      });
      variants.get(key).push({ row, co, stops });
    }
  }
  for (const pattern of network.patterns) {
    const stops = pattern.stops.map(id => network.stops[id]);
    const position = stops.slice(0, 2).map(stop => pointKey(stop.point)).join('/');
    const key = `${pattern.mode}/${pattern.operator}/${pattern.service ?? ''}/${pattern.headsign}/${position}`;
    const found = !pattern.feed && published.get(key)?.find(({ points, i }) => stops.every((stop, j) => points[i + j] === pointKey(stop.point)));
    if (found) pattern.feed = { id: found.route.id, seq: found.route.seq, first: found.route.stops[found.i].order, fullFare: found.route.fullFare };
    const entries = keys(pattern.operator, pattern.service).flatMap(k => {
      const rows = variants.get(k) ?? [];
      const identified = rows.filter(({ row }) => row.gtfsId != null && String(row.gtfsId) === String(pattern.feed?.id));
      return identified.length ? identified : rows.filter(({ row }) => row.gtfsId == null || !pattern.feed?.id);
    });
    const matches = [];
    for (const co of new Set(entries.map(entry => entry.co))) {
      const options = entries.filter(entry => entry.co === co).flatMap(entry => {
        const result = matchStops(stops, entry.stops);
        return result ? [{ ...entry, ...result }] : [];
      }).sort((a, b) => a.score - b.score);
      if (options.length) matches.push(options[0]);
    }
    const best = matches.sort((a, b) => a.score - b.score)[0];
    if (best) {
      const { row, indices } = best;
      pattern.boardFares ??= indices.map(i => fareNumber(row.fares?.[i]));
      if (row.faresHoliday) pattern.holidayFares = indices.map(i => fareNumber(row.faresHoliday[i]));
      if (row.freq && !pattern.schedule) {
        pattern.schedule = { bands: row.freq, offsets: pattern.times };
      }
    }
    if (!pattern.arrivalRefs) pattern.arrivalRefs = stops.map((_, i) => {
      if (pattern.mode === 'minibus' && pattern.feed) {
        return [{ co: 'gmb', routeId: pattern.feed.id, bound: pattern.feed.seq, seq: pattern.feed.first + i }];
      }
      return matches.flatMap(({ co, row, stops: platform, indices }) => {
        if (!['kmb', 'ctb', 'nlb', 'lrtfeeder'].includes(co) || (co === 'nlb' && !row.nlbId)) return [];
        const index = indices[i];
        return [{ co, route: row.route, stop: platform[index].id, bound: row.bound[co], seq: index + 1,
          serviceType: row.serviceType, routeId: row.nlbId }];
      });
    });
  }
  return { days: directory?.serviceDayMap ?? {}, holidays: new Set(directory?.holidays ?? []) };
}

export function fareAt(pattern, index, holiday, to, weekend = holiday) {
  if (pattern.sectionFares) {
    const fares = pattern.sectionFares[index];
    if (to !== undefined) return fares?.[to] ?? null;
    const amounts = fares?.filter(Number.isFinite);
    return amounts?.length ? Math.min(...amounts) : null;
  }
  if (pattern.weekdayFare != null) return weekend ? pattern.weekendFare : pattern.weekdayFare;
  return (holiday ? pattern.holidayFares?.[index] : null) ?? pattern.boardFares?.[index] ?? pattern.feed?.fullFare ?? null;
}
