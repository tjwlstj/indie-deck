import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { after, test } from 'node:test';
import { installModFromFile, setModEnabled } from '../src/mods/index.ts';
import { readReceipts, uninstallReceipt, writeReceipt } from '../src/install/apply.ts';
import { readSafeRemovalReceipts } from '../src/install/receipt-guard.ts';
import { loadRegistry } from '../src/registry/index.ts';
import type { GameProfile, InstallReceipt } from '../src/types.ts';
import { cleanupFixtures, fixtureRoot, makeGame, sha256 } from './fixtures.ts';

const registry = loadRegistry();
const active = 'BepInEx/plugins/Pair.dll';
const parked = active + '.disabled';
const other = 'Mods/Pair.dll';
const keep = { [other]: 'user', 'Saves/One': 'save', 'BepInEx/config/Settings.ini': 'keep' };
const previousHome = process.env.INDIEDECK_HOME;
process.env.INDIEDECK_HOME = path.join(fixtureRoot(), 'home');
after(() => {
  if (previousHome === undefined) delete process.env.INDIEDECK_HOME;
  else process.env.INDIEDECK_HOME = previousHome;
  cleanupFixtures();
});

function profile(name: string, files: Record<string, string>, loaderId = 'bepinex5'): GameProfile {
  return {
    path: makeGame(name, { ...keep, ...files }), name, engineId: loaderId === 'gdweave' ? 'godot' : 'unity',
    engineName: name, arch: 'x64', confidence: 100, alternatives: [], captures: {},
    installedLoaders: [{ loaderId, markers: [] }], installedTranslators: [], installedFontBundles: [],
    notes: [], scannedAt: new Date(0).toISOString(),
  };
}

function snapshot(root: string): unknown {
  return fs.readdirSync(root).sort().map(name => {
    const file = path.join(root, name);
    const stat = fs.lstatSync(file, { bigint: true });
    const content = stat.isSymbolicLink() ? fs.readlinkSync(file) : stat.isDirectory() ? snapshot(file) : fs.readFileSync(file);
    return [name, stat.ino, stat.mtimeNs, content];
  });
}

async function setup(name: string, original = false) {
  const game = profile(name, original ? { [active]: 'original' } : {});
  const source = path.join(makeGame(name + '-input', { 'Pair.dll': 'installed' }), 'Pair.dll');
  let approvals = 0;
  const { receipt } = await installModFromFile(registry, game, source, {
    confirmOverwrites: async paths => { approvals++; assert.deepEqual(paths, [active]); return true; },
  });
  assert.equal(approvals, Number(original));
  assert.equal(receipt!.entries[0]!.backupSha256, original ? sha256('original') : undefined);
  await setModEnabled(registry, game, 'Pair', false);
  const root = game.path;
  const [record] = await readSafeRemovalReceipts(root, []);
  assert.deepEqual(record, receipt);
  return { root, record: record!, game, file: (rel: string) => path.join(root, rel) };
}

async function assertRetained(root: string, receipt: InstallReceipt) {
  const before = snapshot(root);
  for (const dryRun of [true, false]) {
    const result = await uninstallReceipt(receipt, { root, dryRun, force: true });
    assert.equal(result.receiptRetained, true);
    assert.ok(result.keptModified.length + result.missing.length);
    assert.deepEqual([result.removed, result.restored], [[], []]);
    assert.deepEqual(snapshot(root), before);
  }
}

for (const original of [false, true]) {
  test('an enabled DLL restored from a parked state still uses its original receipt ' + original, async () => {
    const { root, game, record, file } = await setup('roundtrip-' + original, original);
    await setModEnabled(registry, game, 'Pair', true);
    const result = await uninstallReceipt(record, { root });
    assert.deepEqual(result, { removed: original ? [] : [active], restored: original ? [active] : [],
      keptModified: [], missing: [] });
    if (original) assert.equal(fs.readFileSync(file(active), 'utf8'), 'original');
    else assert.equal(fs.existsSync(file(active)), false);
    assert.equal(fs.existsSync(file(parked)), false);
    assert.deepEqual(await readReceipts(root), []);
  });

  test('after a disabled DLL switch, remove only the verified file and restore its original if displaced ' + original, async () => {
    const { root, record, file } = await setup('loose-' + original, original);
    const before = snapshot(root);
    const preview = await uninstallReceipt(record, { root, dryRun: true });
    assert.deepEqual(snapshot(root), before);
    assert.deepEqual(preview, { removed: [parked], restored: original ? [active] : [], missing: [], keptModified: [] });
    assert.deepEqual(await uninstallReceipt(record, { root }), preview);
    assert.equal(fs.existsSync(file(parked)), false);
    if (original) assert.equal(fs.readFileSync(file(active), 'utf8'), 'original');
    else assert.equal(fs.existsSync(file(active)), false);
    assert.deepEqual(await readReceipts(root), []);
    for (const [name, bytes] of Object.entries(keep)) assert.equal(fs.readFileSync(file(name), 'utf8'), bytes);
  });
}

