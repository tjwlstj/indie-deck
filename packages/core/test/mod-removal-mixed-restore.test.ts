import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import type { PathLike } from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { readReceipts, uninstallReceipt, writeReceipt } from '../src/install/apply.ts';
import { prepareModRemovalPreview } from '../src/install/mod-removal-progress.ts';
import { installModFromFile } from '../src/mods/index.ts';
import { switchMarker } from '../src/mods/switch-guard.ts';
import { loadRegistry } from '../src/registry/index.ts';
import type { GameProfile } from '../src/types.ts';
import { sha256 } from './fixtures.ts';
import { assertPublicReview, crashExit, snapshot } from './fixtures/mod-recovery-crash.ts';
import { mixedExit, mixedStops } from './fixtures/mod-removal-mixed-restore.ts';

const addon = 'Mods/Addon.dll', main = 'Mods/Main.dll', disabled = main + '.disabled';
const added = 'fixture-private-added', installed = 'fixture-private-installed', original = 'fixture-private-original';
const backup = '.indiedeck/backups/initial/Main.dll', receipt = '.indiedeck/receipts/mod-Probe.json';
const marker = '.indiedeck/mod-removal.pending';
const orphan = '.indiedeck/mod-recovery-11111111-1111-4111-8111-111111111111';
const stale = { message: 'ui.mods.stale' };
const stopped = /^Error: ui\.mods\.(?:stale|removalPending)$/;
const consent = { includeOriginals: true } as const;
type Stop = typeof mixedStops[number] | 'contender';

async function setup(t: TestContext, parked: boolean) {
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
  const slot = parked ? disabled : main;
  await fs.writeFile(path.join(root, '.fixture'), String(process.pid), { flag: 'wx' });
  await fs.mkdir(home);
  await fs.writeFile(path.join(home, 'user.json'), 'user', { flag: 'wx' });
  for (const [name, bytes] of Object.entries({
    [addon]: added, [slot]: installed, [backup]: original, [orphan + '/0.bin']: installed,
    'Mods/options.ini': 'keep', 'Mods/Other.dll': 'unrelated', 'Saves/slot': 'save',
  })) {
    await fs.mkdir(path.dirname(file(name)), { recursive: true });
    await fs.writeFile(file(name), bytes, { flag: 'wx' });
  }
  const record = await writeReceipt(game, { kind: 'mod', componentId: 'Probe', version: 'local', entries: [
    { operation: 'create', path: addon, sha256: sha256(added) },
    { operation: 'modify', path: main, sha256: sha256(installed), backup, backupSha256: sha256(original) },
  ] });
  function worker(stop: Stop | 'receipt') {
    const initial = stop === 'receipt';
    const script = initial ? './fixtures/mod-recovery-crash.ts' : './fixtures/mod-removal-mixed-restore.ts';
    const child = spawnSync(process.execPath, ['--experimental-strip-types', fileURLToPath(new URL(script, import.meta.url)),
      initial ? '--crash-removal' : '--crash-mixed', stop], {
      cwd: root, windowsHide: true, timeout: 25_000, encoding: 'utf8',
      env: {
        SystemRoot: process.env.SystemRoot, TMPDIR: os.tmpdir(), TEMP: os.tmpdir(), TMP: os.tmpdir(),
        HOME: home, USERPROFILE: home, INDIEDECK_HOME: home, INDIEDECK_DISABLE_UPDATES: '1',
      },
    });
    if (child.error) throw child.error;
    assert.equal(child.status, initial ? crashExit : stop === 'contender' ? 0 : mixedExit, child.stderr + child.stdout);
    return child.pid;
  }
  const owner = worker('receipt');
  assert.deepEqual(await readReceipts(game), [record]);
  assert.equal(await fs.readFile(file(main), 'utf8'), original);
  assert.equal(await fs.readFile(file(backup), 'utf8'), original);
  for (const rel of [addon, disabled]) await assert.rejects(fs.lstat(file(rel)), { code: 'ENOENT' });
  const token = (await fs.readFile(file(marker), 'utf8')).slice(0, 36);
  assert.match(token, /^[a-f0-9-]{36}$/);
  const folder = file('.indiedeck/mod-recovery-' + token);
  const copies = await snapshot(folder);
  async function evidence() {
    return (await snapshot(root)).filter(([name]) => {
      const rel = String(name).split(path.sep).join('/');
      return ['home/user.json', 'game/Mods/options.ini', 'game/Mods/Other.dll', 'game/' + backup].includes(rel) ||
        ['Saves', orphan].some(dir => rel === 'game/' + dir || rel.startsWith('game/' + dir + '/'));
    });
  }
  const before = await evidence();
  const receipts = await snapshot(file('.indiedeck/receipts'));
  const preserved = async () => {
    assert.deepEqual(await snapshot(folder), copies);
    assert.deepEqual(await evidence(), before);
    assert.deepEqual(await snapshot(file('.indiedeck/receipts')), receipts);
    assert.ok((await fs.lstat(file(marker))).isFile());
  };
  async function prepare() {
    const current = await prepareModRemovalPreview(game, home);
    assertPublicReview(current.review, owner);
    return current;
  }
  async function completed() {
    await preserved();
    assert.equal(await fs.readFile(file(addon), 'utf8'), added);
    assert.equal(await fs.readFile(file(slot), 'utf8'), installed);
    await assert.rejects(fs.lstat(file(parked ? main : disabled)), { code: 'ENOENT' });
    const kept = await prepare();
    assert.deepEqual(kept.review.preview, { action: 'keep', copies: 2, retained: 2, files: [] });
    assert.equal(kept.restore, undefined);
    assert.ok(kept.cleanup);
    return kept.cleanup;
  }
  return { root, game, home, file, slot, record, folder, prepare, preserved, completed,
    unchanged: async () => assert.deepEqual(await evidence(), before), worker };
}

