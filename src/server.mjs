import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { MAX_TRANSFERS, MAX_WALK } from './router.mjs';
import { insideHK } from './geo.mjs';
import { hkGrid } from './hk-grid.mjs';
import { graphFile } from './sources.mjs';
import { loadRouter } from './snapshot.mjs';
import { ArrivalService } from './arrivals.mjs';
import { isHoliday, minute, timetable } from './timetable.mjs';
import { rankings } from './options.mjs';

const assets = new Map([
  ['/', ['index.html', 'text/html']], ['/style.css', ['style.css', 'text/css']],
  ['/app.js', ['app.js', 'text/javascript']], ['/map.js', ['map.js', 'text/javascript']]
]);
const publicDirectory = new URL('../public/', import.meta.url);
const normal = text => text.normalize('NFKC').toLocaleLowerCase().trim().replace(/\s+/g, ' ');

function validPoint(value) {
  return value && Array.isArray(value.point) && value.point.length === 2 && value.point.every(Number.isFinite) && insideHK(value.point)
    && typeof value.name === 'string' && value.name.length <= 200;
}

function validPlan({ start, end, access, egress, transfers }) {
  const limit = value => Number.isInteger(value) && value >= 0 && value <= MAX_WALK;
  return validPoint(start) && validPoint(end) && limit(access) && limit(egress) && Array.isArray(transfers)
    && transfers.length <= MAX_TRANSFERS && transfers.every(limit);
}

function respond(response, status, content) {
  response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
  response.end(JSON.stringify(content));
}

async function body(request) {
  let data = '';
  for await (const part of request) {
    data += part;
    if (data.length > 10000) throw new Error('Request too large');
  }
  const parsed = JSON.parse(data);
  if (parsed === null || typeof parsed !== 'object') throw new Error('Invalid request');
  return parsed;
}

