// Exit a real worker at a specific DLL replacement point. Use only inert
// files and an isolated data directory. No actual game binaries are loaded.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs/promises';
import * as modules from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { modListenGuard } from './mod-ipc.mjs';

const repo = fileURLToPath(new URL('../../', import.meta.url));
const worker = path.join(repo, 'packages/core/test/fixtures/mod-concurrency.ts');
export const pauses = ['opened', 'write', 'renamed', 'publish', 'emptyReceipt', 'published'];
export const offlineInstallGuard = 'data:text/javascript,' + encodeURIComponent([
  "import cp from 'node:child_process'; import net from 'node:net';",
  "import {syncBuiltinESMExports} from 'node:module';",
  "let attempted = false; const block = () => {attempted = true; throw Error('Unexpected runtime action');};",
  "for (const key of ['spawn','spawnSync','exec','execSync','execFile','execFileSync','fork']) cp[key] = block;",
  'net.Socket.prototype.connect = globalThis.fetch = block;',
  modListenGuard('block'),
  "syncBuiltinESMExports(); process.on('exit', () => {if (attempted) process.exitCode = 80;});",
].join('\n'));

export function installFixtureEnv(parent, home) {
  return {
    SystemRoot: process.env.SystemRoot, TMPDIR: parent, TEMP: parent, TMP: parent,
    HOME: home, USERPROFILE: home, INDIEDECK_HOME: home, INDIEDECK_DISABLE_UPDATES: '1',
    INDIEDECK_REGISTRY: path.join(repo, 'registry'), INDIEDECK_LOCALES: path.join(repo, 'locales'),
  };
}

async function write(file, bytes) {
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, bytes, { flag: 'wx' });
}

export async function createStoppedInstall(parent, loader, pause) {
  const { hosts, ini, interrupted, layout } = await import('../../packages/core/test/fixtures/mod-concurrency.ts');
  assert.ok(path.isAbsolute(parent) && Object.hasOwn(hosts, loader) && pauses.includes(pause));
  const root = await fs.mkdtemp(path.join(parent, 'indiedeck-mod-pair-'));
  const job = { loader, pause, actor: 'right', game: 'one', action: 'install', name: 'Paper' };
  const files = layout(root, job);
  const exe = Buffer.alloc(512);
  exe.writeUInt16LE(0x5a4d); exe.writeUInt32LE(0x80, 0x3c);
  exe.writeUInt32LE(0x4550, 0x80); exe.writeUInt16LE(0x8664, 0x84);
  await fs.mkdir(files.home, { recursive: true });
  await write(path.join(root, '.owner'), String(process.pid));
  for (const [rel, data] of Object.entries({
    'Game.exe': exe, 'UnityPlayer.dll': 'stub', 'Game_Data/globalgamemanagers': '2021.3.16f1',
    'Game_Data/Managed/Assembly-CSharp.dll': 'inert', 'BepInEx/core/BepInEx.dll': 'stub',
    'MelonLoader/net35/MelonLoader.dll': 'stub', [hosts[loader].plugin]: 'translator',
    'Saves/game.sav': 'save', 'arialuni_sdf_u2021': 'atlas', 'AutoTranslator/Translation/ko/Text/User.txt': 'manual',
  })) await write(path.join(files.game, rel), data);
  await write(files.ini, ini);
  await write(files.target, 'original');
  await write(files.source, 'installed');

  const child = spawn(process.execPath, ['--experimental-strip-types', '--import', offlineInstallGuard, worker, '--mod-pair'], {
    cwd: root, env: installFixtureEnv(parent, files.home), stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
    timeout: 35_000, windowsHide: true,
  });
  let stderr = '';
  child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
  const closed = once(child, 'close').then(([code]) => code);
  async function wait(message, phase) {
    const reply = once(child, 'message', { signal: AbortSignal.timeout(15_000) });
    child.send(message);
    const [result] = await Promise.race([reply, closed.then(code => {
      throw new Error('Installation worker exited before ' + phase + ' with ' + code + '\n' + stderr);
    })]);
    assert.equal(result.phase, phase);
  }
  try {
    await wait(job, 'approved');
    await wait('continue', pause);
    child.send('interrupt');
    assert.equal(await closed, interrupted);
    if (stderr) assert.match(stderr, /^\(node:\d+\) ExperimentalWarning: Type Stripping is an experimental feature and might change at any time\r?\n\(Use `node --trace-warnings \.\.\.` to show where the warning was created\)\r?\n$/);
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill();
    await closed;
  }
  return { root, ...files };
}

// Only in a disposable CLI child. Bind a test scanner to this exact backup,
// require one check, and leave all process/network operations blocked.
const commands = new URL('../../packages/cli/dist/commands.js', import.meta.url).href;
let bound = false, scanTarget;
export function resolve(specifier, context, next) {
  if (specifier !== '@indiedeck/core' || context.parentURL !== commands) return next(specifier, context);
  const core = new URL('../../packages/core/dist/index.js', import.meta.url).href;
  const src = 'export * from ' + JSON.stringify(core) + '; import { bindScanner } from ' + JSON.stringify(import.meta.url) +
    '; export const createSecurityScanner = bindScanner();';
  return { shortCircuit: true, url: 'data:text/javascript,' + encodeURIComponent(src) };
}
export function bindScanner() {
  bound = true;
  return () => ({ scanTarget });
}

export async function probeInstallRestore(parentPid, backup, result) {
  const root = process.cwd();
  const game = path.join(root, 'one');
  assert.equal(process.ppid, parentPid);
  assert.equal(path.dirname(root), path.resolve(os.tmpdir()));
  assert.match(path.basename(path.dirname(root)), /^indiedeck-mod-installations-[a-zA-Z0-9]+$/);
  assert.match(path.basename(root), /^indiedeck-mod-pair-[a-zA-Z0-9]+$/);
  assert.equal(await fs.readFile(path.join(root, '.owner'), 'utf8'), String(parentPid));
  assert.equal(process.env.INDIEDECK_HOME, path.join(root, 'right/home'));
  assert.match(backup, /^\.indiedeck\/backups\/[^/\\]+\/(?:BepInEx\/plugins|Mods)\/Paper\.dll$/);
  assert.ok(['clean', 'wrong', 'attention', 'not-checked', 'missing-version'].includes(result));
  const original = path.join(game, backup);
  assert.equal(await fs.realpath(original), original);
  if (modules.registerHooks) modules.registerHooks({ resolve });
  else modules.register(import.meta.url);
  await import(commands);
  assert.ok(bound);
  let calls = 0;
  scanTarget = async file => {
    calls++;
    assert.equal(file, original);
    assert.equal(await fs.realpath(file), original);
    const stat = await fs.lstat(file);
    assert.ok(stat.isFile() && stat.nlink === 1 && stat.size === 8);
    const bytes = await fs.readFile(file);
    assert.deepEqual(bytes, Buffer.from('original'));
    return {
      provider: 'microsoft-defender', engineVersion: '1.0.0',
      signatureVersion: result === 'missing-version' ? undefined : '1.0.0',
      verdict: ['attention', 'not-checked'].includes(result) ? result : 'clean',
      fingerprint: { scope: 'file', files: 1, bytes: bytes.length,
        sha256: result === 'wrong' ? '0'.repeat(64) : createHash('sha256').update(bytes).digest('hex') },
    };
  };
  process.on('exit', () => { if (calls !== 1) process.exitCode = 87; });
}
