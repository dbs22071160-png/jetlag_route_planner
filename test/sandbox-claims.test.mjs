import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { setImmediate } from 'node:timers/promises';
import test from 'node:test';
import { JourneyMap } from '../public/map.js';

class Element {
  value = '';
  hidden = true;
  children = [];
  style = {};
  classList = { toggle() {} };
  events = new Map();

  add(item) { this.append(item); }
  append(...items) { this.children.push(...items); }
  replaceChildren(...items) { this.children = items; }
  addEventListener(event, listener) { this.events.set(event, listener); }
  trigger(event) { return this.events.get(event)?.(); }
}

function paintClaims(map) {
  const fills = [], strokes = [];
  const ctx = {
    beginPath() {}, moveTo() {}, lineTo() {}, closePath() {},
    setLineDash(values) { this.dash = values; },
    fill() { fills.push(this.fillStyle); },
    stroke() { strokes.push({ color: this.strokeStyle, dash: this.dash }); }
  };
  JourneyMap.prototype.paintGame.call({ ...map, ctx, districtFill: JourneyMap.prototype.districtFill }, point => point);
  return { fills, strokes };
}

test('Sandbox shows live claims and saves planned claims only in the current tab', async t => {
  const elements = new Map(), storage = new Map(), requests = [];
  const get = id => {
    if (!elements.has(id)) elements.set(id, new Element());
    return elements.get(id);
  };
  Object.assign(globalThis, {
    document: { hidden: false, getElementById: get, querySelector: () => null,
      createElement: () => new Element(), addEventListener() {} },
    window: new EventTarget(), Image: class {}, Option: class {},
    sessionStorage: { getItem: key => storage.get(key) ?? null, setItem: (key, value) => storage.set(key, value) }
  });
  const live = { teams: [{ id: 1, name: 'Jade' }], claims: [{ teamId: 1, district: 'Central' }], teamId: null };
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    if (url instanceof URL) return new Response(await readFile(url));
    requests.push([url, options.method]);
    assert.equal(url, '/api/game/state');
    assert.equal(options.method, 'GET');
    return Response.json(live);
  });
  let refresh;
  t.mock.method(globalThis, 'setInterval', callback => { refresh = callback; });
  const { loadGame } = await import('../public/game.js');
  const createMap = () => ({ live: false, zoom: 11, visibleGameLayers: new Set([0]), districtOwners: new Map(),
    sandboxClaimColor: '#ffc96d', render() {} });
  const map = createMap();
  const game = await loadGame(map);
  game.updateView();
  await setImmediate();
  const [liveColor] = map.districtOwners.get('Central');

  game.pick([114.157, 22.281]);
  const button = get('sandbox-claim-district');
  assert.equal(get('sandbox-districts').open, true);
  assert.equal(get('sandbox-district-select').value, 'Central');
  assert.equal(get('sandbox-district-owners').textContent, 'Live claims by Jade');
  button.trigger('click');
  assert.equal(button.textContent, 'Remove planned claim');
  assert.deepEqual([...map.sandboxClaims], ['Central']);
  const sandbox = paintClaims(map);
  assert.ok(sandbox.fills.includes(liveColor));
  assert.ok(sandbox.strokes.some(({ color, dash }) => color === map.sandboxClaimColor && dash.length));

  map.live = true;
  game.updateView();
  const liveMap = paintClaims(map);
  assert.ok(liveMap.fills.includes(liveColor));
  assert.ok(liveMap.strokes.every(({ color }) => color !== map.sandboxClaimColor));
  button.trigger('click');
  assert.ok(map.sandboxClaims.has('Central'));

  map.live = false;
  game.updateView();
  await setImmediate();
  live.claims.push({ teamId: 1, district: 'Tuen Mun' });
  await refresh();
  assert.ok(map.districtOwners.has('Tuen Mun'));
  assert.ok(map.sandboxClaims.has('Central'));

  elements.clear();
  const reopened = createMap();
  const loaded = await loadGame(reopened);
  loaded.updateView();
  await setImmediate();
  assert.deepEqual([...reopened.sandboxClaims], ['Central']);
  loaded.pick([114.157, 22.281]);
  get('sandbox-claim-district').trigger('click');
  assert.equal(reopened.sandboxClaims.size, 0);
  assert.ok(reopened.districtOwners.has('Central'));
  assert.ok(requests.length >= 2);
  assert.ok(requests.every(([url, method]) => url === '/api/game/state' && method === 'GET'));
});
