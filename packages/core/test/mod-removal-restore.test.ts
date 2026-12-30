import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { writeReceipt } from '../src/install/apply.ts';
import { prepareModRemovalPreview } from '../src/install/mod-removal-progress.ts';
import { switchMarker } from '../src/mods/switch-guard.ts';
import { sha256 } from './fixtures.ts';
import { assertPublicReview, crashExit, crashStages, snapshot } from './fixtures/mod-recovery-crash.ts';
import { restoreExit, restoreStops } from './fixtures/mod-removal-restore.ts';

const stale = { message: 'ui.mods.stale' };
const stopped = /^Error: ui\.mods\.(?:stale|removalPending)$/;
const addon = 'Mods/Addon.dll', main = 'Mods/Main.dll';
const added = 'fixture-private-added', installed = 'fixture-private-installed';
const original = 'fixture-private-original', backup = '.indiedeck/backups/initial/Main.dll';
const marker = '.indiedeck/mod-removal.pending', receipt = '.indiedeck/receipts/mod-Probe.json';
const orphan = '.indiedeck/mod-recovery-11111111-1111-4111-8111-111111111111';
type Stage = typeof crashStages[number];
type Stop = typeof restoreStops[number] | 'contender';
type Layout = { parked?: 'addon' | 'main'; createdOnly?: boolean };

// Only the writer that removes the fixture's two DLLs, or a restorer of
// those files, may exit early. Never run in a caller-supplied directory.
async function setup(t: TestContext, stage: Stage = 'first', layout: Layout = {}) {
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
  const addonSlot = layout.parked === 'addon' ? addon + '.disabled' : addon;
  const mainSlot = layout.parked === 'main' ? main + '.disabled' : main;
  await fs.writeFile(path.join(root, '.fixture'), String(process.pid), { flag: 'wx' });
  await fs.mkdir(home);
  await fs.writeFile(path.join(home, 'user.json'), 'fixture-private-user', { flag: 'wx' });
  for (const [name, bytes] of Object.entries({
    [addonSlot]: added, [mainSlot]: installed, [backup]: original, [orphan + '/0.bin']: added,
    'Mods/options.ini': 'fixture-private-options', 'Mods/Other.dll': 'unrelated', 'Saves/slot': 'fixture-private-save',
  })) {
    await fs.mkdir(path.dirname(file(name)), { recursive: true });
    await fs.writeFile(file(name), bytes, { flag: 'wx' });
  }
  await writeReceipt(game, { kind: 'mod', componentId: 'Probe', version: 'local', entries: [
    { operation: 'create', path: addon, sha256: sha256(added) },
    layout.createdOnly ? { operation: 'create', path: main, sha256: sha256(installed) } :
      { operation: 'modify', path: main, sha256: sha256(installed), backup, backupSha256: sha256(original) },
  ] });
  function worker(kind: 'removal' | 'restore', stop: Stage | Stop | 'first-parked') {
    const script = kind === 'removal' ? './fixtures/mod-recovery-crash.ts' : './fixtures/mod-removal-restore.ts';
    const child = spawnSync(process.execPath, ['--experimental-strip-types', fileURLToPath(new URL(script, import.meta.url)),
      '--crash-' + kind, stop], {
      cwd: root, windowsHide: true, timeout: 25_000, encoding: 'utf8',
      env: {
        SystemRoot: process.env.SystemRoot, TMPDIR: os.tmpdir(), TEMP: os.tmpdir(), TMP: os.tmpdir(),
        HOME: home, USERPROFILE: home, INDIEDECK_HOME: home, INDIEDECK_DISABLE_UPDATES: '1',
      },
    });
    if (child.error) throw child.error;
    assert.equal(child.status, stop === 'contender' ? 0 : kind === 'removal' ? crashExit : restoreExit,
      child.stderr + child.stdout);
    return child.pid;
  }
  const owner = stage === 'first' && layout.parked === 'addon' ?
    worker('restore', 'first-parked') : worker('removal', stage);
  const token = (await fs.readFile(file(marker), 'utf8')).slice(0, 36);
  assert.match(token, /^[a-f0-9-]{36}$/);
  const folder = file('.indiedeck/mod-recovery-' + token);
  const copies = await snapshot(folder);
  const protectedFiles = async () => (await snapshot(root)).filter(([name]) => {
    const rel = String(name).split(path.sep).join('/');
    return ['home/user.json', 'game/Mods/options.ini', 'game/Mods/Other.dll'].includes(rel) ||
      (stage === 'first' && rel === 'game/' + mainSlot) ||
      ['Saves', '.indiedeck/receipts', '.indiedeck/backups', orphan]
        .some(dir => rel === 'game/' + dir || rel.startsWith('game/' + dir + '/'));
  });
  const protectedBefore = await protectedFiles();
  const unchanged = async () => assert.deepEqual(await protectedFiles(), protectedBefore);
  const preserved = async () => {
    await unchanged();
    assert.deepEqual(await snapshot(folder), copies);
    assert.ok((await fs.lstat(file(marker))).isFile());
  };
  async function prepare() {
    const result = await prepareModRemovalPreview(game, home);
    assertPublicReview(result.review, owner);
    return result;
  }
  async function restored() {
    await preserved();
    for (const [name, slot, bytes] of [[addon, addonSlot, added], [main, mainSlot, installed]] as const) {
      assert.equal(await fs.readFile(file(slot), 'utf8'), bytes);
      await assert.rejects(fs.lstat(file(slot === name ? name + '.disabled' : name)), { code: 'ENOENT' });
    }
    const kept = await prepare();
    assert.deepEqual(kept.review.preview, { action: 'keep', copies: 2, retained: 2, files: [] });
    assert.equal(kept.restore, undefined);
    assert.ok(kept.cleanup);
    return kept.cleanup;
  }
  return { root, home, file, folder, addonSlot, mainSlot, prepare, preserved, unchanged, restored,
    interrupt: (stop: Stop) => worker('restore', stop) };
}

