import { JourneyMap } from './map.js';
import { api, gameEnabled, staticSite } from './api.js';
import { journeyLegStyles } from './transit.js';
import { loadGame } from './game.js';

const $ = id => document.getElementById(id);
const modeNames = { bus: 'Bus', mtrBus: 'MTR Bus', minibus: 'Minibus', mtr: 'MTR', lightRail: 'Light Rail', ferry: 'Ferry', tram: 'Tram', peak: 'Peak Tram' };
const walkNames = { access: 'Walk to first stop', transfer: 'Walk to next service', egress: 'Walk to destination' };
const notice = $('notice');
const results = $('results');
const submit = $('submit');
const departureMode = $('departure-mode');
const departureInput = $('departure-time');
const fields = ['start', 'end'];
let picking = null;
let busy = false;
let routeVersion = 0;
let ready = false;
let selectedOption = null;
let hasResults = false;
let game;

function node(tag, text, className) {
  const element = document.createElement(tag);
  if (text !== undefined) element.textContent = text;
  if (className) element.className = className;
  return element;
}

function status(text, kind = 'muted') {
  notice.hidden = !text;
  notice.className = `notice ${kind}`;
  notice.textContent = text ?? '';
}

function coordinate(value) {
  const match = value.trim().match(/^(-?\d+(?:\.\d+)?)\s*[,， ]\s*(-?\d+(?:\.\d+)?)$/);
  if (!match) return null;
  const values = match.slice(1).map(Number);
  const point = values[0] < 90 ? values.reverse() : values;
  const [lon, lat] = point;
  if (lon < 113.76 || lon > 114.51 || lat < 22.13 || lat > 22.58) return null;
  return { name: `${lat.toFixed(5)}, ${lon.toFixed(5)}`, point };
}

const map = new JourneyMap($('map'), point => {
  if (map.live) { game?.pick(point); return; }
  if (!picking) return;
  const place = coordinate(`${point[1]}, ${point[0]}`);
  if (!place) { $('map-prompt').textContent = 'Choose a point within Hong Kong.'; return; }
  choose(picking, place, false);
  pickMode(null);
});
loadGame(map).then(controls => {
  game = controls;
  game.setActive(map.live);
  $('ranking').querySelector('[value="districts"]').disabled = false;
}).catch(() => {
  $('game-layers').textContent = 'Japanorama HK layers unavailable.';
  $('game-status').textContent = 'The district map could not load. Reload the page to try again.';
});
const states = Object.fromEntries(fields.map(id => [id, { id, field: $(id), list: $(`${id}-results`), place: null, index: -1, timer: null }]));

const views = ['live', 'sandbox'];
function viewFromHash() {
  const view = location.hash.slice(1);
  return views.includes(view) ? view : gameEnabled ? 'live' : 'sandbox';
}

function showView(view) {
  for (const id of views) {
    $(`${id}-tab`).setAttribute('aria-selected', String(id === view));
    $(`${id}-tab`).tabIndex = id === view ? 0 : -1;
    $(`${id}-view`).hidden = id !== view;
  }
  pickMode(null);
  map.live = view === 'live';
  $('map-title').textContent = map.live ? 'Live districts' : 'Journey sandbox';
  $('map-key').hidden = map.live;
  game?.setActive(map.live);
  map.render();
}

for (const [index, view] of views.entries()) {
  const tab = $(`${view}-tab`);
  tab.addEventListener('click', () => {
    history.replaceState(null, '', `#${view}`);
    showView(view);
  });
  tab.addEventListener('keydown', event => {
    const next = { ArrowLeft: 1 - index, ArrowRight: 1 - index, Home: 0, End: 1 }[event.key];
    if (next === undefined) return;
    event.preventDefault();
    const selected = $(`${views[next]}-tab`);
    selected.focus();
    selected.click();
  });
}
window.addEventListener('hashchange', () => showView(viewFromHash()));
showView(viewFromHash());

function close(state) {
  state.list.hidden = true;
  state.field.setAttribute('aria-expanded', 'false');
  state.field.removeAttribute('aria-activedescendant');
  state.index = -1;
}