for (const [loaderId, dir] of [['bepinex5', 'BepInEx/plugins'], ['gdweave', 'GDWeave/mods']] as const) {
  test(loaderId + ' removes only claimed nested files from a parked plugin folder', async () => {
    const folder = dir + '/Pack';
    const held = dir + '.disabled/Pack';
    const game = profile(loaderId, { [folder + '/lib/A.dll']: 'one', [folder + '/B.dll']: 'two',
      [folder + '/options.ini']: 'user' }, loaderId);
    const record = await writeReceipt(game.path, { kind: 'mod', componentId: 'Pack', version: 'local',
      entries: [
        { operation: 'create', path: folder + '/lib/A.dll', sha256: sha256('one') },
        { operation: 'create', path: folder + '/B.dll', sha256: sha256('two') },
      ] });
    await setModEnabled(registry, game, 'Pack', false);
    const first = path.join(game.path, held, 'lib/A.dll');
    await fsp.writeFile(first, 'changed');
    await assertRetained(game.path, record);
    await fsp.writeFile(first, 'one');
    const result = await uninstallReceipt(record, { root: game.path });
    assert.deepEqual(result.removed.sort(), [held + '/B.dll', held + '/lib/A.dll'].sort());
    assert.equal(fs.existsSync(first), false);
    assert.equal(fs.existsSync(path.join(game.path, folder)), false);
    assert.equal(fs.readFileSync(path.join(game.path, held, 'options.ini'), 'utf8'), 'user');
    assert.deepEqual(await readReceipts(game.path), []);
  });
}

for (const disabled of [false, true]) {
  for (const fault of ['second DLL', 'receipt', 'external edit']) {
    const state = disabled ? 'parked' : 'active';
    test(`multi-file removal rolls back the ${state} pack before retry after ${fault}`, async t => {
      const folder = 'BepInEx/plugins/Pack';
      const held = 'BepInEx/plugins.disabled/Pack';
      const slot = disabled ? held : folder;
      const files = [slot + '/lib/A.dll', slot + '/B.dll'] as const;
      const game = profile('rollback-' + state + '-' + fault, {
        [folder + '/lib/A.dll']: 'one', [folder + '/B.dll']: 'two', [folder + '/options.ini']: 'user',
      });
      const root = game.path;
      const file = (rel: string) => path.join(root, rel);
      const record = await writeReceipt(root, { kind: 'mod', componentId: 'Pack', version: 'local',
        entries: [
          { operation: 'create', path: folder + '/lib/A.dll', sha256: sha256('one') },
          { operation: 'create', path: folder + '/B.dll', sha256: sha256('two') },
        ] });
      if (disabled) await setModEnabled(registry, game, 'Pack', false);
      const store = file('.indiedeck/receipts/mod-Pack.json');
      const original = await fsp.readFile(store);
      const [first, second] = [file(files[0]), file(files[1])];
      const restored: string[] = [];
      const open = fsp.open;
      t.mock.method(fsp, 'open', async (...args: Parameters<typeof open>) => {
        const target = String(args[0]);
        if ((target === first || target === second) && args[1] === 'wx') restored.push(target);
        return open(...args);
      });
      const before = snapshot(root);
      const preview = await uninstallReceipt(record, { root, dryRun: true });
      assert.deepEqual(snapshot(root), before);
      assert.deepEqual(restored, []);
      assert.deepEqual(preview, { removed: files, restored: [], missing: [], keptModified: [] });

      let injected = false;
      const unlink = fsp.unlink;
      t.mock.method(fsp, 'unlink', async (target: fs.PathLike) => {
        if (!injected && fault === 'external edit' && target === first) {
          await unlink(target);
          injected = true;
          await fsp.writeFile(second, 'outside');
          return;
        }
        if (!injected && fault !== 'external edit' && target === (fault === 'receipt' ? store : second)) {
          assert.equal(fs.existsSync(first), false);
          assert.equal(fs.existsSync(second), fault === 'second DLL');
          injected = true;
          throw Object.assign(new Error('fixture denied unlink'), { code: 'EACCES' });
        }
        return unlink(target);
      });
      if (fault === 'external edit') {
        const failed = await uninstallReceipt(record, { root });
        assert.equal(failed.receiptRetained, true);
        assert.deepEqual([failed.removed, failed.restored, failed.missing], [[], [], []]);
      } else {
        await assert.rejects(uninstallReceipt(record, { root }), { code: 'EACCES' });
      }
      assert.ok(injected);
      assert.equal(await fsp.readFile(first, 'utf8'), 'one');
      assert.equal(await fsp.readFile(second, 'utf8'), fault === 'external edit' ? 'outside' : 'two');
      assert.deepEqual(await fsp.readFile(store), original);
      assert.deepEqual(restored, fault === 'receipt' ? [second, first] : [first]);
      assert.equal(fs.existsSync(file(disabled ? folder : held)), false);
      assert.equal(await fsp.readFile(file(slot + '/options.ini'), 'utf8'), 'user');
      if (fault === 'external edit') {
        await assertRetained(root, record);
        await fsp.writeFile(second, 'two');
      }
      assert.deepEqual(await uninstallReceipt(record, { root, force: true }), preview);
      assert.deepEqual(await readReceipts(root), []);
      for (const name of [first, second, store]) assert.equal(fs.existsSync(name), false);
      assert.equal(await fsp.readFile(file(slot + '/options.ini'), 'utf8'), 'user');
      for (const [name, bytes] of Object.entries(keep)) assert.equal(await fsp.readFile(file(name), 'utf8'), bytes);
    });
  }
}