for (const parked of [undefined, 'addon', 'main'] as const) {
  test('restore the first unlink before its completion log, parked=' + parked, async t => {
    const { root, file, folder, addonSlot, prepare, restored, unchanged } = await setup(t, 'first', { parked });
    const before = await snapshot(root);
    const { review, restore, recheck, cleanup } = await prepare();
    assert.deepEqual(review.preview, { action: 'restore', copies: 2, retained: 1,
      files: [{ path: addonSlot, replace: false }], canRestore: true });
    assert.ok(restore && recheck);
    assert.equal(cleanup, undefined);
    assert.deepEqual(await snapshot(root), before);
    assert.deepEqual(await restore(), { restored: 1 });
    await assert.rejects(restore(), stale);
    await assert.rejects(recheck(), stale);
    const approveCleanup = await restored();
    const mods = await snapshot(file('Mods'));
    assert.deepEqual(await approveCleanup(), { removed: 2 });
    assert.deepEqual(await snapshot(file('Mods')), mods);
    await unchanged();
    for (const target of [folder, file(marker)]) await assert.rejects(fs.lstat(target), { code: 'ENOENT' });
    assert.equal((await prepare()).review.preview, undefined);
  });
}

for (const parked of [undefined, 'addon', 'main'] as const) {
  test('restore only created files in reverse order, parked=' + parked, async t => {
    const { file, addonSlot, mainSlot, prepare, restored } = await setup(t, 'receipt', { parked, createdOnly: true });
    const { review, restore } = await prepare();
    assert.ok(review.preview?.action === 'restore' && review.preview.canRestore && restore);
    assert.equal(review.preview.files.length, 2);
    const writes: string[] = [];
    const open = fs.open;
    t.mock.method(fs, 'open', async (...args: Parameters<typeof open>) => {
      if (args[1] === 'wx' && path.dirname(String(args[0])) === file('Mods')) writes.push(String(args[0]));
      return open(...args);
    });
    assert.deepEqual(await restore(), { restored: 2 });
    assert.deepEqual(writes, [file(mainSlot), file(addonSlot)]);
    await restored();
  });
}

