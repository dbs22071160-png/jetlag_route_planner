import { createServer } from 'node:http';
import { mkdir, readFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { graphFile } from './sources.mjs';
import { loadRouter } from './snapshot.mjs';
import { ArrivalService } from './arrivals.mjs';
import { placeSearch, planJourney, RequestError, routingStatus } from './journey-api.mjs';
import { crossBoundaryDepartures } from './ferry-status.mjs';
import { openGameStore, openTursoGameStore } from './game-store.mjs';
import { DistrictIndex } from './districts.mjs';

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

async function gameRequest(req, res, path, game, pagesOrigin) {
  if (!game) throw new RequestError(503, 'The live game database is unavailable.');
  const origin = req.headers.origin;
  if (origin && origin === pagesOrigin) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Vary', 'Origin');
  }
  if (req.method === 'OPTIONS' && origin && origin === pagesOrigin) {
    res.writeHead(204, { 'Access-Control-Allow-Methods': 'GET, POST, PUT', 'Access-Control-Allow-Headers': 'Authorization, Content-Type' });
    return res.end();
  }
  const token = /^Bearer ([A-Za-z0-9_-]{43})$/.exec(req.headers.authorization ?? '')?.[1];
  if (path === '/api/game/state' && req.method === 'GET') return respond(res, 200, await game.state(token));
  if (path === '/api/game/logout' && req.method === 'POST') return respond(res, 200, await game.logout(token));
  const authenticate = path === '/api/game/register' || path === '/api/game/login';
  const claim = path === '/api/game/claim' && req.method === 'PUT';
  if (!(authenticate && req.method === 'POST') && !claim) throw new RequestError(404, 'Unknown game request.');
  let input;
  try {
    if (req.headers['content-type']?.split(';')[0] !== 'application/json') throw new Error('Expected JSON');
    input = await body(req);
    if (Array.isArray(input)) throw new Error('Expected an object');
  } catch { throw new RequestError(400, 'Invalid game request.'); }
  if (claim) return respond(res, 200, await game.claim(token, input));
  const address = req.socket.remoteAddress ?? 'local';
  if (path === '/api/game/register') return respond(res, 201, await game.register(input, address));
  return respond(res, 200, await game.login(input, address));
}

export function app(router, arrivals = new ArrivalService(), { game, pagesOrigin } = {}) {
  const search = placeSearch(router?.stops ?? []);
  const roadsJSON = JSON.stringify(router?.data.roads ?? []);
  return createServer(async (req, res) => {
    const url = new URL(req.url, 'http://localhost');
    const { pathname } = url;
    try {
      if (pathname.startsWith('/api/game/')) {
        await gameRequest(req, res, pathname, game, pagesOrigin);
      } else if (pathname === '/api/status' && req.method === 'GET') {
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
  if (process.env.JETLAG_GAME_ONLY !== '1') {
    try {
      router = await loadRouter(graphFile);
      console.log(`Loaded ${router.patterns.length} service sections and ${router.stops.length} stops.`);
    } catch (error) {
      if (error.code !== 'ENOENT') console.error(error.message);
      console.log('Route data unavailable. Run npm run setup and restart the server.');
    }
  }
  const districts = new DistrictIndex(JSON.parse(await readFile(new URL('../public/game-map.json', import.meta.url), 'utf8')))
    .features.map(feature => feature.name);
  const options = { pepper: process.env.JETLAG_GAME_SECRET };
  let game;
  if (process.env.TURSO_DATABASE_URL || process.env.TURSO_AUTH_TOKEN) {
    game = await openTursoGameStore({ url: process.env.TURSO_DATABASE_URL, token: process.env.TURSO_AUTH_TOKEN }, districts, options);
    console.log('Live game connected to Turso.');
  } else {
    const database = resolve(process.env.JETLAG_GAME_DATABASE ?? fileURLToPath(new URL('../data/game.sqlite', import.meta.url)));
    await mkdir(dirname(database), { recursive: true });
    game = openGameStore(database, districts, options);
  }
  const pagesOrigin = process.env.JETLAG_PAGES_ORIGIN ? new URL(process.env.JETLAG_PAGES_ORIGIN).origin : undefined;
  const port = Number(process.env.PORT ?? 4173);
  const host = process.env.JETLAG_HOST ?? '127.0.0.1';
  const server = app(router, undefined, { game, pagesOrigin });
  server.on('close', () => game.close());
  server.on('error', error => {
    console.error(`Could not listen on ${host}:${port} (${error.code ?? error.message}).`);
    process.exitCode = 1;
  });
  server.listen(port, host, () => console.log(`Jetlag is running at http://${host}:${port}`));
}
