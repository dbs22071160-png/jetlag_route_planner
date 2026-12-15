import { ArrivalService } from '../src/arrivals.mjs';
import { placeSearch, planJourney, RequestError, routingStatus } from '../src/journey-api.mjs';
import { rideLine, Router } from '../src/router.mjs';
import { crossBoundaryDepartures } from '../src/ferry-status.mjs';

const arrivals = new ArrivalService();

async function loadJSON(file) {
  const response = await fetch(new URL(`../data/${file}`, import.meta.url));
  if (!response.ok) throw new Error(`Could not load ${file} (${response.status}).`);
  const decoded = response.body.pipeThrough(new DecompressionStream('gzip'));
  return new Response(decoded).json();
}

async function loadPlanner() {
  try {
    const [{ network, calendar }, gameMap] = await Promise.all([loadJSON('network.json.gz'),
      fetch(new URL('../public/game-map.json', import.meta.url)).then(response => {
        if (!response.ok) throw new Error(`Could not load the game map (${response.status}).`);
        return response.json();
      })]);
    const router = new Router(network, undefined, gameMap);
    router.calendar = { ...calendar, holidays: new Set(calendar.holidays) };
    delete network.walking;
    return { router, search: placeSearch(router.stops) };
  } catch (error) {
    console.error(error);
    throw new RequestError(503, 'Could not load the route data. Reload the page to try again.');
  }
}

async function loadJourneyLines(journey) {
  const shapes = new Map();
  const legs = journey.options?.flatMap(option => option.legs) ?? [];
  try {
    await Promise.all(legs.map(async leg => {
      if (!leg.shapeRef) return;
      const { key, from, to } = leg.shapeRef;
      if (!shapes.has(key)) shapes.set(key, loadJSON(`geometry/${key}.json.gz`));
      leg.line = rideLine(await shapes.get(key), from, to);
      delete leg.shapeRef;
    }));
  } catch (error) {
    console.error(error);
    throw new RequestError(503, 'Could not load the route lines. Reload the page and search again.');
  }
  return journey;
}

let planner;
self.addEventListener('message', async ({ data: { id, path, body } }) => {
  try {
    const { pathname, searchParams } = new URL(path, import.meta.url);
    if (pathname === '/api/ferries/departures') {
      try { self.postMessage({ id, result: await crossBoundaryDepartures() }); }
      catch { self.postMessage({ id, error: 'The Marine Department feed is unavailable.' }); }
      return;
    }
    const { router, search } = await (planner ??= loadPlanner());
    let result;
    switch (pathname) {
      case '/api/status': result = routingStatus(router); break;
      case '/api/roads': result = router.data.roads; break;
      case '/api/search': result = await search(searchParams); break;
      case '/api/plan': {
        const journey = await planJourney(router, JSON.parse(body), arrivals, { deferGeometry: true });
        result = await loadJourneyLines(journey);
        break;
      }
      default: throw new RequestError(404, 'Unknown route planner request.');
    }
    self.postMessage({ id, result });
  } catch (error) {
    if (!(error instanceof RequestError)) console.error(error);
    self.postMessage({ id, error: error instanceof RequestError ? error.message : 'Jetlag could not complete this request.' });
  }
});
