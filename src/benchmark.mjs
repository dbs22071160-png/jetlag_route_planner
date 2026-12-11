import { performance } from 'node:perf_hooks';
import { graphFile } from './sources.mjs';
import { loadRouter } from './snapshot.mjs';
import { isHoliday, minute, timetable } from './timetable.mjs';

const places = {
  'Central Star Ferry Pier': [114.16020, 22.28927], 'Tsim Sha Tsui Star Ferry Pier': [114.16929, 22.29374],
  'Hong Kong Cultural Centre': [114.17056, 22.29410], 'Kowloon Park': [114.17049, 22.30091],
  'Kennedy Town Station': [114.12867, 22.28107], 'Causeway Bay Station': [114.18445, 22.28003],
  'Sha Tin Station': [114.18703, 22.38255], 'Tai Wai Station': [114.17898, 22.37314],
  'Tsuen Wan Station': [114.11776, 22.37344], 'Tuen Mun Station': [113.97318, 22.39547],
  'Yuen Long Station': [114.03462, 22.44537], 'Tai Po Market Station': [114.17055, 22.44496],
  'Hong Kong International Airport': [113.93645, 22.31565], 'Tung Chung Station': [113.94145, 22.28927],
  'Mui Wo Ferry Pier': [114.00179, 22.26334], 'Cheung Chau Ferry Pier': [114.02792, 22.20836],
  'Kwun Tong Station': [114.22519, 22.31203], 'Sai Kung Bus Terminus': [114.27233, 22.38205]
};
const cases = [[0, 1], [2, 3], [4, 5], [6, 7], [8, 9], [9, 10], [11, 6], [12, 13], [13, 14], [0, 15], [16, 17], [17, 4], [6, 5], [9, 12], [8, 2], [12, 16], [16, 3], [1, 0]];
const locations = Object.entries(places).map(([name, point]) => ({ name, point }));

try {
  const started = performance.now();
  const router = await loadRouter(graphFile);
  console.log(`Network load and indexing: ${Math.round(performance.now() - started)} ms`);
  const results = [];
  for (const [index, [from, to]] of cases.entries()) {
    for (const [access, egress, transfers] of [[8, 8, [6, 6]], [15, 15, [12, 12, 12, 12]]]) {
      const start = locations[from], end = locations[to];
      const now = Date.now();
      const forecast = timetable(router.calendar, now);
      const wait = (pattern, index, elapsed) => {
        const ready = now + elapsed * minute;
        const board = forecast(pattern.schedule?.bands, pattern.schedule?.offsets[index], ready);
        return board == null ? (pattern.note ? 9 : 5) : (board - ready) / minute;
      };
      const result = router.planOptions({ start, end, access, egress, transfers }, { wait, holiday: isHoliday(router.calendar, now), limit: 10 });
      results.push({ query: `${index + 1} ${start.name} to ${end.name}`, maxChanges: transfers.length,
        elapsedMs: result.computationMs, result: result.reason ? (result.limited ? 'search limit' : result.reason) : `${result.options.length} routes${result.limited ? ' (limited)' : ''}` });
    }
  }
  console.table(results);
  const times = results.map(result => result.elapsedMs).sort((a, b) => a - b);
  const found = results.filter(result => /^\d/.test(result.result));
  const mean = times.reduce((sum, time) => sum + time, 0) / times.length;
  console.log(`Mean ${mean.toFixed(1)} ms, p95 ${times[Math.ceil(times.length * 0.95) - 1]} ms, max ${times.at(-1)} ms (all ${times.length} queries).`);
  if (found.length) console.log(`Mean for ${found.length} successful queries: ${(found.reduce((sum, row) => sum + row.elapsedMs, 0) / found.length).toFixed(1)} ms.`);
  if (mean > 5000 || !found.length) process.exitCode = 1;
} catch (error) {
  console.error(error.code === 'ENOENT' ? 'No routing snapshot. Run npm run setup before benchmarking.' : error.message);
  process.exitCode = 1;
}
