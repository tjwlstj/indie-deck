// Built CLI, temporary launcher home, disposable loopback server only.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';

const cli = fileURLToPath(new URL('../packages/cli/dist/index.js', import.meta.url));
const home = await fs.mkdtemp(path.join(os.tmpdir(), 'indiedeck-service-cli-'));
process.env.INDIEDECK_HOME = home;
process.env.INDIEDECK_DISABLE_UPDATES = '1';
const hits = [];
let mode = 'ok';
const server = http.createServer((req, res) => {
  hits.push([req.method, req.url, req.headers.authorization, req.headers.cookie, req.headers['content-length']]);
  if (mode === 'cancel') {
    // Windows cannot deliver SIGINT via child.kill(). Emit the same event to
    // the in-process CLI only after its request has reached our server.
    process.emit('SIGINT');
    return;
  }
  res.setHeader('Content-Type', 'application/json');
  if (mode === 'redirect') res.writeHead(302, { Location: '/fixture-private' });
  if (mode === 'auth') res.writeHead(401);
  const models = mode === 'empty' ? [] : [{ name: 'fixture-private:model' }];
  res.end(JSON.stringify(req.url === '/api/tags' ? { models } : { status: 'ok', detail: 'fixture-private' }));
});
let invocations = 0;
const childEnv = { ...process.env };
async function run(args, expected = 0, prefix = []) {
  invocations++;
  const output = await promisify(execFile)(process.execPath, [cli, ...prefix, 'local-service', ...args], {
    windowsHide: true, timeout: 12000, encoding: 'utf8', env: childEnv,
  }).catch(error => error);
  assert.doesNotMatch(output.stdout + output.stderr, /fixture-private|cli\.localService\./);
  assert.equal(output.code ?? 0, expected, output.stdout + output.stderr);
  return args.includes('--json') ? JSON.parse(output.stdout) : output.stdout + output.stderr;
}

try {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = 'http://127.0.0.1:' + server.address().port;
  // A proxy request to this same fixture would carry an absolute URL, failing
  // the origin-relative request assertions below. Never use a system proxy.
  Object.assign(childEnv, {
    NODE_USE_ENV_PROXY: '1', HTTP_PROXY: address, http_proxy: address, NO_PROXY: '', no_proxy: '',
  });
  const ollama = ['ollama', address];
  const llama = ['llama.cpp', address.replace('127.0.0.1', 'localhost')];
  for (const locale of ['ko', 'en']) {
    const lang = ['--locale', locale];
    assert.match(await run(['--help', ...lang]), /--check/);
    assert.match(await run([...ollama, ...lang]), locale === 'ko' ? /미리보기/ : /Preview/);
    const preview = await run([...llama, '--dry-run', '--json', ...lang]);
    assert.equal(preview.ok, true);
    assert.equal(preview.plan.url, address + '/health');
    assert.equal(preview.result, undefined);
  }
  for (const extra of [['--dry-run'], ['--check'], ['--check=false'], ['--chek'], ['--yes'], ['--trace'],
    ['--locale'], ['--help'], ['--version'], ['--locale=ko', '--locale=en'], ['-j'], ['--no-color', '--color'],
    ['--select-host=melonmod'], ['extra']]) {
    assert.equal((await run([...ollama, '--check', '--json', ...extra], 2)).ok, false);
  }
  for (const args of [['ollama'], ['fixture-private', address], ['ollama', address + '/?token=fixture-private'],
    ['ollama', address.replace('127.0.0.1', 'fixture-private@127.0.0.1')]]) {
    assert.equal((await run([...args, '--check', '--json'], 2)).ok, false);
  }
  for (const prefix of [['--locale'], ['--chek']]) {
    assert.equal((await run([address + '/fixture-private', '--json'], 2, prefix)).reason, 'arguments');
  }
  assert.equal((await run([...ollama, '--json'], 0, ['--locale', 'en', '--no-color'])).plan.origin, address);
  assert.equal(hits.length, 0);
  for (const [args, response, status] of [[ollama, 'ok', 'compatible'], [llama, 'ok', 'compatible'],
    [ollama, 'empty', 'empty'], [llama, 'redirect', 'redirect'], [ollama, 'auth', 'auth']]) {
    mode = response;
    const compatible = status === 'compatible';
    const report = await run(['--check', ...args, '--json'], compatible ? 0 : 1);
    assert.equal(report.ok, compatible);
    assert.equal(report.result.status, status);
    if (args === ollama && compatible) assert.equal(report.result.modelCount, 1);
    assert.deepEqual(hits.splice(0), [['GET', args === ollama ? '/api/tags' : '/health', undefined, undefined, undefined]]);
  }
  mode = 'ok';
  for (const locale of ['ko', 'en']) {
    const text = await run([...ollama, '--check', '--locale', locale]);
    assert.match(text, locale === 'ko' ? /모델 수 1/ : /Models reported 1/);
    assert.equal(hits.splice(0).length, 1);
  }

  const { main, parseArgs } = await import('../packages/cli/dist/index.js');
  const other = parseArgs(['--name', 'local-service', 'mods', 'add', 'game']);
  assert.equal(other.command, 'mods');
  assert.equal(other.flags.name, 'local-service');
  assert.equal(parseArgs(['--chek', 'local-service', 'install']).command, 'local-service');
  assert.equal(parseArgs(['--check', 'local-service', 'install']).command, 'local-service');
  const listeners = process.listenerCount('SIGINT');
  const output = [];
  const log = console.log;
  mode = 'cancel';
  try {
    console.log = text => output.push(text);
    assert.equal(await main(['local-service', ...ollama, '--check', '--json']), 130);
  } finally { console.log = log; }
  assert.deepEqual(JSON.parse(output.join('')).result, { status: 'cancelled' });
  assert.equal(process.listenerCount('SIGINT'), listeners);
  assert.equal(hits.length, 1);
  assert.deepEqual(await fs.readdir(home), []);
  console.log('[local-service] Passed ' + invocations + ' CLI runs plus in-process SIGINT. No game, model or saved config used.');
} finally {
  server.close();
  server.closeAllConnections();
  await fs.rm(home, { recursive: true, force: true });
}
