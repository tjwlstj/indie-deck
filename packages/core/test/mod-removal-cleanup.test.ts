import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import type { PathLike } from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { pendingConfigFile } from '../src/config/xunity-paths.ts';
import { registerConfigWriter } from '../src/config/xunity-recovery-owner.ts';
import { planXUnityRecovery, resolveXUnityRecovery } from '../src/config/xunity-recovery.ts';
import { writeReceipt } from '../src/install/apply.ts';
import { pendingRecoveryPriority } from '../src/install/pending-operation.ts';
import { prepareModRemovalPreview } from '../src/install/mod-removal-progress.ts';
import { switchMarker } from '../src/mods/switch-guard.ts';
import type { GameProfile } from '../src/types.ts';
import { sha256 } from './fixtures.ts';
import { crashExit, crashStages, snapshot } from './fixtures/mod-recovery-crash.ts';
import { cleanupExit, cleanupStops } from './fixtures/mod-removal-cleanup.ts';

const stale = { message: 'ui.mods.stale' };
const stopped = /^Error: ui\.mods\.(?:stale|removalPending)$/;
const marker = '.indiedeck/mod-removal.pending';
const addon = 'Mods/Addon.dll', main = 'Mods/Main.dll', backup = '.indiedeck/backups/initial/Main.dll';
const orphan = '.indiedeck/mod-recovery-11111111-1111-4111-8111-111111111111';
const unrelated = 'mod-removals/' + 'f'.repeat(64) + '.json';
type Stage = typeof crashStages[number];
type Stop = typeof cleanupStops[number] | 'contender';

async function setup(t: TestContext, stage: Stage) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'indiedeck-removal-crash-'));
  const identity = await fs.lstat(root, { bigint: true });
  const game = path.join(root, 'game'), home = path.join(root, 'home');
  const previous = process.env.INDIEDECK_HOME;
  process.env.INDIEDECK_HOME = home;
  t.after(async () => {
    if (previous === undefined) delete process.env.INDIEDECK_HOME;
    else process.env.INDIEDECK_HOME = previous;
    const current = await fs.lstat(root, { bigint: true });
    assert.equal(path.dirname(root), path.resolve(os.tmpdir()));
    assert.match(path.basename(root), /^indiedeck-removal-crash-[a-zA-Z0-9]+$/);
    assert.equal(path.relative(root, await fs.realpath(root)), '');
    assert.ok(current.isDirectory() && !current.isSymbolicLink() && current.dev === identity.dev && current.ino === identity.ino);
    await fs.rm(root, { recursive: true, force: true, maxRetries: 3 });
  });
  const file = (rel: string) => path.join(game, rel);
  const added = 'fixture-private-added', installed = 'fixture-private-installed', original = 'fixture-private-original';
  await fs.writeFile(path.join(root, '.fixture'), String(process.pid), { flag: 'wx' });
  await fs.mkdir(path.join(home, 'mod-removals'), { recursive: true });
  await fs.writeFile(path.join(home, unrelated), 'unrelated', { flag: 'wx' });
  for (const [name, bytes] of Object.entries({
    [addon]: added, [main]: installed, [backup]: original,
    'Mods/options.ini': 'fixture-private-options', 'Saves/slot': 'fixture-private-save',
    [orphan + '/0.bin']: added,
  })) {
    await fs.mkdir(path.dirname(file(name)), { recursive: true });
    await fs.writeFile(file(name), bytes, { flag: 'wx' });
  }
  await writeReceipt(game, { kind: 'mod', componentId: 'Probe', version: 'local', entries: [
    { operation: 'create', path: addon, sha256: sha256(added) },
    { operation: 'modify', path: main, sha256: sha256(installed), backup, backupSha256: sha256(original) },
  ] });
  function worker(kind: 'removal' | 'cleanup', point: Stage | Stop) {
    const script = kind === 'removal' ? './fixtures/mod-recovery-crash.ts' : './fixtures/mod-removal-cleanup.ts';
    const child = spawnSync(process.execPath, ['--experimental-strip-types', fileURLToPath(new URL(script, import.meta.url)),
      '--crash-' + kind, point], {
      cwd: root, windowsHide: true, timeout: 25_000, encoding: 'utf8',
      env: {
        SystemRoot: process.env.SystemRoot, TMPDIR: os.tmpdir(), TEMP: os.tmpdir(), TMP: os.tmpdir(),
        HOME: home, USERPROFILE: home, INDIEDECK_HOME: home, INDIEDECK_DISABLE_UPDATES: '1',
      },
    });
    if (child.error) throw child.error;
    assert.equal(child.status, point === 'contender' ? 0 : kind === 'removal' ? crashExit : cleanupExit,
      child.stderr + child.stdout);
  }
  worker('removal', stage);
  const token = (await fs.readFile(file(marker), 'utf8')).slice(0, 36);
  assert.match(token, /^[a-f0-9-]{36}$/);
  const folder = file('.indiedeck/mod-recovery-' + token);
  const prepare = () => prepareModRemovalPreview(game, home);
  const protect = async () => (await snapshot(root)).filter(([name]) => {
    const rel = String(name).split(path.sep).join('/');
    return rel === 'home/' + unrelated || ['Mods', 'Saves', '.indiedeck/receipts', '.indiedeck/backups', orphan]
      .some(dir => rel === 'game/' + dir || rel.startsWith('game/' + dir + '/'));
  });
  const protectedFiles = await protect();
  const unchanged = async () => assert.deepEqual(await protect(), protectedFiles);
  async function finished() {
    await unchanged();
    for (const target of [folder, file(marker)]) await assert.rejects(fs.lstat(target), { code: 'ENOENT' });
    const { review, recheck, cleanup } = await prepare();
    assert.equal(review.preview, undefined);
    assert.equal(recheck, undefined);
    assert.equal(cleanup, undefined);
    assert.deepEqual(review.folders, [{ path: orphan, copies: 1, issues: [] }]);
  }
  return { root, home, file, folder, prepare, unchanged, finished, interrupt: (point: Stop) => worker('cleanup', point) };
}

