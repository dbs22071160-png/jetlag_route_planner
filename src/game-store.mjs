import { createHash, randomBytes, scrypt, timingSafeEqual } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { promisify } from 'node:util';
import { RequestError } from './journey-api.mjs';

const derive = promisify(scrypt);
const minute = 60_000;
const tokenHash = token => createHash('sha256').update(token).digest('hex');

const schema = [
  `CREATE TABLE IF NOT EXISTS teams (
    id INTEGER PRIMARY KEY, name TEXT NOT NULL, name_key TEXT NOT NULL UNIQUE,
    login TEXT NOT NULL UNIQUE, salt TEXT NOT NULL, verifier TEXT NOT NULL
  ) STRICT`,
  `CREATE TABLE IF NOT EXISTS sessions (
    token_hash TEXT PRIMARY KEY, team_id INTEGER NOT NULL REFERENCES teams(id), expires INTEGER NOT NULL
  ) STRICT`,
  `CREATE TABLE IF NOT EXISTS claims (
    team_id INTEGER NOT NULL REFERENCES teams(id), district TEXT NOT NULL, PRIMARY KEY (team_id, district)
  ) STRICT`,
  `CREATE TABLE IF NOT EXISTS auth_limits (
    key TEXT PRIMARY KEY, expires INTEGER NOT NULL, count INTEGER NOT NULL
  ) STRICT`
];

const sessionTeam = 'SELECT team_id FROM sessions WHERE token_hash = ? AND expires > ?';
const board = `SELECT
  (SELECT json_group_array(json_object('id', id, 'name', name)) FROM (SELECT id, name FROM teams ORDER BY id)) AS teams,
  (SELECT json_group_array(json_object('teamId', team_id, 'district', district))
    FROM (SELECT team_id, district FROM claims ORDER BY team_id, district)) AS claims,
  (${sessionTeam}) AS teamId`;

function credentials(input) {
  const login = typeof input.login === 'string' ? input.login.trim().toLowerCase() : '';
  if (!/^[a-z0-9][a-z0-9._-]{2,31}$/.test(login) || typeof input.pin !== 'string' || !/^[0-9]{6}$/.test(input.pin)) {
    throw new RequestError(400, 'Enter a valid login name and a six-digit password.');
  }
  return { login, pin: input.pin };
}

export function openGameStore(filename, districts, options) {
  const db = new DatabaseSync(filename);
  db.exec('PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000; PRAGMA foreign_keys = ON;');
  db.exec(schema.join(';'));
  const statements = new Map();
  const execute = (sql, ...args) => {
    if (!statements.has(sql)) statements.set(sql, db.prepare(sql));
    return statements.get(sql).all(...args);
  };
  return createGameStore(execute, () => db.close(), districts, options);
}

export async function openTursoGameStore({ url, token, fetcher = fetch }, districts, options) {
  if (!url || !token) throw new Error('Set both TURSO_DATABASE_URL and TURSO_AUTH_TOKEN to use Turso for the live game.');
  const base = new URL(url.replace(/^(libsql|turso):\/\//, 'https://'));
  if (base.protocol !== 'https:' || base.username || base.password || base.pathname !== '/' || base.search || base.hash) {
    throw new Error('TURSO_DATABASE_URL must be the Turso database URL.');
  }
  const endpoint = new URL('/v2/pipeline', base);

  async function pipeline(statements) {
    const response = await fetcher(endpoint, {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(7000),
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ requests: [...statements.map(stmt => ({ type: 'execute', stmt })), { type: 'close' }] })
    });
    if (!response.ok) throw new Error(`The Turso database returned HTTP ${response.status}.`);
    const { results } = await response.json();
    if (results?.length !== statements.length + 1 || results.some(result => result.type !== 'ok')) {
      throw new Error('Turso could not execute the game database query. Check that the database token has write access.');
    }
    return results.slice(0, -1).map(result => result.response.result);
  }

  await pipeline(schema.map(sql => ({ sql })));
  const execute = async (sql, ...args) => {
    const typed = args.map(value => value === null ? { type: 'null' } :
      { type: typeof value === 'number' ? 'integer' : 'text', value: String(value) });
    const [{ cols, rows }] = await pipeline([{ sql, args: typed }]);
    return rows.map(row => Object.fromEntries(row.map(({ type, value }, i) => [cols[i].name,
      type === 'null' ? null : type === 'integer' ? Number(value) : value])));
  };
  return createGameStore(execute, () => {}, districts, options);
}

