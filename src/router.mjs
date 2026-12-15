import { roadFilter } from './geo.mjs';
import { WalkingNetwork } from './walking.mjs';
import { searchOptions, serviceIdentity, sameService } from './options.mjs';
import { fareAt } from './transit-metadata.mjs';
import { DistrictIndex, incompleteDistricts } from './districts.mjs';

export const METRES_PER_MINUTE = 80;
export const MAX_TRANSFERS = 6;
export const MAX_WALK = 30;

function rememberStops(boardings, id, instruction) {
  if (instruction.total < (boardings.get(id)?.total ?? Infinity)) boardings.set(id, instruction);
}

export function rideLine(shape, from, to) {
  return shape.slice(from, to).flatMap((points, i) => i ? points.slice(1) : points);
}

export class Router {
  constructor(data, readGeometry, gameMap) {
    this.readGeometry = readGeometry;
    this.data = data;
    this.stops = data.stops;
    this.patterns = data.patterns;
    this.foot = new WalkingNetwork(data.walking, this.stops, roadFilter(data.roads));
    this.boardable = this.stops.map(() => []);
    this.dropPatterns = this.stops.map(() => []);
    this.identities = this.patterns.map((pattern, i) => serviceIdentity(pattern, i));
    this.alightable = new Set();
    this.patterns.forEach(({ stops, pickup, dropoff }, index) => {
      for (let i = 0; i < stops.length; i++) {
        if (!this.foot.stopSnaps[stops[i]]) continue;
        if (i + 1 < stops.length && pickup[i]) this.boardable[stops[i]].push(index);
        if (i > 0 && dropoff[i]) { this.alightable.add(stops[i]); this.dropPatterns[stops[i]].push(index); }
      }
    });
    this.transferCache = new Map();
    this.districts = gameMap ? new DistrictIndex(gameMap) : null;
    this.districtTransferCache = new Map();
    this.districtHopCache = new WeakMap();
  }

  transferWalks(id, max, countDistricts) {
    const cache = countDistricts ? this.districtTransferCache : this.transferCache;
    const cached = cache.get(id);
    if (cached && cached.max >= max) return cached;
    const masks = countDistricts ? new Map() : null;
    const result = this.foot.reachable(this.foot.stopSnaps[id], max, countDistricts ? this.districts : null, masks);
    const walks = { max, result, masks };
    cache.delete(id);
    cache.set(id, walks);
    if (cache.size > 1200) cache.delete(cache.keys().next().value);
    return walks;
  }

  transfers(id, max) {
    return this.transferWalks(id, max, false).result;
  }

  rideDistricts(pattern) {
    if (pattern.districtHops) return pattern.districtHops;
    if (!this.districtHopCache.has(pattern)) {
      const shape = pattern.legs ?? this.readGeometry(pattern.geometry);
      this.districtHopCache.set(pattern, this.districts.rideHops(pattern, shape, this.stops));
    }
    return this.districtHopCache.get(pattern);
  }

  scan(boardings, limit) {
    const touched = new Set();
    for (const stop of boardings.keys()) for (const pattern of this.boardable[stop]) touched.add(pattern);
    const arrivals = new Map();
    for (const index of touched) {
      const pattern = this.patterns[index];
      let onBoard = null;
      for (let i = 0; i < pattern.stops.length; i++) {
        const stop = pattern.stops[i];
        const arrival = onBoard && onBoard.base + pattern.times[i];
        if (onBoard && arrival < limit && pattern.dropoff[i] && this.foot.stopSnaps[stop]) {
          rememberStops(arrivals, stop, { total: arrival, pattern, identity: this.identities[index], from: onBoard.index, to: i, previous: onBoard.previous });
        }
        const option = pattern.pickup[i] && boardings.get(stop);
        if (option && !sameService(this.identities[index], option.previous?.identity) && option.total < limit && (!onBoard || option.total < arrival)) {
          onBoard = { base: option.total - pattern.times[i], index: i, previous: option };
        }
      }
    }
    return arrivals;
  }

