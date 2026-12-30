// Used only by check-mod-target-cli's child, with external processes and
// networking disabled. The scanner double accepts only the fixture's known
// Addon and Main bytes under the current recovery folder.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import fs from 'node:fs/promises';
import * as modules from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { Interface } from 'node:readline';
import { removalKey } from './mixed-removal-fault.mjs';

const commands = new URL('../../packages/cli/dist/commands.js', import.meta.url).href;
let loaded = false, scanTarget;
export function resolve(specifier, context, next) {
  if (specifier !== '@indiedeck/core' || context.parentURL !== commands) return next(specifier, context);
  const entry = new URL('../../packages/core/dist/index.js', import.meta.url).href;
  const module = 'export * from ' + JSON.stringify(entry) + ';import {fixtureScanner,installed} from ' +
    JSON.stringify(import.meta.url) + ';installed();export {fixtureScanner as createSecurityScanner};';
  return { shortCircuit: true, url: 'data:text/javascript,' + encodeURIComponent(module) };
}
export function installed() { loaded = true; }
export function fixtureScanner() { return { scanTarget }; }

export async function probeRestore(game, fault, prompt, parent) {
  const root = process.cwd(), home = path.join(root, 'profile');
  assert.equal(process.ppid, parent);
  assert.equal(path.dirname(root), path.resolve(os.tmpdir()));
  assert.match(path.basename(root), /^indiedeck-mod-target-[a-zA-Z0-9]+$/);
  assert.equal(path.dirname(game), root);
  assert.equal(process.env.INDIEDECK_HOME, home);
  for (const dir of [root, home, game]) assert.equal(await fs.realpath(dir), dir);
  if (modules.registerHooks) modules.registerHooks({ resolve });
  else modules.register(import.meta.url);
  // Fail before the CLI entry point if the bound test scanner is not loaded.
  await import(commands);
  assert.ok(loaded);

  let scans = 0, opens = 0, questions = 0;
  const mixed = path.basename(game).includes('-original-');
  const questionFault = fault === 'expired' || fault === 'collision';
  const storageFault = fault === 'EACCES' || fault === 'ENOSPC';
  const willScan = !!fault && !questionFault;
  const willOpen = storageFault || fault === 'clean';
  process.on('exit', () => {
    if (!loaded || scans !== (willScan ? (mixed ? 2 : 1) : 0) || opens !== Number(willOpen) ||
        questions !== Number(questionFault)) process.exitCode = 83;
  });
  scanTarget = async () => { scans++; throw Error('Unexpected fixture scan'); };
  if (!fault) return;
  assert.match(path.basename(game), /^mixed-(ko|en)-(addon|original)-(active|parked)$/);
  const marker = path.join(game, '.indiedeck/mod-removal.pending');
  const dir = path.join(home, 'mod-removals');
  for (const file of [marker, dir, path.join(game, 'Mods')]) assert.equal(await fs.realpath(file), file);
  const [token] = (await fs.readFile(marker, 'utf8')).split('\n');
  assert.match(token, /^[a-f0-9-]{36}$/);
  const payloads = mixed ? ['addon', 'modified'] : ['addon'];
  if (mixed && path.basename(game).startsWith('mixed-en-')) payloads.reverse();
  const ticket = path.join(dir, removalKey(game, token) + '.restore-0');
  const target = path.join(game, 'Mods/Addon.dll' + (!mixed && game.endsWith('-parked') ? '.disabled' : ''));
  const open = fs.open;
  fs.open = async (file, flags, ...args) => {
    if (file === ticket && flags === 'wx') {
      opens++;
      assert.equal(scans, payloads.length, 'Every copy must pass the scan before a restore ticket is written');
      if (fault !== 'clean') throw Object.assign(Error('fixture-private'), { code: fault });
    }
    return open(file, flags, ...args);
  };
  if (questionFault) {
    const question = Interface.prototype.question, now = Date.now;
    Interface.prototype.question = function (query, ...args) {
      if (query === prompt) {
        questions++;
        if (fault === 'expired') Date.now = () => now() + 60_000;
        else writeFileSync(target, 'fixture-private-late', { flag: 'wx' });
      }
      return question.call(this, query, ...args);
    };
  }
  scanTarget = async file => {
    const startedAt = new Date().toISOString();
    const index = payloads.length - 1 - scans;
    assert.equal(file, path.join(game, '.indiedeck/mod-recovery-' + token, index + '.bin'));
    assert.equal(await fs.realpath(file), file);
    const stat = await fs.lstat(file);
    assert.ok(stat.isFile() && stat.nlink === 1 && stat.size === payloads[index].length);
    const payload = await fs.readFile(file);
    assert.deepEqual(payload, Buffer.from(payloads[index]));
    if (mixed) {
      await assert.rejects(fs.lstat(target), { code: 'ENOENT' });
      assert.equal(await fs.readFile(path.join(game, 'Mods/Main.dll'), 'utf8'), 'original');
      await assert.rejects(fs.lstat(path.join(game, 'Mods/Main.dll.disabled')), { code: 'ENOENT' });
    }
    scans++;
    // Deny the last scan so partial approval can never pass as an all-clear.
    const result = index === 0 ? fault : 'clean';
    if (result === 'throw') throw Error('fixture-private');
    const sha256 = result === 'wrong' ? '0'.repeat(64) : createHash('sha256').update(payload).digest('hex');
    const verdict = ['attention', 'not-checked'].includes(result) ? result : 'clean';
    const scan = {
      provider: 'microsoft-defender', verdict, startedAt, completedAt: new Date().toISOString(),
      engineVersion: '1.0.0', signatureVersion: '1.0.0',
      fingerprint: { scope: 'file', sha256, files: 1, bytes: payload.length },
    };
    if (result === 'bad-provider') scan.provider = 'unknown';
    if (result === 'bad-engine') scan.engineVersion = 'invalid';
    if (result === 'missing-signature') delete scan.signatureVersion;
    if (result === 'directory') scan.fingerprint.scope = 'directory';
    if (result === 'multiple-files') scan.fingerprint.files = 2;
    if (result === 'fractional-bytes') scan.fingerprint.bytes = 0.5;
    if (result === 'oversized') scan.fingerprint.bytes = 100 * 1024 ** 3 + 1;
    if (result === 'bad-hash') scan.fingerprint.sha256 = 'invalid';
    return scan;
  };
}