for (const parked of [false, true]) {
  test('explicit mixed restoration can be cleaned, uninstalled and installed again, parked=' + parked, async t => {
    const { root, game, home, file, slot, record, folder, prepare, completed, unchanged } = await setup(t, parked);
    const before = await snapshot(root);
    const { review, restore, cleanup, recheck } = await prepare();
    assert.deepEqual(review.preview, { action: 'restore', canRestore: true, includesOriginals: true, copies: 2, retained: 0,
      files: [parked ? { path: slot, replace: false, remove: main } : { path: main, replace: true },
        { path: addon, replace: false }] });
    assert.ok(restore && recheck);
    assert.equal(cleanup, undefined);
    const seen: string[][] = [];
    const result = await restore(async (source, hash) => {
      seen.push([source, hash]);
      assert.deepEqual(await snapshot(root), before);
    }, consent);
    assert.deepEqual(seen, [[path.join(folder, '1.bin'), sha256(installed)], [path.join(folder, '0.bin'), sha256(added)]]);
    assert.deepEqual(result, { restored: 2 });
    await assert.rejects(restore(undefined, consent), stale);
    await assert.rejects(recheck(), stale);
    const clean = await completed();
    const mods = await snapshot(file('Mods'));
    assert.deepEqual(await clean(), { removed: 2 });
    assert.deepEqual(await snapshot(file('Mods')), mods);
    assert.deepEqual(await readReceipts(game), [record]);
    for (const name of [folder, file(marker)]) await assert.rejects(fs.lstat(name), { code: 'ENOENT' });
    assert.equal((await prepare()).review.preview, undefined);

    const options = { root: game, recoveryHome: home };
    const removed = await uninstallReceipt(record, options);
    assert.deepEqual(removed.restored, [main]);
    assert.deepEqual(removed.removed, parked ? [addon, disabled] : [addon]);
    assert.deepEqual(await readReceipts(game), []);
    assert.equal(await fs.readFile(file(main), 'utf8'), original);
    await unchanged();

    // Reuse the receipt name through the actual local loose-file installer.
    const source = path.join(root, 'Main.dll');
    await fs.writeFile(source, installed, { flag: 'wx' });
    const profile: GameProfile = { path: game, name: 'Probe', engineId: 'unity', engineName: 'Unity', arch: 'x64',
      confidence: 100, alternatives: [], captures: {}, installedLoaders: [{ loaderId: 'melonloader', markers: [] }],
      installedTranslators: [], installedFontBundles: [], notes: [], scannedAt: new Date(0).toISOString() };
    const next = await installModFromFile(loadRegistry(), profile, source, { name: 'Probe', loaderId: 'melonloader',
      confirmOverwrites: async files => { assert.deepEqual(files, [main]); return true; } });
    assert.ok(next.receipt);
    assert.equal(await fs.readFile(file(main), 'utf8'), installed);
    assert.deepEqual((await uninstallReceipt(next.receipt, options)).restored, [main]);
    assert.equal(await fs.readFile(file(main), 'utf8'), original);
    await unchanged();
  });

  for (const stop of mixedStops) {
    test('resume mixed restoration at ' + stop + ', parked=' + parked, async t => {
      const { root, file, slot, prepare, worker, preserved, completed } = await setup(t, parked);
      const initial = await prepare();
      assert.ok(initial.restore);
      worker(stop);
      await preserved();
      await assert.rejects(fs.lstat(file(addon)), { code: 'ENOENT' });
      const before = await snapshot(root);
      await assert.rejects(initial.restore(undefined, consent), stale);
      const { review, restore, cleanup } = await prepare();
      assert.deepEqual(await snapshot(root), before);
      assert.equal(cleanup, undefined);
      if (stop === 'after-open') {
        assert.equal((await fs.lstat(file(slot))).size, 0);
        if (parked) assert.equal(await fs.readFile(file(main), 'utf8'), original);
        assert.equal(review.preview?.action, 'hold');
        assert.equal(restore, undefined);
        return;
      }
      assert.ok(review.preview?.action === 'restore' && review.preview.canRestore && restore);
      const complete = stop === 'after-done' || (parked ? stop === 'after-unlink' : stop === 'after-write');
      const both = parked && (stop === 'before-unlink' || stop === 'after-write');
      const tail = { path: addon, replace: false };
      if (complete) {
        assert.deepEqual(review.preview.files, [tail]);
        assert.equal(review.preview.includesOriginals, undefined);
      } else {
        assert.equal(review.preview.includesOriginals, true);
        const pending = parked ? { path: disabled, replace: false, remove: main, ...(both && { alreadyRestored: true }) }
          : { path: main, replace: stop === 'before-unlink' };
        assert.deepEqual(review.preview.files, [pending, tail]);
      }
      if (both || stop === 'before-unlink' || (parked && stop === 'before-open')) {
        assert.equal(await fs.readFile(file(main), 'utf8'), original);
      } else if (parked || !complete) await assert.rejects(fs.lstat(file(main)), { code: 'ENOENT' });
      const already = both || complete;
      const prior = already && await fs.lstat(file(slot), { bigint: true });
      if (prior) assert.equal(await fs.readFile(file(slot), 'utf8'), installed);
      const writes: string[] = [];
      const open = fs.open;
      t.mock.method(fs, 'open', async (...args: Parameters<typeof open>) => {
        if (args[1] === 'wx' && path.dirname(String(args[0])) === file('Mods')) writes.push(String(args[0]));
        return open(...args);
      });
      await restore(undefined, complete ? undefined : consent);
      assert.deepEqual(writes, already ? [file(addon)] : [file(slot), file(addon)]);
      if (prior) {
        const current = await fs.lstat(file(slot), { bigint: true });
        assert.equal(current.ino, prior.ino);
        assert.equal(current.ctimeNs, prior.ctimeNs);
      }
      await completed();
    });
  }

  test('denied or expired checks do not withdraw the original, parked=' + parked, async t => {
    const { root, prepare } = await setup(t, parked);
    const before = await snapshot(root);
    const denied = await prepare();
    assert.ok(denied.restore);
    const cancel = Error('fixture-private-denied');
    let calls = 0;
    await assert.rejects(denied.restore(async () => {
      if (++calls === 2) throw cancel;
    }, consent), error => error === cancel);
    assert.equal(calls, 2);
    await assert.rejects(denied.restore(undefined, consent), stale);
    let now = Date.now();
    t.mock.method(Date, 'now', () => now);
    const expired = await prepare();
    assert.ok(expired.restore);
    now += 60_000;
    await assert.rejects(expired.restore(undefined, consent), stale);
    assert.deepEqual(await snapshot(root), before);
  });

  test('one writer owns the original until the final restore step, parked=' + parked, async t => {
    const { file, prepare, worker, completed } = await setup(t, parked);
    const [a, b] = await Promise.all([prepare(), prepare()]);
    assert.ok(a.restore && b.restore);
    let contenders = 0;
    const unlink = fs.unlink;
    t.mock.method(fs, 'unlink', async (target: PathLike) => {
      if (target === file(main)) {
        worker('contender');
        contenders++;
      }
      return unlink(target);
    });
    const results = await Promise.allSettled([a.restore(undefined, consent), b.restore(undefined, consent)]);
    assert.equal(contenders, 1);
    assert.deepEqual(results.filter(r => r.status === 'fulfilled'), [{ status: 'fulfilled', value: { restored: 2 } }]);
    assert.match(String(results.find(r => r.status === 'rejected')?.reason), stopped);
    await completed();
  });

  for (const change of ['backup', 'missing-backup', 'original', 'receipt', 'switch']) {
    test('abandon a stale approval after a change to ' + change + ', parked=' + parked, async t => {
      const { root, file, prepare } = await setup(t, parked);
      const { restore } = await prepare();
      assert.ok(restore);
      if (change === 'switch') await fs.writeFile(file(switchMarker), 'switch', { flag: 'wx' });
      else {
        const target = file(change === 'receipt' ? receipt : change === 'original' ? main : backup);
        const saved = path.join(root, 'saved');
        await fs.rename(target, saved);
        if (change !== 'missing-backup') await fs.copyFile(saved, target);
      }
      const changed = await snapshot(root);
      await assert.rejects(restore(undefined, consent), stale);
      const next = await prepare();
      assert.equal(next.review.preview?.action, 'hold');
      assert.equal(next.restore, undefined);
      assert.equal(next.cleanup, undefined);
      assert.deepEqual(await snapshot(root), changed);
    });
  }

  for (const fault of ['locked', 'denied', 'full']) {
    test('re-approve after a ' + fault + ' mixed restore step, parked=' + parked, async t => {
      const { home, slot, file, prepare, preserved, completed } = await setup(t, parked);
      const initial = await prepare();
      assert.ok(initial.restore);
      let injected = false;
      const fail = (code: string): never => {
        injected = true;
        throw Object.assign(Error('fixture-private ' + home), { code });
      };
      const unlink = fs.unlink;
      const unlock = t.mock.method(fs, 'unlink', async (target: PathLike) => {
        if (fault === 'locked' && target === file(main)) fail('EBUSY');
        return unlink(target);
      });
      const open = fs.open;
      const allow = t.mock.method(fs, 'open', async (...args: Parameters<typeof open>) => {
        if (fault === 'denied' && args[0] === file(slot) && args[1] === 'wx') fail('EACCES');
        const handle = await open(...args);
        if (fault === 'full' && args[1] === 'r+' && String(args[0]).endsWith('.restore-0')) {
          const write = handle.write.bind(handle);
          t.mock.method(handle, 'write', async (buffer: Buffer, offset: number, length: number, position: number) => {
            if (JSON.parse(buffer.toString('utf8', offset, offset + length))[0] === 'withdraw') fail('ENOSPC');
            return write(buffer, offset, length, position);
          });
        }
        return handle;
      });
      await assert.rejects(initial.restore(undefined, consent), stopped);
      assert.ok(injected);
      unlock.mock.restore();
      allow.mock.restore();
      await assert.rejects(initial.restore(undefined, consent), stale);
      await preserved();
      await assert.rejects(fs.lstat(file(addon)), { code: 'ENOENT' });
      if (fault === 'denied' && !parked) await assert.rejects(fs.lstat(file(main)), { code: 'ENOENT' });
      else assert.equal(await fs.readFile(file(main), 'utf8'), original);
      if (parked && fault !== 'denied') assert.equal(await fs.readFile(file(disabled), 'utf8'), installed);
      const retry = await prepare();
      assert.ok(retry.restore && retry.review.preview?.action === 'restore' && retry.review.preview.includesOriginals);
      await retry.restore(undefined, consent);
      await completed();
    });
  }

  for (const change of ['backup', 'original', 'receipt']) {
    test('recheck ' + change + ' after logging withdrawal and before unlink, parked=' + parked, async t => {
      const { root, file, prepare } = await setup(t, parked);
      const { restore } = await prepare();
      assert.ok(restore);
      let changed: unknown;
      const open = fs.open;
      t.mock.method(fs, 'open', async (...args: Parameters<typeof open>) => {
        const handle = await open(...args);
        if (args[1] === 'r+' && String(args[0]).endsWith('.restore-0')) {
          const close = handle.close.bind(handle);
          t.mock.method(handle, 'close', async () => {
            await close();
            const raw = await fs.readFile(String(args[0]), 'utf8');
            if (changed || JSON.parse(raw.trimEnd().split('\n').at(-1)!)[0] !== 'withdraw') return;
            const target = file(change === 'original' ? main : change === 'receipt' ? receipt : backup);
            const saved = path.join(root, 'saved');
            await fs.rename(target, saved);
            await fs.copyFile(saved, target);
            changed = await snapshot(file(''));
          });
        }
        return handle;
      });
      await assert.rejects(restore(undefined, consent), stopped);
      assert.ok(changed);
      assert.equal(await fs.readFile(file(main), 'utf8'), original);
      if (parked) assert.equal(await fs.readFile(file(disabled), 'utf8'), installed);
      const next = await prepare();
      assert.equal(next.review.preview?.action, 'hold');
      assert.equal(next.restore, undefined);
      assert.equal(next.cleanup, undefined);
      assert.deepEqual(await snapshot(file('')), changed);
    });
  }
}
