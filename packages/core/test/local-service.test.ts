import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer, type IncomingHttpHeaders, type ServerResponse } from 'node:http';
import { test, type TestContext } from 'node:test';
import { checkLocalService, previewLocalService } from '../src/local-service.ts';

type Provider = 'ollama' | 'llama.cpp';
const privateText = 'fixture-private-모델-1059';
const tags = JSON.stringify({ models: [{ name: privateText }] });

function planFor(provider: Provider, origin: string) {
  const result = previewLocalService(provider, origin);
  assert.equal(result.ok, true);
  return result.plan;
}

// Only addresses allocated to this test's own HTTP server reach the transport.
async function localServer(t: TestContext, respond: (res: ServerResponse) => void, host: '127.0.0.1' | '::1' = '127.0.0.1') {
  const requests: { method?: string; url?: string; headers: IncomingHttpHeaders; bytes: number }[] = [];
  const server = createServer((req, res) => {
    const record = { method: req.method, url: req.url, headers: req.headers, bytes: 0 };
    requests.push(record);
    req.on('data', (chunk: Buffer) => { record.bytes += chunk.length; });
    req.once('end', () => respond(res));
  });
  server.listen(0, host);
  await once(server, 'listening');
  t.after(async () => {
    const closed = once(server, 'close');
    server.close();
    server.closeAllConnections();
    await closed;
  });
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const origin = (host === '::1' ? 'http://[::1]:' : 'http://127.0.0.1:') + address.port;
  return { requests, origin, plan: (provider: Provider = 'ollama') => planFor(provider, origin) };
}

test('local service previews normalize only literal loopback authorities and show the exact request scope', () => {
  for (const [input, origin] of [
    ['http://127.0.0.1:1', 'http://127.0.0.1:1'],
    ['http://localhost:11434/', 'http://127.0.0.1:11434'],
    ['http://[::1]:65535/', 'http://[::1]:65535'],
  ] as const) {
    for (const provider of ['ollama', 'llama.cpp'] as const) {
      const path = provider === 'ollama' ? '/api/tags' : '/health';
      assert.deepEqual(planFor(provider, input), {
        provider, origin, method: 'GET', path, url: origin + path, timeoutMs: 3000,
        scope: 'existing-service', sendsText: false, sendsCredentials: false, startsProcess: false,
        stopsProcess: false, writesConfig: false, redirects: false,
      });
    }
  }
});

test('local service previews reject unknown providers, ambiguous addresses and secret-bearing inputs without echoing them', () => {
  const origin = 'http://127.0.0.1:11434';
  const object = { toString() { throw new Error('Do not coerce input'); } };
  for (const provider of [null, undefined, object, ['ollama'], 'Ollama', 'llama', 'ollama ', privateText]) {
    assert.deepEqual(previewLocalService(provider, origin), { ok: false, reason: 'provider' });
  }
  for (const invalid of [
    null, undefined, object, [origin], 1234, '', 'localhost:11434', 'https://localhost:11434', 'HTTP://localhost:11434',
    'http://LOCALHOST:1', 'http://localhost.:1', 'http://localhost.example:80', 'http://127.0.0.1', 'http://127.0.0.1:',
    'http://127.0.0.1:0', 'http://127.0.0.1:0080', 'http://[::1]:65536', 'http://[::1]:+1', 'http://[::1%25eth0]:1',
    'http://127.1:1', 'http://127.0.0.2:1', 'http://0177.0.0.1:1', 'http://2130706433:1', 'http://0x7f000001:1',
    'http://[::ffff:127.0.0.1]:1', 'http://[0:0:0:0:0:0:0:1]:1', 'http://0.0.0.0:1', 'http://192.168.1.20:1',
    'http://user:' + privateText + '@localhost:1', 'http://%6cocalhost:1', 'http://@127.0.0.1:1', origin + '@localhost:1',
    ' ' + origin, origin + ' ', origin + '\n', origin + '\t', origin + '\0', origin + '//', origin + '/.', origin + '/api/tags',
    origin + '/%2e%2e', origin + '/?key=' + privateText, origin + '#', origin + '?', origin + '\\',
  ]) assert.deepEqual(previewLocalService('ollama', invalid), { ok: false, reason: 'address' });
});