function createGameStore(execute, close, districts, { now = Date.now, pepper = '' } = {}) {
  const allowed = new Set(districts);
  const dummySalt = randomBytes(16).toString('hex');
  let pendingHashes = 0;

  async function hash(pin, salt) {
    if (pendingHashes >= 4) throw new RequestError(503, 'Sign-in is busy. Try again shortly.');
    pendingHashes++;
    try { return await derive(`${pin}:${pepper}`, salt, 32, { N: 32768, r: 8, p: 3, maxmem: 64 * 1024 ** 2 }); }
    finally { pendingHashes--; }
  }

  async function limit(key, maximum, window) {
    const time = now();
    await execute('DELETE FROM auth_limits WHERE expires <= ?', time);
    const [{ count }] = await execute(`
      INSERT INTO auth_limits VALUES (?, ?, 1) ON CONFLICT (key)
      DO UPDATE SET count = count + 1 RETURNING count
    `, key, time + window);
    if (count > maximum) throw new RequestError(429, 'Too many attempts. Wait a few minutes and try again.');
  }

  async function issue(team) {
    const time = now();
    const token = randomBytes(32).toString('base64url');
    await execute('DELETE FROM sessions WHERE expires <= ?', time);
    await execute('INSERT INTO sessions VALUES (?, ?, ?)', tokenHash(token), team.id, time + 7 * 24 * 60 * minute);
    return { token, ...await state(token) };
  }

  async function state(token) {
    const [{ teams, claims, teamId }] = await execute(board, token ? tokenHash(token) : null, now());
    return { teams: JSON.parse(teams), claims: JSON.parse(claims), teamId };
  }

  return {
    state,
    async register(input, address) {
      const { login, pin } = credentials(input);
      const name = typeof input.name === 'string' ? input.name.normalize('NFKC').trim() : '';
      if (!name || name.length > 40 || /[\p{Cc}\p{Cf}]/u.test(name)) throw new RequestError(400, 'Enter a team name of up to 40 characters.');
      await limit(`register:${address}`, 30, 60 * minute);
      const salt = randomBytes(16).toString('hex');
      const verifier = await hash(pin, salt);
      const [team] = await execute(`
        INSERT INTO teams (name, name_key, login, salt, verifier) VALUES (?, ?, ?, ?, ?)
        ON CONFLICT DO NOTHING RETURNING id, name
      `, name, name.toLowerCase(), login, salt, verifier.toString('hex'));
      if (!team) throw new RequestError(409, 'That team name or login name is already in use.');
      return issue(team);
    },
    async login(input, address) {
      const { login, pin } = credentials(input);
      await limit(`address:${address}`, 120, 15 * minute);
      await limit(`login:${login}`, 6, 15 * minute);
      const [team] = await execute('SELECT id, name, salt, verifier FROM teams WHERE login = ?', login);
      const actual = await hash(pin, team?.salt ?? dummySalt);
      const expected = team ? Buffer.from(team.verifier, 'hex') : Buffer.alloc(32);
      if (!timingSafeEqual(actual, expected) || !team) throw new RequestError(401, 'The login name or password is incorrect.');
      await execute('DELETE FROM auth_limits WHERE key = ?', `login:${login}`);
      return issue(team);
    },
    async logout(token) {
      if (token) await execute('DELETE FROM sessions WHERE token_hash = ?', tokenHash(token));
      return state(null);
    },
    async claim(token, { district, claimed, confirmed }) {
      const session = token ? tokenHash(token) : null;
      const time = now();
      const [team] = session ? await execute(sessionTeam, session, time) : [];
      if (!team) throw new RequestError(401, 'Sign in to update your team’s districts.');
      if (!allowed.has(district) || typeof claimed !== 'boolean' || confirmed !== true) {
        throw new RequestError(400, 'Select a valid district and confirm the change.');
      }
      if (claimed) {
        await execute(`INSERT INTO claims (team_id, district)
          SELECT team_id, ? FROM sessions WHERE token_hash = ? AND expires > ? ON CONFLICT DO NOTHING`,
        district, session, now());
      } else {
        await execute(`DELETE FROM claims WHERE district = ? AND team_id = (${sessionTeam})`, district, session, now());
      }
      return state(token);
    },
    close
  };
}
