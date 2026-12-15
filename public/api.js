export const staticSite = document.querySelector('meta[name="jetlag-static"]') !== null;
const gameOrigin = staticSite ? document.querySelector('meta[name="jetlag-game-api"]')?.content : '';
export const gameEnabled = !staticSite || Boolean(gameOrigin);

export async function gameApi(action, { token, method = 'GET', data } = {}) {
  const headers = {};
  if (token) headers.Authorization = `Bearer ${token}`;
  if (data !== undefined) headers['Content-Type'] = 'application/json';
  const response = await fetch(`${gameOrigin ?? ''}/api/game/${action}`, {
    method, headers, body: data === undefined ? undefined : JSON.stringify(data),
    signal: AbortSignal.timeout(method === 'GET' ? 8000 : 25000)
  });
  const result = await response.json();
  if (!response.ok) throw Object.assign(new Error(result.error || 'The live game request failed.'), { status: response.status });
  return result;
}

let worker;
let workerError;
let nextId = 0;
const pending = new Map();

function requestWorker() {
  if (worker) return worker;
  worker = new Worker(new URL('../static/planner-worker.mjs', import.meta.url), { type: 'module' });
  worker.addEventListener('message', ({ data: { id, result, error } }) => {
    const request = pending.get(id);
    if (!request) return;
    request.finish();
    if (error) request.reject(new Error(error));
    else request.resolve(result);
  });
  worker.addEventListener('error', () => {
    workerError = new Error('The route planner could not start. Reload the page to try again.');
    for (const request of pending.values()) {
      request.finish();
      request.reject(workerError);
    }
  });
  return worker;
}

export async function api(path, options) {
  if (!staticSite) {
    const response = await fetch(path, options);
    const data = await response.json();
    if (!response.ok) throw new Error(data.error || 'Request failed');
    return data;
  }
  if (workerError) throw workerError;
  const signal = options?.signal;
  signal?.throwIfAborted();
  const planner = requestWorker();
  const id = ++nextId;
  return new Promise((resolve, reject) => {
    const abort = () => { finish(); reject(signal.reason); };
    const finish = () => {
      pending.delete(id);
      signal?.removeEventListener('abort', abort);
    };
    pending.set(id, { resolve, reject, finish });
    signal?.addEventListener('abort', abort, { once: true });
    planner.postMessage({ id, path, body: options?.body });
  });
}
