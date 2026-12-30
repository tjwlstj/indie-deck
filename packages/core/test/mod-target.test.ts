import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { after, test, type TestContext } from 'node:test';
import { crc32 } from 'node:zlib';
import { installModFromFile, listMods, setModEnabled } from '../src/mods/index.ts';
import { FileTransaction } from '../src/install/transaction.ts';
import { t } from '../src/i18n/index.ts';
import { loadRegistry } from '../src/registry/index.ts';
import type { GameProfile } from '../src/types.ts';
import { cleanupFixtures, fixtureRoot, makeGame } from './fixtures.ts';
import { receiptStageName } from './fixtures/mod-concurrency.ts';

const registry = loadRegistry();
const bep = 'BepInEx/plugins/Same.dll';
const melon = 'Mods/Same.dll';
const disabled = melon + '.disabled';
const conflict = /^Error: ui\.mods\.(ambiguous|conflict)$/;
const originalHome = process.env.INDIEDECK_HOME;
process.env.INDIEDECK_HOME = path.join(fixtureRoot(), 'installation-home');
after(() => {
  if (originalHome === undefined) delete process.env.INDIEDECK_HOME;
  else process.env.INDIEDECK_HOME = originalHome;
  cleanupFixtures();
});

/** A ZIP with one uncompressed entry to exercise the real output review. */
function pluginZip(filename: string) {
  const name = Buffer.from(filename), data = Buffer.from('plugin');
  const local = Buffer.alloc(30), central = Buffer.alloc(46), end = Buffer.alloc(22);
  local.writeUInt32LE(0x04034b50);
  local.writeUInt16LE(20, 4);
  local.writeUInt32LE(crc32(data), 14);
  local.writeUInt32LE(data.length, 18);
  local.writeUInt32LE(data.length, 22);
  local.writeUInt16LE(name.length, 26);
  central.writeUInt32LE(0x02014b50);
  central.writeUInt16LE(20, 4);
  local.copy(central, 6, 4);
  end.writeUInt32LE(0x06054b50);
  end.writeUInt16LE(1, 8);
  end.writeUInt16LE(1, 10);
  end.writeUInt32LE(central.length + name.length, 12);
  end.writeUInt32LE(local.length + name.length + data.length, 16);
  return Buffer.concat([local, name, data, central, name, end]);
}

for (const name of ['Demo', 'Demo.disabled']) {
  test('BepInEx 5 moves the entire folder outside recursive discovery and preserves ' + name, async () => {
    const active = 'BepInEx/plugins/' + name;
    const inactive = 'BepInEx/plugins.disabled/' + name;
    const nested = '/nested/code/Plugin.dll';
    const profile = game('bep5-folder-' + name, { [active + nested]: 'DLL', [active + '/settings.ini']: 'keep' });
    const loaderId = 'bepinex5';
    const rows = async () => (await listMods(registry, profile)).map(m => [m.id, m.name, m.file, m.enabled]);
    assert.deepEqual(await rows(), [[name, name, active, true]]);
    for (const enabled of [false, true]) {
      const from = enabled ? inactive : active, to = enabled ? active : inactive;
      const before = snapshot(profile.path);
      const options = { loaderId, expectedFile: from };
      const plan = await setModEnabled(registry, profile, name, enabled, { ...options, dryRun: true });
      assert.deepEqual(plan, { mod: name, from, to: path.normalize(to), strategy: 'move-to-disabled' });
      assert.deepEqual(snapshot(profile.path), before);
      const scans: string[] = [];
      const result = await setModEnabled(registry, profile, name, enabled, {
        ...options, beforeEnable: async file => { scans.push(file); },
      });
      assert.deepEqual(result, plan);
      assert.deepEqual(scans, enabled ? [path.join(profile.path, from)] : []);
      assert.deepEqual(await rows(), [[name, name, to, enabled]]);
      assert.equal(fs.existsSync(path.join(profile.path, from)), false);
      assert.equal(fs.readFileSync(path.join(profile.path, to + nested), 'utf8'), 'DLL');
      assert.equal(fs.readFileSync(path.join(profile.path, to, 'settings.ini'), 'utf8'), 'keep');
    }
  });
}

/** Inject an edit after the DLL or receipt has only one name. */
const dllStageName = /^\.indiedeck-dll-[a-f0-9-]{36}\.tmp$/;
function afterPublication(t: TestContext, receipt: string, change: () => void, stage = receiptStageName) {
  const unlink = fsp.unlink;
  t.mock.method(fsp, 'unlink', async (file: Parameters<typeof unlink>[0]) => {
    await unlink(file);
    if (typeof file === 'string' && path.dirname(file) === path.dirname(receipt) &&
        stage.test(path.basename(file))) {
      assert.equal(fs.lstatSync(receipt).nlink, 1);
      change();
    }
  });
}

