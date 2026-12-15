import { DistrictIndex } from '../src/districts.mjs';
import { gameApi, gameEnabled } from './api.js';

const tokenKey = 'jetlag.game.session';
const sandboxKey = 'jetlag.sandbox.claims';
const $ = id => document.getElementById(id);
const color = index => `hsl(${Math.round((156 + index * 137.5) % 360)} 84% 65%)`;

export async function loadGame(map) {
  const response = await fetch(new URL('./game-map.json', import.meta.url));
  if (!response.ok) throw new Error('Could not load the Japanorama HK layers.');
  const source = await response.json();
  const districts = new DistrictIndex(source);
  const names = districts.features.map(feature => feature.name).sort((a, b) => a.localeCompare(b));
  const select = $('district-select');
  const sandboxSelect = $('sandbox-district-select');
  const sandboxPanel = $('sandbox-districts');
  const sandboxClaim = $('sandbox-claim-district');
  const marker = $('map-district');
  const dialog = $('claim-dialog');
  const claimButton = $('claim-district');
  const teamForm = $('team-form');
  const teamName = $('team-name');
  const login = $('team-login');
  const pin = $('team-pin');

  let state = { teams: [], claims: [], teamId: null };
  let token;
  try { token = sessionStorage.getItem(tokenKey); } catch { /* A session can also live in memory. */ }
  let registering = false;
  let busy = false;
  let revision = 0;
  let pendingRefresh = 0;
  let pendingClaim;
  const sandboxClaims = new Set();
  try {
    const saved = JSON.parse(sessionStorage.getItem(sandboxKey));
    if (Array.isArray(saved)) for (const name of saved) if (names.includes(name)) sandboxClaims.add(name);
  } catch { /* Keep planned claims in memory if storage is unavailable. */ }

  map.gameLayers = source.layers;
  map.sandboxClaims = sandboxClaims;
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
  for (const name of names) {
    select.add(new Option(name, name));
    sandboxSelect.add(new Option(name, name));
  }

  function setToken(value) {
    token = value;
    try {
      if (value) sessionStorage.setItem(tokenKey, value);
      else sessionStorage.removeItem(tokenKey);
    } catch { /* Storage restrictions allow a session until reload. */ }
  }

  function message(id, text) {
    const element = $(id);
    if (element.textContent !== text) element.textContent = text;
    element.hidden = !text;
  }

  function mine() {
    return state.teams.find(team => team.id === state.teamId);
  }

  function owners(district) {
    return state.claims.filter(claim => claim.district === district);
  }

  function ownerNames(claims) {
    return state.teams.filter(team => claims.some(claim => claim.teamId === team.id)).map(team => team.name);
  }

  function selectedField() {
    return map.live ? select : sandboxSelect;
  }

  function renderMap() {
    const district = selectedField().value;
    const visible = map.visibleGameLayers.has(divisions);
    map.selectedDistrict = district;
    marker.textContent = district;
    marker.hidden = !district || !visible;
    $('live-claims-key').hidden = !visible || !map.districtOwners.size;
    $('planned-claims-key').hidden = !visible || !sandboxClaims.size;
    map.render();
  }

  function renderDistrict() {
    const claims = owners(select.value);
    const teamNames = ownerNames(claims);
    const claimed = claims.some(claim => claim.teamId === state.teamId);
    $('district-unlocks').hidden = !select.value;
    $('district-owners').textContent = teamNames.length ? `Unlocked by ${teamNames.join(', ')}`
      : 'No teams have unlocked this district.';
    claimButton.hidden = !state.teamId;
    claimButton.disabled = busy;
    claimButton.textContent = claimed ? 'Release district' : 'Claim district';
  }

  function renderSandboxDistrict() {
    const district = sandboxSelect.value;
    const teamNames = ownerNames(owners(district));
    const planned = sandboxClaims.has(district);
    $('sandbox-district-actions').hidden = !district;
    const liveClaims = teamNames.length ? `Live claims by ${teamNames.join(', ')}` : 'No live claims for this district.';
    message('sandbox-district-owners', $('live-board').hidden ? '' : liveClaims);
    sandboxClaim.textContent = planned ? 'Remove planned claim' : 'Plan claim';
    sandboxClaim.classList.toggle('planned', planned);
    renderMap();
  }

  function renderBoard() {
    const colors = new Map();
    const totals = new Map();
    const districtOwners = new Map();
    for (const [index, team] of state.teams.entries()) colors.set(team.id, color(index));
    for (const { district, teamId } of state.claims) {
      if (!colors.has(teamId)) continue;
      if (!districtOwners.has(district)) districtOwners.set(district, []);
      districtOwners.get(district).push(colors.get(teamId));
      totals.set(teamId, (totals.get(teamId) ?? 0) + 1);
    }
    map.districtOwners = districtOwners;
    $('no-teams').hidden = Boolean(state.teams.length);
    $('team-list').replaceChildren(...state.teams.map(team => {
      const item = document.createElement('li');
      const swatch = document.createElement('i');
      const count = document.createElement('small');
      const total = totals.get(team.id) ?? 0;
      swatch.style.backgroundColor = colors.get(team.id);
      count.textContent = `${total} ${total === 1 ? 'district' : 'districts'}`;
      item.append(swatch, team.name, count);
      return item;
    }));
    const team = mine();
    $('signed-in-team').textContent = team ? `Signed in as ${team.name}` : '';
    $('team-session').hidden = !team;
    teamForm.hidden = Boolean(team);
    renderDistrict();
    renderSandboxDistrict();
  }

  function apply(next) {
    if (token && !next.teamId) {
      setToken(null);
      message('auth-message', 'Your session expired. Sign in again to update your districts.');
    }
    state = { teams: next.teams, claims: next.claims, teamId: next.teamId };
    $('live-board').hidden = false;
    message('game-status', '');
    message('sandbox-live-status', '');
    renderBoard();
  }

  function errorText(error, fallback) {
    return error.status ? error.message : fallback;
  }

  async function refresh() {
    if (!gameEnabled || document.hidden || busy || pendingRefresh) return;
    const request = ++revision;
    pendingRefresh = request;
    try {
      const next = await gameApi('state', { token });
      if (request === revision) apply(next);
    } catch (error) {
      if (request === revision) {
        message('game-status', errorText(error, 'The live game is temporarily unavailable. Reconnecting…'));
        message('sandbox-live-status', 'Live claims are temporarily unavailable. Reconnecting…');
      }
    } finally {
      if (pendingRefresh === request) pendingRefresh = 0;
    }
  }

  function lock(value) {
    busy = value;
    $('team-submit').disabled = value;
    $('team-mode').disabled = value;
    $('team-logout').disabled = value;
    claimButton.disabled = value;
    if (value) {
      revision++;
      pendingRefresh = 0;
    }
  }

  function choose(field, name) {
    field.value = name;
    if (name) {
      map.visibleGameLayers.add(divisions);
      layerToggles[divisions].checked = true;
    }
    renderDistrict();
    renderSandboxDistrict();
  }

  select.addEventListener('change', () => choose(select, select.value));
  sandboxSelect.addEventListener('change', () => choose(sandboxSelect, sandboxSelect.value));
  marker.addEventListener('click', () => {
    if (!map.live) sandboxPanel.open = true;
    selectedField().focus();
  });
  sandboxClaim.addEventListener('click', () => {
    const district = sandboxSelect.value;
    if (map.live || !district) return;
    if (!sandboxClaims.delete(district)) sandboxClaims.add(district);
    try { sessionStorage.setItem(sandboxKey, JSON.stringify([...sandboxClaims])); }
    catch { /* This tab can keep the plan in memory. */ }
    renderSandboxDistrict();
  });
  function setRegistering(value) {
    registering = value;
    $('team-name-field').hidden = !registering;
    teamName.required = registering;
    teamName.disabled = !registering;
    $('team-submit').textContent = registering ? 'Create team' : 'Sign in';
    $('team-mode').textContent = registering ? 'Back to sign in' : 'Create a team';
    pin.autocomplete = registering ? 'new-password' : 'current-password';
    pin.value = '';
  }

  $('team-mode').addEventListener('click', () => {
    setRegistering(!registering);
    message('auth-message', '');
    (registering ? teamName : login).focus();
  });

  teamForm.addEventListener('submit', async event => {
    event.preventDefault();
    if (busy || !map.live) return;
    lock(true);
    message('auth-message', '');
    try {
      const next = await gameApi(registering ? 'register' : 'login', { method: 'POST',
        data: { name: teamName.value, login: login.value, pin: pin.value } });
      setToken(next.token);
      teamForm.reset();
      setRegistering(false);
      apply(next);
    } catch (error) {
      message('auth-message', errorText(error, 'Could not reach the live game. Try again.'));
    } finally {
      pin.value = '';
      lock(false);
    }
  });

  $('team-logout').addEventListener('click', async () => {
    if (busy || !map.live) return;
    lock(true);
    try {
      const next = await gameApi('logout', { token, method: 'POST' });
      setToken(null);
      message('auth-message', '');
      apply(next);
    } catch {
      setToken(null);
      state.teamId = null;
      renderBoard();
      message('auth-message', 'Signed out in this tab. The server could not end the session.');
    } finally { lock(false); }
  });

  claimButton.addEventListener('click', () => {
    const team = mine();
    if (!map.live || busy || !team || !select.value) return;
    const claimed = !owners(select.value).some(claim => claim.teamId === team.id);
    pendingClaim = { district: select.value, claimed, confirmed: true };
    $('claim-title').textContent = claimed ? 'Confirm district claim' : 'Confirm district release';
    $('claim-description').textContent = claimed ? `Claim ${select.value} for ${team.name}?` : `Release ${select.value} for ${team.name}?`;
    $('confirm-claim').textContent = claimed ? 'Confirm claim' : 'Confirm release';
    message('claim-error', '');
    dialog.showModal();
  });
  $('cancel-claim').addEventListener('click', () => dialog.close());
  dialog.addEventListener('cancel', event => { if (busy) event.preventDefault(); });
  dialog.addEventListener('close', () => { pendingClaim = undefined; });
  $('claim-form').addEventListener('submit', async event => {
    event.preventDefault();
    if (!map.live || busy || !pendingClaim || !dialog.open) return;
    lock(true);
    $('confirm-claim').disabled = true;
    $('cancel-claim').disabled = true;
    try {
      apply(await gameApi('claim', { token, method: 'PUT', data: pendingClaim }));
      dialog.close();
    } catch (error) {
      if (error.status === 401) {
        setToken(null);
        state.teamId = null;
        renderBoard();
        dialog.close();
        message('auth-message', error.message);
      } else {
        message('claim-error', errorText(error, 'Could not confirm the update. Try again.'));
      }
    } finally {
      $('confirm-claim').disabled = false;
      $('cancel-claim').disabled = false;
      lock(false);
    }
  });
  document.addEventListener('visibilitychange', refresh);
  window.addEventListener('focus', refresh);

  sandboxPanel.hidden = false;
  if (gameEnabled) {
    message('sandbox-live-status', 'Loading live claims…');
    setInterval(refresh, 5000);
  } else {
    message('game-status', 'This site needs a shared backend to show the live game. Journey planning is available in Sandbox.');
    message('sandbox-live-status', 'Connect a game backend to see live claims here.');
  }
  return {
    updateView() {
      if (!map.live && dialog.open && !busy) dialog.close();
      refresh();
      renderMap();
    },
    pick(point) {
      if (!map.visibleGameLayers.has(divisions) || (map.live && $('live-board').hidden)) return;
      const [name] = districts.names(districts.point(point));
      if (!name) return;
      if (!map.live) sandboxPanel.open = true;
      choose(selectedField(), name);
    }
  };
}