for (const [stage, action, parked] of [
  ['staged', 'keep'], ['committed', 'cleanup'], ['middle', 'hold'], ['receipt', 'restore'], ['receipt', 'restore', 'main'],
] as const) {
  test('no implicit original replacement for ' + stage + ', parked=' + parked, async t => {
    const { root, prepare } = await setup(t, stage, { parked });
    const before = await snapshot(root);
    const { review, restore } = await prepare();
    assert.equal(review.preview?.action, action);
    if (action === 'restore') {
      assert.ok(review.preview?.action === 'restore' && review.preview.canRestore && review.preview.includesOriginals);
      assert.ok(restore);
      await assert.rejects(restore(), stopped);
    } else {
      assert.ok(review.preview && !('canRestore' in review.preview));
      assert.equal(restore, undefined);
    }
    assert.deepEqual(await snapshot(root), before);
  });
}

for (const stop of restoreStops) {
  test('a fresh review distinguishes incomplete and completed writes: ' + stop, async t => {
    const { root, file, addonSlot, prepare, interrupt, preserved, restored } = await setup(t, 'first', { parked: 'addon' });
    const initial = await prepare();
    assert.ok(initial.restore);
    interrupt(stop);
    await preserved();
    const before = await snapshot(root);
    await assert.rejects(initial.restore(), stale);
    const retry = await prepare();
    assert.deepEqual(await snapshot(root), before);
    if (stop === 'after-open' || stop === 'before-write') {
      assert.equal((await fs.readFile(file(addonSlot))).length, 0);
      assert.equal(retry.review.preview?.action, 'hold');
      assert.equal(retry.restore, undefined);
      assert.equal(retry.cleanup, undefined);
      await assert.rejects(fs.lstat(file(addon)), { code: 'ENOENT' });
      return;
    }
    if (stop === 'before-open') {
      await assert.rejects(fs.lstat(file(addonSlot)), { code: 'ENOENT' });
      assert.ok(retry.review.preview?.action === 'restore' && retry.restore);
      assert.deepEqual(await retry.restore(), { restored: 1 });
    } else {
      assert.equal(retry.review.preview?.action, 'keep');
      assert.equal(retry.restore, undefined);
    }
    await restored();
  });
}

for (const stop of ['after-write', 'after-done'] as const) {
  test('a retry restores only the missing slot after the first reverse step: ' + stop, async t => {
    const { file, mainSlot, prepare, interrupt, preserved, restored } = await setup(t, 'receipt',
      { parked: 'main', createdOnly: true });
    interrupt(stop);
    await preserved();
    assert.equal(await fs.readFile(file(mainSlot), 'utf8'), installed);
    const previous = await fs.lstat(file(mainSlot), { bigint: true });
    await assert.rejects(fs.lstat(file(addon)), { code: 'ENOENT' });
    const retry = await prepare();
    assert.ok(retry.review.preview?.action === 'restore' && retry.restore);
    assert.deepEqual(retry.review.preview.files, [{ path: addon, replace: false }]);
    assert.equal(retry.review.preview.retained, 1);
    assert.deepEqual(await retry.restore(), { restored: 1 });
    const current = await fs.lstat(file(mainSlot), { bigint: true });
    assert.equal(current.ino, previous.ino);
    assert.equal(current.ctimeNs, previous.ctimeNs);
    await restored();
  });
}

test('a recheck consumes the same approval and a changed or expired preview cannot create a file', async t => {
  const { root, prepare } = await setup(t);
  const before = await snapshot(root);
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const checked = await prepare();
  assert.ok(checked.recheck && checked.restore);
  await checked.recheck();
  await assert.rejects(checked.restore(), stale);
  const expired = await prepare();
  assert.ok(expired.restore);
  now += 60_000;
  await assert.rejects(expired.restore(), stale);
  const edited = await prepare();
  assert.ok(edited.review.preview?.action === 'restore' && edited.restore);
  edited.review.preview.files[0]!.path = 'Mods/Other.dll';
  await assert.rejects(edited.restore(), stale);
  assert.deepEqual(await snapshot(root), before);
});

