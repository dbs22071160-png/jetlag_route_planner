import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import test from 'node:test';
import { openGameStore } from '../src/game-store.mjs';
import { app } from '../src/server.mjs';

const origin = 'https://example.github.io';
const credentials = { login: 'jade-team', pin: '012345', name: 'Jade' };

function request(server, path, { method = 'GET', token, data, source = origin } = {}) {
  const req = Object.assign(Readable.from(data === undefined ? [] : [JSON.stringify(data)]), {
    method, url: `/api/game/${path}`, socket: { remoteAddress: '127.0.0.1' }, headers: {
      origin: source, 'content-type': 'application/json', authorization: token && `Bearer ${token}`
    }
  });
  return new Promise(resolve => {
    const headers = {};
    const res = {
      setHeader(name, value) { headers[name.toLowerCase()] = value; },
      writeHead(status, values) {
        this.status = status;
        for (const [name, value] of Object.entries(values)) this.setHeader(name, value);
      },
      end(value) { resolve({ status: this.status, headers, body: value && JSON.parse(value) }); }
    };
    server.emit('request', req, res);
  });
}

test('shares confirmed district claims across clients and persists independent team accounts on disk', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'jetlag-game-'));
  const file = join(directory, 'game.sqlite');
  const map = ['Central', 'Tuen Mun'];
  let game = openGameStore(file, map);
  try {
    let server = app(null, undefined, { game, pagesOrigin: origin });
    const register = data => request(server, 'register', { method: 'POST', data });
    const jade = await register(credentials);
    const coral = await register({ name: 'Coral', login: 'coral-team', pin: '654321' });
    assert.equal(jade.status, 201);
    assert.equal(coral.status, 201);
    assert.equal((await register({ ...credentials, login: 'different' })).status, 409);

    const board = () => request(server, 'state');
    const initial = await board();
    assert.equal(initial.headers['access-control-allow-origin'], origin);
    assert.equal(initial.headers['cache-control'], 'no-store');
    assert.deepEqual(initial.body, { teams: [{ id: 1, name: 'Jade' }, { id: 2, name: 'Coral' }], claims: [], teamId: null });
    const preflight = await request(server, 'claim', { method: 'OPTIONS' });
    assert.equal(preflight.status, 204);
    assert.match(preflight.headers['access-control-allow-headers'], /Authorization/);
    const otherOrigin = await request(server, 'state', { source: 'https://elsewhere.example' });
    assert.equal(otherOrigin.headers['access-control-allow-origin'], undefined);

    const claim = (token, data = {}) => request(server, 'claim', {
      method: 'PUT', token, data: { district: 'Central', claimed: true, confirmed: true, ...data }
    });
    assert.equal((await claim(undefined)).status, 401);
    assert.equal((await claim(jade.body.token, { confirmed: false })).status, 400);
    assert.equal((await claim(jade.body.token, { district: 'Unknown' })).status, 400);
    assert.deepEqual((await board()).body.claims, []);
    await Promise.all([claim(jade.body.token), claim(jade.body.token), claim(coral.body.token, { teamId: 1 })]);
    assert.deepEqual((await board()).body.claims, [{ teamId: 1, district: 'Central' }, { teamId: 2, district: 'Central' }]);
    await claim(jade.body.token, { teamId: 2, claimed: false });
    assert.deepEqual((await board()).body.claims, [{ teamId: 2, district: 'Central' }]);

    game.close();
    game = openGameStore(file, map);
    server = app(null, undefined, { game });
    assert.deepEqual((await board()).body.claims, [{ teamId: 2, district: 'Central' }]);
    const login = await request(server, 'login', { method: 'POST', data: { ...credentials, login: 'JADE-TEAM' } });
    assert.equal(login.body.teamId, 1);
    assert.notEqual(login.body.token, jade.body.token);
    await request(server, 'logout', { method: 'POST', token: login.body.token });
    assert.equal((await claim(login.body.token)).status, 401);
  } finally {
    game.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test('requires exactly six digits, throttles failed logins across addresses and expires sessions', async () => {
  let time = 0;
  const game = openGameStore(':memory:', ['Central'], { now: () => time });
  try {
    await assert.rejects(game.register({ ...credentials, pin: '12345' }, 'a'), { status: 400 });
    await assert.rejects(game.register({ ...credentials, pin: 123456 }, 'a'), { status: 400 });
    const { token } = await game.register(credentials, 'a');
    for (let i = 0; i < 6; i++) {
      await assert.rejects(game.login({ ...credentials, pin: '000000' }, `a${i}`), { status: 401 });
    }
    await assert.rejects(game.login(credentials, 'c'), { status: 429 });
    time += 16 * 60_000;
    assert.equal((await game.login(credentials, 'c')).teamId, 1);
    time += 8 * 24 * 60 * 60_000;
    assert.equal(game.state(token).teamId, null);
    assert.throws(() => game.claim(token, { district: 'Central', claimed: true, confirmed: true }), { status: 401 });
  } finally { game.close(); }
});