for (const stage of ['staged', 'committed', 'cleanup'] as const) {
  test('cleanup removes only the bound copies and shares a single use with recheck: ' + stage, async t => {
    const { root, home, prepare, finished } = await setup(t, stage);
    const before = await snapshot(root);
    const checked = await prepare();
    assert.ok(checked.recheck && checked.cleanup);
    await checked.recheck();
    await assert.rejects(checked.cleanup(), stale);
    const { review, cleanup, recheck } = await prepare();
    const copies = stage === 'cleanup' ? 1 : 2;
    assert.deepEqual(review.preview, { action: stage === 'staged' ? 'keep' : 'cleanup',
      copies, retained: stage === 'staged' ? 2 : 0, files: [] });
    assert.ok(cleanup && recheck);
    assert.deepEqual(await snapshot(root), before);
    assert.deepEqual(await cleanup(), { removed: copies });
    await assert.rejects(recheck(), stale);
    await assert.rejects(cleanup(), stale);
    await finished();
    assert.deepEqual(await fs.readdir(path.join(home, 'mod-removals')), [path.basename(unrelated)]);
  });
}

for (const stage of ['staged', 'committed'] as const) {
  test('two independently attested interruptions can recover in sequence / ' + stage, async t => {
    const { root, home, file, prepare } = await setup(t, stage);
    const plugin = 'Mods/XUnity.AutoTranslator.Plugin.MelonMod.dll';
    const profile: GameProfile = {
      path: path.join(root, 'game'), name: 'Fixture', engineId: 'unity', engineName: 'Unity', confidence: 1,
      alternatives: [], arch: 'x64', captures: {}, installedLoaders: [], installedFontBundles: [],
      installedTranslators: [{ translatorId: 'xunity-autotranslator', variantId: 'melonmod', markers: [plugin] }],
      notes: [], scannedAt: new Date().toISOString(),
    };
    const id = randomUUID(), target = 'AutoTranslator/Config.ini';
    const backup = '.indiedeck/backups/2026-12-30T01-02-03-004Z/' + target;
    const original = Buffer.from('[General]\nLanguage=en\n'), planned = Buffer.from('[General]\nLanguage=ko\n');
    const ticket = JSON.stringify({ version: 1, id, target, backup });
    for (const [rel, contents] of [[plugin, 'fixture'], [target, planned], [backup, original],
      [pendingConfigFile, ticket]] as const) {
      await fs.mkdir(path.dirname(file(rel)), { recursive: true });
      await fs.writeFile(file(rel), contents, { flag: 'wx' });
    }
    const owner = await registerConfigWriter(profile, home, id, target, backup, original, planned);
    owner.release();
    const plan = () => planXUnityRecovery(profile, home);
    assert.equal(await pendingRecoveryPriority(profile.path), 'pending');
    const blocked = await plan();
    assert.equal(blocked.availability, 'busy');
    assert.equal(blocked.blockedBy, 'pending');
    assert.deepEqual(blocked.choices, []);
    const { review, cleanup } = await prepare();
    assert.equal(review.preview?.action, stage === 'staged' ? 'keep' : 'cleanup');
    assert.ok(cleanup);
    assert.deepEqual(await cleanup(), { removed: 2 });
    assert.equal(await pendingRecoveryPriority(profile.path), 'saving');
    assert.equal(await fs.readFile(file(pendingConfigFile), 'utf8'), ticket);
    assert.deepEqual(await fs.readFile(file(target)), planned);
    const ready = await plan();
    assert.equal(ready.availability, 'ready');
    assert.ok(ready.choices.includes('restore'));
    await resolveXUnityRecovery(profile, home, ready, 'restore');
    assert.equal(await pendingRecoveryPriority(profile.path), undefined);
    assert.deepEqual(await fs.readFile(file(target)), original);
    assert.deepEqual(await fs.readFile(file(backup)), original);
    assert.equal(await fs.readFile(file(main), 'utf8'), stage === 'staged' ? 'fixture-private-installed' : 'fixture-private-original');
    assert.equal(await fs.readFile(file('Saves/slot'), 'utf8'), 'fixture-private-save');
  });
}

