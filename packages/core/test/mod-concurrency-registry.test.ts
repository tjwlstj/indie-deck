import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { after, test, type TestContext } from 'node:test';
import { installModFromFile, listMods, parsePluginsJs, setModEnabled } from '../src/mods/index.ts';
import { loadRegistry } from '../src/registry/index.ts';
import type { GameProfile, InstallReceipt } from '../src/types.ts';
import { cleanupFixtures, makeGame } from './fixtures.ts';

const registry = loadRegistry();
after(cleanupFixtures);
const initial = 'var $plugins = [{"name":"A","status":false},{"name":"B","status":true}];\r\n';
const hash = (s: string) => createHash('sha256').update(s).digest('hex');
const read = (p: string) => fs.readFile(p, 'utf8');

function gameProfile(root: string, name: string): GameProfile {
  return {
    path: root, name, engineId: 'rpgmaker-mz', engineName: 'RPG Maker MZ',
    confidence: 100, alternatives: [], arch: 'x64', captures: {}, installedLoaders: [],
    installedTranslators: [], installedFontBundles: [], notes: [], scannedAt: new Date(0).toISOString(),
  };
}

function fixture(name: string) {
  const root = makeGame('registry-' + name, {
    'js/plugins.js': initial, 'js/plugins/A.js': '// A', 'js/plugins/B.js': '// B', 'saves/slot': 'keep',
  });
  const inputs = makeGame('inputs-' + name, { 'First.js': '// First', 'Second.js': '// Second', 'Peer.js': '// Peer' });
  const profile = gameProfile(root, name);
  const file = (rel: string) => path.join(root, rel);
  const install = (id: string, options: Parameters<typeof installModFromFile>[3] = {}) =>
    installModFromFile(registry, profile, path.join(inputs, id + '.js'), options);
  const toggle = (id: string, enabled: boolean, options: Parameters<typeof setModEnabled>[4] = {}) =>
    setModEnabled(registry, profile, id, enabled, options);
  const receipt = (id: string) => file('.indiedeck/receipts/mod-' + id + '.json');
  const plugin = (id: string) => file('js/plugins/' + id + '.js');
  return { root, profile, file, install, toggle, receipt, plugin, manifest: file('js/plugins.js') };
}

type Fixture = ReturnType<typeof fixture>;
function busy(error: unknown) {
  assert.ok(error instanceof Error, 'a second writer was admitted to the same registry');
  assert.match(error.message, /^ui\.mods\.(busy|stale|unsafe)$/);
}

async function verifyCommit(f: Fixture, id: string, previous: string, current: string) {
  const receipt = JSON.parse(await read(f.receipt(id))) as InstallReceipt;
  assert.equal(receipt.componentId, id);
  assert.equal(receipt.entries.find(e => e.path === 'js/plugins/' + id + '.js')?.sha256, hash('// ' + id));
  assert.equal(await read(f.plugin(id)), '// ' + id);
  const edit = receipt.entries.find(e => e.path === 'js/plugins.js');
  assert.ok(edit?.operation === 'modify' && edit.backup);
  assert.equal(edit.sha256, hash(current));
  assert.equal(edit.backupSha256, hash(previous));
  assert.equal(await read(f.file(edit.backup)), previous);
}

async function noInstall(f: Fixture, id: string) {
  await assert.rejects(fs.stat(f.receipt(id)), { code: 'ENOENT' });
  await assert.rejects(fs.stat(f.plugin(id)), { code: 'ENOENT' });
}

// Re-enter at an exact filesystem boundary, with no timers. The writeFile
// path also exercises the original toggle implementation on regression.
function atWrite(t: TestContext, file: string, enter: () => Promise<unknown>, phase: 'open' | 'truncate' = 'truncate') {
  let entered = false, outcome: unknown;
  const run = async () => {
    if (entered) return;
    entered = true;
    try { outcome = await enter(); } catch (error) { outcome = error; }
  };
  const open = fs.open;
  t.mock.method(fs, 'open', async (...args: Parameters<typeof open>) => {
    const handle = await open(...args);
    if (!entered && args[0] === file && args[1] === 'r+') {
      if (phase === 'open') await run();
      const truncate = handle.truncate.bind(handle);
      handle.truncate = async length => {
        await run();
        await truncate(length);
      };
    }
    return handle;
  });
  const write = fs.writeFile;
  t.mock.method(fs, 'writeFile', async (...args: Parameters<typeof write>) => {
    if (phase === 'truncate' && args[0] === file) await run();
    return write(...args);
  });
  return () => {
    assert.ok(entered, 'write race not exercised');
    busy(outcome);
  };
}