test('local service preview and forged or serialized plans cannot send a request', async t => {
  const local = await localServer(t, res => res.end(tags));
  const plan = local.plan();
  for (const invalid of [
    structuredClone(plan), { ...plan, url: local.origin + '/other' }, { ...plan, method: 'POST' },
    { ...plan, sendsCredentials: true }, { ...plan, timeoutMs: 30000 }, null, {},
  ]) assert.deepEqual(await checkLocalService(invalid as typeof plan), { status: 'stale' });
  assert.equal(local.requests.length, 0);
});

test('local service connects to the literal IPv6 loopback without rewriting its authority', async t => {
  const local = await localServer(t, res => {
    res.setHeader('Content-Type', 'application/json');
    res.end(tags);
  }, '::1').catch((error: NodeJS.ErrnoException) => {
    if (!['EAFNOSUPPORT', 'EADDRNOTAVAIL', 'EPROTONOSUPPORT'].includes(error.code ?? '')) throw error;
    t.skip('IPv6 loopback is unavailable on this host');
  });
  if (!local) return;
  assert.deepEqual(await checkLocalService(local.plan()), { status: 'compatible', modelCount: 1 });
  assert.equal(local.requests.length, 1);
  assert.equal(local.requests[0]!.headers.host, local.origin.slice('http://'.length));
});

for (const provider of ['ollama', 'llama.cpp'] as const) {
  test('local service ' + provider + ' issues one bodyless GET and reports no model or service details', async t => {
    const response = provider === 'ollama' ? JSON.stringify({ models: [{ name: privateText }, { name: 'other' }] })
      : JSON.stringify({ status: 'ok', diagnostics: privateText });
    const bytes = Buffer.from(response);
    const split = bytes.indexOf(Buffer.from('모')) + 1;
    const local = await localServer(t, res => {
      res.writeHead(200, { 'Content-Type': 'application/json; charset=UTF-8' });
      res.write(bytes.subarray(0, split));
      setImmediate(() => res.end(bytes.subarray(split)));
    });
    const plan = planFor(provider, local.origin.replace('127.0.0.1', 'localhost') + '/');
    assert.equal(local.requests.length, 0);
    const pending = checkLocalService(plan);
    assert.deepEqual(await checkLocalService(plan), { status: 'stale' });
    assert.deepEqual(await pending,
      provider === 'ollama' ? { status: 'compatible', modelCount: 2 } : { status: 'compatible' });
    assert.deepEqual(await checkLocalService(plan), { status: 'stale' });
    assert.equal(local.requests.length, 1);
    const request = local.requests[0]!;
    assert.equal(request.method, 'GET');
    assert.equal(request.url, provider === 'ollama' ? '/api/tags' : '/health');
    assert.equal(request.bytes, 0);
    assert.equal(request.headers.host, local.origin.slice('http://'.length));
    assert.equal(request.headers.accept, 'application/json');
    assert.equal(request.headers['accept-encoding'], 'identity');
    for (const key of ['authorization', 'proxy-authorization', 'cookie', 'x-api-key', 'referer']) {
      assert.equal(request.headers[key], undefined);
    }
  });
}

const loading = JSON.stringify({ error: { code: 503, message: 'Loading model', type: 'unavailable_error' } });
const cases: [Provider, number, string | Buffer, string, string?][] = [
  ['ollama', 401, privateText, 'auth', 'text/plain'],
  ['llama.cpp', 403, privateText, 'auth', 'text/plain'],
  ['llama.cpp', 503, loading, 'loading'],
  ['llama.cpp', 503, loading.replace('Loading model', privateText), 'unexpected'],
  ['llama.cpp', 503, loading.replace('unavailable_error', 'other_error'), 'unexpected'],
  ['llama.cpp', 503, '{"status":"ok"}', 'unexpected'],
  ['ollama', 503, loading, 'unexpected'],
  ['llama.cpp', 200, tags, 'unexpected'],
  ['ollama', 200, '{"status":"ok"}', 'unexpected'],
  ['ollama', 200, '{"models":[{"name":"example"}],"error":"busy"}', 'unexpected'],
  ['llama.cpp', 200, '{"status":"ok","error":{"code":503}}', 'unexpected'],
  ['ollama', 200, tags, 'unexpected', 'text/html'],
  ['ollama', 200, tags, 'unexpected', 'application/json; charset=iso-8859-1'],
  ['ollama', 200, '<html>' + privateText + '</html>', 'unexpected'],
  ['ollama', 200, '{"models":[{"name":"one"},{}]}', 'unexpected'],
  ['ollama', 200, '{"models":[{"name":"  "}]}', 'unexpected'],
  ['ollama', 200, '{"models":[null]}', 'unexpected'],
  ['ollama', 200, '{"models":{}}', 'unexpected'],
  ['ollama', 200, Buffer.concat([Buffer.from('{"models":[{"name":"'), Buffer.from([255]), Buffer.from('"}]}')]), 'unexpected'],
];
for (const [index, [provider, status, body, expected, type]] of cases.entries()) {
  test('local service response ' + index + ' / ' + provider + ' HTTP ' + status + ' maps to ' + expected, async t => {
    const local = await localServer(t, res => {
      res.writeHead(status, { 'Content-Type': type ?? 'application/json' });
      res.end(body);
    });
    assert.deepEqual(await checkLocalService(local.plan(provider)), { status: expected });
    assert.equal(local.requests.length, 1);
  });
}