export function app(router, arrivals = new ArrivalService()) {
  const stops = router?.stops.map(stop => ({ place: stop,
    names: [stop.name, stop.zh, stop.simplified].filter(name => typeof name === 'string' && name).map(normal) })) ?? [];
  const cache = new Map();
  let lastGeocode = 0;
  const roadsJSON = JSON.stringify(router?.data.roads ?? []);
  return createServer(async (req, res) => {
    const url = new URL(req.url, 'http://localhost');
    const { pathname } = url;
    try {
      if (pathname === '/api/status' && req.method === 'GET') {
        respond(res, 200, router ? { ready: true, prepared: router.data.prepared, stats: router.data.stats, sources: router.data.sources, stops: stops.length } : { ready: false });
      } else if (pathname === '/api/roads' && req.method === 'GET') {
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'max-age=3600' });
        res.end(roadsJSON);
      } else if (pathname === '/api/plan' && req.method === 'POST') {
        if (!router) { respond(res, 503, { error: 'Route data is unavailable. Run the data setup command and restart Jetlag.' }); return; }
        let plan;
        try { plan = await body(req); } catch { respond(res, 400, { error: 'Invalid route request.' }); return; }
        if (!validPlan(plan)) { respond(res, 400, { error: 'Check the Hong Kong coordinates and walking limits.' }); return; }
        const sort = plan.sort ?? 'time';
        if (!rankings.includes(sort)) { respond(res, 400, { error: 'Unknown route ranking.' }); return; }
        const now = Date.now();
        const calendar = router.calendar ?? { days: {}, holidays: new Set() };
        const departures = timetable(calendar, now);
        const wait = (pattern, index, elapsed) => {
          const reach = now + elapsed * minute;
          const next = departures(pattern.schedule?.bands, pattern.schedule?.offsets[index], reach);
          return next == null ? (pattern.note ? 9 : 5) : (next - reach) / minute;
        };
        const found = router.planOptions(plan, { sort, wait, holiday: isHoliday(calendar, now), limit: sort === 'time' ? 10 : 5 });
        if (found.reason) { respond(res, 200, found.limited ? { ...found, reason: 'search-limited' } : found); return; }
        const options = await arrivals.estimate(found.options, { now, sort, calendar });
        respond(res, 200, { options, sort, computedAt: now, computationMs: found.computationMs, limited: found.limited });
      } else if (pathname === '/api/search' && req.method === 'GET') {
        const q = (url.searchParams.get('q') ?? '').trim().slice(0, 100);
        const needle = normal(q);
        if (!needle) { respond(res, 200, []); return; }
        const exact = [], starts = [], partial = [];
        const seen = new Set();
        for (const { place, names } of stops) {
          const priority = names.includes(needle) ? exact : names.some(name => name.startsWith(needle)) ? starts
            : names.some(name => name.includes(needle)) ? partial : null;
          if (!priority || priority.length >= 8) continue;
          const key = `${place.name}/${place.point.map(p => p.toFixed(4)).join(',')}`;
          if (!seen.has(key)) { priority.push(place); seen.add(key); }
        }
        const local = [...exact, ...starts, ...partial].slice(0, 8);
        if (url.searchParams.get('places') !== '1') { respond(res, 200, local); return; }
        if (cache.has(needle)) { respond(res, 200, [...cache.get(needle), ...local].slice(0, 10)); return; }
        if (Date.now() - lastGeocode < 550) { respond(res, 429, { error: 'Try the address search again in a moment.' }); return; }
        lastGeocode = Date.now();
        try {
          const lookup = new URL('https://www.map.gov.hk/gs/api/v1.0.0/locationSearch');
          lookup.searchParams.set('q', q);
          const remote = await fetch(lookup, { signal: AbortSignal.timeout(4500) });
          if (!remote.ok) throw new Error(`Location search returned ${remote.status}`);
          const response = await remote.json();
          const places = response.filter(item => Number.isFinite(item.x) && Number.isFinite(item.y)).slice(0, 8).map(item => ({
            name: (/[\u3400-\u9fff]/.test(q) ? item.nameZH || item.nameEN : item.nameEN || item.nameZH)?.trim(),
            zh: item.nameZH, point: hkGrid([item.x, item.y]), detail: item.addressEN?.trim() || item.districtEN
          })).filter(validPoint);
          cache.set(needle, places);
          if (cache.size > 300) cache.delete(cache.keys().next().value);
          respond(res, 200, [...places, ...local].slice(0, 10));
        } catch {
          if (local.length) respond(res, 200, local);
          else respond(res, 502, { error: 'Address search is unavailable. Use coordinates or a map pin.' });
        }
      } else if (assets.has(pathname) && (req.method === 'GET' || req.method === 'HEAD')) {
        const [file, mime] = assets.get(pathname);
        const data = await readFile(new URL(file, publicDirectory));
        res.writeHead(200, { 'Content-Type': `${mime}; charset=utf-8`, 'Content-Length': data.length, 'X-Content-Type-Options': 'nosniff' });
        res.end(req.method === 'HEAD' ? undefined : data);
      } else respond(res, 404, { error: 'Page not found' });
    } catch (error) {
      console.error(error);
      if (!res.headersSent) respond(res, 500, { error: 'Jetlag could not complete this request.' });
      else res.end();
    }
  });
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  let router;
  try {
    router = await loadRouter(graphFile);
    console.log(`Loaded ${router.patterns.length} service sections and ${router.stops.length} stops.`);
  } catch (error) {
    if (error.code !== 'ENOENT') console.error(error.message);
    console.log('Route data unavailable. Run npm run setup and restart the server.');
  }
  const port = Number(process.env.PORT ?? 4173);
  const server = app(router);
  server.on('error', error => {
    console.error(`Could not listen on 127.0.0.1:${port} (${error.code ?? error.message}).`);
    process.exitCode = 1;
  });
  server.listen(port, '127.0.0.1', () => console.log(`Jetlag is running at http://127.0.0.1:${port}`));
}
