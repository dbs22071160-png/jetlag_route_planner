const terminals = { CFT: 'China Ferry Terminal', MFT: 'Hong Kong–Macao Ferry Terminal' };
const departuresURL = 'https://www.mardep.gov.hk/e_files/en/opendata/depart_en.csv';

export function departureRows(csv, now) {
  return csv.split(/\r?\n/).flatMap(line => {
    const [stamp, destination, operator, code, berth, status] = line.split('|').map(value => value.trim().replace(/^"|"$/g, ''));
    if (!/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/.test(stamp) || !destination || !operator || !Object.hasOwn(terminals, code)) return [];
    const time = Date.parse(`${stamp.replace(' ', 'T')}:00+08:00`);
    if (!Number.isFinite(time) || time < now || /^departed$/i.test(status ?? '')) return [];
    return [{ time, destination, operator, terminal: terminals[code], berth, status }];
  }).sort((a, b) => a.time - b.time);
}

export async function crossBoundaryDepartures() {
  const response = await fetch(departuresURL, { signal: AbortSignal.timeout(4500) });
  if (!response.ok) throw new Error('The Marine Department feed is unavailable.');
  const csv = await response.text();
  if (!csv.includes('|')) throw new Error('The Marine Department feed could not be read.');
  return departureRows(csv, Date.now());
}