async function mixedMod(name: string, disabled: boolean, modifyFirst: boolean) {
  const main = 'Mods/Main.dll', held = main + '.disabled', addon = 'Mods/Addon.dll';
  const backup = '.indiedeck/backups/original/Main.dll';
  const { path: root } = profile(name, {
    [disabled ? held : main]: 'modified', [addon]: 'addon', [backup]: 'original', 'Mods/Settings.ini': 'manual',
  }, 'melonloader');
  const entries: InstallReceipt['entries'] = [
    { operation: 'create', path: addon, sha256: sha256('addon') },
    { operation: 'modify', path: main, sha256: sha256('modified'), backup, backupSha256: sha256('original') },
  ];
  if (modifyFirst) entries.reverse();
  const record = await writeReceipt(root, { kind: 'mod', componentId: 'Mixed', version: 'local', entries });
  const file = (rel: string) => path.join(root, rel);
  const store = file('.indiedeck/receipts/mod-Mixed.json');
  const original = await fsp.readFile(store);
  const read = (rel: string) => fs.readFileSync(file(rel), 'utf8');
  function checkPreserved() {
    assert.equal(read(backup), 'original');
    assert.equal(read('Mods/Settings.ini'), 'manual');
    for (const [rel, bytes] of Object.entries(keep)) assert.equal(read(rel), bytes);
  }
  function checkInstalled() {
    assert.equal(read(disabled ? held : main), 'modified');
    assert.equal(fs.existsSync(file(disabled ? main : held)), false);
    assert.equal(read(addon), 'addon');
    assert.deepEqual(fs.readFileSync(store), original);
    checkPreserved();
  }
  function checkRemoved() {
    assert.equal(read(main), 'original');
    assert.equal(fs.existsSync(file(held)), false);
    assert.equal(fs.existsSync(file(addon)), false);
    checkPreserved();
  }
  const before = snapshot(root);
  const preview = await uninstallReceipt(record, { root, dryRun: true });
  assert.deepEqual(snapshot(root), before);
  assert.deepEqual(preview, {
    removed: disabled ? (modifyFirst ? [held, addon] : [addon, held]) : [addon],
    restored: [main], keptModified: [], missing: [],
  });
  async function retry() {
    checkInstalled();
    assert.deepEqual(await uninstallReceipt(record, { root, force: true }), preview);
    checkRemoved();
    assert.equal(fs.existsSync(store), false);
    assert.deepEqual(await readReceipts(root), []);
  }
  return { root, file, main, held, addon, backup, record, store, original, read, checkPreserved, checkRemoved, retry };
}

for (const disabled of [false, true]) {
  for (const modifyFirst of [false, true]) {
    const scenario = (disabled ? 'parked' : 'active') + (modifyFirst ? '-modify-first' : '-create-first');
    test('mixed removal reverts to the installed state on receipt failure and retries ' + scenario, async t => {
      const { root, record, store, checkRemoved, retry } = await mixedMod('mixed-' + scenario, disabled, modifyFirst);
      const unlink = fsp.unlink;
      let denied = false;
      t.mock.method(fsp, 'unlink', async (target: fs.PathLike) => {
        if (denied || target !== store) return unlink(target);
        checkRemoved();
        denied = true;
        throw Object.assign(Error('receipt in use'), { code: 'EACCES' });
      });
      await assert.rejects(uninstallReceipt(record, { root }), { code: 'EACCES', modRemovalRolledBack: true });
      assert.ok(denied);
      await retry();
    });
  }

  test('mixed removal rolls back a restored original when deleting the add-on fails, disabled=' + disabled, async t => {
    const { root, file, main, held, addon, record, read, retry } = await mixedMod('mixed-busy-' + disabled, disabled, true);
    const unlink = fsp.unlink;
    let denied = false;
    t.mock.method(fsp, 'unlink', async (target: fs.PathLike) => {
      if (denied || target !== file(addon)) return unlink(target);
      assert.equal(read(main), 'original');
      assert.equal(fs.existsSync(file(held)), false);
      denied = true;
      throw Object.assign(Error('add-on in use'), { code: 'EBUSY' });
    });
    await assert.rejects(uninstallReceipt(record, { root }), { code: 'EBUSY', modRemovalRolledBack: true });
    assert.ok(denied);
    await retry();
  });

  test('a changed original backup after deleting the add-on cannot be published, disabled=' + disabled, async t => {
    const { root, file, main, held, addon, backup, record, store, original, read } =
      await mixedMod('mixed-tamper-' + disabled, disabled, false);
    const unlink = fsp.unlink;
    let changed = false;
    t.mock.method(fsp, 'unlink', async (target: fs.PathLike) => {
      await unlink(target);
      if (target !== file(addon) || changed) return;
      changed = true;
      await fsp.writeFile(file(backup), 'external');
    });
    const result = await uninstallReceipt(record, { root, force: true });
    assert.ok(changed);
    assert.equal(result.receiptRetained, true);
    assert.deepEqual([result.removed, result.restored], [[], []]);
    assert.equal(read(addon), 'addon');
    assert.equal(read(disabled ? held : main), 'modified');
    assert.equal(fs.existsSync(file(disabled ? main : held)), false);
    assert.equal(read(backup), 'external');
    assert.equal(read('Mods/Settings.ini'), 'manual');
    assert.deepEqual(await fsp.readFile(store), original);
    await assertRetained(root, record);
  });
}