test('two installs at plugins.js truncation cannot publish receipts for a lost entry', async t => {
  const f = fixture('two-installs');
  const check = atWrite(t, f.manifest, () => f.install('Second'));
  await f.install('First');
  check();
  await noInstall(f, 'Second');
  const first = await read(f.manifest);
  assert.deepEqual(parsePluginsJs(first).map(r => r.name), ['A', 'B', 'First']);
  await verifyCommit(f, 'First', initial, first);
  await f.install('Second');
  const second = await read(f.manifest);
  assert.deepEqual(parsePluginsJs(second).map(r => r.name), ['A', 'B', 'First', 'Second']);
  await verifyCommit(f, 'First', initial, first);
  await verifyCommit(f, 'Second', first, second);
});

test('two approved toggles cannot lose the deactivation of a different RPG Maker plugin', async t => {
  const f = fixture('two-toggles');
  let approvals = 0;
  const check = atWrite(t, f.manifest, async () => {
    assert.equal(approvals, 1);
    await f.toggle('B', false);
  });
  await f.toggle('A', true, { beforeEnable: async () => { ++approvals; } });
  check();
  assert.equal(await read(f.manifest), initial.replace('false', 'true'));
  await f.toggle('B', false);
  assert.deepEqual(parsePluginsJs(await read(f.manifest)), [
    { name: 'A', status: true }, { name: 'B', status: false },
  ]);
  assert.equal(await read(f.manifest + '.indiedeck.bak'), initial);
});

test('a toggle excludes a concurrent install but allows previews and another game with the same plugin names', async t => {
  const f = fixture('toggle-install');
  const separate = fixture('other-game');
  const check = atWrite(t, f.manifest, async () => {
    const rows = await listMods(registry, f.profile);
    assert.deepEqual(rows.map(m => m.name).sort(), ['A', 'B']);
    const preview = await f.install('First', { dryRun: true });
    assert.deepEqual(preview.files, ['js/plugins/First.js']);
    await f.toggle('B', false, { dryRun: true });
    await noInstall(f, 'First');
    assert.equal(await read(f.manifest), initial);
    await separate.install('First');
    return f.install('First');
  });
  await f.toggle('A', true);
  check();
  await noInstall(f, 'First');
  assert.equal(await read(f.manifest), initial.replace('false', 'true'));
  await verifyCommit(separate, 'First', initial, await read(separate.manifest));
  await f.install('First');
  await verifyCommit(f, 'First', initial.replace('false', 'true'), await read(f.manifest));
});

test('an approved replacement reserves plugins.js before the first payload byte is changed', async t => {
  const f = fixture('install-toggle');
  await fs.writeFile(f.plugin('First'), '// user', { flag: 'wx' });
  let approvals = 0;
  const check = atWrite(t, f.plugin('First'), async () => {
    assert.equal(approvals, 1);
    assert.equal(await read(f.plugin('First')), '// user');
    return f.toggle('B', false);
  });
  const { receipt } = await f.install('First', { confirmOverwrites: async files => {
    ++approvals;
    assert.deepEqual(files, ['js/plugins/First.js']);
    return true;
  } });
  check();
  const entry = receipt?.entries.find(e => e.path === 'js/plugins/First.js');
  assert.ok(entry?.backup);
  assert.equal(await read(f.file(entry.backup)), '// user');
  assert.equal(entry.backupSha256, hash('// user'));
  await verifyCommit(f, 'First', initial, await read(f.manifest));
  await assert.rejects(fs.stat(f.manifest + '.indiedeck.bak'), { code: 'ENOENT' });
});

test('the active registry handle already excludes installs before the final read', async t => {
  const f = fixture('registry-open');
  const check = atWrite(t, f.manifest, () => f.install('First'), 'open');
  await f.toggle('B', false);
  check();
  await noInstall(f, 'First');
  assert.equal(await read(f.manifest), initial.replace('true', 'false'));
  assert.equal(await read(f.manifest + '.indiedeck.bak'), initial);
});

