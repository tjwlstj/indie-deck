// Only the built CLI runs. Both mock PE files contain headers and padding.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const cli = fileURLToPath(new URL('../packages/cli/dist/index.js', import.meta.url));
const root = await fs.mkdtemp(path.join(os.tmpdir(), 'indiedeck-service-plan-'));
const env = {
  ...process.env, INDIEDECK_HOME: root, INDIEDECK_REGISTRY: root, INDIEDECK_DISABLE_UPDATES: '1',
  OLLAMA_HOST: 'fixture-private', OLLAMA_ORIGINS: 'fixture-private', LLAMA_ARG_MODEL: 'fixture-private',
};
// A caught attempt is still a failure, even if the preview returned normally.
const guard = 'data:text/javascript,' + encodeURIComponent([
  "import cp from 'node:child_process'; import net from 'node:net';",
  "import {syncBuiltinESMExports} from 'node:module';",
  "let attempted = false; const block = () => {attempted = true; throw Error('Unexpected runtime action');};",
  "for (const key of ['spawn','spawnSync','exec','execSync','execFile','execFileSync','fork']) cp[key] = block;",
  'net.Socket.prototype.connect = net.Server.prototype.listen = globalThis.fetch = block;',
  "syncBuiltinESMExports(); process.on('exit', () => {if (attempted) process.exitCode = 80;});",
].join('\n'));
let calls = 0;
function run(args, code = 0, prefix = []) {
  calls++;
  const child = spawnSync(process.execPath, ['--import', guard, cli, ...prefix, 'service-launch', ...args], {
    windowsHide: true, env, timeout: 10000, encoding: 'utf8',
  });
  if (child.error) throw child.error;
  const text = child.stdout + child.stderr;
  assert.doesNotMatch(text, /fixture-private|cli\.serviceLaunch\./);
  assert.equal(child.status, code, text);
  if (!args.includes('--json')) return text;
  const reply = JSON.parse(child.stdout);
  if (code) assert.deepEqual(Object.keys(reply).sort(), ['ok', 'reason']);
  assert.equal(reply.ok, code === 0);
  return reply;
}
const snapshot = async () => Promise.all((await fs.readdir(root)).sort().map(async name => {
  const file = path.join(root, name);
  const info = await fs.lstat(file);
  return [name, info.ino, info.mtimeMs, await fs.readFile(file)];
}));

try {
  const ollama = path.join(root, 'ollama.exe');
  const llama = path.join(root, 'llama-server.exe');
  const model = path.join(root, '임시 모델.gguf');
  const exe = Buffer.alloc(1024);
  exe.writeUInt16LE(0x5a4d);
  exe.writeUInt32LE(0x80, 0x3c);
  exe.writeUInt32LE(0x4550, 0x80);
  exe.writeUInt16LE(0x8664, 0x84);
  exe.writeUInt16LE(1, 0x86);
  exe.writeUInt16LE(0xf0, 0x94);
  exe.writeUInt16LE(0x22, 0x96);
  exe.writeUInt16LE(0x20b, 0x98);
  const gguf = Buffer.alloc(128);
  gguf.write('GGUF');
  gguf.writeUInt32LE(3, 4);
  gguf.writeBigUInt64LE(1n, 8);
  gguf.writeBigUInt64LE(1n, 16);
  await fs.writeFile(ollama, exe);
  await fs.writeFile(llama, exe);
  await fs.writeFile(model, gguf);
  await fs.writeFile(path.join(root, 'engines.json'), 'fixture-private-registry');
  await fs.writeFile(path.join(root, 'config.json'), 'fixture-private-settings');
  const before = await snapshot();
  const one = ['ollama', '11434', '--exe', ollama];
  const two = ['llama.cpp', '8080', '--exe', llama, '--model', model];
  for (const locale of ['ko', 'en']) {
    assert.match(run(['--help', '--locale', locale]), /--model/);
    if (process.platform === 'win32') {
      assert.match(run([...two, '--locale', locale]), locale === 'ko' ? /미리 봐요/ : /Preview/);
    }
  }
  if (process.platform === 'win32') {
    const first = run([...one, '--json']);
    assert.deepEqual(first, { ok: true, dryRun: true, plan: {
      provider: 'ollama', port: 11434, origin: 'http://127.0.0.1:11434', executable: ollama,
      cwd: root, args: ['serve'], env: { OLLAMA_HOST: '127.0.0.1:11434', OLLAMA_NO_CLOUD: '1', OLLAMA_NOPRUNE: '1' },
    } });
    assert.deepEqual(run([...one, '--dry-run', '--json']), first);
    const second = run([...two, '--json'], 0, ['--locale', 'ko']);
    assert.deepEqual(second, { ok: true, dryRun: true, plan: {
      provider: 'llama.cpp', port: 8080, origin: 'http://127.0.0.1:8080', executable: llama, cwd: root, model,
      args: ['--model', model, '--host', '127.0.0.1', '--port', '8080', '--offline', '--no-webui'], env: {},
    } });
    assert.equal(run([...one, '--model', model, '--json'], 2).reason, 'model');
    assert.equal(run([...two.slice(0, 4), '--json'], 2).reason, 'model');
    assert.equal(run(['ollama', '8080', '--exe', 'fixture-private', '--json'], 2).reason, 'executable');
  } else {
    assert.equal(run([...two, '--json'], 1).reason, 'unsupported');
  }
  assert.equal(run(['fixture-private', '80', '--exe', ollama, '--json'], 2).reason, 'provider');
  assert.equal(run(['ollama', '00', '--exe', ollama, '--json'], 2).reason, 'port');
  for (const extra of [['--run'], ['--check'], ['--start'], ['--yes'], ['--write'], ['--trace'],
    ['--exe', 'fixture-private'], ['--model=fixture-private'], ['--port', '9000'], ['--dry-run=false'],
    ['--dry-run', '--dry-run'], ['--env=fixture-private'], ['--help'], ['--version'], ['-j'],
    ['--no-color', '--color'], ['fixture-private']]) {
    assert.equal(run([...two, '--json', ...extra], 2).reason, 'arguments');
  }
  assert.equal(run(['fixture-private', '--json'], 2, ['--strat']).reason, 'arguments');
  assert.deepEqual(await snapshot(), before);
  console.log('[service-launch] Passed ' + calls + ' built CLI runs. No server, port probe or file changes.');
} finally {
  await fs.rm(root, { recursive: true, force: true, maxRetries: 3 });
}