function clearJourney() {
  routeVersion++;
  map.legs = [];
  updateMapKey([]);
  map.focus = -1;
  results.hidden = true;
  hasResults = false;
  map.render();
}

function updatePins(fit) {
  map.pins = fields.map(id => states[id].place);
  if (fit && !map.live) map.fit();
  else map.render();
}

function choose(id, place, fit = true) {
  const state = states[id];
  clearTimeout(state.timer);
  state.request?.abort();
  state.place = { point: place.point, name: place.name };
  state.field.value = place.name;
  close(state);
  clearJourney();
  updatePins(fit);
  if (ready) status(null);
}

function options(state, rows, includeAddressSearch) {
  state.index = -1;
  state.field.removeAttribute('aria-activedescendant');
  const all = rows.map(place => ({ label: place.name, detail: place.detail || place.zh || modeNames[place.mode],
    select: () => choose(state.id, place) }));
  if (includeAddressSearch) all.push({ label: 'Search Hong Kong addresses', select: () => suggestions(state, true) });
  state.options = all;
  state.hasAddressAction = includeAddressSearch;
  state.list.replaceChildren(...all.map((item, i) => {
    const row = node('li', item.label);
    row.id = `${state.id}-option-${i}`;
    row.setAttribute('role', 'option');
    row.setAttribute('aria-selected', 'false');
    if (item.detail && item.detail !== item.label) row.append(node('small', item.detail));
    row.addEventListener('pointerdown', event => event.preventDefault());
    row.addEventListener('click', item.select);
    return row;
  }));
  state.list.hidden = all.length === 0;
  state.field.setAttribute('aria-expanded', String(all.length > 0));
}

async function suggestions(state, remote = false) {
  clearTimeout(state.timer);
  state.request?.abort();
  const q = state.field.value.trim();
  if (!q || state.place) { close(state); return; }
  const point = coordinate(q);
  if (point) { options(state, [point], false); return; }
  const controller = new AbortController();
  state.request = controller;
  try {
    const rows = await api(`/api/search?${new URLSearchParams({ q, places: remote ? '1' : '0' })}`, { signal: controller.signal });
    if (state.field.value.trim() !== q || document.activeElement !== state.field) return;
    options(state, rows, !remote);
    if (remote && rows.length === 0) status('No matching place. Try another name or choose a map pin.', 'error');
  } catch (error) {
    if (error.name !== 'AbortError' && remote) status(error.message, 'error');
  }
}

for (const state of Object.values(states)) {
  state.field.addEventListener('input', () => {
    state.place = null;
    state.request?.abort();
    clearJourney();
    updatePins(false);
    close(state);
    clearTimeout(state.timer);
    if (state.field.value.trim()) state.timer = setTimeout(() => suggestions(state), 200);
  });
  state.field.addEventListener('focus', () => { if (!state.place && state.field.value) suggestions(state); });
  state.field.addEventListener('blur', () => close(state));
  state.field.addEventListener('keydown', event => {
    if (event.key === 'Escape') { close(state); return; }
    if (event.key === 'Enter' && !state.list.hidden) {
      event.preventDefault();
      if (state.index >= 0) state.options[state.index].select();
      else if (state.hasAddressAction) suggestions(state, true);
      else state.options[0]?.select();
      return;
    }
    if (!['ArrowDown', 'ArrowUp'].includes(event.key) || state.list.hidden) return;
    event.preventDefault();
    const direction = event.key === 'ArrowDown' ? 1 : -1;
    const count = state.options.length;
    state.index = state.index === -1 ? (direction === 1 ? 0 : count - 1) : (state.index + direction + count) % count;
    const active = state.list.children[state.index];
    for (const row of state.list.children) row.setAttribute('aria-selected', String(row === active));
    state.field.setAttribute('aria-activedescendant', active.id);
    active.scrollIntoView({ block: 'nearest' });
  });
}

function pickMode(id) {
  picking = id;
  map.canvas.classList.toggle('picking', Boolean(id));
  $('map-prompt').hidden = !id;
  if (id) $('map-prompt').textContent = id === 'start' ? 'Click the map to set your start' : 'Click the map to set your destination';
  for (const key of fields) $(`pick-${key}`).setAttribute('aria-pressed', String(key === id));
}

