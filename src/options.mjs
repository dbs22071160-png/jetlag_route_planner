import { fareAt } from './transit-metadata.mjs';
import { districtCount, incompleteDistricts } from './districts.mjs';

export const rankings = ['time', 'fare', 'transfers', 'walk', 'districts'];
const known = (a, b) => a === b ? 0 : a == null ? 1 : b == null ? -1 : a - b;
const fareSum = (a, b) => a == null || b == null ? null : a + b;
const includeDistricts = (label, mask) => {
  label.districtMask = (label.districtMask ?? 0) | mask;
  label.districtCount = districtCount(label.districtMask);
  return label;
};

export function compareOptions(a, b, sort) {
  const availability = (a.unavailable ?? 0) - (b.unavailable ?? 0);
  if (availability) return availability;
  if (sort === 'districts') {
    const partialA = a.districtsPartial ?? Boolean(a.districtMask & incompleteDistricts);
    const partialB = b.districtsPartial ?? Boolean(b.districtMask & incompleteDistricts);
    const districts = Number(partialA) - Number(partialB) || a.districtCount - b.districtCount;
    if (districts) return districts;
  }
  if (sort === 'fare') return known(a.fare, b.fare) || a.total - b.total || a.changes - b.changes || a.walked - b.walked;
  if (sort === 'transfers') return a.changes - b.changes || a.total - b.total || a.walked - b.walked || known(a.fare, b.fare);
  if (sort === 'walk') return a.walked - b.walked || a.total - b.total || a.changes - b.changes || known(a.fare, b.fare);
  return a.total - b.total || a.changes - b.changes || a.walked - b.walked || known(a.fare, b.fare);
}

function remember(list, value, size, compare, distinguishDistricts = false) {
  if (list.length === size && compare(value, list.at(-1)) >= 0) return;
  const existing = list.findIndex(item => item.signature === value.signature && (!distinguishDistricts || item.districtMask === value.districtMask));
  if (existing !== -1) {
    if (compare(value, list[existing]) >= 0) return;
    list.splice(existing, 1);
  }
  const index = list.findIndex(item => compare(value, item) < 0);
  if (index === -1) list.push(value);
  else list.splice(index, 0, value);
  if (list.length > size) list.pop();
}

function atStop(data, id) {
  let list = data.get(id);
  if (!list) { list = []; data.set(id, list); }
  return list;
}

export function serviceIdentity(pattern, fallback) {
  const operator = String(pattern.operator ?? '').toUpperCase().split('+').map(v => ({ LWB: 'KMB', LRTFEEDER: 'MTR BUS', NWFB: 'CTB' })[v] ?? v).sort();
  const number = String(pattern.service || pattern.feed?.id || pattern.headsign || fallback).toUpperCase();
  return { mode: pattern.mode, operator, number, key: `${pattern.mode}/${operator.join('+')}/${number}` };
}

export function sameService(a, b) {
  return a && b && a.mode === b.mode && a.number === b.number && a.operator.some(owner => b.operator.includes(owner));
}

function reachableFrom(points, radius) {
  const size = Math.max(80, radius);
  const cells = new Map();
  for (const point of points) {
    const key = `${Math.floor(point[0] / size)},${Math.floor(point[1] / size)}`;
    if (!cells.has(key)) cells.set(key, []);
    cells.get(key).push(point);
  }
  return ([x, y]) => {
    const limit = (radius + 0.01) ** 2;
    for (let i = Math.floor((x - radius - 0.01) / size); i <= Math.floor((x + radius + 0.01) / size); i++) {
      for (let j = Math.floor((y - radius - 0.01) / size); j <= Math.floor((y + radius + 0.01) / size); j++) {
        if (cells.get(`${i},${j}`)?.some(([a, b]) => (a - x) ** 2 + (b - y) ** 2 <= limit)) return true;
      }
    }
    return false;
  };
}

function destinationBounds(router, last, transfers, metresPerMinute) {
  const rounds = [];
  const destination = [...last.keys()];
  let alight = new Set(destination);
  // Work backward using a straight-line lower bound on each walk. Forward search still checks mapped paths.
  for (let round = transfers.length; round >= 0; round--) {
    const patterns = new Set();
    const board = new Set();
    for (const stop of alight) for (const pattern of router.dropPatterns[stop]) patterns.add(pattern);
    for (const index of patterns) {
      const pattern = router.patterns[index];
      let reaches = false;
      for (let i = pattern.stops.length - 1; i >= 0; i--) {
        const stop = pattern.stops[i];
        if (reaches && pattern.pickup[i] && router.foot.stopSnaps[stop]) board.add(stop);
        if (pattern.dropoff[i] && alight.has(stop)) reaches = true;
      }
    }
    rounds[round] = { patterns, board, alight };
    if (round === 0) break;
    const near = reachableFrom([...board].map(id => router.foot.stopSnaps[id].xy), transfers[round - 1] * metresPerMinute);
    alight = new Set(destination);
    for (const id of router.alightable) if (near(router.foot.stopSnaps[id].xy)) alight.add(id);
  }
  return rounds;
}