test('two independent approvals cannot both create the missing DLL', async t => {
  const { prepare, restored } = await setup(t);
  const [a, b] = await Promise.all([prepare(), prepare()]);
  assert.ok(a.restore && b.restore);
  const results = await Promise.allSettled([a.restore(), b.restore()]);
  assert.deepEqual(results.filter(r => r.status === 'fulfilled'), [{ status: 'fulfilled', value: { restored: 1 } }]);
  assert.match(String(results.find(r => r.status === 'rejected')?.reason), stopped);
  await restored();
});

test('a second launcher sees the exclusive writer before restoration opens its target', async t => {
  const { prepare, file, interrupt, restored } = await setup(t);
  const { restore } = await prepare();
  assert.ok(restore);
  let attempts = 0;
  const open = fs.open;
  t.mock.method(fs, 'open', async (...args: Parameters<typeof open>) => {
    if (args[0] === file(addon) && args[1] === 'wx') {
      interrupt('contender');
      attempts++;
    }
    return open(...args);
  });
  assert.deepEqual(await restore(), { restored: 1 });
  assert.equal(attempts, 1);
  await restored();
});

for (const change of ['copy', 'receipt', 'backup', 'installed', 'active', 'parked', 'switch', 'marker']) {
  test('restore refuses changed evidence or a new occupant: ' + change, async t => {
    const { root, file, folder, prepare } = await setup(t, 'first', { parked: 'addon' });
    const { restore } = await prepare();
    assert.ok(restore);
    if (change === 'active' || change === 'parked' || change === 'switch') {
      const rel = change === 'switch' ? switchMarker : change === 'active' ? addon : addon + '.disabled';
      await fs.writeFile(file(rel), added, { flag: 'wx' });
    } else {
      const target = change === 'copy' ? path.join(folder, '0.bin') :
        file(change === 'receipt' ? receipt : change === 'backup' ? backup : change === 'installed' ? main : marker);
      const saved = path.join(root, 'saved');
      await fs.rename(target, saved);
      await fs.copyFile(saved, target);
    }
    const before = await snapshot(root);
    await assert.rejects(restore(), stale);
    const retry = await prepare();
    assert.equal(retry.review.preview?.action, 'hold');
    assert.equal(retry.restore, undefined);
    assert.equal(retry.cleanup, undefined);
    assert.deepEqual(await snapshot(root), before);
  });
}

for (const parked of [false, true]) {
  test('a rejected source check cannot publish a file, parked=' + parked, async t => {
    const { file, folder, addonSlot, prepare, preserved } = await setup(t, 'first', parked ? { parked: 'addon' } : {});
    const { restore } = await prepare();
    assert.ok(restore);
    const refused = Error('fixture-private-refusal');
    const calls: string[][] = [];
    await assert.rejects(restore(async (source, hash) => {
      calls.push([source, hash]);
      throw refused;
    }), error => error === refused);
    assert.deepEqual(calls, [[path.join(folder, '0.bin'), sha256(added)]]);
    await assert.rejects(restore(), stale);
    await assert.rejects(fs.lstat(file(addonSlot)), { code: 'ENOENT' });
    await preserved();
  });
}

test('a new occupant appearing during the source check is not overwritten', async t => {
  const { file, prepare, preserved } = await setup(t);
  const { restore } = await prepare();
  assert.ok(restore);
  await assert.rejects(restore(async () => {
    await fs.writeFile(file(addon), 'user', { flag: 'wx' });
  }), stopped);
  assert.equal(await fs.readFile(file(addon), 'utf8'), 'user');
  assert.equal((await prepare()).restore, undefined);
  await preserved();
});