for (const id of fields) $(`pick-${id}`).addEventListener('click', () => {
  pickMode(picking === id ? null : id);
  if (picking && matchMedia('(max-width: 740px)').matches) map.canvas.scrollIntoView({ block: 'nearest' });
});
$('swap').addEventListener('click', () => {
  const { start, end } = states;
  for (const state of [start, end]) { clearTimeout(state.timer); state.request?.abort(); close(state); }
  [start.place, end.place] = [end.place, start.place];
  [start.field.value, end.field.value] = [end.field.value, start.field.value];
  clearJourney();
  updatePins(false);
});

const transferValues = Array(6).fill('6');
function updateWalkInputs() {
  for (const label of $('walk-fields').querySelectorAll('.transfer')) label.remove();
  for (let i = 1; i <= Number($('changes').value); i++) {
    const label = node('label', `Interchange ${i}`, 'transfer');
    const input = node('input');
    input.id = `transfer-${i}`;
    input.type = 'number'; input.min = '0'; input.max = '30'; input.required = true; input.value = transferValues[i - 1];
    input.addEventListener('input', () => { transferValues[i - 1] = input.value; });
    label.htmlFor = input.id;
    label.append(input);
    $('walk-fields').append(label);
  }
}
$('changes').addEventListener('change', updateWalkInputs);
updateWalkInputs();
$('walk-fields').addEventListener('input', clearJourney);
$('changes').addEventListener('change', clearJourney);
function updateDepartureInput() {
  const scheduled = departureMode.value === 'scheduled';
  $('departure-fields').hidden = !scheduled;
  departureInput.disabled = !scheduled;
  if (scheduled && !departureInput.value) departureInput.value = new Date(Date.now() + 8 * 3600000).toISOString().slice(0, 16);
}
departureMode.addEventListener('change', () => {
  updateDepartureInput();
  clearJourney();
});
departureInput.addEventListener('input', clearJourney);
updateDepartureInput();

async function selected(state) {
  if (state.place) return state.place;
  const text = state.field.value.trim();
  if (!text) { state.field.focus(); throw new Error(`Choose ${state.id === 'start' ? 'a start' : 'a destination'}.`); }
  const point = coordinate(text);
  if (point) { choose(state.id, point); return state.place; }
  const checkSelection = () => {
    if (state.field.value.trim() !== text) throw new Error('The endpoint changed during search. Find the route again.');
  };
  const recent = await api(`/api/search?${new URLSearchParams({ q: text })}`);
  checkSelection();
  const exact = recent.find(place => [place.name, place.zh, place.simplified, ...(place.aliases ?? [])].some(name => name?.toLowerCase() === text.toLowerCase()));
  if (exact) { choose(state.id, exact); return state.place; }
  const choices = await api(`/api/search?${new URLSearchParams({ q: text, places: '1' })}`);
  checkSelection();
  if (choices.length === 1) { choose(state.id, choices[0]); return state.place; }
  state.field.focus();
  state.request?.abort();
  if (choices.length) options(state, choices, false);
  throw new Error(choices.length ? `Select a matching ${state.id === 'start' ? 'start' : 'destination'} from the list.` : 'No match. Enter Hong Kong coordinates or place a pin on the map.');
}

function prettyTime(minutes) {
  const rounded = Math.round(minutes);
  return minutes > 0 && !rounded ? '<1 min' : `${rounded} min`;
}