for (const disabled of [false, true]) for (const replacement of ['external', 'original']) {
  const scenario = replacement + ' bytes, disabled=' + disabled;
  test('mixed rollback preserves an active replacement and reports the verified copy, ' + scenario, async t => {
    const { root, file, main, held, addon, record, store, original, read, checkRemoved, checkPreserved } =
      await mixedMod('mixed-conflict-' + replacement + '-' + disabled, disabled, false);
    const unlink = fsp.unlink;
    let identity: bigint | undefined;
    t.mock.method(fsp, 'unlink', async (target: fs.PathLike) => {
      if (target !== store) return unlink(target);
      checkRemoved();
      // Keep the previous inode alive even for an identical replacement.
      await fsp.rename(file(main), file('outside.saved'));
      await fsp.writeFile(file(main), replacement, { flag: 'wx' });
      identity = (await fsp.lstat(file(main), { bigint: true })).ino;
      throw Object.assign(Error('receipt in use'), { code: 'EACCES' });
    });
    const result = await uninstallReceipt(record, { root, force: true });
    assert.equal(result.receiptRetained, true);
    assert.deepEqual(result.recoveryFiles?.map(item => item.path), [disabled ? held : main]);
    if (disabled) assert.equal(result.recoveryFiles![0]!.reviewPath, main);
    const copy = result.recoveryFiles![0]!.backup!;
    assert.match(copy, /^\.indiedeck\/mod-recovery-[a-f0-9-]+\/\d+\.bin$/);
    assert.equal(read(copy), 'modified');
    assert.equal(read(addon), 'addon');
    assert.equal(read(main), replacement);
    assert.equal((await fsp.lstat(file(main), { bigint: true })).ino, identity);
    assert.equal(read('outside.saved'), 'original');
    assert.deepEqual(await fsp.readFile(store), original);
    checkPreserved();
  });
}

for (const [modifyFirst, undoFails] of [[false, false], [false, true], [true, false]] as const) {
  const mode = (modifyFirst ? 'first' : 'second') + (undoFails ? '-undo-fails' : '-undo-ok');
  test('mixed removal handles an interrupted active rewrite, ' + mode, async t => {
    const { root, file, main, addon, record, store, original, read, retry, checkPreserved } =
      await mixedMod('mixed-write-' + mode, false, modifyFirst);
    const write = fsp.writeFile;
    const interrupted: string[] = [];
    t.mock.method(fsp, 'writeFile', async (...args: Parameters<typeof write>) => {
      const [handle, data] = args;
      if (typeof handle === 'object' && 'fd' in handle && Buffer.isBuffer(data) &&
          data.toString() === (!interrupted.length ? 'original' : 'modified') && (!interrupted.length || undoFails) &&
          (await handle.stat()).ino === fs.statSync(file(main)).ino) {
        assert.equal(fs.existsSync(file(addon)), modifyFirst);
        await write(handle, data.subarray(0, 3));
        interrupted.push(data.toString());
        throw Object.assign(Error('out of space'), { code: 'ENOSPC' });
      }
      return write(...args);
    });
    if (undoFails) {
      const result = await uninstallReceipt(record, { root });
      assert.deepEqual(interrupted, ['original', 'modified']);
      assert.equal(result.receiptRetained, true);
      assert.deepEqual(result.recoveryFiles?.map(item => item.path), [main]);
      assert.equal(read(result.recoveryFiles![0]!.backup!), 'modified');
      assert.equal(read(main), 'mod');
      assert.equal(read(addon), 'addon');
      assert.deepEqual(fs.readFileSync(store), original);
      checkPreserved();
      await assertRetained(root, record);
    } else {
      await assert.rejects(uninstallReceipt(record, { root }), { code: 'ENOSPC', modRemovalRolledBack: true });
      assert.deepEqual(interrupted, ['original']);
      await retry();
    }
  });
}