for (const stage of ['first', 'middle', 'receipt'] as const) {
  test('never offer cleanup when restoration or investigation is needed: ' + stage, async t => {
    const { root, prepare } = await setup(t, stage);
    const before = await snapshot(root);
    const { review, cleanup } = await prepare();
    assert.equal(review.preview?.action, stage === 'middle' ? 'hold' : 'restore');
    assert.equal(cleanup, undefined);
    assert.deepEqual(await snapshot(root), before);
  });
}

for (const stage of ['staged', 'committed'] as const) {
  for (const point of cleanupStops) {
    test('cleanup can be interrupted at ' + point + ' after ' + stage, async t => {
      const { folder, prepare, interrupt, unchanged, finished } = await setup(t, stage);
      interrupt(point);
      await unchanged();
      if (point !== 'after-marker') {
        const copies = point === 'before-first' ? 2 : point === 'after-first' || point === 'before-last' ? 1 : 0;
        if (!point.endsWith('marker')) assert.equal((await fs.readdir(folder)).length, copies);
        const { review, cleanup } = await prepare();
        assert.ok(cleanup && review.preview?.action === (stage === 'staged' ? 'keep' : 'cleanup'));
        assert.equal(review.preview.copies, copies);
        assert.deepEqual(await cleanup(), { removed: copies });
      }
      await finished();
    });
  }
}

test('two independently approved cleanups cannot both write', async t => {
  const { prepare, finished } = await setup(t, 'committed');
  const [a, b] = await Promise.all([prepare(), prepare()]);
  assert.ok(a.cleanup && b.cleanup);
  const results = await Promise.allSettled([a.cleanup(), b.cleanup()]);
  assert.deepEqual(results.filter(r => r.status === 'fulfilled'), [{ status: 'fulfilled', value: { removed: 2 } }]);
  assert.match(String(results.find(r => r.status === 'rejected')?.reason), stopped);
  await finished();
});

test('another launcher sees the current cleaner before the first unlink', async t => {
  const { prepare, folder, interrupt, finished } = await setup(t, 'staged');
  const { cleanup } = await prepare();
  assert.ok(cleanup);
  const unlink = fs.unlink;
  let attempted = false;
  t.mock.method(fs, 'unlink', async (target: PathLike) => {
    if (!attempted && typeof target === 'string' && path.dirname(target) === folder) {
      interrupt('contender');
      attempted = true;
    }
    return unlink(target);
  });
  assert.deepEqual(await cleanup(), { removed: 2 });
  assert.ok(attempted);
  await finished();
});

test('expired and edited approvals cannot authorize cleanup', async t => {
  const { root, prepare } = await setup(t, 'staged');
  const before = await snapshot(root);
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const timed = await prepare();
  assert.ok(timed.cleanup);
  now += 60_000;
  await assert.rejects(timed.cleanup(), stale);
  const edited = await prepare();
  assert.ok(edited.cleanup && edited.review.preview?.action === 'keep');
  edited.review.preview.copies = 1;
  await assert.rejects(edited.cleanup(), stale);
  assert.deepEqual(await snapshot(root), before);
});