const fareText = price => price == null ? 'Fare unavailable' : `HK$${price.toFixed(2)}`;
const hkt = new Intl.DateTimeFormat('en-HK', { timeZone: 'Asia/Hong_Kong', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
const hktDate = new Intl.DateTimeFormat('en-HK', { timeZone: 'Asia/Hong_Kong', weekday: 'short', month: 'short', day: 'numeric', year: 'numeric' });
const changeText = count => count === 0 ? 'Direct' : `${count} interchange${count === 1 ? '' : 's'}`;
const journeyTime = journey => `${journey.unknownWaits ? 'At least ' : ''}${prettyTime(journey.minutes)}`;
const serviceWarning = 'Some services may not run at this time.';

function swatch(element, { color, secondary }) {
  element.style.setProperty('--service-swatch', secondary ? `linear-gradient(90deg, ${color} 50%, ${secondary} 50%)` : color);
}

function legName(leg, style) {
  return [style.name, leg.mode !== 'ferry' && leg.service].filter(Boolean).join(' ');
}

function serviceBadge(leg, style) {
  const badge = node('span', legName(leg, style),
    leg.mode === 'ferry' ? 'leg-badge ferry' : 'leg-badge');
  swatch(badge, style);
  return badge;
}

function updateMapKey(legs, styles) {
  const key = $('map-key');
  for (const item of key.querySelectorAll('.key-transit')) item.remove();
  legs.forEach((leg, index) => {
    if (leg.mode === 'walk') return;
    const style = styles[index];
    const item = node('span', undefined, 'key-transit');
    const marker = node('i');
    swatch(marker, style);
    item.append(marker, legName(leg, style));
    key.append(item);
  });
}

function showOptions(result) {
  const title = node('div', undefined, 'options-header');
  const heading = node('div');
  heading.append(node('h2', `${result.options.length} route option${result.options.length === 1 ? '' : 's'}`),
    node('p', result.scheduledOnly ? `Depart ${hktDate.format(result.departureAt)} at ${hkt.format(result.departureAt)} HKT`
      : `Checked at ${hkt.format(result.computedAt)} HKT`));
  title.append(heading);
  if (!result.scheduledOnly) {
    const refresh = node('button', 'Refresh arrivals', 'refresh-arrivals');
    refresh.type = 'button';
    refresh.addEventListener('click', () => $('planner').requestSubmit());
    title.append(refresh);
  }
  const choices = node('div', undefined, 'route-options');
  const detail = node('div');
  const buttons = [];
  const styles = result.options.map(option => journeyLegStyles(option.legs));
  const choose = (option, index) => {
    selectedOption = option.signature;
    buttons.forEach((button, i) => button.setAttribute('aria-pressed', String(i === index)));
    showJourney(option, styles[index], detail, result.departureAt ?? result.computedAt);
  };
  result.options.forEach((option, index) => {
    const button = node('button', undefined, 'route-option');
    button.type = 'button';
    const trips = node('span', undefined, 'route-services');
    trips.append(...option.legs.flatMap((leg, i) => leg.mode === 'walk' ? [] : [serviceBadge(leg, styles[index][i])]));
    const stats = [journeyTime(option), fareText(option.fare), changeText(option.changes)];
    if (option.districts) stats.push(`${option.districtsPartial ? 'At least ' : ''}${option.districtCount} district${option.districtCount === 1 ? '' : 's'}`);
    button.append(trips, node('span', stats.join(' · '), 'route-stat'));
    if (option.unavailable) button.append(node('span', serviceWarning, 'route-warning'));
    button.addEventListener('click', () => choose(option, index));
    choices.append(button);
    buttons.push(button);
  });
  results.replaceChildren(title, choices, detail);
  if (result.limited) detail.before(node('p', 'The search reached its time limit. Additional routes may be available.', 'search-limit'));
  results.hidden = false;
  hasResults = true;
  const index = Math.max(0, result.options.findIndex(option => option.signature === selectedOption));
  choose(result.options[index], index);
}

function showJourney(journey, styles, destination, departureAt) {
  map.focus = -1;
  const departureDay = hktDate.format(departureAt);
  const journeyClock = value => {
    const day = hktDate.format(value);
    const time = hkt.format(value);
    return day === departureDay ? time : `${day} ${time}`;
  };
  const summary = node('div', undefined, 'result-head');
  const title = node('div');
  title.append(node('h2', journeyTime(journey)), node('p', `${prettyTime(journey.walking)} walk · ${prettyTime(journey.riding)} ride · ${prettyTime(journey.waiting)} known wait`));
  if (journey.unknownWaits) title.append(node('p', `Waiting time unavailable at ${journey.unknownWaits === 1 ? 'one boarding stop' : `${journey.unknownWaits} boarding stops`}.`));
  else title.append(node('p', `Estimated arrival ${journeyClock(journey.arrivalAt)} HKT`));
  if (journey.unavailable) title.append(node('p', serviceWarning, 'route-warning'));
  if (journey.districts?.length) title.append(node('p', journey.districts.join(' · '), 'journey-districts'));
  if (journey.districtsPartial) title.append(node('p', 'Part of this route has no published alignment. The district count is a minimum.', 'route-warning'));
  summary.append(title, node('small', fareText(journey.fare)));
  const list = node('ol', undefined, 'legs');
  journey.legs.forEach((leg, index) => {
    const walking = leg.mode === 'walk';
    const item = node('li');
    const details = node('details');
    const label = node('summary');
    const target = node('span', walking ? walkNames[leg.kind] : leg.to.name);
    if (leg.arrivals?.length) {
      const arrivals = node('span', undefined, 'leg-arrivals');
      arrivals.setAttribute('aria-label', 'Next arrivals you can board');
      for (const { time, kind } of leg.arrivals) {
        const entry = node('time', `${journeyClock(time)} ${kind}`, 'leg-arrival');
        entry.dateTime = new Date(time).toISOString();
        arrivals.append(entry);
      }
      target.append(arrivals);
    }
    if (leg.mayNotRun) target.append(node('small', 'May not run at this time', 'route-warning'));
    label.append(serviceBadge(leg, styles[index]), target, node('time', prettyTime(leg.minutes + (leg.waitMinutes ?? 0))));
    const description = node('div', undefined, 'leg-detail');
    description.append(node('div', `From ${leg.from.name}`), node('div', `To ${leg.to.name}`));
    if (walking) description.append(node('div', `${Math.round(leg.metres)} m`));
    else {
      const instructions = [leg.operator, leg.headsign && `toward ${leg.headsign}`, `${leg.via.length - 1} stop${leg.via.length === 2 ? '' : 's'}`, leg.note].filter(Boolean);
      description.append(node('div', instructions.join(' · ')));
      if (leg.mode === 'ferry' && !leg.line.length) description.append(node('div', 'The map shows the ferry’s piers. A sailing line is unavailable.'));
      const boarding = leg.boardAt && `${leg.arrivalKind === 'live' ? 'Board' : 'Estimated boarding'} ${journeyClock(leg.boardAt)} HKT · ${prettyTime(leg.waitMinutes)} wait`;
      if (leg.mayNotRun) description.append(node('div', 'The timetable lists no departure within three hours of reaching this stop.', 'route-warning'));
      description.append(node('div', boarding || 'Boarding time unavailable'), node('div', `${prettyTime(leg.minutes)} on board · ${fareText(leg.fare)}`));
      if (leg.via.length > 2) {
        const via = node('ol');
        for (const stop of leg.via.slice(1, -1)) via.append(node('li', stop.name));
        description.append(via);
      }
    }
    details.append(label, description);
    details.addEventListener('toggle', () => {
      if (details.open) map.focus = index;
      else if (map.focus === index) map.focus = -1;
      map.render();
    });
    item.append(details); list.append(item);
  });
  destination.replaceChildren(summary, list);
  map.legs = journey.legs.map((leg, index) => ({ ...leg, style: styles[index] }));
  updateMapKey(journey.legs, styles);
  if (!map.live) map.fit();
}

const reasons = {
  'outside-walking-network': 'One of your pins is too far from a mapped pedestrian path. Try an entrance or a nearby street.',
  'no-origin-stop': 'No eligible boarding stop is within your walking limit at the start.',
  'no-destination-stop': 'No eligible arrival stop is within your walking limit at the destination.',
  'search-limited': 'The search reached its time limit before finding a route. Try a shorter walking limit or fewer interchanges.',
  'no-route': 'No journey fits these limits while avoiding Strategic Routes. Try allowing more walking or interchanges.'
};
$('planner').addEventListener('submit', async event => {
  event.preventDefault();
  if (busy || !ready) return;
  const walks = [...$('walk-fields').querySelectorAll('input')];
  const invalid = walks.find(input => !input.validity.valid);
  if (invalid) {
    invalid.closest('details').open = true;
    invalid.reportValidity();
    return;
  }
  if (!departureInput.reportValidity()) return;
  const departure = departureInput.disabled ? undefined : departureInput.value;
  busy = true;
  submit.disabled = true;
  const refresh = hasResults;
  if (!refresh) clearJourney();
  status(refresh ? 'Refreshing options and arrivals…' : 'Finding eligible journeys…');
  let version;
  try {
    const start = await selected(states.start);
    const end = await selected(states.end);
    if (states.start.place !== start || states.end.place !== end || departure !== (departureInput.disabled ? undefined : departureInput.value)) return;
    version = routeVersion;
    const [access, egress, ...transfers] = [...$('walk-fields').querySelectorAll('input')].map(input => input.valueAsNumber);
    const selectedSort = $('ranking').value;
    const journey = await api('/api/plan', { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ start, end, access, egress, transfers, sort: selectedSort, departure }) });
    if (version !== routeVersion) return;
    if ($('ranking').value !== selectedSort) {
      queueMicrotask(() => $('planner').requestSubmit());
      return;
    }
    if (journey.reason) { clearJourney(); status(reasons[journey.reason], 'error'); }
    else { status(null); showOptions(journey); }
  } catch (error) {
    if (version === undefined || version === routeVersion) status(error.message, 'error');
  } finally {
    busy = false;
    submit.disabled = false;
  }
});