test('an install completed during overwrite approval survives the stale prompt and a later retry', async () => {
  const f = fixture('approval-install');
  await fs.writeFile(f.plugin('First'), '// original', { flag: 'wx' });
  await assert.rejects(f.install('First', { confirmOverwrites: async () => {
    await f.install('Second');
    return true;
  } }), { message: 'ui.mods.stale' });
  const second = await read(f.manifest);
  assert.deepEqual(parsePluginsJs(second).map(r => r.name), ['A', 'B', 'Second']);
  assert.equal(await read(f.plugin('First')), '// original');
  await assert.rejects(fs.stat(f.receipt('First')), { code: 'ENOENT' });
  await verifyCommit(f, 'Second', initial, second);
  await f.install('First', { confirmOverwrites: async () => true });
  const both = await read(f.manifest);
  assert.deepEqual(parsePluginsJs(both).map(r => r.name), ['A', 'B', 'Second', 'First']);
  await verifyCommit(f, 'First', second, both);
  await verifyCommit(f, 'Second', initial, second);
});

test('a completed deactivation during enable approval invalidates only the stale toggle', async () => {
  const f = fixture('approval-toggle');
  await assert.rejects(f.toggle('A', true, {
    beforeEnable: async () => { await f.toggle('B', false); },
  }), { message: 'ui.mods.stale' });
  const disabled = initial.replace('true', 'false');
  assert.equal(await read(f.manifest), disabled);
  await f.toggle('A', true);
  assert.equal(await read(f.manifest), disabled.replace('false', 'true'));
  assert.equal(await read(f.manifest + '.indiedeck.bak'), initial);
});

test('a failed receipt holds the registry claim through rollback and preserves earlier commitments', async t => {
  const f = fixture('receipt-failure');
  await f.toggle('A', true);
  const enabled = await read(f.manifest);
  await f.install('Peer');
  const committed = await read(f.manifest);
  const previousReceipt = await read(f.receipt('Peer'));
  await fs.writeFile(f.plugin('First'), '// user', { flag: 'wx' });
  const open = fs.open;
  let atReceipt = false, failed = false, atRollback = false;
  let publishAttempt: unknown, rollbackAttempt: unknown;
  t.mock.method(fs, 'open', async (...args: Parameters<typeof open>) => {
    if (!atReceipt && args[0] === f.receipt('First') && args[1] === 'wx') {
      assert.match(await read(f.manifest), /"name":"First"/);
      assert.equal(await read(f.plugin('First')), '// First');
      atReceipt = true;
      publishAttempt = await f.install('Second').catch(error => error);
      failed = true;
      throw Object.assign(new Error('no space for receipt'), { code: 'ENOSPC' });
    }
    const handle = await open(...args);
    if (failed && !atRollback && args[0] === f.manifest && args[1] === 'r+') {
      const truncate = handle.truncate.bind(handle);
      handle.truncate = async length => {
        if (!atRollback) {
          atRollback = true;
          rollbackAttempt = await f.toggle('B', false).catch(error => error);
        }
        await truncate(length);
      };
    }
    return handle;
  });
  await assert.rejects(f.install('First', { confirmOverwrites: async () => true }), {
    code: 'ENOSPC', rollbackResult: { status: 'complete', attempted: 2, completed: 2, failures: [] },
  });
  assert.ok(atReceipt && atRollback);
  busy(publishAttempt);
  busy(rollbackAttempt);
  assert.equal(await read(f.manifest), committed);
  assert.equal(await read(f.manifest + '.indiedeck.bak'), initial);
  assert.equal(await read(f.plugin('First')), '// user');
  assert.equal(await read(f.file('saves/slot')), 'keep');
  assert.equal(await read(f.receipt('Peer')), previousReceipt);
  await verifyCommit(f, 'Peer', enabled, committed);
  await assert.rejects(fs.stat(f.receipt('First')), { code: 'ENOENT' });
  await noInstall(f, 'Second');
  await f.install('First', { confirmOverwrites: async () => true });
  await verifyCommit(f, 'First', committed, await read(f.manifest));
  assert.equal(await read(f.receipt('Peer')), previousReceipt);
});