export function searchOptions(router, first, last, transfers, { sort, limit, holiday, weekend = holiday, workLimitMs, began, wait, firstMasks, lastMasks }, metresPerMinute) {
  const best = [];
  const compare = (a, b) => compareOptions(a, b, sort);
  const byDistricts = Boolean(firstMasks);
  const labelLimit = byDistricts ? 12 : 5;
  let boardings = new Map();
  for (const [id, distance] of first) {
    if (!router.boardable[id].length) continue;
    const label = { total: distance / metresPerMinute, walked: distance, fare: 0, signature: '', changes: 0, unavailable: 0, distance, stop: id };
    boardings.set(id, [byDistricts ? includeDistricts(label, firstMasks.get(id)) : label]);
  }
  if (!boardings.size) return { reason: 'no-origin-stop' };
  let limited = false;
  const timeRemaining = () => performance.now() - began < workLimitMs + (best.length < 5 ? 900 : 0);

  const destination = destinationBounds(router, last, transfers, metresPerMinute);
  for (const id of boardings.keys()) if (!destination[0].board.has(id)) boardings.delete(id);
  for (let round = 0; round <= transfers.length && boardings.size; round++) {
    const final = round === transfers.length;
    const arrivals = new Map();
    const touched = new Set();
    const bound = best.length === limit ? best.at(-1) : null;
    for (const id of boardings.keys()) for (const pattern of router.boardable[id]) if (destination[round].patterns.has(pattern)) touched.add(pattern);
    for (const index of touched) {
      const pattern = router.patterns[index];
      const identity = router.identities[index];
      const onBoard = [];
      const hops = byDistricts ? router.rideDistricts(pattern) : null;
      for (let i = 0; i < pattern.stops.length; i++) {
        const stop = pattern.stops[i], rideTime = pattern.times[i];
        const hop = hops?.[i - 1];
        if (hop) {
          let changed = false;
          for (const ride of onBoard) {
            if ((ride.districtMask & hop) === hop) continue;
            includeDistricts(ride, hop);
            changed = true;
          }
          if (changed) onBoard.sort(compare);
        }
        if (i > 0 && pattern.dropoff[i] && destination[round].alight.has(stop)) {
          const lastWalk = last.get(stop);
          if (lastWalk !== undefined || !final) {
            for (const ride of onBoard) {
              const total = ride.total + rideTime;
              const fare = pattern.sectionFares ? fareSum(ride.previous.fare, fareAt(pattern, ride.from, holiday, i, weekend)) : ride.fare;
              const arrival = { ...ride, total, fare, pattern, to: i };
              if (bound && compare(arrival, bound) > 0) continue;
              if (lastWalk !== undefined) {
                const value = { ...arrival, total: total + lastWalk / metresPerMinute, walked: arrival.walked + lastWalk,
                  arrival, id: stop, distance: lastWalk };
                if (byDistricts) includeDistricts(value, lastMasks.get(stop));
                remember(best, value, limit, compare);
              }
              if (!final) remember(atStop(arrivals, stop), arrival, labelLimit, compare, byDistricts);
            }
          }
        }
        if (!pattern.pickup[i] || i + 1 === pattern.stops.length) continue;
        for (const board of boardings.get(stop) ?? []) {
          if (sameService(identity, board.previous?.identity) || `${board.signature}|`.includes(`|${identity.key}|`)) continue;
          const expectedWait = wait ? wait(pattern, i, board.total) : 0;
          const unavailable = board.unavailable + (expectedWait === null ? 1 : 0);
          const ride = { from: i, total: board.total + (expectedWait ?? 0) - rideTime, walked: board.walked, changes: round, unavailable,
            fare: fareSum(board.fare, fareAt(pattern, i, holiday, undefined, weekend)), previous: board, identity,
            signature: `${board.signature}|${identity.key}` };
          if (byDistricts) includeDistricts(ride, board.districtMask);
          remember(onBoard, ride, labelLimit, compare, byDistricts);
        }
      }
      if (!timeRemaining() && best.length) { limited = true; break; }
    }
    if (limited || final || (sort === 'transfers' && best.length >= limit && !best.at(-1).unavailable)) break;

    // Check end-reaching services first, then expand the pedestrian transfer links for later rounds.
    const max = transfers[round] * metresPerMinute;
    const candidates = [...arrivals].sort((a, b) => compare(a[1][0], b[1][0]));
    boardings = new Map();
    for (const [id, labels] of candidates) {
      const cutoff = best.length === limit ? best.at(-1) : null;
      if (cutoff && compare(labels[0], cutoff) > 0) break;
      const { result: walks, masks } = byDistricts ? router.transferWalks(id, max, true) : { result: router.transfers(id, max) };
      for (const [stop, distance] of walks) {
        if (distance > max + 1e-7 || !destination[round + 1].board.has(stop)) continue;
        for (const label of labels) {
          const total = label.total + distance / metresPerMinute;
          const value = { total, walked: label.walked + distance, fare: label.fare,
            changes: round + 1, unavailable: label.unavailable, distance, stop, previous: label, from: id, signature: label.signature };
          if (byDistricts) includeDistricts(value, label.districtMask | masks.get(stop));
          if (!cutoff || compare(value, cutoff) <= 0) remember(atStop(boardings, stop), value, labelLimit, compare, byDistricts);
        }
      }
      if (!timeRemaining() && best.length) { limited = true; break; }
    }
    if (limited) break;
  }
  return best.length ? { candidates: best, limited } : { reason: 'no-route', limited };
}