for (const scenario of ['loose', 'zip', 'fresh', 'receipt', 'backup'] as const) {
  test('late mod publication preserves a foreign file / ' + scenario, async t => {
    const overwrite = scenario !== 'fresh';
    const profile = game('late-commit-' + scenario, { [bep]: 'keep', ...(overwrite && { [melon]: 'initial' }) });
    const filename = scenario === 'zip' ? 'Same.zip' : 'Same.dll';
    const input = path.join(makeGame('late-input-' + scenario, {
      [filename]: scenario === 'zip' ? pluginZip('Same.dll') : 'new',
    }), filename);
    const target = path.join(profile.path, melon);
    const receipt = path.join(profile.path, '.indiedeck/receipts/mod-Same.json');
    const open = fsp.open;
    let external = '', changedId = 0n, changedBytes: Buffer | undefined;
    const replace = () => {
      const item = JSON.parse(fs.readFileSync(receipt, 'utf8')).entries[0];
      external = scenario === 'receipt' ? receipt : scenario === 'backup' ? path.join(profile.path, item.backup) : target;
      fs.renameSync(external, external + '.old');
      changedBytes = scenario === 'backup' ? Buffer.from('other editor') : fs.readFileSync(external + '.old');
      fs.writeFileSync(external, changedBytes, { flag: 'wx' });
      changedId = fs.lstatSync(external, { bigint: true }).ino;
    };
    if (scenario !== 'zip') afterPublication(t, receipt, replace);
    else t.mock.method(fsp, 'open', async (...args: Parameters<typeof open>) => {
      const handle = await open(...args);
      if (args[0] === receipt && args[1] === 'wx') {
        const close = handle.close.bind(handle);
        handle.close = async () => { await close(); replace(); };
      }
      return handle;
    });
    const run = installModFromFile(registry, profile, input, { loaderId: 'melonloader', confirmOverwrites: async () => true });
    await assert.rejects(run, { message: 'ui.mods.stale' });
    const failure = await run.catch(error => error);
    assert.equal(failure.rollbackResult.status, 'partial');
    assert.ok(changedBytes);
    assert.equal(fs.lstatSync(external, { bigint: true }).ino, changedId);
    assert.deepEqual(fs.readFileSync(external), changedBytes);
    if (scenario !== 'receipt') assert.equal(fs.existsSync(receipt), false);
    if (scenario === 'receipt') assert.equal(fs.readFileSync(target, 'utf8'), 'initial');
  });
}

test('BepInEx 5 does not assume that a folder suffix is a disabled copy during ZIP review', async () => {
  const legacy = 'BepInEx/plugins/Demo.disabled/Existing.dll';
  const profile = game('bep5-zip', { [legacy]: 'active' });
  const source = path.join(makeGame('bep5-zip-source', { 'New.zip': pluginZip('Demo/deeper/New.dll') }), 'New.zip');
  const loaderId = 'bepinex5';
  const preview = await installModFromFile(registry, profile, source, { loaderId, dryRun: true });
  assert.deepEqual(preview.files, ['BepInEx/plugins/Demo/deeper/New.dll']);
  const inactive = path.join(profile.path, 'BepInEx/plugins.disabled/Demo');
  fs.mkdirSync(inactive, { recursive: true });
  fs.writeFileSync(path.join(inactive, 'Other.dll'), 'disabled');
  const before = snapshot(profile.path);
  for (const dryRun of [true, false]) {
    await assert.rejects(installModFromFile(registry, profile, source, { loaderId, dryRun }), { message: 'ui.mods.conflict' });
    assert.deepEqual(snapshot(profile.path), before);
  }
});

test('BepInEx 5 parked folders reject a shared host, duplicate, or changed nested file before restore', async () => {
  const inactive = 'BepInEx/plugins.disabled/Demo';
  const plugin = inactive + '/sub/Plugin.dll';
  const profile = game('bep5-parked', { [plugin]: 'disabled' });
  const options = { loaderId: 'bepinex5', expectedFile: inactive };
  const shared = { ...profile, installedLoaders: [...profile.installedLoaders, { loaderId: 'bepinex6-mono', markers: [] }] };
  const before = snapshot(profile.path);
  await assert.rejects(setModEnabled(registry, shared, 'Demo', true, options), { message: 'ui.mods.sharedHost' });
  assert.deepEqual(snapshot(profile.path), before);
  await assert.rejects(setModEnabled(registry, profile, 'Demo', true, {
    ...options, beforeEnable: async () => { fs.writeFileSync(path.join(profile.path, plugin), 'changed'); },
  }), { message: 'ui.mods.stale' });
  assert.equal(fs.existsSync(path.join(profile.path, 'BepInEx/plugins')), false);
  fs.mkdirSync(path.join(profile.path, 'BepInEx/plugins/Demo'), { recursive: true });
  const both = snapshot(profile.path);
  await assert.rejects(setModEnabled(registry, profile, 'Demo', true, options), conflict);
  assert.deepEqual(snapshot(profile.path), both);
});

test('BepInEx 6 keeps the existing folder suffix behavior and ignores BepInEx 5 storage', async () => {
  const active = 'BepInEx/plugins/Demo';
  const profile = game('bep6-suffix', { [active + '/Plugin.dll']: 'active', 'BepInEx/plugins.disabled/Other/X.dll': 'parked' });
  profile.installedLoaders = [{ loaderId: 'bepinex6-mono', markers: [] }];
  await setModEnabled(registry, profile, 'Demo', false);
  assert.deepEqual((await listMods(registry, profile)).map(m => [m.id, m.file, m.enabled]), [['Demo', active + '.disabled', false]]);
});