for (const change of ['copy', 'installed', 'receipt', 'backup', 'extra', 'switch']) {
  test('changed ' + change + ' stops cleanup before writing', async t => {
    const { root, folder, file, prepare } = await setup(t, 'staged');
    const { cleanup } = await prepare();
    assert.ok(cleanup);
    if (change === 'extra' || change === 'switch') {
      const target = change === 'extra' ? path.join(folder, 'user.txt') : file(switchMarker);
      await fs.writeFile(target, 'user', { flag: 'wx' });
    } else {
      const target = change === 'copy' ? path.join(folder, '1.bin') : change === 'installed' ? file(main) :
        change === 'receipt' ? file('.indiedeck/receipts/mod-Probe.json') : file(backup);
      const saved = path.join(root, 'saved');
      await fs.rename(target, saved);
      await fs.copyFile(saved, target);
    }
    const before = await snapshot(root);
    await assert.rejects(cleanup(), stopped);
    assert.equal((await prepare()).cleanup, undefined);
    assert.deepEqual(await snapshot(root), before);
  });
}

test('a cleanup interrupted by a busy copy requires a new approval for the remaining copy', async t => {
  const { prepare, folder, unchanged, finished } = await setup(t, 'staged');
  const { cleanup } = await prepare();
  assert.ok(cleanup);
  const unlink = fs.unlink;
  let calls = 0;
  const lock = t.mock.method(fs, 'unlink', async (target: PathLike) => {
    if (typeof target === 'string' && path.dirname(target) === folder && ++calls === 2) {
      throw Object.assign(Error('fixture-private-busy'), { code: 'EBUSY' });
    }
    return unlink(target);
  });
  await assert.rejects(cleanup(), stopped);
  lock.mock.restore();
  assert.equal(calls, 2);
  assert.equal((await fs.readdir(folder)).length, 1);
  await unchanged();
  await assert.rejects(cleanup(), stale);
  const retry = await prepare();
  assert.ok(retry.cleanup && retry.review.preview?.action === 'keep');
  assert.equal(retry.review.preview.copies, 1);
  assert.deepEqual(await retry.cleanup(), { removed: 1 });
  await finished();
});

test('a byte-identical second copy substituted during cleanup is retained', async t => {
  const { root, prepare, folder, unchanged } = await setup(t, 'committed');
  const { cleanup } = await prepare();
  assert.ok(cleanup);
  const unlink = fs.unlink;
  let replacement: unknown;
  t.mock.method(fs, 'unlink', async (target: PathLike) => {
    await unlink(target);
    if (typeof target === 'string' && path.dirname(target) === folder && !replacement) {
      const [remaining] = await fs.readdir(folder);
      const second = path.join(folder, remaining!);
      const saved = path.join(root, 'saved');
      await fs.rename(second, saved);
      await fs.copyFile(saved, second);
      replacement = await snapshot(folder);
    }
  });
  await assert.rejects(cleanup(), stopped);
  assert.ok(replacement);
  assert.deepEqual(await snapshot(folder), replacement);
  assert.equal((await prepare()).cleanup, undefined);
  await unchanged();
});

for (const change of ['user.tmp', 'reused-copy', 'marker', 'empty-folder']) {
  test('a change between cleanup steps preserves the marker and all remaining files: ' + change, async t => {
    const { root, file, folder, prepare, unchanged } = await setup(t, 'committed');
    const { cleanup } = await prepare();
    assert.ok(cleanup);
    const first = path.join(folder, '0.bin'), last = path.join(folder, '1.bin');
    const bytes = await fs.readFile(first);
    const unlink = fs.unlink;
    let afterChange: unknown;
    t.mock.method(fs, 'unlink', async (target: PathLike) => {
      await unlink(target);
      if (target !== (change === 'empty-folder' ? last : first)) return;
      if (change === 'empty-folder') {
        assert.deepEqual(await fs.readdir(folder), []);
        await fs.rename(folder, path.join(root, 'saved'));
        await fs.mkdir(folder);
      } else if (change === 'marker') {
        const saved = path.join(root, 'saved');
        await fs.rename(file(marker), saved);
        await fs.copyFile(saved, file(marker));
      } else if (change === 'reused-copy') {
        // A new file at an already processed slot is not part of this approval.
        await fs.writeFile(first, bytes, { flag: 'wx' });
      } else {
        await fs.writeFile(path.join(folder, 'user.tmp'), 'new', { flag: 'wx' });
      }
      afterChange = await snapshot(file(''));
    });
    await assert.rejects(cleanup(), stopped);
    assert.ok(afterChange);
    assert.ok((await fs.lstat(file(marker))).isFile());
    if (change !== 'empty-folder') assert.equal(await fs.readFile(last, 'utf8'), 'fixture-private-installed');
    const retry = await prepare();
    assert.equal(retry.review.preview?.action, 'hold');
    assert.equal(retry.cleanup, undefined);
    await assert.rejects(cleanup(), stale);
    assert.deepEqual(await snapshot(file('')), afterChange);
    await unchanged();
  });
}