test('UE4SS toggles also serialize by shared mods.txt and preserve comments, disabled lines and first backup', async t => {
  const dir = 'Example/Binaries/Win64/ue4ss/Mods';
  const list = '; A : 1\r\nA : 0\r\nB : 1\r\n# leave alone\r\nC : 0\r\n';
  const root = makeGame('mods-txt', {
    [dir + '/A/mod.dll']: 'a', [dir + '/B/mod.dll']: 'b', [dir + '/C/mod.dll']: 'c', [dir + '/mods.txt']: list,
  });
  const profile: GameProfile = { ...gameProfile(root, 'ue4ss'), engineId: 'unreal', engineName: 'Unreal',
    captures: { shippingBinDir: 'Example/Binaries/Win64' }, installedLoaders: [{ loaderId: 'ue4ss', markers: [dir] }] };
  const manifest = path.join(root, dir, 'mods.txt');
  const check = atWrite(t, manifest, () => setModEnabled(registry, profile, 'B', false));
  await setModEnabled(registry, profile, 'A', true);
  check();
  const first = list.replace('A : 0', 'A : 1');
  assert.equal(await read(manifest), first);
  await setModEnabled(registry, profile, 'B', false);
  assert.equal(await read(manifest), first.replace('B : 1', 'B : 0'));
  assert.equal(await read(manifest + '.indiedeck.bak'), list);
});

test('registry previews on an idle game create no receipt, backup, lock or payload', async () => {
  const f = fixture('preview');
  const before = await fs.readdir(f.root, { recursive: true });
  const [installed, toggled] = await Promise.all([
    f.install('First', { dryRun: true }),
    f.toggle('A', true, { dryRun: true, beforeEnable: async () => assert.fail('preview must not scan') }),
  ]);
  assert.equal(installed.receipt, undefined);
  assert.deepEqual(installed.files, ['js/plugins/First.js']);
  assert.equal(toggled.strategy, 'registry-flag');
  assert.deepEqual((await fs.readdir(f.root, { recursive: true })).sort(), before.sort());
  assert.equal(await read(f.manifest), initial);
});

for (const interruption of ['pending', 'other writer', 'disk full'] as const) {
  test('registry toggle after truncation keeps the first backup and protects the latest edit on ' + interruption, async t => {
    const f = fixture('interruption-' + interruption);
    await f.toggle('A', true);
    const committed = await read(f.manifest);
    assert.notEqual(committed, initial);
    const planned = committed.replace('"B","status":true', '"B","status":false');
    const prefix = planned.slice(0, 25);
    const marker = f.file('.indiedeck/config-write.pending.json');
    const open = fs.open, write = fs.writeFile;
    let injected = false;
    if (interruption === 'disk full') {
      t.mock.method(fs, 'writeFile', async (...args: Parameters<typeof write>) => {
        if (!injected && Buffer.isBuffer(args[1]) && args[1].toString() === planned) {
          injected = true;
          await write(args[0], prefix);
          throw Object.assign(new Error('disk full'), { code: 'ENOSPC' });
        }
        return write(...args);
      });
    } else {
      t.mock.method(fs, 'open', async (...args: Parameters<typeof open>) => {
        const handle = await open(...args);
        if (!injected && args[0] === f.manifest && args[1] === 'r+') {
          const truncate = handle.truncate.bind(handle);
          handle.truncate = async length => {
            await truncate(length);
            injected = true;
            if (interruption === 'pending') {
              await fs.mkdir(path.dirname(marker), { recursive: true });
              await write(marker, 'save in progress', { flag: 'wx' });
            } else {
              // Identical prefix, but written by someone else before this
              // operation wrote any bytes. It is not ours to roll back.
              await write(f.manifest, prefix);
            }
          };
        }
        return handle;
      });
    }
    const failure = interruption === 'pending' ? { code: 'saving' }
      : interruption === 'disk full' ? { code: 'ENOSPC' } : { message: 'ui.mods.registryReview' };
    await assert.rejects(f.toggle('B', false), failure);
    assert.ok(injected);
    assert.equal(await read(f.manifest + '.indiedeck.bak'), initial);
    assert.equal(await read(f.manifest), interruption === 'other writer' ? prefix : committed);
    if (interruption === 'other writer') return;
    if (interruption === 'pending') {
      assert.equal(await read(marker), 'save in progress');
      await fs.unlink(marker);
    }
    await f.toggle('B', false);
    assert.equal(await read(f.manifest), planned);
    assert.equal(await read(f.manifest + '.indiedeck.bak'), initial);
  });
}