for (const location of ['BepInEx/plugins.disabled', 'BepInEx/plugins/Demo/nested']) {
  test('BepInEx 5 rejects a linked folder at ' + location, async context => {
    const profile = game('bep5-link-' + path.basename(location), { 'BepInEx/plugins/Demo/X.dll': 'active' });
    const outside = makeGame('bep5-peer-' + path.basename(location), { 'Peer.dll': 'unrelated' });
    try {
      fs.symlinkSync(outside, path.join(profile.path, location), process.platform === 'win32' ? 'junction' : 'dir');
    } catch (error) {
      if (!['EPERM', 'EACCES', 'ENOTSUP'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error;
      return context.skip('Host does not support the isolated link fixture');
    }
    const before = [snapshot(profile.path), snapshot(outside)];
    await assert.rejects(setModEnabled(registry, profile, 'Demo', false), { message: 'ui.mods.unsafe' });
    assert.deepEqual([snapshot(profile.path), snapshot(outside)], before);
  });
}

test('mod installation has no first-loader default and rejects a disabled sibling or a shared destination', async () => {
  const profile = game('host-guard', { [disabled]: 'inactive', [bep]: 'user' });
  const input = path.join(makeGame('mod-host-guard-input', { 'Same.dll': 'new' }), 'Same.dll');
  const before = snapshot(profile.path);
  for (const dryRun of [true, false]) {
    for (const loaderId of [undefined, 'missing', '']) {
      await assert.rejects(installModFromFile(registry, profile, input, { loaderId, dryRun }), { message: 'ui.mods.chooseHost' });
    }
    await assert.rejects(installModFromFile(registry, profile, input, { loaderId: 'melonloader', dryRun }), { message: 'ui.mods.conflict' });
    const shared = { ...profile, installedLoaders: [...profile.installedLoaders, { loaderId: 'bepinex6-mono', markers: [] }] };
    await assert.rejects(installModFromFile(registry, shared, input, { loaderId: 'bepinex5', dryRun }), { message: 'ui.mods.sharedHost' });
  }
  assert.deepEqual(snapshot(profile.path), before);
});

test('a new receipt name cannot claim the previous destination, even if the payload went missing', async () => {
  const profile = game('claimed-file', { [bep]: 'user' });
  const input = path.join(makeGame('mod-claim-input', { 'Same.dll': 'new' }), 'Same.dll');
  const loaderId = 'melonloader';
  await installModFromFile(registry, profile, input, { loaderId });
  fs.unlinkSync(path.join(profile.path, melon));
  const before = snapshot(profile.path);
  for (const dryRun of [true, false]) {
    await assert.rejects(installModFromFile(registry, profile, input, { loaderId, dryRun, name: 'Different' }),
      { message: 'ui.mods.claimed' });
  }
  assert.deepEqual(snapshot(profile.path), before);
});

test('loose-file preview and cancellation preserve the game and approval requires unchanged evidence', async () => {
  const profile = game('overlap', { [bep]: 'other', [melon]: 'user' });
  const input = path.join(makeGame('mod-user-input', { 'Same.dll': 'new' }), 'Same.dll');
  const loaderId = 'melonloader';
  const before = snapshot(profile.path);
  const preview = await installModFromFile(registry, profile, input, {
    loaderId, dryRun: true, confirmOverwrites: async () => assert.fail('preview must not prompt'),
  });
  assert.deepEqual(preview.overwrites, [melon]);
  await assert.rejects(installModFromFile(registry, profile, input, {
    loaderId, confirmOverwrites: async files => { assert.deepEqual(files, [melon]); return false; },
  }), { message: 'ui.mods.cancelled' });
  assert.deepEqual(snapshot(profile.path), before);
  let edited: ReturnType<typeof snapshot> | undefined;
  await assert.rejects(installModFromFile(registry, profile, input, {
    loaderId, confirmOverwrites: async () => {
      fs.writeFileSync(path.join(profile.path, melon), 'replacement by someone else');
      edited = snapshot(profile.path);
      return true;
    },
  }), { message: 'ui.mods.stale' });
  assert.deepEqual(snapshot(profile.path), edited);
  const installed = await installModFromFile(registry, profile, input, { loaderId, confirmOverwrites: async () => true });
  const entry = installed.receipt!.entries[0]!;
  assert.equal(entry.operation, 'modify');
  assert.equal(fs.readFileSync(path.join(profile.path, entry.backup!), 'utf8'), 'replacement by someone else');
  assert.equal(fs.readFileSync(path.join(profile.path, melon), 'utf8'), 'new');
  assert.equal(fs.readFileSync(path.join(profile.path, bep), 'utf8'), 'other');
});

test('two loaders cannot silently replace the same mod installation record', async () => {
  const profile = game('record', { 'Mods/Other.dll': 'keep' });
  const input = path.join(makeGame('mod-target-input', { 'Same.dll': 'fixture' }), 'Same.dll');
  const first = await installModFromFile(registry, profile, input, { loaderId: 'bepinex5' });
  assert.deepEqual(first.receipt?.entries.map(e => e.path), [bep]);
  const before = snapshot(profile.path);
  for (const dryRun of [true, false]) {
    for (const loaderId of ['melonloader', 'bepinex5']) {
      await assert.rejects(installModFromFile(registry, profile, input, { loaderId, dryRun }), { message: 'ui.mods.record' });
      assert.deepEqual(snapshot(profile.path), before);
    }
  }
  const second = await installModFromFile(registry, profile, input, { loaderId: 'melonloader', name: 'Same-Melon' });
  assert.deepEqual(second.receipt?.entries.map(e => e.path), [melon]);
  assert.equal(fs.readFileSync(path.join(profile.path, bep), 'utf8'), 'fixture');
});

test('a racing receipt is preserved and a failed mod publication rolls back plugin and registry together', async t => {
  const initial = 'var $plugins = [];\r\n';
  const profile = game('record-race', { 'js/plugins.js': initial, 'js/plugins/Peer.js': '// keep' });
  profile.engineId = 'rpgmaker-mz';
  profile.installedLoaders = [];
  const input = path.join(makeGame('mod-target-racing-input', { 'New.js': '// new' }), 'New.js');
  const publish = FileTransaction.prototype.create;
  const record = path.join(profile.path, '.indiedeck/receipts/mod-New.json');
  t.mock.method(FileTransaction.prototype, 'create', async function(this: FileTransaction, rel: string, data: Buffer) {
    if (rel === 'js/plugins/New.js') return publish.call(this, rel, data);
    assert.equal(path.join(profile.path, rel), record);
    assert.match(fs.readFileSync(path.join(profile.path, 'js/plugins.js'), 'utf8'), /New/);
    fs.mkdirSync(path.dirname(record), { recursive: true });
    fs.writeFileSync(record, 'other writer', { flag: 'wx' });
    return publish.call(this, rel, data);
  });
  await assert.rejects(installModFromFile(registry, profile, input), {
    message: 'ui.mods.record', rollbackResult: { status: 'complete', attempted: 2, completed: 2, failures: [] },
  });
  assert.equal(fs.readFileSync(record, 'utf8'), 'other writer');
  assert.equal(fs.readFileSync(path.join(profile.path, 'js/plugins.js'), 'utf8'), initial);
  assert.equal(fs.readFileSync(path.join(profile.path, 'js/plugins/Peer.js'), 'utf8'), '// keep');
  assert.equal(fs.existsSync(path.join(profile.path, 'js/plugins/New.js')), false);
});

test('GDWeave disabled folders remain selectable and return to their original directory', async () => {
  const active = 'GDWeave/mods/Demo';
  const inactive = 'GDWeave/mods.disabled/Demo';
  const profile = game('gdweave', { [active + '/manifest.json']: '{}', [active + '/nested/data.txt']: 'saved' });
  profile.engineId = 'godot';
  profile.installedLoaders = [{ loaderId: 'gdweave', markers: ['GDWeave'] }];
  await setModEnabled(registry, profile, 'Demo', false, { expectedFile: active });
  assert.deepEqual((await listMods(registry, profile)).map(m => [m.file, m.enabled]), [[inactive, false]]);
  const options = { loaderId: 'gdweave', expectedFile: inactive };
  const next = await setModEnabled(registry, profile, 'Demo', true, { ...options, dryRun: true });
  assert.equal(next.strategy, 'move-to-disabled');
  assert.equal(fs.existsSync(path.join(profile.path, active)), false);
  await setModEnabled(registry, profile, 'Demo', true, options);
  assert.equal(fs.readFileSync(path.join(profile.path, active, 'nested/data.txt'), 'utf8'), 'saved');
  assert.equal(fs.existsSync(path.join(profile.path, inactive)), false);
  fs.mkdirSync(path.join(profile.path, inactive));
  const before = snapshot(profile.path);
  await assert.rejects(setModEnabled(registry, profile, 'Demo', false), conflict);
  assert.deepEqual(snapshot(profile.path), before);
});

test('a single RPG Maker entry switches with one original backup and refuses ambiguous records', async () => {
  const entry = '{"name":"Demo","status":false}';
  const original = 'var $plugins = [' + entry + '];\r\n';
  const file = 'www/js/plugins/Demo.js';
  const profile = game('rpg', { [file]: '//fixture', 'www/js/plugins.js': original });
  profile.engineId = 'rpgmaker-mv';
  profile.installedLoaders = [];
  const config = path.join(profile.path, 'www/js/plugins.js');
  const options = { loaderId: 'rpgmaker-plugins', expectedFile: file };
  await setModEnabled(registry, profile, 'Demo', true, options);
  assert.equal(fs.readFileSync(config, 'utf8'), original.replace('false', 'true'));
  await setModEnabled(registry, profile, 'Demo', false, options);
  assert.equal(fs.readFileSync(config, 'utf8'), original);
  assert.equal(fs.readFileSync(config + '.indiedeck.bak', 'utf8'), original);
  fs.writeFileSync(config, original.replace(entry, entry + ',' + entry));
  const before = snapshot(profile.path);
  await assert.rejects(setModEnabled(registry, profile, 'Demo', true, options), conflict);
  assert.deepEqual(snapshot(profile.path), before);
});

test('UE4SS preserves other mods and comments, rejecting a duplicate registry line before scanning', async () => {
  const dir = 'Demo/Binaries/Win64/ue4ss/Mods';
  const original = '; A : 1\r\nA : 0\r\nB : 1\r\n';
  const profile = game('ue4ss', {
    [dir + '/A/mod.dll']: 'fixture', [dir + '/B/mod.dll']: 'peer', [dir + '/mods.txt']: original,
  });
  profile.engineId = 'unreal';
  profile.captures.shippingBinDir = 'Demo/Binaries/Win64';
  profile.installedLoaders = [{ loaderId: 'ue4ss', markers: [dir] }];
  const config = path.join(profile.path, dir, 'mods.txt');
  const options = { loaderId: 'ue4ss', expectedFile: dir + '/A' };
  await setModEnabled(registry, profile, 'A', true, options);
  assert.equal(fs.readFileSync(config, 'utf8'), original.replace('A : 0', 'A : 1'));
  await setModEnabled(registry, profile, 'A', false, options);
  assert.equal(fs.readFileSync(config, 'utf8'), original);
  assert.equal(fs.readFileSync(config + '.indiedeck.bak', 'utf8'), original);
  fs.appendFileSync(config, 'A : 0\r\n');
  const before = snapshot(profile.path);
  await assert.rejects(setModEnabled(registry, profile, 'A', true, {
    ...options, beforeEnable: async () => assert.fail('ambiguous target reached scanner'),
  }), conflict);
  assert.deepEqual(snapshot(profile.path), before);
});

test('a registry edited during approval stays untouched, with no new backup', async () => {
  const file = 'js/plugins/Demo.js';
  const profile = game('changed-registry', { [file]: '//fixture', 'js/plugins.js': '[{"name":"Demo","status":false}]' });
  profile.engineId = 'rpgmaker-mz';
  profile.installedLoaders = [];
  const config = path.join(profile.path, 'js/plugins.js');
  await assert.rejects(setModEnabled(registry, profile, 'Demo', true, {
    beforeEnable: async () => { fs.appendFileSync(config, ' // new content'); },
  }), { message: 'ui.mods.stale' });
  assert.ok(fs.readFileSync(config, 'utf8').endsWith(' // new content'));
  assert.equal(fs.existsSync(config + '.indiedeck.bak'), false);
});

function game(name: string, files: Record<string, string>): GameProfile {
  return {
    path: makeGame('mod-target-' + name, files), name, engineId: 'unity', engineName: 'Unity',
    confidence: 100, alternatives: [], arch: 'x64', captures: {},
    installedLoaders: [
      { loaderId: 'bepinex5', markers: ['BepInEx/core/BepInEx.dll'] },
      { loaderId: 'melonloader', markers: ['Mods'] },
    ],
    installedTranslators: [], installedFontBundles: [], notes: [], scannedAt: new Date(0).toISOString(),
  };
}

// Include unlisted files, links and backups. A rejected request must leave
// the entire fixture intact, including changes made by a concurrent writer.
function snapshot(root: string): Record<string, unknown> {
  const result: Record<string, unknown> = {};
  for (const name of fs.readdirSync(root)) {
    const file = path.join(root, name);
    const entry = fs.lstatSync(file, { bigint: true });
    if (entry.isSymbolicLink()) result[name] = { link: fs.readlinkSync(file) };
    else if (entry.isDirectory()) result[name] = snapshot(file);
    else result[name] = { bytes: fs.readFileSync(file), ino: entry.ino, mtime: entry.mtimeNs, links: entry.nlink };
  }
  return result;
}

const pendingMarkers = {
  switch: '.indiedeck/mod-switch.json',
  saving: '.indiedeck/config-write.pending.json',
  pending: '.indiedeck/mod-removal.pending',
};
function startCompetingWrite(profile: GameProfile, code: keyof typeof pendingMarkers) {
  const marker = path.join(profile.path, pendingMarkers[code]);
  fs.mkdirSync(path.dirname(marker), { recursive: true });
  fs.writeFileSync(marker, 'other work', { flag: 'wx' });
  return marker;
}
function blockedBy(code: keyof typeof pendingMarkers) {
  return { code, message: code === 'switch' ? 'ui.modProfiles.status.pending'
    : t(code === 'saving' ? 'ui.maintenance.reason.configPending' : 'ui.maintenance.reason.modRemovalPending') };
}

for (const [loaderId, folder] of [['melonloader', 'Mods'], ['bepinex5', 'BepInEx/plugins']] as const) {
  for (const code of ['none', 'switch', 'saving', 'pending'] as const) {
    for (const action of ['on', 'off', 'install']) {
      test('pending mod ' + [loaderId, code, action].join(' '), async () => {
        const key = [loaderId, code, action].join('-');
        const protectedFiles = {
          'AutoTranslator/Config.ini': '[General]\nLanguage=ko\n',
          'BepInEx/config/AutoTranslatorConfig.ini': '[General]\nLanguage=en\n',
          'Saves/game.sav': 'save', 'arialuni_sdf_u2021': 'atlas',
          'AutoTranslator/Translation/ko/Text/User.txt': 'kept text',
        };
        const profile = game(key, {
          ...protectedFiles, ...(action !== 'install' && { [folder + '/Paper.dll']: 'inert text' }),
        });
        const input = path.join(makeGame(key + '-input', { 'Paper.dll': 'inert text' }), 'Paper.dll');
        if (action === 'on') await setModEnabled(registry, profile, 'Paper', false, { loaderId });
        const marker = code === 'none' ? undefined : startCompetingWrite(profile, code);
        const before = snapshot(profile.path);
        const rows = await listMods(registry, profile);
        let scans = 0;
        const run = (dryRun: boolean) => action === 'install'
          ? installModFromFile(registry, profile, input, { loaderId, dryRun })
          : setModEnabled(registry, profile, 'Paper', action === 'on', {
            loaderId, dryRun, beforeEnable: async () => { ++scans; },
          });
        await run(true);
        assert.deepEqual(snapshot(profile.path), before);
        if (code !== 'none') {
          await assert.rejects(run(false), blockedBy(code));
          assert.deepEqual(await listMods(registry, profile), rows);
          assert.deepEqual(snapshot(profile.path), before);
          fs.unlinkSync(marker!);
        }
        assert.equal(scans, 0);
        await run(false);
        assert.equal(scans, Number(action === 'on'));
        assert.notDeepEqual(await listMods(registry, profile), rows);
        for (const [file, value] of Object.entries(protectedFiles)) {
          assert.equal(fs.readFileSync(path.join(profile.path, file), 'utf8'), value);
        }
      });
    }
  }
}

for (const code of ['switch', 'saving', 'pending'] as const) {
  test('pending mod ' + code + ' during security or overwrite approval cancels without a backup', async () => {
    const loaderId = 'melonloader';
    const profile = game('approval-' + code, { [disabled]: 'disabled', [bep]: 'keep' });
    let after: ReturnType<typeof snapshot> | undefined;
    const interrupt = async () => {
      startCompetingWrite(profile, code);
      after = snapshot(profile.path);
    };
    await assert.rejects(setModEnabled(registry, profile, 'Same', true, {
      loaderId, beforeEnable: interrupt,
    }), blockedBy(code));
    assert.deepEqual(snapshot(profile.path), after);
    fs.unlinkSync(path.join(profile.path, pendingMarkers[code]));
    const input = path.join(makeGame('overwrite-' + code, { 'Same.dll': 'new' }), 'Same.dll');
    await assert.rejects(installModFromFile(registry, profile, input, {
      loaderId: 'bepinex5', confirmOverwrites: async () => { await interrupt(); return true; },
    }), blockedBy(code));
    assert.deepEqual(snapshot(profile.path), after);
  });
}

test('pending mod after registry backup leaves both the original and backup intact', async t => {
  const initial = 'var $plugins = [{"name":"Demo","status":false}];\r\n';
  const profile = game('registry-late', { 'js/plugins.js': initial, 'js/plugins/Demo.js': '// original' });
  profile.engineId = 'rpgmaker-mz';
  profile.installedLoaders = [];
  const file = path.join(profile.path, 'js/plugins.js');
  const copy = fsp.copyFile;
  t.mock.method(fsp, 'copyFile', async (...args: Parameters<typeof copy>) => {
    await copy(...args);
    if (args[0] === file) startCompetingWrite(profile, 'saving');
  });
  await assert.rejects(setModEnabled(registry, profile, 'Demo', true), blockedBy('saving'));
  assert.equal(fs.readFileSync(file, 'utf8'), initial);
  assert.equal(fs.readFileSync(file + '.indiedeck.bak', 'utf8'), initial);
});

for (const stop of ['staged', 'opened', 'payload', 'receipt', 'replaced', 'replaced-overwrite']) {
  test('pending mod install during ' + stop + ' only rolls back its own files', async t => {
    const zip = stop === 'staged';
    const replaced = stop.startsWith('replaced');
    const profile = game('install-late-' + stop, { [bep]: 'untouched', ...((zip || stop === 'replaced-overwrite') && { [melon]: 'user' }) });
    const file = zip ? 'Same.zip' : 'Same.dll';
    const input = path.join(makeGame('input-late-' + stop, { [file]: zip ? pluginZip('Same.dll') : 'new' }), file);
    const target = path.join(profile.path, melon);
    const receipt = path.join(profile.path, '.indiedeck/receipts/mod-Same.json');
    const code = zip ? 'saving' : 'pending';
    const open = fsp.open;
    const interfere = () => {
      if (replaced) {
        fs.renameSync(target, target + '.saved');
        fs.writeFileSync(target, 'new', { flag: 'wx' });
      }
      startCompetingWrite(profile, code);
    };
    if (replaced || stop === 'receipt') afterPublication(t, receipt, interfere);
    else if (stop === 'payload') afterPublication(t, target, interfere, dllStageName);
    else t.mock.method(fsp, 'open', async (...args: Parameters<typeof open>) => {
      const handle = await open(...args);
      if (args[1] !== 'wx') return handle;
      const match = zip ? path.basename(String(args[0])).startsWith('.indiedeck-unzip-')
        : path.dirname(String(args[0])) === path.dirname(target) && dllStageName.test(path.basename(String(args[0])));
      if (!match) return handle;
      if (stop === 'opened') startCompetingWrite(profile, code);
      else {
        const close = handle.close.bind(handle);
        handle.close = async () => { await close(); interfere(); };
      }
      return handle;
    });
    const run = installModFromFile(registry, profile, input, { loaderId: 'melonloader', confirmOverwrites: async () => true });
    await assert.rejects(run, blockedBy(code));
    const error = await run.catch(error => error);
    assert.equal(error.rollbackResult.status, replaced ? 'partial' : 'complete');
    assert.equal(fs.readFileSync(path.join(profile.path, pendingMarkers[code]), 'utf8'), 'other work');
    assert.equal(fs.readFileSync(path.join(profile.path, bep), 'utf8'), 'untouched');
    assert.equal(fs.existsSync(receipt), false);
    if (zip) {
      assert.equal(fs.readFileSync(target, 'utf8'), 'user');
      assert.deepEqual(fs.readdirSync(path.dirname(target)), ['Same.dll']);
      assert.equal(error.rollbackResult.attempted, 0);
    } else if (replaced) {
      assert.equal(fs.readFileSync(target, 'utf8'), 'new');
      assert.equal(fs.readFileSync(target + '.saved', 'utf8'), 'new');
    } else assert.equal(fs.existsSync(target), false);
  });
}

test('duplicate mod names require a loader, and a mismatched loader or reviewed file is stale', async () => {
  const profile = game('duplicates', { [bep]: 'Bep', [melon]: 'Melon' });
  const before = snapshot(profile.path);
  const mods = await listMods(registry, profile);
  assert.deepEqual(mods.map(mod => [mod.id, mod.loaderId, mod.file]).sort(), [
    ['Same', 'bepinex5', bep], ['Same', 'melonloader', melon],
  ]);
  for (const dryRun of [true, false]) {
    for (const enabled of [true, false]) {
      await assert.rejects(setModEnabled(registry, profile, 'Same', enabled, { dryRun }),
        { message: 'ui.mods.ambiguous' });
      for (const options of [
        { loaderId: 'bepinex6-mono' },
        { loaderId: 'melonloader', expectedFile: bep },
        { loaderId: 'bepinex5', expectedFile: bep + '.disabled' },
      ]) {
        await assert.rejects(setModEnabled(registry, profile, 'Same', enabled, { ...options, dryRun }),
          { message: 'ui.mods.stale' });
      }
      assert.deepEqual(snapshot(profile.path), before);
    }
  }
});

test('a unique legacy name still works and a loader alone disambiguates different physical files', async () => {
  const profile = game('compatibility', { [bep]: 'Bep' });
  const legacy = await setModEnabled(registry, profile, 'Same.dll', false);
  assert.equal(legacy.from, bep);
  fs.mkdirSync(path.join(profile.path, 'Mods'));
  fs.writeFileSync(path.join(profile.path, melon), 'Melon');
  await assert.rejects(setModEnabled(registry, profile, 'Same', true, { expectedFile: bep + '.disabled' }),
    { message: 'ui.mods.ambiguous' });
  await setModEnabled(registry, profile, 'Same', true, { loaderId: 'bepinex5' });
  assert.equal(fs.readFileSync(path.join(profile.path, bep), 'utf8'), 'Bep');
  assert.equal(fs.readFileSync(path.join(profile.path, melon), 'utf8'), 'Melon');
});

test('two BepInEx versions sharing one physical path cannot be separated by a loader id', async () => {
  const profile = game('same-directory', { [bep]: 'shared' });
  profile.installedLoaders.push({ loaderId: 'bepinex6-mono', markers: ['BepInEx/core/BepInEx.Core.dll'] });
  const before = snapshot(profile.path);
  for (const loaderId of ['bepinex5', 'bepinex6-mono']) {
    await assert.rejects(setModEnabled(registry, profile, 'Same', false, { loaderId, expectedFile: bep }),
      { message: 'ui.mods.ambiguous' });
    assert.deepEqual(snapshot(profile.path), before);
  }
});

for (const [loaderId, file, other] of [['bepinex5', bep, melon], ['melonloader', melon, bep]] as const) {
  test(`preview, disable and re-enable affect only the reviewed ${loaderId} mod`, async () => {
    const profile = game(loaderId, { [file]: 'selected', [other]: 'preserve', 'UserLibs/Shared.dll': 'dependency' });
    const scans: string[] = [];
    const beforeEnable = async (absolutePath: string) => { scans.push(absolutePath); };
    const original = snapshot(profile.path);
    for (const enabled of [false, true]) {
      const selected = (await listMods(registry, profile)).find(mod => mod.loaderId === loaderId)!;
      const options = { loaderId, expectedFile: selected.file, beforeEnable };
      const target = enabled ? file : file + '.disabled';
      const before = snapshot(profile.path);
      const plan = await setModEnabled(registry, profile, selected.id, enabled, { ...options, dryRun: true });
      assert.equal(plan.from, selected.file);
      assert.equal(path.normalize(plan.to), path.normalize(target));
      assert.deepEqual(snapshot(profile.path), before);
      assert.deepEqual(scans, []);
      const result = await setModEnabled(registry, profile, selected.id, enabled, options);
      assert.deepEqual(result, plan);
      assert.equal(fs.existsSync(path.join(profile.path, selected.file)), false);
      assert.equal(fs.readFileSync(path.join(profile.path, target), 'utf8'), 'selected');
      assert.equal(fs.readFileSync(path.join(profile.path, other), 'utf8'), 'preserve');
      assert.deepEqual(scans, enabled ? [path.join(profile.path, selected.file)] : []);
      // A replay of the old path must fail even if the state now happens to match.
      await assert.rejects(setModEnabled(registry, profile, selected.id, enabled, options), { message: 'ui.mods.stale' });
    }
    assert.deepEqual(snapshot(profile.path), original);
  });
}

test('enabled and disabled siblings are a conflict even with an exact file selection', async () => {
  const profile = game('siblings', { [melon]: 'active', [disabled]: 'inactive' });
  const before = snapshot(profile.path);
  for (const enabled of [true, false]) {
    for (const dryRun of [true, false]) {
      await assert.rejects(setModEnabled(registry, profile, 'Same', enabled, {
        loaderId: 'melonloader', expectedFile: enabled ? disabled : melon, dryRun,
        beforeEnable: async () => assert.fail('a conflict must not reach the scanner'),
      }), conflict);
      assert.deepEqual(snapshot(profile.path), before);
    }
  }
});

test('scanner refusal preserves the exact error and all fixture files', async () => {
  const profile = game('scan-refused', { [bep]: 'untouched', [disabled]: 'selected' });
  const before = snapshot(profile.path);
  const refusal = new Error('fixture scan refused');
  await assert.rejects(setModEnabled(registry, profile, 'Same', true, {
    loaderId: 'melonloader', expectedFile: disabled,
    beforeEnable: async file => { assert.equal(file, path.join(profile.path, disabled)); throw refusal; },
  }), error => error === refusal);
  assert.deepEqual(snapshot(profile.path), before);
});

test('a change to another loader during scanning does not redirect the reviewed toggle', async () => {
  const profile = game('peer-edit', { [bep]: 'peer', [disabled]: 'selected' });
  await setModEnabled(registry, profile, 'Same', true, {
    loaderId: 'melonloader', expectedFile: disabled,
    beforeEnable: async file => {
      assert.equal(file, path.join(profile.path, disabled));
      fs.writeFileSync(path.join(profile.path, bep), 'new peer contents');
    },
  });
  assert.equal(fs.readFileSync(path.join(profile.path, bep), 'utf8'), 'new peer contents');
  assert.equal(fs.readFileSync(path.join(profile.path, melon), 'utf8'), 'selected');
  assert.equal(fs.existsSync(path.join(profile.path, disabled)), false);
});

for (const scenario of ['another-loader', 'new-sibling', 'replacement'] as const) {
  test(`revalidate the selected file after scanning (${scenario})`, async () => {
    const profile = game(scenario, { [disabled]: 'first' });
    let afterEdit: ReturnType<typeof snapshot> | undefined;
    await assert.rejects(setModEnabled(registry, profile, 'Same', true, {
      ...(scenario === 'another-loader' ? {} : { loaderId: 'melonloader', expectedFile: disabled }),
      beforeEnable: async file => {
        assert.equal(file, path.join(profile.path, disabled));
        if (scenario === 'replacement') {
          fs.renameSync(file, file + '.original');
          fs.writeFileSync(file, 'other');
        } else {
          const peer = path.join(profile.path, scenario === 'another-loader' ? bep : melon);
          fs.mkdirSync(path.dirname(peer), { recursive: true });
          fs.writeFileSync(peer, 'new file');
        }
        afterEdit = snapshot(profile.path);
      },
    }), scenario === 'replacement' ? { message: 'ui.mods.stale' } : conflict);
    assert.ok(afterEdit);
    assert.deepEqual(snapshot(profile.path), afterEdit);
  });
}

for (const kind of ['linked ancestor', 'hard link'] as const) {
  test(`a ${kind} blocks the toggle before any scan or rename`, async context => {
    const profile = game(kind, { [bep]: 'untouched' });
    const outside = makeGame('mod-target-peer-' + kind, { 'Same.dll.disabled': 'untouched' });
    const dir = path.join(profile.path, 'Mods');
    try {
      if (kind === 'linked ancestor') fs.symlinkSync(outside, dir, process.platform === 'win32' ? 'junction' : 'dir');
      else {
        fs.mkdirSync(dir);
        fs.linkSync(path.join(outside, 'Same.dll.disabled'), path.join(profile.path, disabled));
      }
    } catch (error) {
      if (!['EPERM', 'EACCES', 'ENOTSUP'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error;
      context.skip('Host does not support the isolated link fixture');
      return;
    }
    const before = [snapshot(profile.path), snapshot(outside)];
    await assert.rejects(setModEnabled(registry, profile, 'Same', true, {
      loaderId: 'melonloader', expectedFile: disabled,
      beforeEnable: async () => assert.fail('unsafe files must not be scanned'),
    }), { message: 'ui.mods.unsafe' });
    assert.deepEqual([snapshot(profile.path), snapshot(outside)], before);
  });
}
