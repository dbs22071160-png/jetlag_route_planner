import { compareOptions } from './options.mjs';
import { departureWindow, hongKong, minute, timetable } from './timetable.mjs';

const scheduledMark = /schedul|time.?table|預定|預計班次/i;

function query(ref) {
  const route = encodeURIComponent(ref.route ?? '');
  const stop = encodeURIComponent(ref.stop ?? '');
  if (ref.co === 'kmb') return { url: `https://data.etabus.gov.hk/v1/transport/kmb/stop-eta/${stop}` };
  if (ref.co === 'ctb') return { url: `https://rt.data.gov.hk/v2/transport/citybus/eta/CTB/${stop}/${route}` };
  if (ref.co === 'nlb') return { url: `https://rt.data.gov.hk/v2/transport/nlb/stop.php?${new URLSearchParams({ action: 'estimatedArrivals', routeId: ref.routeId, stopId: ref.stop, language: 'en' })}` };
  if (ref.co === 'gmb') return { url: `https://data.etagmb.gov.hk/eta/route-stop/${[ref.routeId, ref.bound, ref.seq].map(encodeURIComponent).join('/')}` };
  if (ref.co === 'lrtfeeder') return { url: 'https://rt.data.gov.hk/v1/transport/mtr/bus/getSchedule',
    body: JSON.stringify({ language: 'en', routeName: ref.route }) };
  if (ref.co === 'hkkf') return { url: `https://www.hkkfeta.com/opendata/eta/${encodeURIComponent(ref.routeId)}/${encodeURIComponent(ref.bound)}/` };
  if (ref.co === 'sunferry') return { url: `https://www.sunferry.com.hk/eta/?route=${route}` };
  if (ref.co === 'fortuneferry') return { url: `https://www.hongkongwatertaxi.com.hk/eta/?route=${route}` };
  return null;
}

const dateTime = input => typeof input === 'string' && input ? Date.parse(input) : NaN;
const flag = value => String(value) === '1';
const fromRow = (time, scheduled) => ({ time, kind: scheduled ? 'scheduled' : 'live' });

function ferryDeparture(clock, stamp) {
  if (typeof clock !== 'string' || !/^\d{2}:\d{2}(:\d{2})?$/.test(clock) || !Number.isFinite(stamp)) return NaN;
  const day = new Date(stamp + hongKong).toISOString().slice(0, 10);
  return Date.parse(`${day}T${clock}+08:00`);
}

export function providerArrivals(ref, payload, fetchedAt) {
  if (!payload) return [];
  if (ref.co === 'hkkf') {
    // The live ETA describes arrival at the destination. The sailing's session is its scheduled departure.
    return (Array.isArray(payload.data) ? payload.data : []).filter(row => +row.route_id === +ref.routeId && row.direction === ref.bound)
      .map(row => fromRow(ferryDeparture(row.session_time, dateTime(`${row.date}T00:00:00+08:00`)), true))
      .filter(row => Number.isFinite(row.time));
  }
  if (ref.co === 'sunferry' || ref.co === 'fortuneferry') {
    return (Array.isArray(payload.data) ? payload.data : []).flatMap(row => {
      const generated = dateTime(payload.generated_timestamp);
      const parsed = dateTime(row.eta);
      let eta = Number.isFinite(parsed) ? parsed : ferryDeparture(row.eta, generated);
      if (Number.isFinite(generated) && eta < generated - 12 * 60 * minute) eta += 24 * 60 * minute;
      const reference = Number.isFinite(eta) ? eta : generated;
      if (!Number.isFinite(reference) || Math.abs(reference - fetchedAt) > 24 * 60 * minute) return [];
      let time = ferryDeparture(row.depart_time, reference);
      if (Number.isFinite(eta) && time > eta) time -= 24 * 60 * minute;
      return Number.isFinite(time) ? [fromRow(time, true)] : [];
    });
  }
  if (ref.co === 'kmb' || ref.co === 'ctb') {
    return (payload.data ?? []).filter(r => String(r.route).toUpperCase() === String(ref.route).toUpperCase() &&
      (ref.bound === 'O' || ref.bound === 'I' ? r.dir === ref.bound : true) && +r.seq === +ref.seq &&
      (ref.co !== 'kmb' || r.service_type == null || +r.service_type === +ref.serviceType))
      .map(r => fromRow(dateTime(r.eta), scheduledMark.test(r.rmk_en ?? '')));
  }
  if (ref.co === 'gmb') {
    const rows = Array.isArray(payload.data) ? payload.data : [payload.data];
    return rows.filter(row => row && row.enabled !== false).flatMap(row => (row.eta ?? []).map(r =>
      fromRow(dateTime(r.timestamp), scheduledMark.test(r.remarks_en ?? ''))));
  }
  if (ref.co === 'nlb') {
    return (payload.estimatedArrivals ?? []).map(r => {
      const value = r.estimatedArrivalTime?.replace(' ', 'T');
      return fromRow(dateTime(value && (/([+-]\d\d:\d\d|Z)$/.test(value) ? value : `${value}+08:00`)),
        !flag(r.departed) || flag(r.noGPS));
    });
  }
  if (ref.co === 'lrtfeeder') {
    const buses = (payload.busStop ?? []).filter(stop => stop.busStopId === ref.stop && !flag(stop.isSuspended)).flatMap(stop => stop.bus ?? []);
    if (new Set(buses.map(bus => bus.lineRef).filter(Boolean)).size > 1) return [];
    return buses.flatMap(bus => {
      const seconds = Number(bus.arrivalTimeInSecond) === 108000 ? bus.departureTimeInSecond : bus.arrivalTimeInSecond;
      return seconds != null && seconds !== '' && +seconds >= 0 && +seconds < 108000
        ? [fromRow(fetchedAt + +seconds * 1000, flag(bus.isScheduled))] : [];
    });
  }
  return [];
}

