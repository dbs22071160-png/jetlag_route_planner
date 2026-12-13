import { alignStops, clip, geometryLines, measure, roadFilter } from './geo.mjs';
import { wgs } from './hk-grid.mjs';

export const version = 1;
export const lineFeatures = features => features.flatMap(feature =>
  geometryLines(feature.geometry).flatMap(points => {
    const line = points.map(wgs);
    return line.length > 1 && line.every(Boolean) ? [{ line, properties: feature.properties ?? {} }] : [];
  }));

export function groupStops(features, mode) {
  const groups = new Map();
  for (const feature of features) {
    if (feature.geometry?.type !== 'Point') continue;
    const p = feature.properties;
    const point = wgs(feature.geometry.coordinates)?.slice(0, 2);
    if (!p?.routeId || !p.routeSeq || !Number.isFinite(+p.stopSeq)) continue;
    const key = `${p.routeId}/${p.routeSeq}`;
    if (!groups.has(key)) groups.set(key, { mode, id: String(p.routeId), seq: String(p.routeSeq), operator: p.companyCode,
      service: mode === 'bus' || mode === 'minibus' ? p.routeNameE || p.routeNameC : '',
      ...(mode === 'ferry' && { name: p.routeNameE || p.routeNameC, district: p.district }),
      fullFare: p.fullFare == null || p.fullFare === '' || !Number.isFinite(+p.fullFare) || +p.fullFare < 0 ? null : +p.fullFare,
      minutes: Number(p.journeyTime), note: ['N', 'NT'].includes(p.serviceMode) ? 'Night service' :
        Number(p.specialType) % 2 === 1 || p.serviceMode === 'T' ? 'Runs at selected times' : '', stops: [] });
    groups.get(key).stops.push({ id: p.stopId, order: Number(p.stopSeq), point,
      name: p.stopNameE || p.stopNameC || `Stop ${p.stopId}`, zh: p.stopNameC, simplified: p.stopNameS,
      pickup: Number(p.stopPickDrop) !== 1, dropoff: Number(p.stopPickDrop) !== 2 });
  }
  return [...groups.values()].filter(group => {
    group.stops.sort((a, b) => a.order - b.order);
    const unique = new Map(group.stops.map(stop => [stop.order, stop]));
    group.stops = [...unique.values()];
    group.headsign = group.stops.at(-1)?.name;
    return group.stops.length > 1 && group.stops.every((stop, i) => stop.point && (!i || stop.order === group.stops[i - 1].order + 1));
  });
}

const speed = { bus: 260, mtrBus: 260, minibus: 300, tram: 165, peak: 220, ferry: 410, mtr: 650, lightRail: 360 };
const tolerance = { bus: 90, mtrBus: 90, minibus: 120, tram: 65, peak: 150, ferry: 260, mtr: 325, lightRail: 120 };
const roadModes = new Set(['bus', 'mtrBus', 'minibus', 'tram', 'lightRail']);

export function compile({ roads, walking, services }, storeGeometry) {
  const filter = roadFilter(roads);
  const stops = [];
  const patterns = [];
  const stats = {};
  const lookup = new Map();
  const stopId = (mode, stop) => {
    const key = `${mode}:${stop.id ?? stop.name}:${stop.point.map(n => n.toFixed(6)).join(',')}`;
    if (!lookup.has(key)) {
      lookup.set(key, stops.length);
      stops.push({ name: stop.name, zh: stop.zh, simplified: stop.simplified, mode, point: stop.point,
        ...(stop.aliases && { aliases: stop.aliases }) });
    }
    return lookup.get(key);
  };
  for (const { shapes, reverse = false, ...service } of services) {
    const { mode, stops: ordered } = service;
    const stat = stats[mode] ??= { imported: 0, unmatched: 0, blockedLegs: 0, usable: 0 };
    let best = null;
    for (const line of shapes) {
      for (const points of reverse ? [line, line.toReversed()] : [line]) {
        const shape = measure(points);
        if (shape.length <= 1) continue;
        const matched = alignStops(shape, ordered.map(stop => stop.point), tolerance[mode]);
        if (matched && (!best || matched.score < best.score)) best = { ...matched, shape };
      }
    }
    // An official ferry stop sequence is routable even where no sailing alignment is published.
    // The stop distances estimate timing only. Keep the map geometry empty for those legs.
    if (!best && !(mode === 'ferry' && service.stopOnly)) { stat.unmatched++; continue; }
    const offsets = best?.offsets ?? measure(ordered.map(stop => stop.point)).offsets;
    const travelled = offsets.at(-1) - offsets[0];
    if (!(travelled > 0)) { stat.unmatched++; continue; }
    stat.imported++;
    if (!best) stat.withoutAlignment = (stat.withoutAlignment ?? 0) + 1;
    const legs = [];
    const times = [0];
    const minutes = service.minutes > 0 ? service.minutes : travelled / speed[mode] + 0.2 * (ordered.length - 1);
    for (let i = 1; i < ordered.length; i++) {
      legs.push(best ? clip(best.shape, offsets[i - 1], offsets[i]) : []);
      times.push(service.times?.[i] ?? ((offsets[i] - offsets[0]) / travelled * minutes));
    }
    const blocked = legs.map(() => false);
    if (roadModes.has(mode)) {
      // Check the full alignment once, including runs that straddle a stop.
      const matched = filter.overlaps(best.shape.points);
      let interval = 0;
      for (let i = 0; i < legs.length; i++) {
        while (matched[interval]?.[1] <= best.offsets[i] + 0.01) interval++;
        blocked[i] = Boolean(matched[interval] && matched[interval][0] < best.offsets[i + 1] - 0.01);
        if (blocked[i]) stat.blockedLegs++;
      }
    }
    let start = 0;
    for (let end = 0; end <= legs.length; end++) {
      if (end < legs.length && !blocked[end]) continue;
      const section = ordered.slice(start, end + 1);
      const firstPickup = section.findIndex(stop => stop.pickup);
      if (end > start && firstPickup !== -1 && section.slice(firstPickup + 1).some(stop => stop.dropoff)) {
        stat.usable++;
        const safeLegs = legs.slice(start, end);
        const feed = service.id ? { id: service.id, seq: service.seq, first: section[0].order, fullFare: service.fullFare ?? null } : undefined;
        const arrivalRefs = service.mode === 'mtrBus' ? section.map(stop => stop.etaId ? [{ co: 'lrtfeeder', route: service.service, stop: stop.etaId }] : [])
          : service.arrivalRefs?.slice(start, end + 1);
        const offsets = times.slice(start, end + 1);
        patterns.push({ mode, feed, arrivalRefs, service: service.service, operator: service.operator, headsign: service.headsign, note: service.note,
          stops: section.map(stop => stopId(mode, stop)), pickup: section.map(stop => stop.pickup),
          dropoff: section.map(stop => stop.dropoff), times: offsets,
          ...(service.schedule && { schedule: { bands: service.schedule, offsets } }),
          ...(service.sectionFares && { sectionFares: service.sectionFares }),
          ...(service.weekdayFare != null && { weekdayFare: service.weekdayFare, weekendFare: service.weekendFare }),
          ...(best && storeGeometry ? { geometry: storeGeometry(safeLegs) } : { legs: safeLegs }) });
      }
      start = end + 1;
    }
  }
  return { version, prepared: new Date().toISOString(), stats, roads, walking, stops, patterns };
}