  plan({ start, end, access, egress, transfers }) {
    const began = performance.now();
    const finish = result => ({ ...result, computationMs: Math.round((performance.now() - began) * 10) / 10 });
    const startSnap = this.foot.endpoint(start.point);
    const endSnap = this.foot.endpoint(end.point);
    if (!startSnap || !endSnap) return finish({ reason: 'outside-walking-network' });
    const first = this.foot.reachable(startSnap, access * METRES_PER_MINUTE);
    const last = this.foot.reachable(endSnap, egress * METRES_PER_MINUTE);
    for (const id of last.keys()) if (!this.alightable.has(id)) last.delete(id);
    if (!last.size) return finish({ reason: 'no-destination-stop' });
    let boardings = new Map();
    for (const [id, distance] of first) {
      if (this.boardable[id].length) boardings.set(id, { total: distance / METRES_PER_MINUTE, distance, stop: id });
    }
    if (!boardings.size) return finish({ reason: 'no-origin-stop' });
    let best = null;
    // Every round adds exactly one ride. Keep separate labels because later walks can have different allowances.
    for (let round = 0; round <= transfers.length && boardings.size; round++) {
      const arrivals = this.scan(boardings, best?.total ?? Infinity);
      for (const [id, arrival] of arrivals) {
        const distance = last.get(id);
        if (distance === undefined) continue;
        const total = arrival.total + distance / METRES_PER_MINUTE;
        if (!best || total < best.total) best = { total, arrival, id, distance, changes: round };
      }
      if (round === transfers.length) break;
      const max = transfers[round] * METRES_PER_MINUTE;
      boardings = new Map();
      for (const [id, arrival] of arrivals) {
        if (arrival.total >= (best?.total ?? Infinity)) continue;
        for (const [stop, distance] of this.transfers(id, max)) {
          if (distance > max + 1e-7 || !this.boardable[stop].length) continue;
          const total = arrival.total + distance / METRES_PER_MINUTE;
          if (total < (best?.total ?? Infinity)) rememberStops(boardings, stop, { total, distance, stop, previous: arrival, from: id });
        }
      }
    }
    if (!best) return finish({ reason: 'no-route' });
    return finish(this.reconstruct(best, start, end, startSnap, endSnap));
  }

  planOptions({ start, end, access, egress, transfers }, settings = {}) {
    const began = performance.now();
    const finish = result => ({ ...result, computationMs: Math.round((performance.now() - began) * 10) / 10 });
    const startSnap = this.foot.endpoint(start.point), endSnap = this.foot.endpoint(end.point);
    if (!startSnap || !endSnap) return finish({ reason: 'outside-walking-network' });
    const districts = settings.sort === 'districts' ? this.districts : null;
    const firstMasks = districts ? new Map() : null;
    const lastMasks = districts ? new Map() : null;
    const first = this.foot.reachable(startSnap, access * METRES_PER_MINUTE, districts, firstMasks);
    const last = this.foot.reachable(endSnap, egress * METRES_PER_MINUTE, districts, lastMasks);
    for (const id of last.keys()) if (!this.alightable.has(id)) last.delete(id);
    if (!last.size) return finish({ reason: 'no-destination-stop' });
    const result = searchOptions(this, first, last, transfers,
      { sort: 'time', limit: 10, holiday: false, workLimitMs: 3000, ...settings, began, firstMasks, lastMasks }, METRES_PER_MINUTE);
    if (result.reason) return finish(result);
    return finish({ limited: result.limited, options: result.candidates.map(candidate =>
      this.reconstruct(candidate, start, end, startSnap, endSnap, settings.holiday, true, settings.deferGeometry, settings.weekend)) });
  }

  reconstruct(best, start, end, startSnap, endSnap, holiday = false, details = false, deferGeometry = false, weekend = holiday) {
    const stop = id => this.stops[id];
    const walk = (from, to, a, b, metres, kind) => {
      // District-ranked searches measure the destination walk from the destination out to the stop.
      const reverse = kind === 'egress' && best.districtMask !== undefined;
      const route = this.foot.walk(reverse ? b : a, metres + 0.001, null, reverse ? a : b);
      if (!route) throw new Error('A selected walking leg could not be reconstructed.');
      if (reverse) route.line.reverse();
      return { mode: 'walk', kind, from, to, ...route, minutes: route.metres / METRES_PER_MINUTE };
    };
    const legs = [walk(stop(best.id), end, this.foot.stopSnaps[best.id], endSnap, best.distance, 'egress')];
    for (let riding = best.arrival; riding; riding = riding.previous.previous) {
      const { pattern, from, to, previous } = riding;
      const firstStop = pattern.stops[from];
      const via = pattern.stops.slice(from, to + 1).map(stop);
      const geometry = deferGeometry && !pattern.legs
        ? { shapeRef: { key: pattern.geometry, from, to } }
        : { line: rideLine(pattern.legs ?? this.readGeometry(pattern.geometry), from, to) };
      legs.push({ mode: pattern.mode, service: pattern.service, operator: pattern.operator, headsign: pattern.headsign,
        from: via[0], to: via.at(-1), via, ...geometry, minutes: pattern.times[to] - pattern.times[from], note: pattern.note,
        ...(details && { arrivalRefs: pattern.arrivalRefs?.[from], fare: fareAt(pattern, from, holiday, to, weekend),
          schedule: pattern.schedule ? { bands: pattern.schedule.bands, offset: pattern.schedule.offsets[from] } : undefined }) });
      const transfer = previous.previous;
      legs.push(walk(transfer ? stop(previous.from) : start, stop(firstStop),
        transfer ? this.foot.stopSnaps[previous.from] : startSnap, this.foot.stopSnaps[firstStop],
        previous.distance, transfer ? 'transfer' : 'access'));
    }
    return { minutes: details ? legs.reduce((total, leg) => total + leg.minutes, 0) : best.total, changes: best.changes, legs: legs.reverse(),
      ...(details && { fare: best.fare, walked: best.walked, signature: best.signature }),
      ...(best.districtMask !== undefined && { districts: this.districts.names(best.districtMask), districtCount: best.districtCount,
        districtsPartial: Boolean(best.districtMask & incompleteDistricts) }) };
  }
}
