import { getFerryAlignments, getFerryDetails, getFerryTimetables, getRail, getStops } from './sources.mjs';

const sources = [
  ['Transport Department ferry stops', () => getStops('FERRY')], ['Transport Department ferry details', getFerryDetails],
  ['Transport Department timetables', getFerryTimetables], ['Operator route directory', getRail], ['Mapped sailing lines', getFerryAlignments]
];
const results = await Promise.allSettled(sources.map(([, load]) => load()));
for (const [index, result] of results.entries()) {
  const [label] = sources[index];
  if (result.status === 'fulfilled') console.log(`${label} ready.`);
  else console.warn(`${label}: ${result.reason.message}`);
}
if (results.slice(0, 3).every(result => result.status === 'rejected')) process.exitCode = 1;