test('a new claim after deleting an add-on stops mixed removal before writing the original', async t => {
  const { root, file, main, addon, record, store, original, read, checkPreserved } =
    await mixedMod('mixed-new-claim', false, false);
  const unlink = fsp.unlink;
  t.mock.method(fsp, 'unlink', async (target: fs.PathLike) => {
    await unlink(target);
    if (target === file(addon)) await writeReceipt(root, { kind: 'mod', componentId: 'Other', version: 'local',
      entries: [record.entries[1]!] });
  });
  const result = await uninstallReceipt(record, { root, force: true });
  assert.equal(result.receiptRetained, true);
  assert.equal(read(main), 'modified');
  assert.deepEqual(result.recoveryFiles?.map(item => item.path), [addon]);
  assert.equal(read(result.recoveryFiles![0]!.backup!), 'addon');
  assert.deepEqual(fs.readFileSync(store), original);
  assert.equal((await readReceipts(root)).length, 2);
  checkPreserved();
});

for (const fault of ['new file', 'new sibling', 'late open', 'copied bytes changed', 'new claim', 'folder replaced']) {
  test('removal recovery keeps evidence and never replaces another file after ' + fault, async t => {
    const first = 'Mods/First.dll', second = 'Mods/Second.dll', held = second + '.disabled';
    const game = profile('incomplete-' + fault, { [first]: 'one', [held]: 'two', 'Mods/user.ini': 'manual' }, 'melonloader');
    const root = game.path;
    const file = (name: string) => path.join(root, name);
    const record = await writeReceipt(root, { kind: 'mod', componentId: 'Pair', version: 'local', entries: [
      { operation: 'create', path: first, sha256: sha256('one') },
      { operation: 'create', path: second, sha256: sha256('two') },
    ] });
    const receiptFile = file('.indiedeck/receipts/mod-Pair.json');
    const original = await fsp.readFile(receiptFile);
    const open = fsp.open;
    t.mock.method(fsp, 'open', async (...args: Parameters<typeof open>) => {
      if (fault === 'late open' && args[0] === file(held) && args[1] === 'wx') {
        await fsp.writeFile(file(held), 'external', { flag: 'wx' });
      }
      return open(...args);
    });
    const unlink = fsp.unlink;
    let injected = false;
    let replacement = '';
    t.mock.method(fsp, 'unlink', async (target: fs.PathLike) => {
      if (target !== receiptFile || injected) return unlink(target);
      injected = true;
      assert.ok(!fs.existsSync(file(first)) && !fs.existsSync(file(held)));
      if (fault === 'new file' || fault === 'new sibling') {
        await fsp.writeFile(file(fault === 'new file' ? held : second), 'external', { flag: 'wx' });
      } else if (fault === 'copied bytes changed') {
        const dir = (await fsp.readdir(file('.indiedeck'))).find(name => name.startsWith('mod-recovery-'))!;
        replacement = '.indiedeck/' + dir + '/1.bin';
        assert.equal(await fsp.readFile(file(replacement), 'utf8'), 'two');
        await fsp.writeFile(file(replacement), 'external');
      } else if (fault === 'new claim') {
        await writeReceipt(root, { kind: 'mod', componentId: 'Other', version: 'local', entries: [record.entries[0]!] });
      } else if (fault === 'folder replaced') {
        await fsp.rename(file('Mods'), file('old'));
        await fsp.mkdir(file('Mods'));
      }
      throw Object.assign(Error('fixture'), { code: 'EACCES' });
    });
    const result = await uninstallReceipt(record, { root, force: true });
    assert.ok(injected);
    assert.equal(result.receiptRetained, true);
    assert.deepEqual(await fsp.readFile(receiptFile), original);
    const both = fault === 'new claim' || fault === 'folder replaced';
    assert.deepEqual(result.recoveryFiles?.map(item => item.path), both ? [held, first] : [held]);
    for (const item of result.recoveryFiles!) {
      if (fault === 'copied bytes changed') {
        assert.equal(item.backup, undefined);
        assert.equal(await fsp.readFile(file(replacement), 'utf8'), 'external');
      } else {
        assert.match(item.backup!, /^\.indiedeck\/mod-recovery-[a-f0-9-]+\/\d+\.bin$/);
        assert.equal(await fsp.readFile(file(item.backup!), 'utf8'), item.path === first ? 'one' : 'two');
      }
    }
    assert.equal(await fsp.readFile(file(fault === 'folder replaced' ? 'old/user.ini' : 'Mods/user.ini'), 'utf8'), 'manual');
    if (both) assert.equal(fs.existsSync(file(first)), false);
    else assert.equal(await fsp.readFile(file(first), 'utf8'), 'one');
    if (fault === 'new sibling') assert.equal(await fsp.readFile(file(second), 'utf8'), 'external');
    if (fault === 'new file' || fault === 'late open') assert.equal(await fsp.readFile(file(held), 'utf8'), 'external');
    else assert.equal(fs.existsSync(file(held)), false);
  });
}

