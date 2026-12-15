import { DistrictIndex } from '../src/districts.mjs';

const storageKey = 'jetlag.japanorama.teams.v1';
const $ = id => document.getElementById(id);
const color = index => `hsl(${Math.round((156 + index * 137.5) % 360)} 84% 65%)`;

function restore(names) {
  try {
    const saved = JSON.parse(localStorage.getItem(storageKey));
    const teams = Array.isArray(saved?.teams) ? saved.teams.filter(name => typeof name === 'string' && name.length <= 40) : [];
    const unlocks = {};
    for (const name of names) {
      const owners = saved?.unlocks?.[name];
      if (Array.isArray(owners)) unlocks[name] = owners.filter(owner => teams.includes(owner));
    }
    return { teams, unlocks };
  } catch {
    return { teams: [], unlocks: {} };
  }
}

export async function loadGame(map) {
  const response = await fetch(new URL('./game-map.json', import.meta.url));
  if (!response.ok) throw new Error('Could not load the Japanorama HK layers.');
  const source = await response.json();
  const districts = new DistrictIndex(source);
  const names = districts.features.map(feature => feature.name).sort((a, b) => a.localeCompare(b));
  const state = restore(names);
  const panel = $('district-panel');
  const select = $('district-select');
  const marker = $('map-district');
  const input = $('team-name');
  map.gameLayers = source.layers;
  map.gameIcon = new Image();
  map.gameIcon.onload = () => map.render();
  map.gameIcon.src = source.icon;

  const layerToggles = source.layers.map((layer, index) => {
    const label = document.createElement('label');
    const check = document.createElement('input');
    check.type = 'checkbox';
    check.checked = map.visibleGameLayers.has(index);
    check.addEventListener('change', () => {
      if (check.checked) map.visibleGameLayers.add(index);
      else map.visibleGameLayers.delete(index);
      renderMap();
    });
    label.className = 'layer';
    label.append(check, layer.name);
    $('game-layers').append(label);
    return check;
  });
  const divisions = source.layers.findIndex(layer => layer.name === 'Divisions');
  for (const name of names) select.add(new Option(name, name));

  function save() {
    try { localStorage.setItem(storageKey, JSON.stringify(state)); }
    catch { $('team-note').textContent = 'Browser storage is unavailable. Teams and unlocks last until this page is refreshed.'; }
  }

  function renderMap() {
    map.districtOwners = new Map(Object.entries(state.unlocks).map(([name, owners]) => [name, owners.map(owner => color(state.teams.indexOf(owner)))]));
    map.selectedDistrict = select.value;
    marker.textContent = select.value;
    marker.hidden = !select.value || !map.visibleGameLayers.has(divisions);
    map.render();
  }

  function renderTeams() {
    const list = $('team-list');
    const selected = select.value;
    const owners = state.unlocks[selected] ?? [];
    list.hidden = state.teams.length === 0;
    $('district-unlocks').hidden = !selected || !state.teams.length;
    list.replaceChildren();
    const checks = $('team-checks');
    checks.replaceChildren();
    for (const [index, name] of state.teams.entries()) {
      const item = document.createElement('li');
      const swatch = document.createElement('i');
      swatch.style.backgroundColor = color(index);
      item.append(swatch, name);
      list.append(item);
      if (!selected) continue;
      const label = document.createElement('label');
      const check = document.createElement('input');
      check.type = 'checkbox';
      check.checked = owners.includes(name);
      check.addEventListener('change', () => {
        const next = new Set(state.unlocks[selected]);
        if (check.checked) next.add(name);
        else next.delete(name);
        state.unlocks[selected] = state.teams.filter(team => next.has(team));
        save();
        renderMap();
      });
      label.append(check, swatch.cloneNode(), name);
      checks.append(label);
    }
  }

  function choose(name) {
    select.value = name;
    if (name) {
      panel.open = true;
      map.visibleGameLayers.add(divisions);
      layerToggles[divisions].checked = true;
    }
    renderTeams();
    renderMap();
  }

  select.addEventListener('change', () => choose(select.value));
  marker.addEventListener('click', () => {
    panel.open = true;
    select.focus();
  });
  input.addEventListener('input', () => input.setCustomValidity(''));
  $('team-form').addEventListener('submit', event => {
    event.preventDefault();
    const name = input.value.trim();
    const key = value => value.normalize('NFKC').toLowerCase();
    if (!name || state.teams.some(team => key(team) === key(name))) {
      input.setCustomValidity(name ? 'This team already exists.' : 'Enter a team name.');
      input.reportValidity();
      return;
    }
    state.teams.push(name);
    input.value = '';
    save();
    renderTeams();
  });

  renderTeams();
  renderMap();
  panel.hidden = false;
  return point => {
    if (!map.visibleGameLayers.has(divisions)) return;
    const [name] = districts.names(districts.point(point));
    if (name) choose(name);
  };
}
