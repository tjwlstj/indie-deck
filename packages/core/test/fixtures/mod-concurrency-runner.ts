import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { readReceipts } from '../../src/install/apply.ts';
import { pendingGameOperation } from '../../src/install/pending-operation.ts';
import { hosts, ini, interrupted, layout, stagingName, type Job, type Reply } from './mod-concurrency.ts';

const worker = fileURLToPath(new URL('./mod-concurrency.ts', import.meta.url));
const registry = fileURLToPath(new URL('../../../../registry', import.meta.url));
export const digest = (bytes: string) => createHash('sha256').update(bytes).digest('hex');
export const original = 'original fixture';
export const payload = { left: 'left fixture', right: 'right fixture' };
export const read = (file: string) => fs.readFile(file, 'utf8');
export const write = async (file: string, bytes: string) => {
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, bytes, { flag: 'wx' });
};

export async function snapshot(root: string) {
  return Promise.all((await fs.readdir(root, { recursive: true })).sort().map(async rel => {
    const file = path.join(root, rel);
    const st = await fs.lstat(file, { bigint: true });
    assert.ok(!st.isSymbolicLink());
    return [rel, st.ino, st.mtimeNs, st.ctimeNs, st.isDirectory() ? null : digest(await read(file))];
  }));
}

export async function staged(target: string) {
  const dir = path.dirname(target);
  const names = (await fs.readdir(dir)).filter(name => stagingName.test(name));
  return Promise.all(names.map(async name => ({ name, contents: await read(path.join(dir, name)) })));
}

export async function setup(t: TestContext, jobs: Job[]) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'indiedeck-mod-pair-'));
  const id = await fs.lstat(root, { bigint: true });
  const children = new Map<ChildProcess, Promise<number | null>>();
  t.after(async () => {
    for (const [child, closed] of children) {
      if (child.exitCode === null && child.signalCode === null) child.kill();
      await closed;
    }
    const current = await fs.lstat(root, { bigint: true });
    assert.equal(path.dirname(root), path.resolve(os.tmpdir()));
    assert.match(path.basename(root), /^indiedeck-mod-pair-[a-zA-Z0-9]+$/);
    assert.equal(path.relative(root, await fs.realpath(root)), '');
    assert.ok(current.isDirectory() && current.dev === id.dev && current.ino === id.ino);
    await fs.rm(root, { recursive: true, force: true, maxRetries: 3 });
  });
  await write(path.join(root, '.owner'), String(process.pid));
  const guards = new Map<string, string>();
  const inputs = new Set<string>();
  const games = new Set<string>();
  for (const job of jobs) {
    const files = layout(root, job);
    const host = hosts[job.loader];
    if (!games.has(files.game)) {
      games.add(files.game);
      for (const [rel, bytes] of Object.entries({
        [host.plugin]: 'translator', 'Saves/game.sav': 'save', 'arialuni_sdf_u2021': 'atlas',
        'AutoTranslator/Translation/ko/Text/User.txt': 'kept translation',
      })) guards.set(path.join(files.game, rel), bytes);
      await write(files.ini, ini);
    }
    const target = files.target + (job.action === 'enable' ? '.disabled' : '');
    if (!inputs.has(target) && job.action !== 'save') {
      await write(target, original);
      inputs.add(target);
    }
    await fs.mkdir(files.home, { recursive: true });
    guards.set(files.source, payload[job.actor]);
  }
  for (const [file, bytes] of guards) await write(file, bytes);
  async function check() {
    for (const [file, bytes] of guards) assert.equal(await read(file), bytes);
    for (const game of games) {
      assert.equal(await pendingGameOperation(game), undefined);
      const here = jobs.filter(job => layout(root, job).game === game);
      const expected = here.some(job => job.action === 'save') ? ini.replace('Language=en', 'Language=ko') : ini;
      assert.equal(await read(layout(root, here[0]!).ini), expected);
    }
  }
  function actor(job: Job) {
    const { home } = layout(root, job);
    const child = spawn(process.execPath, ['--experimental-strip-types', worker, '--mod-pair'], {
      cwd: root, stdio: ['ignore', 'inherit', 'inherit', 'ipc'], windowsHide: true, timeout: 45_000,
      env: {
        SystemRoot: process.env.SystemRoot, TMPDIR: os.tmpdir(), TEMP: os.tmpdir(), TMP: os.tmpdir(),
        HOME: home, USERPROFILE: home, INDIEDECK_HOME: home, INDIEDECK_REGISTRY: registry, INDIEDECK_DISABLE_UPDATES: '1',
      },
    });
    const closed = once(child, 'close').then(([code]) => code as number | null);
    children.set(child, closed);
    let first = true;
    const next = async (expected: Reply['phase']) => {
      const signal = AbortSignal.timeout(15_000);
      const received = once(child, 'message', { signal }).catch(error => {
        if (signal.aborted) throw new Error(job.actor + ' timed out before ' + expected, { cause: error });
        throw error;
      });
      child.send(first ? job : 'continue');
      first = false;
      const [reply] = await Promise.race([received,
        closed.then(code => { throw new Error(job.actor + ' exited before ' + expected + ' with ' + code); }),
      ]) as [Reply];
      assert.equal(reply.phase, expected, job.actor + ' expected ' + expected + ' got ' + JSON.stringify(reply));
      if (reply.phase === 'done') assert.equal(await closed, 0);
      return reply;
    };
    return {
      pause: (phase: Exclude<Reply['phase'], 'done'>) => next(phase),
      async interrupt() {
        child.send('interrupt');
        assert.equal(await closed, interrupted);
      },
      async finish() {
        const reply = await next('done');
        assert.ok(reply.phase === 'done');
        return reply;
      },
    };
  }
  return { root, check, actor };
}

export async function installed(root: string, job: Job) {
  const files = layout(root, job);
  const receipts = await readReceipts(files.game);
  const receipt = receipts.find(r => r.componentId === (job.alias ?? job.name));
  assert.ok(receipt && receipt.kind === 'mod');
  assert.equal(receipt.entries.length, 1);
  const entry = receipt.entries[0]!;
  assert.equal(entry.path, files.output);
  assert.equal(entry.operation, 'modify');
  const actual = await read(files.target);
  assert.equal(entry.sha256, digest(actual), 'receipt does not match installed bytes');
  assert.equal(actual, payload[job.actor]);
  assert.ok(entry.backup && entry.backup.startsWith('.indiedeck/backups/') && !entry.backup.includes('..'));
  assert.ok(entry.backup.endsWith('/' + files.output));
  assert.equal(await read(path.join(files.game, entry.backup)), original);
  assert.equal(entry.backupSha256, digest(original));
  return entry.backup;
}

export async function backups(game: string) {
  return (await fs.readdir(game, { recursive: true })).map(file => file.split(path.sep).join('/')).sort()
    .filter(file => file.startsWith('.indiedeck/backups/') && /\.(dll|ini)$/i.test(file));
}

export async function inventory(root: string, from: Job, owners: Job[], extra: string[] = []) {
  const game = layout(root, from).game;
  const expected: string[] = [...extra];
  for (const job of owners) expected.push(await installed(root, job));
  assert.deepEqual(await backups(game), expected.sort());
  const entries = (await fs.readdir(game, { recursive: true })).map(file => file.split(path.sep).join('/'))
    .filter(file => file.startsWith('.indiedeck/receipts/')).sort();
  assert.deepEqual(entries, owners.map(job => '.indiedeck/receipts/mod-' + (job.alias ?? job.name) + '.json').sort());
}