export function addTiming(journey, departureAt, calendar, lookup, departures = timetable(calendar)) {
  let clock = departureAt, waiting = 0, riding = 0, walking = 0, unknownWaits = 0, unavailable = 0;
  const legs = journey.legs.map(leg => {
    if (leg.mode === 'walk') { clock += leg.minutes * minute; walking += leg.minutes; return leg; }
    const { arrivalRefs, schedule, ...ride } = leg;
    const predictions = (arrivalRefs ?? []).flatMap(ref => lookup(ref)).filter(item => Number.isFinite(item.time) && item.time >= departureAt)
      .sort((a, b) => a.time - b.time || Number(b.kind === 'live') - Number(a.kind === 'live'));
    const readyAt = clock;
    const nextArrival = predictions[0];
    const arrivals = predictions.filter(({ time }, i) => time >= readyAt && time !== predictions[i - 1]?.time).slice(0, 3);
    const scheduleReady = arrivals.length ? arrivals.at(-1).time + 1 : readyAt;
    const fromSchedule = arrivals.length < 3 ? departures(schedule?.bands, schedule?.offset, scheduleReady) : undefined;
    const mayNotRun = !arrivals.length && fromSchedule === null;
    if (mayNotRun) unavailable++;
    for (let time = fromSchedule; time != null && time <= readyAt + departureWindow;) {
      arrivals.push({ time, kind: 'scheduled' });
      if (arrivals.length === 3) break;
      time = departures(schedule?.bands, schedule?.offset, time + 1);
    }
    const boarding = arrivals[0];
    const waitMinutes = boarding ? (boarding.time - clock) / minute : null;
    if (waitMinutes === null) unknownWaits++;
    else { waiting += waitMinutes; clock = boarding.time; }
    riding += ride.minutes;
    clock += ride.minutes * minute;
    return { ...ride, readyAt, arrivals, mayNotRun, nextArrivalAt: nextArrival?.time, nextArrivalKind: nextArrival?.kind,
      boardAt: boarding?.time, arrivalKind: boarding?.kind, waitMinutes };
  });
  return { ...journey, legs, minutes: walking + waiting + riding, waiting, riding, walking, unknownWaits, unavailable, arrivalAt: clock };
}

export class ArrivalService {
  cache = new Map();

  async lookup(options, signal, fetcher = fetch) {
    const key = `${options.url}|${options.body ?? ''}`;
    const existing = this.cache.get(key);
    if (existing && Date.now() - existing.started < 20000) return existing.promise;
    if (signal.aborted) return null;
    const promise = (async () => {
      try {
        const response = await fetcher(options.url, { signal, ...(options.body && { method: 'POST', body: options.body,
          headers: { 'Content-Type': 'application/json' } }) });
        if (!response.ok) return null;
        return { payload: await response.json(), fetchedAt: Date.now() };
      } catch { return null; }
    })();
    this.cache.delete(key);
    this.cache.set(key, { promise, started: Date.now() });
    if (this.cache.size > 450) this.cache.delete(this.cache.keys().next().value);
    const response = await promise;
    if (!response && this.cache.get(key)?.promise === promise) this.cache.delete(key);
    return response;
  }

  async estimate(journeys, { now, departureAt = now, scheduledOnly = false, sort, calendar,
    departures = timetable(calendar), deadline = 1300, fetcher } = {}) {
    const refs = new Map();
    if (!scheduledOnly) {
      for (const journey of journeys) for (const leg of journey.legs) for (const ref of leg.arrivalRefs ?? []) {
        refs.set(JSON.stringify(ref), ref);
      }
    }
    const results = new Map();
    if (refs.size) {
      const signal = AbortSignal.timeout(deadline);
      const queue = [...refs].slice(0, 32);
      let next = 0;
      await Promise.all(Array.from({ length: Math.min(14, queue.length) }, async () => {
        while (next < queue.length && !signal.aborted) {
          const [key, ref] = queue[next++];
          try {
            const options = query(ref);
            const result = options && await this.lookup(options, signal, fetcher);
            if (result) results.set(key, providerArrivals(ref, result.payload, result.fetchedAt));
          } catch { /* One unavailable feed should not hide the other itineraries. */ }
        }
      }));
    }
    return journeys.map(journey => addTiming(journey, departureAt, calendar, ref => results.get(JSON.stringify(ref)) ?? [], departures))
      .sort((a, b) => compareOptions({ ...a, total: a.minutes + a.unknownWaits * 5 }, { ...b, total: b.minutes + b.unknownWaits * 5 }, sort)).slice(0, 5);
  }
}
