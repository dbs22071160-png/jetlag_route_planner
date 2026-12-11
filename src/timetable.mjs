export const minute = 60000;
const day = 24 * 60 * minute;
export const hongKong = 8 * 60 * minute;
const localStamp = time => new Date(time + hongKong).toISOString().slice(0, 10).replaceAll('-', '');
export const isHoliday = (calendar, time) => new Date(time + hongKong).getUTCDay() === 0 || calendar.holidays.has(localStamp(time));

function timeOfDay(value) {
  if (!/^\d{3,4}$/.test(value ?? '')) return null;
  return (Math.floor(+value / 100) * 60 + (+value % 100)) * minute;
}

export function timetable(calendar, now) {
  const cache = new WeakMap();
  const midnight = Math.floor((now + hongKong) / day) * day - hongKong;
  const serviceDates = [midnight - day, midnight, midnight + day].map(base => ({ base,
    weekday: isHoliday(calendar, base) ? 0 : new Date(base + hongKong).getUTCDay() }));

  return (bands, offset, ready) => {
    if (!bands) return null;
    if (!cache.has(bands)) {
      const departures = [];
      for (const { base, weekday } of serviceDates) {
        for (const [service, ranges] of Object.entries(bands)) {
          if (+calendar.days[service]?.[weekday] !== 1) continue;
          for (const [from, band] of Object.entries(ranges)) {
            const start = timeOfDay(from);
            if (start == null) continue;
            if (!band) { departures.push(base + start); continue; }
            const end = timeOfDay(band[0]), every = Number(band[1]) * 1000;
            if (end == null || !(every >= 30000)) continue;
            for (let time = start; time < end + (end < start ? day : 0); time += every) departures.push(base + time);
          }
        }
      }
      departures.sort((a, b) => a - b);
      cache.set(bands, departures);
    }
    const times = cache.get(bands);
    const shift = (offset ?? 0) * minute;
    let lo = 0, hi = times.length;
    while (lo < hi) {
      const at = (lo + hi) >>> 1;
      if (times[at] + shift < ready) lo = at + 1;
      else hi = at;
    }
    const next = times[lo] + shift;
    return next - ready <= 180 * minute ? next : null;
  };
}

export function scheduledBoarding(schedule, ready, calendar) {
  return timetable(calendar, ready)(schedule?.bands, schedule?.offset, ready);
}