for (const existing of [false, true]) {
  test('a ' + (existing ? 'rewritten' : 'new') + ' claim during removal protects the next DLL', async t => {
    const first = 'Mods/First.dll', second = 'Mods/Second.dll';
    const { path: root } = profile('claim-' + existing, { [first]: 'one', [second]: 'two' }, 'melonloader');
    const record = await writeReceipt(root, { kind: 'mod', componentId: 'Pair', version: 'local', entries: [
      { operation: 'create', path: first, sha256: sha256('one') },
      { operation: 'create', path: second, sha256: sha256('two') },
    ] });
    const other = { kind: 'mod' as const, componentId: 'Other', version: 'local' };
    const previous = existing ? await writeReceipt(root, { ...other, entries: [] }) : undefined;
    const unlink = fsp.unlink;
    let injected = false;
    t.mock.method(fsp, 'unlink', async (target: fs.PathLike) => {
      assert.notEqual(target, path.join(root, second));
      await unlink(target);
      if (target !== path.join(root, first)) return;
      injected = true;
      const entries = [record.entries[1]!];
      if (previous) {
        await fsp.writeFile(path.join(root, '.indiedeck/receipts/mod-Other.json'), JSON.stringify({ ...previous, entries }));
      } else await writeReceipt(root, { ...other, entries });
    });
    const result = await uninstallReceipt(record, { root });
    assert.ok(injected);
    assert.equal(result.receiptRetained, true);
    assert.equal(await fsp.readFile(path.join(root, second), 'utf8'), 'two');
    assert.deepEqual(result.recoveryFiles?.map(item => item.path), [first]);
    assert.equal(await fsp.readFile(path.join(root, result.recoveryFiles![0]!.backup!), 'utf8'), 'one');
    assert.equal((await readReceipts(root)).length, 2);
  });
}

test('recovery staging failure does not unlink installed files or the receipt', async t => {
  const { root, record, file } = await setup('rollback-space');
  const before = await fsp.readFile(file('.indiedeck/receipts/mod-Pair.json'));
  const open = fsp.open;
  t.mock.method(fsp, 'open', async (...args: Parameters<typeof open>) => {
    if (String(args[0]).endsWith('0.bin') && args[1] === 'wx') throw Object.assign(Error('fixture'), { code: 'ENOSPC' });
    return open(...args);
  });
  await assert.rejects(uninstallReceipt(record, { root }), { code: 'ENOSPC' });
  assert.deepEqual(await fsp.readFile(file('.indiedeck/receipts/mod-Pair.json')), before);
  assert.equal(await fsp.readFile(file(parked), 'utf8'), 'installed');
  assert.equal((await fsp.readdir(file('.indiedeck'))).some(name => name.startsWith('mod-recovery-')), false);
});

for (const scenario of ['both', 'gone', 'modified', 'other claim', 'duplicate alias', 'hardlink', 'junction',
  'stale', 'changed backup', 'missing backup', 'no backup hash', 'shared backup']) {
  test('even a forced removal keeps all evidence for ' + scenario, async () => {
    const { root, record, file } = await setup('blocked-' + scenario, scenario.includes('backup'));
    const store = file('.indiedeck/receipts/mod-Pair.json');
    switch (scenario) {
      case 'both': await fsp.writeFile(file(active), 'installed'); break;
      case 'gone': await fsp.unlink(file(parked)); break;
      case 'modified': await fsp.writeFile(file(parked), 'elsewhere'); break;
      case 'other claim':
      case 'duplicate alias':
        await writeReceipt(root, { kind: 'translator', componentId: 'Owner', version: 'local',
          entries: [{ operation: 'create', path: scenario === 'other claim' ? active : parked, sha256: sha256('installed') }] });
        break;
      case 'hardlink': await fsp.link(file(parked), file('duplicate.dll')); break;
      case 'junction': {
        const external = makeGame('outside', { 'Pair.dll.disabled': 'installed' });
        await fsp.rename(file('BepInEx/plugins'), file('saved'));
        await fsp.symlink(external, file('BepInEx/plugins'), 'junction');
        break;
      }
      case 'stale': await fsp.writeFile(store, JSON.stringify({ ...record, id: 'another' })); break;
      case 'changed backup': await fsp.writeFile(file(record.entries[0]!.backup!), 'modified'); break;
      case 'missing backup': await fsp.unlink(file(record.entries[0]!.backup!)); break;
      case 'shared backup':
        await writeReceipt(root, { kind: 'mod', componentId: 'SecondCopy', version: 'local',
          entries: [{ ...record.entries[0]!, path: 'BepInEx/plugins/Other.dll' }] });
        break;
      case 'no backup hash':
        delete record.entries[0]!.backupSha256;
        await fsp.writeFile(store, JSON.stringify(record));
        break;
    }
    await assertRetained(root, record);
  });
}