for (const gap of ['missing-checkpoint', 'wrong-slot', 'extra-checkpoint']) {
  test('an inconsistent cleanup sequence cannot authorize another unlink: ' + gap, async t => {
    const { root, home, folder, prepare, interrupt, unchanged } = await setup(t, 'staged');
    const initial = await prepare();
    assert.ok(initial.cleanup);
    interrupt(gap === 'missing-checkpoint' ? 'after-first' : 'before-first');
    const dir = path.join(home, 'mod-removals');
    const name = (await fs.readdir(dir)).find(entry => entry.endsWith('.cleanup-0'));
    assert.ok(name);
    const ticket = path.join(dir, name);
    const raw = await fs.readFile(ticket);
    assert.ok(raw.toString().endsWith('\n+'));
    if (gap === 'missing-checkpoint') await fs.truncate(ticket, raw.length - 1);
    if (gap === 'extra-checkpoint') await fs.appendFile(ticket, '+');
    if (gap === 'wrong-slot') await fs.rename(path.join(folder, '1.bin'), path.join(root, 'saved'));
    const before = await snapshot(root);
    await assert.rejects(initial.cleanup(), stale);
    const { review, cleanup, recheck } = await prepare();
    assert.equal(review.preview?.action, 'hold');
    assert.equal(cleanup, undefined);
    assert.equal(recheck, undefined);
    assert.deepEqual(await snapshot(root), before);
    await unchanged();
  });
}

test('replacing the last cleanup ticket with identical bytes blocks a new approval', async t => {
  const { root, home, prepare, interrupt, unchanged } = await setup(t, 'committed');
  interrupt('after-first');
  const prior = await prepare();
  assert.ok(prior.cleanup && prior.review.preview?.action === 'cleanup' && prior.review.preview.copies === 1);
  const dir = path.join(home, 'mod-removals');
  const name = (await fs.readdir(dir)).find(entry => entry.endsWith('.cleanup-0'));
  assert.ok(name);
  const ticket = path.join(dir, name), saved = path.join(root, 'saved');
  await fs.rename(ticket, saved);
  await fs.copyFile(saved, ticket);
  const before = await snapshot(root);
  await assert.rejects(prior.cleanup(), stale);
  const next = await prepare();
  assert.equal(next.review.preview?.action, 'hold');
  assert.equal(next.recheck, undefined);
  assert.equal(next.cleanup, undefined);
  assert.deepEqual(await snapshot(root), before);
  await unchanged();
});

for (const fault of ['permission', 'full', 'first', 'second', 'directory']) {
  test('cleanup storage failure preserves all unapproved steps and permits a fresh retry: ' + fault, async t => {
    const { home, folder, prepare, unchanged, finished } = await setup(t, 'committed');
    const { cleanup } = await prepare();
    assert.ok(cleanup);
    const directory = path.join(home, 'mod-removals');
    const open = fs.open;
    let checkpoints = 0, injected = false;
    const fail = async () => {
      injected = true;
      throw Object.assign(Error('fixture-private ' + home), { code: fault === 'permission' ? 'EACCES' : 'ENOSPC' });
    };
    const unavailable = t.mock.method(fs, 'open', async (...args: Parameters<typeof open>) => {
      const target = String(args[0]);
      if (path.dirname(target) !== directory || !target.endsWith('.cleanup-0')) return open(...args);
      if (args[1] === 'wx' && fault === 'permission') return fail();
      const handle = await open(...args);
      if (args[1] === 'wx' && fault === 'full') t.mock.method(handle, 'writeFile', fail);
      if (args[1] === 'r+' && ++checkpoints === ['first', 'second', 'directory'].indexOf(fault) + 1) {
        t.mock.method(handle, 'write', fail);
      }
      return handle;
    });
    await assert.rejects(cleanup(), stopped);
    unavailable.mock.restore();
    assert.ok(injected);
    const copies = fault === 'directory' ? 0 : fault === 'second' ? 1 : 2;
    assert.equal((await fs.readdir(folder)).length, copies);
    await unchanged();
    await assert.rejects(cleanup(), stale);
    const retry = await prepare();
    assert.ok(retry.cleanup && retry.review.preview?.action === 'cleanup');
    assert.equal(retry.review.preview.copies, copies);
    assert.deepEqual(await retry.cleanup(), { removed: copies });
    await finished();
  });
}