$('ranking').addEventListener('change', () => { if (hasResults) $('planner').requestSubmit(); });

$('zoom-in').addEventListener('click', () => map.scale(1));
$('zoom-out').addEventListener('click', () => map.scale(-1));
$('map-home').addEventListener('click', () => map.fit());
$('show-roads').addEventListener('change', event => { map.showRoads = event.target.checked; map.render(); });
$('about').addEventListener('click', () => $('data-dialog').showModal());

$('load-cross-boundary').addEventListener('click', async () => {
  const button = $('load-cross-boundary');
  const output = $('cross-boundary-results');
  button.disabled = true;
  output.textContent = 'Loading departures…';
  try {
    const rows = await api('/api/ferries/departures');
    if (!rows.length) { output.textContent = 'No upcoming departures in the feed.'; return; }
    const list = node('ul', undefined, 'ferry-departure-list');
    for (const row of rows) {
      const item = node('li');
      item.append(node('strong', `${hktDate.format(row.time)} ${hkt.format(row.time)} HKT · ${row.destination}`),
        node('div', [row.terminal, row.berth && `Berth ${row.berth}`, row.operator, row.status].filter(Boolean).join(' · ')));
      list.append(item);
    }
    output.replaceChildren(list);
  } catch {
    output.textContent = 'The feed is unavailable here. Open the Marine Department departure board below.';
  } finally {
    button.disabled = false;
    button.textContent = 'Refresh departures';
  }
});

submit.disabled = true;
api('/api/status').then(data => {
  ready = data.ready;
  if (!ready) {
    status('Route data needs to be prepared. Run npm run setup and restart Jetlag.', 'muted');
    $('coverage').textContent = 'There is no local route snapshot yet.';
    return;
  }
  submit.disabled = false;
  const modes = Object.entries(data.stats).filter(([, count]) => count.usable).map(([mode]) => modeNames[mode]);
  $('coverage').textContent = `Snapshot prepared ${new Date(data.prepared).toLocaleDateString()}. Available modes: ${modes.join(', ')}.`;
  if (data.stats.ferry?.routes) {
    $('ferry-coverage').textContent = `Ferry coverage includes ${data.stats.ferry.routes} local route IDs and service variants.`;
    $('ferry-coverage').hidden = false;
  }
  if (data.sources?.walking) {
    $('walking-source').textContent = `Walking data from ${data.sources.walking}.`;
    $('walking-source').hidden = false;
  }
  status(null);
}).catch(error => status(staticSite ? error.message : 'Could not reach the Jetlag server.', 'error'));
api('/api/roads').then(roads => { map.roads = roads; map.render(); }).catch(() => {});