test('all sources are checked before creating even the first DLL', async t => {
  const { root, prepare, folder } = await setup(t, 'receipt', { parked: 'main', createdOnly: true });
  const { restore } = await prepare();
  assert.ok(restore);
  const before = await snapshot(root);
  const refused = Error('fixture-private-last-check');
  const seen: string[][] = [];
  await assert.rejects(restore(async (source, hash) => {
    seen.push([source, hash]);
    if (seen.length === 2) throw refused;
  }), error => error === refused);
  assert.deepEqual(seen, [[path.join(folder, '1.bin'), sha256(installed)], [path.join(folder, '0.bin'), sha256(added)]]);
  assert.deepEqual(await snapshot(root), before);
});

test('expiration during the first source check stops the remaining checks before any ticket', async t => {
  const { root, prepare } = await setup(t, 'receipt', { parked: 'main', createdOnly: true });
  const before = await snapshot(root);
  let now = Date.now(), calls = 0;
  t.mock.method(Date, 'now', () => now);
  const { restore } = await prepare();
  assert.ok(restore);
  await assert.rejects(restore(async () => {
    calls++;
    now += 60_000;
  }), stale);
  assert.equal(calls, 1);
  await assert.rejects(restore(), stale);
  const retry = await prepare();
  assert.ok(retry.restore && retry.review.preview?.action === 'restore');
  assert.deepEqual(await snapshot(root), before);
});

for (const change of ['target', 'ticket', 'torn']) {
  test('a completed write cannot authorize cleanup after a change to its ' + change, async t => {
    const { root, home, file, prepare, restored, preserved } = await setup(t);
    const { restore } = await prepare();
    assert.ok(restore);
    await restore();
    const cleanup = await restored();
    const directory = path.join(home, 'mod-removals');
    const name = (await fs.readdir(directory)).find(entry => entry.endsWith('.restore-0'));
    assert.ok(name);
    const ticket = path.join(directory, name);
    if (change === 'torn') await fs.appendFile(ticket, '["created"');
    else {
      const target = change === 'target' ? file(addon) : ticket;
      const saved = path.join(root, 'saved');
      await fs.rename(target, saved);
      await fs.copyFile(saved, target);
    }
    const before = await snapshot(root);
    await assert.rejects(cleanup(), stale);
    const retry = await prepare();
    assert.equal(retry.review.preview?.action, 'hold');
    assert.equal(retry.cleanup, undefined);
    assert.equal(retry.restore, undefined);
    assert.deepEqual(await snapshot(root), before);
    await preserved();
  });
}

// Interleave a real second write at the journal boundary, before its write
// resolves. The restorer's exclusive file handle can still be open here.
function duringEntry(t: TestContext, kind: 'created' | 'done', index: number, change: () => Promise<void>) {
  const open = fs.open;
  let changed = false;
  t.mock.method(fs, 'open', async (...args: Parameters<typeof open>) => {
    const handle = await open(...args);
    if (args[1] === 'r+' && String(args[0]).endsWith('.restore-0')) {
      const write = handle.write.bind(handle);
      t.mock.method(handle, 'write', async (buffer: Buffer, offset: number, length: number, position: number) => {
        const row = JSON.parse(buffer.toString('utf8', offset, offset + length));
        if (!changed && row[0] === kind && row[1] === index) {
          await change();
          changed = true;
        }
        return write(buffer, offset, length, position);
      });
    }
    return handle;
  });
  return () => assert.ok(changed, 'expected an interleaved write during ' + kind);
}

for (const bytes of [added.slice(0, 7), added]) {
  test('external bytes in the empty restore slot survive rollback, length=' + bytes.length, async t => {
    const { file, prepare, preserved } = await setup(t);
    const { restore } = await prepare();
    assert.ok(restore);
    const target = file(addon);
    const fired = duringEntry(t, 'created', 0, async () => {
      assert.equal((await fs.lstat(target)).size, 0);
      await fs.writeFile(target, bytes, { flag: 'r+' });
    });
    await assert.rejects(restore(), stopped);
    fired();
    assert.equal(await fs.readFile(target, 'utf8'), bytes);
    const next = await prepare();
    assert.equal(next.review.preview?.action, 'hold');
    assert.equal(next.cleanup, undefined);
    assert.equal(next.restore, undefined);
    await preserved();
  });
}