test('never guess which inactive copy is managed across BepInEx folder conventions', async () => {
  const folder = 'BepInEx/plugins/Pack/Plugin.dll';
  const game = profile('suffix-collision', {
    'BepInEx/plugins.disabled/Pack/Plugin.dll': 'same',
    'BepInEx/plugins/Pack.disabled/Plugin.dll': 'same',
  });
  const record = await writeReceipt(game.path, { kind: 'mod', componentId: 'Pack', version: 'local',
    entries: [{ operation: 'create', path: folder, sha256: sha256('same') }] });
  await assertRetained(game.path, record);
});

test('a switch started during restoration rolls back only the newly written active file', async t => {
  const { root, record, file } = await setup('marker-race', true);
  const open = fsp.open;
  t.mock.method(fsp, 'open', async (...args: Parameters<typeof open>) => {
    if (String(args[0]) === file(active) && args[1] === 'wx') {
      await fsp.writeFile(file('.indiedeck/mod-switch.json'), 'in progress');
    }
    return open(...args);
  });
  await assert.rejects(uninstallReceipt(record, { root }), { message: 'ui.modProfiles.status.pending' });
  assert.equal(fs.existsSync(file(active)), false);
  assert.equal(fs.readFileSync(file(parked), 'utf8'), 'installed');
  assert.equal(fs.readFileSync(file('.indiedeck/mod-switch.json'), 'utf8'), 'in progress');
  assert.deepEqual(await readReceipts(root), [record]);
});

test('a collision during exclusive restore preserves the new file, disabled copy and receipt', async t => {
  const { root, record, file } = await setup('active-race', true);
  const open = fsp.open;
  let injected = false;
  t.mock.method(fsp, 'open', async (...args: Parameters<typeof open>) => {
    if (String(args[0]) === file(active) && args[1] === 'wx') {
      injected = true;
      await fsp.writeFile(file(active), 'outside');
    }
    return open(...args);
  });
  await assert.rejects(uninstallReceipt(record, { root }));
  assert.ok(injected);
  assert.equal(fs.readFileSync(file(active), 'utf8'), 'outside');
  assert.equal(fs.readFileSync(file(parked), 'utf8'), 'installed');
  assert.deepEqual(await readReceipts(root), [record]);
});

test('an edit during a guarded active restore keeps the new bytes and original receipt', async t => {
  const { root, game, record, file } = await setup('active-edit', true);
  await setModEnabled(registry, game, 'Pair', true);
  const cp = fsp.cp;
  let changed = false;
  t.mock.method(fsp, 'cp', async (...args: Parameters<typeof cp>) => {
    await cp(...args);
    if (String(args[0]) === file(active)) {
      changed = true;
      await fsp.writeFile(file(active), 'outside');
    }
  });
  await assert.rejects(uninstallReceipt(record, { root, force: true }), { message: 'ui.mods.stale' });
  assert.ok(changed);
  assert.equal(fs.readFileSync(file(active), 'utf8'), 'outside');
  assert.equal(fs.readFileSync(file(record.entries[0]!.backup!), 'utf8'), 'original');
  assert.deepEqual(await readReceipts(root), [record]);
});

test('a disabled MelonLoader DLL does not select the same DLL in BepInEx', async () => {
  const game = profile('dual', { [active]: 'same', [other]: 'same' }, 'melonloader');
  const record = await writeReceipt(game.path, { kind: 'mod', componentId: 'Pair-Melon', version: 'local',
    entries: [{ path: other, operation: 'create', sha256: sha256('same') }] });
  await setModEnabled(registry, game, 'Pair', false, { loaderId: 'melonloader' });
  const result = await uninstallReceipt(record, { root: game.path });
  assert.deepEqual(result.removed, [other + '.disabled']);
  assert.equal(fs.existsSync(path.join(game.path, other + '.disabled')), false);
  assert.equal(fs.readFileSync(path.join(game.path, active), 'utf8'), 'same');
  assert.deepEqual(await readReceipts(game.path), []);
});

