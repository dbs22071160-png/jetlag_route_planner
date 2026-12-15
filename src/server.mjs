import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { graphFile } from './sources.mjs';
import { loadRouter } from './snapshot.mjs';
import { ArrivalService } from './arrivals.mjs';
import { placeSearch, planJourney, RequestError, routingStatus } from './journey-api.mjs';
import { crossBoundaryDepartures } from './ferry-status.mjs';

const assets = new Map([
  ['/', ['index.html', 'text/html']], ['/index.html', ['index.html', 'text/html']],
  ['/public/game-map.json', ['public/game-map.json', 'application/json']],
  ...['districts', 'geo'].map(name => [`/src/${name}.mjs`, [`src/${name}.mjs`, 'text/javascript']]),
  ...['style.css', 'app.js', 'map.js', 'api.js', 'transit.js', 'game.js'].flatMap(file => {
    const asset = [`public/${file}`, file.endsWith('.css') ? 'text/css' : 'text/javascript'];
    return [[`/public/${file}`, asset], [`/${file}`, asset]];
  })
]);
const root = new URL('../', import.meta.url);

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
  const search = placeSearch(router?.stops ?? []);
  const roadsJSON = JSON.stringify(router?.data.roads ?? []);
  return createServer(async (req, res) => {
    const url = new URL(req.url, 'http://localhost');
    const { pathname } = url;
    try {
      if (pathname === '/api/status' && req.method === 'GET') {
        respond(res, 200, routingStatus(router));
      } else if (pathname === '/api/roads' && req.method === 'GET') {
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'max-age=3600' });
        res.end(roadsJSON);
      } else if (pathname === '/api/plan' && req.method === 'POST') {
        if (!router) { respond(res, 503, { error: 'Route data is unavailable. Run the data setup command and restart Jetlag.' }); return; }
        let plan;
        try { plan = await body(req); } catch { respond(res, 400, { error: 'Invalid route request.' }); return; }
        respond(res, 200, await planJourney(router, plan, arrivals));
      } else if (pathname === '/api/search' && req.method === 'GET') {
        respond(res, 200, await search(url.searchParams));
      } else if (pathname === '/api/ferries/departures' && req.method === 'GET') {
        try { respond(res, 200, await crossBoundaryDepartures()); }
        catch { respond(res, 502, { error: 'The Marine Department feed is unavailable.' }); }
      } else if (assets.has(pathname) && (req.method === 'GET' || req.method === 'HEAD')) {
        const [file, mime] = assets.get(pathname);
        const data = await readFile(new URL(file, root));
        res.writeHead(200, { 'Content-Type': `${mime}; charset=utf-8`, 'Content-Length': data.length, 'X-Content-Type-Options': 'nosniff' });
        res.end(req.method === 'HEAD' ? undefined : data);
      } else respond(res, 404, { error: 'Page not found' });
    } catch (error) {
      if (error instanceof RequestError) { respond(res, error.status, { error: error.message }); return; }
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