for (const slot of ['completed', 'next', 'opposite']) {
  test('stop before publishing the next DLL when another slot changes: ' + slot, async t => {
    const { root, file, mainSlot, prepare, preserved } = await setup(t, 'receipt',
      { parked: 'main', createdOnly: true });
    const { restore } = await prepare();
    assert.ok(restore);
    const fired = duringEntry(t, 'done', 1, async () => {
      assert.equal(await fs.readFile(file(mainSlot), 'utf8'), installed);
      await assert.rejects(fs.lstat(file(addon)), { code: 'ENOENT' });
      if (slot === 'completed') {
        const saved = path.join(root, 'saved');
        await fs.rename(file(mainSlot), saved);
        await fs.copyFile(saved, file(mainSlot));
      } else {
        await fs.writeFile(file(slot === 'next' ? addon : main), 'independent', { flag: 'wx' });
      }
    });
    await assert.rejects(restore(), stopped);
    fired();
    assert.equal(await fs.readFile(file(mainSlot), 'utf8'), installed);
    if (slot === 'opposite') assert.equal(await fs.readFile(file(main), 'utf8'), 'independent');
    if (slot === 'next') assert.equal(await fs.readFile(file(addon), 'utf8'), 'independent');
    else await assert.rejects(fs.lstat(file(addon)), { code: 'ENOENT' });
    const next = await prepare();
    assert.equal(next.review.preview?.action, 'hold');
    assert.equal(next.cleanup, undefined);
    assert.equal(next.restore, undefined);
    await preserved();
  });
}

for (const fault of ['ticket-access', 'ticket-full', 'target-access', 'created', 'target-full', 'partial', 'done']) {
  test('restore failure preserves evidence and never overwrites a partial file: ' + fault, async t => {
    const { home, file, prepare, preserved } = await setup(t);
    const { restore } = await prepare();
    assert.ok(restore);
    const open = fs.open;
    let steps = 0, injected = false;
    const fail = async () => {
      injected = true;
      throw Object.assign(Error('fixture-private ' + home), { code: fault.endsWith('access') ? 'EACCES' : 'ENOSPC' });
    };
    const unavailable = t.mock.method(fs, 'open', async (...args: Parameters<typeof open>) => {
      const name = String(args[0]);
      const ticket = path.dirname(name) === path.join(home, 'mod-removals') && name.endsWith('.restore-0');
      const target = name === file(addon) && args[1] === 'wx';
      if ((ticket && args[1] === 'wx' && fault === 'ticket-access') || (target && fault === 'target-access')) return fail();
      const handle = await open(...args);
      if (ticket && args[1] === 'wx' && fault === 'ticket-full') t.mock.method(handle, 'writeFile', fail);
      if (ticket && args[1] === 'r+' && ++steps === (fault === 'created' ? 1 : fault === 'done' ? 2 : -1)) {
        t.mock.method(handle, 'write', fail);
      }
      if (target && fault === 'target-full') t.mock.method(handle, 'writeFile', fail);
      if (target && fault === 'partial') {
        t.mock.method(handle, 'writeFile', async () => {
          await handle.write(Buffer.from('part'));
          return fail();
        });
      }
      return handle;
    });
    await assert.rejects(restore(), stopped);
    unavailable.mock.restore();
    assert.ok(injected);
    await assert.rejects(restore(), stale);
    await preserved();
    const next = await prepare();
    if (fault === 'partial') {
      assert.equal(await fs.readFile(file(addon), 'utf8'), 'part');
      assert.equal(next.review.preview?.action, 'hold');
      assert.equal(next.restore, undefined);
      assert.equal(next.cleanup, undefined);
    } else if (fault === 'done') {
      assert.equal(await fs.readFile(file(addon), 'utf8'), added);
      assert.equal(next.review.preview?.action, 'keep');
    } else {
      await assert.rejects(fs.lstat(file(addon)), { code: 'ENOENT' });
      assert.ok(next.restore && next.review.preview?.action === 'restore');
    }
  });
}
