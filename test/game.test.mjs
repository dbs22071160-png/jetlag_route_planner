import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Readable } from 'node:stream';
import test from 'node:test';
import { openGameStore, openTursoGameStore } from '../src/game-store.mjs';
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
    assert.equal((await game.state(token)).teamId, null);
    await assert.rejects(game.claim(token, { district: 'Central', claimed: true, confirmed: true }), { status: 401 });
  } finally { game.close(); }
});

test('keeps accounts and confirmed claims in the same Turso database across API restarts', async () => {
  const db = new DatabaseSync(':memory:');
  const url = 'libsql://jetlag-test.turso.io';
  const token = 'database-token';
  const fetcher = async (endpoint, options) => {
    assert.equal(endpoint.href, 'https://jetlag-test.turso.io/v2/pipeline');
    assert.equal(options.method, 'POST');
    assert.equal(options.headers.Authorization, `Bearer ${token}`);
    const { requests } = JSON.parse(options.body);
    assert.deepEqual(requests.at(-1), { type: 'close' });
    const results = requests.map(({ type, stmt }) => {
      if (type === 'close') return { type: 'ok', response: { type } };
      assert.equal(type, 'execute');
      const parameters = (stmt.args ?? []).map(({ type, value }) => {
        if (type === 'null') return null;
        assert.equal(typeof value, 'string');
        return type === 'integer' ? Number(value) : value;
      });
      const records = db.prepare(stmt.sql).all(...parameters);
      const cols = Object.keys(records[0] ?? {}).map(name => ({ name }));
      const rows = records.map(record => cols.map(({ name }) => {
        const value = record[name];
        if (value === null) return { type: 'null' };
        return { type: typeof value === 'number' ? 'integer' : 'text', value: String(value) };
      }));
      return { type: 'ok', response: { type, result: { cols, rows } } };
    });
    return Response.json({ results });
  };

  try {
    const connect = () => openTursoGameStore({ url, token, fetcher }, ['Central']);
    const game = await connect();
    const server = app(null, undefined, { game, pagesOrigin: origin });
    const { body: team, status } = await request(server, 'register', { method: 'POST', data: credentials });
    assert.equal(status, 201);
    assert.equal(team.teamId, 1);
    const { status: claimed } = await request(server, 'claim', { method: 'PUT', token: team.token,
      data: { district: 'Central', claimed: true, confirmed: true } });
    assert.equal(claimed, 200);
    game.close();

    const restarted = app(null, undefined, { game: await connect() });
    const { body: state } = await request(restarted, 'state');
    assert.deepEqual(state, { teams: [{ id: 1, name: 'Jade' }], claims: [{ teamId: 1, district: 'Central' }], teamId: null });
    const { body: login } = await request(restarted, 'login', { method: 'POST', data: credentials });
    assert.equal(login.teamId, 1);
    assert.notEqual(login.token, team.token);
  } finally { db.close(); }
});

test('reports missing or unauthorized Turso credentials instead of opening a local database', async () => {
  const url = 'https://jetlag-test.turso.io';
  await assert.rejects(openTursoGameStore({ url }, []), /Set both TURSO_DATABASE_URL and TURSO_AUTH_TOKEN/);
  await assert.rejects(openTursoGameStore({ url: 'http://example.test', token: 'token' }, []), /TURSO_DATABASE_URL/);
  const denied = () => new Response(null, { status: 401 });
  await assert.rejects(openTursoGameStore({ url, token: 'invalid', fetcher: denied }, []), /HTTP 401/);
});