test('local service distinguishes an empty model list from a wrong endpoint', async t => {
  const local = await localServer(t, res => {
    res.setHeader('Content-Type', 'application/json');
    res.end('{"models":[]}');
  });
  assert.deepEqual(await checkLocalService(local.plan()), { status: 'empty', modelCount: 0 });
});

test('local service refuses even a same-origin redirect without following it', async t => {
  const local = await localServer(t, res => {
    res.writeHead(307, { Location: '/other?secret=fixture-only' });
    res.end();
  });
  assert.deepEqual(await checkLocalService(local.plan()), { status: 'redirect' });
  assert.equal(local.requests.length, 1);
});

for (const kind of ['missing MIME', 'compression', 'protocol upgrade']) {
  test('local service rejects ' + kind + ' even with a valid JSON shape', async t => {
    const local = await localServer(t, res => {
      if (kind === 'compression') res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Encoding': 'gzip' });
      if (kind === 'protocol upgrade') res.writeHead(101, { Connection: 'Upgrade', Upgrade: 'fixture' });
      res.end(tags);
    });
    assert.deepEqual(await checkLocalService(local.plan()), { status: 'unexpected' });
  });
}

test('local service accepts exactly 256 KiB of valid JSON including multibyte names', async t => {
  const local = await localServer(t, res => {
    res.setHeader('Content-Type', 'application/json; charset="utf-8"');
    res.end(tags + ' '.repeat(256 * 1024 - Buffer.byteLength(tags)));
  });
  assert.deepEqual(await checkLocalService(local.plan()), { status: 'compatible', modelCount: 1 });
});

for (const declared of [true, false]) test('local service caps ' + (declared ? 'declared' : 'chunked') + ' bytes at 256 KiB', async t => {
  const body = Buffer.concat([Buffer.from(tags), Buffer.alloc(256 * 1024 + 1 - Buffer.byteLength(tags), 32)]);
  const local = await localServer(t, res => {
    res.setHeader('Content-Type', 'application/json');
    if (declared) res.setHeader('Content-Length', Buffer.byteLength(body));
    res.write(body.subarray(0, 32));
    res.end(body.subarray(32));
  });
  assert.deepEqual(await checkLocalService(local.plan()), { status: 'large' });
});

test('local service cancels before sending and while receiving a partial reply', async t => {
  const controller = new AbortController();
  const local = await localServer(t, res => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.write('{"models":');
    setImmediate(() => controller.abort(new Error(privateText)));
  });
  const cancelled = local.plan();
  assert.deepEqual(await checkLocalService(cancelled, AbortSignal.abort(privateText)), { status: 'cancelled' });
  assert.deepEqual(await checkLocalService(cancelled), { status: 'stale' });
  assert.equal(local.requests.length, 0);
  const running = local.plan();
  assert.deepEqual(await checkLocalService(running, controller.signal), { status: 'cancelled' });
  assert.deepEqual(await checkLocalService(running), { status: 'stale' });
  assert.equal(local.requests.length, 1);
});

test('local service classifies a connection closed before headers without leaking transport errors', async t => {
  const local = await localServer(t, res => res.destroy());
  assert.deepEqual(await checkLocalService(local.plan()), { status: 'unreachable' });
});

test('local service deadline includes the response body', { timeout: 8000 }, async t => {
  const local = await localServer(t, res => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.write('{"models":');
  });
  assert.deepEqual(await checkLocalService(local.plan()), { status: 'timeout' });
  assert.equal(local.requests.length, 1);
});
