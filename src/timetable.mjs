export const minute = 60000;
const day = 24 * 60 * minute;
export const hongKong = 8 * 60 * minute;
export const departureWindow = 180 * minute;
const localStamp = time => new Date(time + hongKong).toISOString().slice(0, 10).replaceAll('-', '');
export const isHoliday = (calendar, time) => new Date(time + hongKong).getUTCDay() === 0 || calendar.holidays.has(localStamp(time));

function timeOfDay(value) {
  if (/^\d{1,2}:\d{2}:\d{2}$/.test(value ?? '')) {
    const [hours, minutes, seconds] = value.split(':').map(Number);
    return minutes < 60 && seconds < 60 ? (hours * 3600 + minutes * 60 + seconds) * 1000 : null;
  }
  if (!/^\d{3,4}$/.test(value ?? '')) return null;
  const minutes = +value % 100;
  return minutes < 60 ? (Math.floor(+value / 100) * 60 + minutes) * minute : null;
}

function serviceGroups(bands, calendar) {
  const groups = [];
  let latest = 0;
  for (const [service, ranges] of Object.entries(bands)) {
    const days = calendar.days[service];
    const rule = calendar.dateRules?.[service];
    if (!ranges || (!days?.some(value => +value === 1) && !Object.values(rule?.exceptions ?? {}).some(Boolean))) continue;
    const times = [];
    for (const [from, band] of Object.entries(ranges)) {
      const start = timeOfDay(from);
      if (start == null) continue;
      if (band == null) { times.push(start); latest = Math.max(latest, start); continue; }
      let end = timeOfDay(band[0]);
      const every = Number(band[1]) * 1000;
      if (end == null || !Number.isFinite(every) || every < 30000) continue;
      if (end < start) end += Math.ceil((start - end) / day) * day;
      for (let time = start; time < end; time += every) times.push(time);
      if (times.length) latest = Math.max(latest, times.at(-1));
    }
    if (times.length) groups.push({ days, times, rule });
  }
  return groups.length ? { groups, previousDays: Math.floor(latest / day), dates: new Map() } : null;
}

function runsOn({ days, rule }, date) {
  if (!rule) return +days[date.holiday ? 0 : date.weekday] === 1;
  return rule.exceptions[date.stamp] ?? (date.stamp >= rule.start && date.stamp <= rule.end && +days[date.weekday] === 1);
}

export function timetable(calendar) {
  const cache = new WeakMap();
  const weekdays = new Map();
  return (bands, offset, ready) => {
    if (!bands) return undefined;
    if (!cache.has(bands)) cache.set(bands, serviceGroups(bands, calendar));
    const schedule = cache.get(bands);
    if (!schedule) return undefined;
    const shift = (offset ?? 0) * minute;
    const cutoff = ready - shift;
    const midnight = Math.floor((cutoff + hongKong) / day) * day - hongKong;
    if (!schedule.dates.has(midnight)) {
      const times = [];
      for (let i = -schedule.previousDays; i <= 1; i++) {
        const base = midnight + i * day;
        if (!weekdays.has(base)) weekdays.set(base, { stamp: localStamp(base), holiday: isHoliday(calendar, base),
          weekday: new Date(base + hongKong).getUTCDay() });
        const date = weekdays.get(base);
        for (const group of schedule.groups) {
          if (runsOn(group, date)) for (const time of group.times) times.push(base + time);
        }
      }
      schedule.dates.set(midnight, times.sort((a, b) => a - b));
    }
    const times = schedule.dates.get(midnight);
    let lo = 0, hi = times.length;
    while (lo < hi) {
      const at = (lo + hi) >>> 1;
      if (times[at] < cutoff) lo = at + 1;
      else hi = at;
    }
    const next = times[lo] + shift;
    // Undefined means no timetable. Null means the timetable has no departure in range.
    return next - ready <= departureWindow ? next : null;
  };
}

export function routingWait(departures, departureAt) {
  return (pattern, index, elapsed) => {
    const ready = departureAt + elapsed * minute;
    const next = departures(pattern.schedule?.bands, pattern.schedule?.offsets[index], ready);
    if (next === null) return null;
    if (next === undefined) return pattern.note ? 9 : 5;
    return (next - ready) / minute;
  };
}

export function scheduledBoarding(schedule, ready, calendar) {
  return timetable(calendar)(schedule?.bands, schedule?.offset, ready) ?? null;
}
