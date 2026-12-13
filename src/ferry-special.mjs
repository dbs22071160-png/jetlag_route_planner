// Transport Department published pier coordinates and service details.
const taxiPiers = [
  { id: '80000002', name: 'Tsim Sha Tsui East Landing No. 1', point: [114.17639, 22.29517] },
  { id: '80000025', name: 'WestK Quay', point: [114.15874, 22.29959] },
  { id: '80000015', name: 'Hong Kong Convention & Exhibition Centre Landing', point: [114.17396, 22.28467] },
  { id: '80000003', name: 'Central Pier No. 9', point: [114.16257, 22.28604] }
];
const timeRows = times => Object.fromEntries(times.map(time => [String(time).padStart(4, '0'), null]));
const ordered = stops => stops.map((stop, i) => ({ ...stop, pickup: i < stops.length - 1, dropoff: i > 0 }));

function waterTaxi() {
  const stops = ordered([0, 1, 0, 2, 3, 2, 0].map(index => taxiPiers[index]));
  const levels = [[30, 60, 100], [50, 90, 150]];
  return [[1120, 1325, 1455, 1625, 1755], [1040, 1210, 1405, 1535, 1705]].map((times, i) => {
    const [short, medium, full] = levels[i];
    return { id: 'water-taxi', seq: String(i + 1), name: 'Hong Kong Water Taxi', operator: 'Hong Kong Water Taxi', stops,
      minutes: 110, times: [0, 15, 30, 45, 60, 75, 110], schedule: { 'ferry:daily': timeRows(times) },
      note: i ? 'Premium sailing' : 'Standard sailing', sectionFares: [
        [null, short, short, medium, medium, full, full], [null, null, short, short, medium, medium, full],
        [null, null, null, short, short, medium, medium], [null, null, null, null, short, short, medium],
        [null, null, null, null, null, short, short], [null, null, null, null, null, null, short]
      ] };
  });
}

function festivalDates() {
  const formatter = new Intl.DateTimeFormat('en-u-ca-chinese', { timeZone: 'Asia/Hong_Kong', month: 'numeric', day: 'numeric' });
  const year = new Date().getUTCFullYear();
  const dateRules = { 'ferry:tin-hau-eve': { exceptions: {} }, 'ferry:tin-hau': { exceptions: {} } };
  const day = 86400000;
  const key = date => new Date(date).toISOString().slice(0, 10).replaceAll('-', '');
  for (let time = Date.UTC(year - 1, 0, 1); time < Date.UTC(year + 6, 0, 1); time += day) {
    const parts = formatter.formatToParts(time);
    if (parts.find(part => part.type === 'month')?.value === '3' && parts.find(part => part.type === 'day')?.value === '23') {
      dateRules['ferry:tin-hau-eve'].exceptions[key(time - day)] = true;
      dateRules['ferry:tin-hau'].exceptions[key(time)] = true;
    }
  }
  return dateRules;
}

export function supplementalFerries(groups) {
  const ids = new Set(groups.map(group => group.id));
  const services = ['7000038', '7000039', '7000040'].every(id => ids.has(id)) ? [] : waterTaxi();
  const northPoint = groups.find(group => group.id === '7019' && String(group.seq) === '1')?.stops[0];
  if (!northPoint || groups.some(group => /joss house bay/i.test(group.name))) return { services, dateRules: {} };

  const bay = { id: 'joss-house-bay-pier', name: 'Joss House Bay Public Pier', zh: '大廟灣公眾碼頭', point: [114.28899, 22.27011] };
  const eve = [[1000, 1100, 1200, 1300, 1400, 1500, 1600, 1700, 1800, 1900, 2000, 2100, 2200, 2300],
    [1115, 1215, 1315, 1415, 1515, 1615, 1715, 1815, 1915, 2015, 2115, 2215, 2315]];
  const ordinary = [[0, 700, 800, 900, 1000, 1100, 1200, 1300, 1400, 1500],
    [15, 115, 815, 915, 1015, 1115, 1215, 1315, 1415, 1515, 1615]];
  const fast = [[100, 300, 500], [215, 415, 615]];
  for (const [index, stops] of [[northPoint, bay], [bay, northPoint]].entries()) {
    const common = { operator: 'Sun Ferry', name: 'North Point – Joss House Bay', seq: String(index + 1), stops: ordered(stops),
      note: index ? 'Tin Hau Festival service' : 'Tin Hau Festival service · Round-trip ticket from North Point' };
    services.push({ ...common, id: 'joss-house-bay', minutes: 40, fullFare: index ? 30 : 60,
      schedule: { 'ferry:tin-hau-eve': timeRows(eve[index]), 'ferry:tin-hau': timeRows(ordinary[index]) } });
    services.push({ ...common, id: 'joss-house-bay-fast', minutes: 24, fullFare: index ? 35 : 70,
      schedule: { 'ferry:tin-hau': timeRows(fast[index]) } });
  }
  return { services, dateRules: festivalDates() };
}