for (const [loaderId, dir] of [['bepinex5', 'BepInEx/plugins'], ['gdweave', 'GDWeave/mods']] as const) {
  for (const conflict of ['none', 'user file', 'rmdir']) {
    test(loaderId + ' rolls back mixed parked folders and retries, conflict=' + conflict, async t => {
      const live = dir + '/Pack/', held = dir + '.disabled/Pack/';
      const pack = live.slice(0, -1);
      const backup = '.indiedeck/backups/original/Pack/';
      const main = 'Main.dll', addon = 'Addon.dll', part = 'lib/Part.dll';
      const { path: root } = profile('mixed-folder-' + loaderId + '-' + conflict, {
        [held + main]: 'modified', [held + addon]: 'added', [held + part]: 'patched',
        [held + 'options.ini']: 'user', [backup + main]: 'original', [backup + part]: 'part',
      }, loaderId);
      const record = await writeReceipt(root, { kind: 'mod', componentId: 'Pack', version: 'local',
        entries: [
          { operation: 'modify', path: live + main, sha256: sha256('modified'),
            backup: backup + main, backupSha256: sha256('original') },
          { operation: 'create', path: live + addon, sha256: sha256('added') },
          { operation: 'modify', path: live + part, sha256: sha256('patched'),
            backup: backup + part, backupSha256: sha256('part') },
        ] });
      const file = (rel: string) => path.join(root, rel);
      const read = (rel: string) => fs.readFileSync(file(rel), 'utf8');
      const store = file('.indiedeck/receipts/mod-Pack.json');
      const original = await fsp.readFile(store);
      function checkPreserved() {
        assert.equal(read(held + 'options.ini'), 'user');
        assert.equal(read(backup + main), 'original');
        assert.equal(read(backup + part), 'part');
        for (const [rel, bytes] of Object.entries(keep)) assert.equal(read(rel), bytes);
      }
      function checkRemoved() {
        for (const name of [main, addon, part]) assert.equal(fs.existsSync(file(held + name)), false);
        assert.equal(read(live + main), 'original');
        assert.equal(read(live + part), 'part');
        assert.equal(fs.existsSync(file(live + addon)), false);
        checkPreserved();
      }
      assert.equal(fs.existsSync(file(dir)), false);
      const before = snapshot(root);
      const preview = await uninstallReceipt(record, { root, dryRun: true });
      assert.deepEqual(snapshot(root), before);
      assert.deepEqual(preview, { removed: [held + main, held + addon, held + part],
        restored: [live + main, live + part], keptModified: [], missing: [] });

      const incoming = live + 'lib/user.ini';
      let denied = false;
      let rmdirDenied = false;
      if (conflict === 'rmdir') {
        const rmdir = fsp.rmdir;
        t.mock.method(fsp, 'rmdir', async (...args: Parameters<typeof rmdir>) => {
          if (denied && args[0] === file(pack)) {
            rmdirDenied = true;
            throw Object.assign(Error('directory in use'), { code: 'EPERM' });
          }
          return rmdir(...args);
        });
      }
      const unlink = fsp.unlink;
      t.mock.method(fsp, 'unlink', async (target: fs.PathLike) => {
        if (denied || target !== store) return unlink(target);
        checkRemoved();
        if (conflict === 'user file') await fsp.writeFile(file(incoming), 'incoming', { flag: 'wx' });
        denied = true;
        throw Object.assign(Error('receipt in use'), { code: 'EACCES' });
      });
      if (conflict === 'none') {
        await assert.rejects(uninstallReceipt(record, { root }), { code: 'EACCES', modRemovalRolledBack: true });
      } else {
        const result = await uninstallReceipt(record, { root });
        assert.equal(result.receiptRetained, true);
        assert.deepEqual([result.removed, result.restored], [[], []]);
        assert.deepEqual(result.recoveryFiles?.map(item => item.path).sort(), [held + main, held + part].sort());
        for (const item of result.recoveryFiles!) {
          assert.equal(item.reviewPath, pack);
          assert.match(item.backup!, /^\.indiedeck\/mod-recovery-[a-f0-9-]+\/\d+\.bin$/);
          assert.equal(read(item.backup!), item.path === held + main ? 'modified' : 'patched');
        }
      }
      assert.ok(denied);
      assert.equal(rmdirDenied, conflict === 'rmdir');
      t.mock.restoreAll();
      assert.deepEqual(await fsp.readFile(store), original);
      assert.equal(read(held + main), 'modified');
      assert.equal(read(held + addon), 'added');
      assert.equal(read(held + part), 'patched');
      checkPreserved();
      if (conflict !== 'none') {
        assert.ok(fs.statSync(file(pack)).isDirectory());
        if (conflict === 'user file') assert.equal(read(incoming), 'incoming');
        for (const name of [main, addon, part]) assert.equal(fs.existsSync(file(live + name)), false);
        await assertRetained(root, record);
        // Simulate the user resolving the conflict before retrying.
        if (conflict === 'user file') {
          await fsp.rename(file(incoming), file('user.saved'));
          await fsp.rmdir(file(live + 'lib'));
        }
        await fsp.rmdir(file(pack));
        await fsp.rmdir(file(dir));
      }
      assert.equal(fs.existsSync(file(dir)), false);
      assert.deepEqual(await uninstallReceipt(record, { root, force: true }), preview);
      checkRemoved();
      if (conflict === 'user file') assert.equal(read('user.saved'), 'incoming');
      assert.deepEqual(await readReceipts(root), []);
    });
  }
}
