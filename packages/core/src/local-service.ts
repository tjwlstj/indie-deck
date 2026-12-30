import { Agent, request, type ClientRequest } from 'node:http';

/** One diagnostic GET to a service already started by the user. No game data. */
export type LocalServiceProvider = 'ollama' | 'llama.cpp';
export type LocalServicePlan = Readonly<{
  provider: LocalServiceProvider;
  origin: string;
  method: 'GET';
  path: '/api/tags' | '/health';
  url: string;
  timeoutMs: 3000;
  scope: 'existing-service';
  sendsText: false;
  sendsCredentials: false;
  startsProcess: false;
  stopsProcess: false;
  writesConfig: false;
  redirects: false;
}>;
export type LocalServicePreview =
  | { ok: true; plan: LocalServicePlan }
  | { ok: false; reason: 'address' | 'provider' };
export interface LocalServiceResult {
  status: 'compatible' | 'empty' | 'loading' | 'auth' | 'redirect' | 'unexpected' |
    'unreachable' | 'timeout' | 'cancelled' | 'large' | 'stale' | 'busy';
  modelCount?: number;
}

const limit = 256 * 1024;
// Possession of a serialized preview is never sufficient to make a request.
const destinations = new WeakMap<LocalServicePlan, { hostname: string; port: number }>();

export function previewLocalService(provider: unknown, origin: unknown): LocalServicePreview {
  if (provider !== 'ollama' && provider !== 'llama.cpp') return { ok: false, reason: 'provider' };
  // Check exact spellings before any URL parsing can normalize e.g. abbreviated
  // IPv4, embedded credentials, invisible characters or escaped hostnames.
  const match = typeof origin === 'string' && origin.length <= 40 &&
    /^http:\/\/(127\.0\.0\.1|localhost|\[::1\]):([1-9][0-9]{0,4})\/?$/.exec(origin);
  if (!match || Number(match[2]) > 65535) return { ok: false, reason: 'address' };
  const host = match[1] === 'localhost' ? '127.0.0.1' : match[1]!;
  const port = Number(match[2]);
  const base = `http://${host}:${port}`;
  const path = provider === 'ollama' ? '/api/tags' : '/health';
  const plan: LocalServicePlan = Object.freeze({
    provider, origin: base, method: 'GET', path, url: base + path, timeoutMs: 3000,
    scope: 'existing-service', sendsText: false, sendsCredentials: false, startsProcess: false,
    stopsProcess: false, writesConfig: false, redirects: false,
  });
  destinations.set(plan, { hostname: host === '[::1]' ? '::1' : '127.0.0.1', port });
  return { ok: true, plan };
}

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function classify(provider: LocalServiceProvider, code: number, bytes: Buffer): LocalServiceResult {
  // Only a protocol shape is confirmed. Never echo model names, server errors,
  // response bodies, installed versions or redirection destinations.
  try {
    const body: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
    if (record(body)) {
      if (code === 200 && Object.hasOwn(body, 'error')) return { status: 'unexpected' };
      if (provider === 'ollama' && code === 200 && Array.isArray(body.models) &&
          body.models.every(item => record(item) && typeof item.name === 'string' && item.name.trim())) {
        return { status: body.models.length ? 'compatible' : 'empty', modelCount: body.models.length };
      }
      if (provider === 'llama.cpp') {
        if (code === 200 && body.status === 'ok') return { status: 'compatible' };
        if (code === 503 && record(body.error) && body.error.code === 503 &&
            body.error.type === 'unavailable_error' && body.error.message === 'Loading model') return { status: 'loading' };
      }
    }
  } catch { /* Malformed or non-UTF-8 response. */ }
  return { status: 'unexpected' };
}

export async function checkLocalService(plan: LocalServicePlan, signal?: AbortSignal): Promise<LocalServiceResult> {
  const destination = destinations.get(plan);
  if (!destination) return { status: 'stale' };
  destinations.delete(plan);
  if (signal?.aborted) return { status: 'cancelled' };
  return new Promise<LocalServiceResult>((resolve) => {
    // Never consult a global proxy, cookies, DNS or redirect handler.
    const agent = new Agent({ keepAlive: false, maxSockets: 1 });
    let req: ClientRequest | undefined;
    let settled = false;
    const cancel = () => finish({ status: 'cancelled' });
    const timer = setTimeout(() => finish({ status: 'timeout' }), plan.timeoutMs);
    function finish(result: LocalServiceResult) {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', cancel);
      req?.destroy();
      agent.destroy();
      resolve(result);
    }
    signal?.addEventListener('abort', cancel, { once: true });
    try {
      req = request({
        ...destination, agent, method: plan.method, path: plan.path, maxHeaderSize: 16 * 1024,
        headers: { Accept: 'application/json', 'Accept-Encoding': 'identity', Connection: 'close' },
      }, response => {
        response.on('error', () => finish({ status: 'unexpected' }));
        const code = response.statusCode ?? 0;
        if (code >= 300 && code < 400) return finish({ status: 'redirect' });
        if (code === 401 || code === 403) return finish({ status: 'auth' });
        if (Number(response.headers['content-length']) > limit) return finish({ status: 'large' });
        if ((code !== 200 && !(code === 503 && plan.provider === 'llama.cpp')) ||
            !/^application\/json(?:\s*;\s*charset\s*=\s*(?:utf-8|"utf-8"))?$/i.test(response.headers['content-type'] ?? '') ||
            (response.headers['content-encoding'] ?? 'identity') !== 'identity') return finish({ status: 'unexpected' });
        let length = 0;
        const chunks: Buffer[] = [];
        response.on('data', (chunk: Buffer) => {
          if (settled) return;
          length += chunk.length;
          if (length > limit) return finish({ status: 'large' });
          chunks.push(chunk);
        });
        response.on('end', () => {
          if (!settled) finish(response.complete ? classify(plan.provider, code, Buffer.concat(chunks)) : { status: 'unexpected' });
        });
      });
      req.on('upgrade', (_response, socket) => { socket.destroy(); finish({ status: 'unexpected' }); });
      req.on('error', (err: NodeJS.ErrnoException) => finish({
        status: err.code === 'ETIMEDOUT' ? 'timeout' : err.code?.startsWith('HPE_') ? 'unexpected' : 'unreachable',
      }));
      req.end();
    } catch { finish({ status: 'unreachable' }); }
  });
}
