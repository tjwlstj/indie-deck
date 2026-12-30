import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { runModProfiles } from '../src/mods/profiles.ts';
import type { ModProfileReply } from '../src/mods/profile-types.ts';
import { loadRegistry } from '../src/registry/index.ts';
import { digest } from '../src/util/game-record.ts';
import type { GameProfile } from '../src/types.ts';
import { makeBepDll } from './fixtures/bepinex-dll.ts';
import { setModEnabled } from '../src/mods/index.ts';

const registry = loadRegistry();
const bep = 'BepInEx/plugins/Pair.dll';
const melon = 'Mods/Pair.dll';
const expected = (reason: string) => ({ ok: false, reason });
const hash = (bytes: string | Uint8Array) => createHash('sha256').update(bytes).digest('hex');
const ok = (result: ModProfileReply) => {
  assert.ok(result.ok, !result.ok ? result.reason : '');
  return result;
};

async function write(file: string, bytes: string) {
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, bytes);
}
async function fixture(t: TestContext, contents: Record<string, string> = { [bep]: 'one', [melon]: 'two' }) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'indiedeck-mod-views-'));
  t.after(async () => fs.rm(root, { recursive: true, force: true, maxRetries: 3 }));
  const home = path.join(root, 'home');
  const game = path.join(root, 'game');
  await fs.mkdir(game);
  const file = (p: string) => path.join(game, p);
  for (const [name, data] of Object.entries(contents)) await write(file(name), data);
  const profile: GameProfile = {
    path: game, name: 'Twin', engineId: 'unity', engineName: 'Unity', confidence: 100,
    alternatives: [], arch: 'x64', captures: {}, installedLoaders: [
      { loaderId: 'bepinex5', markers: [] }, { loaderId: 'melonloader', markers: [] },
    ], installedTranslators: [], installedFontBundles: [], notes: [], scannedAt: new Date(0).toISOString(),
  };
  const run = (command: unknown) => runModProfiles(registry, profile, command, home);
  const preview = async () => ok(await run({ action: 'preview' }));
  const list = async () => ok(await run({ action: 'list' }));
  const compare = async (name = 'Base') => ok(await run({ action: 'compare', name }));
  const save = async (name = 'Base') => ok(await run({ action: 'save', name, revision: (await preview()).revision }));
  const storage = async () => {
    const dir = path.join(home, 'mod-profiles');
    return path.join(dir, (await fs.readdir(dir)).find(f => f.endsWith('.json'))!);
  };
  const receipt = async (componentId: string, target: string, data: string | Uint8Array, version = 'local', kind = 'mod') => {
    const targetFile = file('.indiedeck/receipts/' + kind + '-' + componentId + '.json');
    await write(targetFile, JSON.stringify({
      kind, componentId, id: componentId, schemaVersion: 2, version, installedAt: new Date(0).toISOString(),
      gamePath: 'fixture-private-root', entries: [{ path: target, operation: 'create', sha256: hash(data) }],
    }));
    return targetFile;
  };
  return { root, home, game, file, profile, run, preview, list, compare, save, storage, receipt };
}

async function disabledPair(t: TestContext) {
  const f = await fixture(t, { [bep]: '' });
  const bytes = makeBepDll([{ id: 'Pair', version: '1.0', requires: [], conflicts: [] }]);
  await fs.writeFile(f.file(bep), bytes);
  await f.receipt('Pair', bep, bytes);
  await f.save();
  const to = f.file(bep), from = f.file(bep + '.disabled');
  await fs.rename(to, from);
  const identity = (await fs.lstat(from)).ino;
  const plan = (await f.compare()).transition!;
  assert.ok(plan.canApply);
  const apply = () => runModProfiles(registry, f.profile, { action: 'apply', name: 'Base', revision: plan.revision }, f.home,
    { beforeEnable: async () => {} });
  return { f, bytes, to, from, identity, apply };
}

test('pending mod profile at DLL link publication undoes the new link before the source is unlinked', async t => {
  const { f, bytes, to, from, identity, apply } = await disabledPair(t);
  const competing = f.file('.indiedeck/config-write.pending.json');
  const link = fs.link, unlink = fs.unlink;
  const removed: string[] = [];
  t.mock.method(fs, 'link', async (...args: Parameters<typeof link>) => {
    await link(...args);
    if (args[0] === from) await write(competing, 'other');
  });
  t.mock.method(fs, 'unlink', async (...args: Parameters<typeof unlink>) => {
    if (args[0] === from || args[0] === to) removed.push(String(args[0]));
    await unlink(...args);
  });
  assert.deepEqual(await apply(), expected('saving'));
  assert.deepEqual(removed, [to]);
  assert.equal((await fs.lstat(from)).ino, identity);
  assert.equal((await fs.lstat(from)).nlink, 1);
  assert.deepEqual(await fs.readFile(from), bytes);
  assert.equal(await fs.readFile(competing, 'utf8'), 'other');
  assert.equal((await f.list()).recovery, undefined);
});

test('pending mod profile replacement of DLL source during last competing-marker check preserves both files', async t => {
  const { f, bytes, to, from, identity, apply } = await disabledPair(t);
  const link = fs.link, stat = fs.lstat;
  let linked = false;
  let replaced = false;
  t.mock.method(fs, 'link', async (...args: Parameters<typeof link>) => {
    await link(...args);
    if (args[0] === from) linked = true;
  });
  t.mock.method(fs, 'lstat', async (...args: Parameters<typeof stat>) => {
    if (linked && !replaced && args[0] === f.file('.indiedeck/config-write.pending.json')) {
      replaced = true;
      await fs.rename(from, path.join(f.root, 'original'));
      await fs.writeFile(from, bytes, { flag: 'wx' });
    }
    return stat(...args);
  });
  assert.deepEqual(await apply(), expected('pending'));
  assert.ok(replaced);
  assert.notEqual((await stat(from)).ino, identity);
  assert.equal((await stat(to)).ino, identity);
  assert.deepEqual(await fs.readFile(from), bytes);
  assert.equal((await f.list()).recovery?.canRecover, false);
});

test('preview and list create nothing, save and comparison isolate same-name mods by loader', async t => {
  const f = await fixture(t);
  assert.deepEqual((await f.list()).profiles, []);
  const a = await f.preview();
  assert.equal(a.canSave, true);
  assert.deepEqual(a.rows?.map(r => [r.status, r.owner, r.version]), [['current', 'user', null], ['current', 'user', null]]);
  await assert.rejects(fs.stat(f.home), { code: 'ENOENT' });
  await f.save();
  await fs.rename(f.file(melon), f.file(melon + '.disabled'));
  const result = await f.compare();
  assert.deepEqual(result.rows?.map(r => [r.loaderId, r.status]), [['bepinex5', 'same'], ['melonloader', 'enable']]);
  await fs.unlink(f.file(bep));
  await write(f.file('Mods/Extra.dll'), 'new');
  assert.deepEqual((await f.compare()).rows?.map(r => r.status).sort(), ['added', 'enable', 'missing']);
  f.profile.installedLoaders.shift();
  assert.deepEqual((await f.compare()).rows?.map(r => r.status).sort(), ['added', 'enable', 'loader']);
  f.profile.installedLoaders = [];
  assert.equal((await f.compare()).canSave, false);
  assert.equal((await f.list()).profiles.length, 1);
});

test('records require exact content, local is unknown, and another component is not mod ownership', async t => {
  const f = await fixture(t, { [bep]: 'one', [melon]: 'two', 'Mods/indiedeck_Test.dll': 'prefix', 'Mods/Other.dll': 'non-mod' });
  await f.receipt('One', bep, 'one');
  await f.receipt('Two', melon, 'two', '2.1.0');
  await f.receipt('Other', 'Mods/Other.dll', 'non-mod', '5.0', 'translator');
  const rows = (await f.preview()).rows!;
  const item = (file: string) => rows.find(r => r.file === file)!;
  assert.equal(item(bep).owner, 'verified');
  assert.equal(item(bep).version, null);
  assert.equal(item(melon).version, '2.1.0');
  assert.equal(item('Mods/indiedeck_Test.dll').owner, 'user');
  assert.equal(item('Mods/Other.dll').owner, 'unverified');
  await f.save();
  await fs.rename(f.file(melon), f.file(melon + '.disabled'));
  assert.equal((await f.compare()).rows?.find(r => r.name === 'Pair.dll' && r.loaderId === 'melonloader')?.owner, 'verified');
  await fs.writeFile(f.file(melon + '.disabled'), 'TWO');
  const changed = (await f.compare()).rows?.find(r => r.owner === 'modified')!;
  assert.deepEqual([changed.status, changed.savedVersion, changed.version], ['changed', '2.1.0', null]);
});

test('competing claims, shared paths and enabled/disabled copies block capture', async t => {
  for (const issue of ['claims', 'shared', 'duplicate']) {
    const f = await fixture(t);
    if (issue === 'claims') {
      await f.receipt('First', bep, 'one');
      await f.receipt('Second', bep, 'one');
    } else if (issue === 'shared') f.profile.installedLoaders.push({ loaderId: 'bepinex6-mono', markers: [] });
    else await write(f.file(bep + '.disabled'), 'old');
    const preview = await f.preview();
    assert.equal(preview.canSave, false, issue);
    assert.ok(preview.rows?.some(r => r.status === 'conflict'));
    assert.deepEqual(await f.run({ action: 'save', name: 'a', revision: preview.revision }), expected('conflict'));
    await assert.rejects(fs.stat(f.home), { code: 'ENOENT' });
  }
});

test('folder switches preserve identity, while a nested mod edit changes its observation', async t => {
  const root = 'GDWeave/mods/Demo';
  const disabled = 'GDWeave/mods.disabled/Demo';
  const f = await fixture(t, { [root + '/module.dll']: 'module', [root + '/settings.ini']: 'fixture-private-value' });
  f.profile.engineId = 'godot';
  f.profile.installedLoaders = [{ loaderId: 'gdweave', markers: [] }];
  await f.receipt('Demo', root + '/module.dll', 'module', '4.0');
  const saved = await f.save();
  assert.equal(saved.rows?.[0]?.owner, 'unverified');
  const stored = await fs.readFile(await f.storage(), 'utf8');
  assert.ok(!stored.includes('fixture-private') && !stored.includes('settings.ini') && !stored.includes('module.dll'));
  assert.ok(!stored.includes(path.basename(f.root)));
  await fs.mkdir(path.dirname(f.file(disabled)));
  await fs.rename(f.file(root), f.file(disabled));
  assert.equal((await f.compare()).rows?.[0]?.status, 'enable');
  assert.deepEqual((await f.compare()).transition?.excluded, [{ row: 0, reason: 'unverified' }]);
  await fs.writeFile(f.file(disabled + '/module.dll'), 'MODULE');
  assert.equal((await f.compare()).rows?.[0]?.status, 'changed');
  assert.deepEqual((await f.compare()).transition?.excluded, [{ row: 0, reason: 'changed' }]);
});

test('managed BepInEx 5 preview agrees with both real single-folder switches without writing', async t => {
  const active = 'BepInEx/plugins/Pack', parked = 'BepInEx/plugins.disabled/Pack';
  const nested = '/bin/Plugin.dll';
  const f = await fixture(t, { [active + nested]: '' });
  const bytes = makeBepDll([{ id: 'Pack', version: '1.0', requires: [], conflicts: [] }]);
  await fs.writeFile(f.file(active + nested), bytes);
  const receipt = await f.receipt('Pack', active + nested, bytes);
  const initial = await fs.readFile(receipt);
  assert.equal((await f.save('On')).transition, undefined);
  await setModEnabled(registry, f.profile, 'Pack', false);
  await f.save('Off');
  const catalog = await fs.readFile(await f.storage());
  for (const [name, enabled] of [['On', true], ['Off', false]] as const) {
    const from = enabled ? parked : active, to = enabled ? active : parked;
    const plan = (await f.compare(name)).transition!;
    assert.deepEqual(plan.steps, [{ row: 0, from, to, strategy: 'move-to-disabled' }]);
    assert.deepEqual(plan.excluded, []);
    assert.equal(plan.dependencies.plugins, Number(enabled));
    assert.deepEqual(await fs.readFile(f.file(from + nested)), bytes);
    await assert.rejects(fs.stat(f.file(to)), { code: 'ENOENT' });
    const result = await setModEnabled(registry, f.profile, 'Pack', enabled);
    assert.equal(result.from, from);
    assert.equal(result.to, path.normalize(to));
    assert.deepEqual((await f.preview()).dependencies?.current, plan.dependencies);
    assert.deepEqual(await fs.readFile(receipt), initial);
    assert.deepEqual(await fs.readFile(await f.storage()), catalog);
  }
});

test('exclusions retain a user dependency and never schedule missing, new or changed files', async t => {
  const file = (id: string) => 'GDWeave/mods/' + id + '/manifest.json';
  const module = (Id: string, Dependencies: string[] = []) => JSON.stringify({ Id, Dependencies });
  const f = await fixture(t, {
    [file('Managed')]: module('Managed', ['User']), [file('User')]: module('User'),
    [file('Gone')]: module('Gone'), [file('Edited')]: module('Edited'),
  });
  f.profile.engineId = 'godot';
  f.profile.installedLoaders = [{ loaderId: 'gdweave', markers: [] }];
  await f.receipt('Managed', file('Managed'), module('Managed', ['User']));
  await f.save();
  for (const id of ['Managed', 'User']) await setModEnabled(registry, f.profile, id, false);
  await fs.rename(f.file('GDWeave/mods/Gone'), f.file('Gone'));
  await write(f.file(file('New')), module('New'));
  await write(f.file(file('Edited')), module('Changed'));
  const { transition, dependencies, rows } = await f.compare();
  assert.equal(dependencies!.proposed!.total, 0);
  assert.deepEqual(transition!.dependencies.issues.map(i => [i.kind, i.target]), [['disabled', 'User']]);
  assert.deepEqual(transition!.steps.map(step => [step.from, step.to]), [['GDWeave/mods.disabled/Managed', 'GDWeave/mods/Managed']]);
  assert.deepEqual(Object.fromEntries(transition!.excluded.map(e => [rows![e.row]!.name, e.reason])),
    { Edited: 'changed', User: 'user', Gone: 'missing', New: 'added' });
  f.profile.installedLoaders = [];
  const absent = (await f.compare()).transition!;
  assert.equal(absent.steps.length, 0);
  assert.deepEqual(absent.excluded.map(e => e.reason), Array(4).fill('loader'));
});

test('a parked destination claimed by a different receipt is reserved even when empty', async t => {
  const f = await fixture(t, { [bep]: '' });
  const bytes = makeBepDll([{ id: 'Pair', version: '1.0', requires: [], conflicts: [] }]);
  await fs.writeFile(f.file(bep), bytes);
  await f.receipt('Pair', bep, bytes);
  await setModEnabled(registry, f.profile, 'Pair', false);
  await f.save();
  await setModEnabled(registry, f.profile, 'Pair', true);
  await f.receipt('Neighbour', bep + '.disabled2', 'unrelated');
  assert.equal((await f.compare()).transition!.steps.length, 1);
  await f.receipt('Occupied', bep + '.disabled', 'other');
  const plan = (await f.compare()).transition!;
  assert.deepEqual(plan.excluded, [{ row: 0, reason: 'occupied' }]);
  assert.deepEqual(plan.steps, []);
  assert.equal(plan.dependencies.plugins, 1);
  await assert.rejects(fs.stat(f.file(bep + '.disabled')), { code: 'ENOENT' });
});

test('one claimed file cannot be counted twice to cover an untracked neighbour', async t => {
  const active = 'BepInEx/plugins/Pack/Plugin.dll';
  const parked = 'BepInEx/plugins.disabled/Pack/';
  const f = await fixture(t, { [parked + 'Plugin.dll']: 'stub', [parked + 'Other.dll']: 'untouched' });
  const receipt = await f.receipt('Pack', active, 'stub');
  const body = JSON.parse(await fs.readFile(receipt, 'utf8'));
  body.entries.push({ ...body.entries[0], path: parked + 'Plugin.dll' });
  await fs.writeFile(receipt, JSON.stringify(body));
  const view = await f.preview();
  assert.equal(view.canSave, false);
  assert.equal(view.rows?.[0]?.owner, 'conflict');
});

test('receipt verification alone is insufficient for a loader or declaration we cannot interpret', async t => {
  const f = await fixture(t);
  await f.receipt('One', bep, 'one');
  await f.receipt('Two', melon, 'two');
  await f.save();
  for (const name of [bep, melon]) await fs.rename(f.file(name), f.file(name + '.disabled'));
  const plan = (await f.compare()).transition!;
  assert.deepEqual(plan.excluded.map(e => e.reason), ['unsupported', 'unsupported']);
  assert.deepEqual(plan.steps, []);
  assert.equal(plan.dependencies.unchecked, 2);
});

for (const edit of ['destination', 'catalog', 'receipt', 'source']) {
  test('a concurrent ' + edit + ' change invalidates a managed preview without reverting outside work', async t => {
    const active = 'BepInEx/plugins/Pack';
    const dest = 'BepInEx/plugins.disabled/Pack';
    const source = active + '/Plugin.dll';
    const bytes = makeBepDll([{ id: 'Pack', version: '1.0', requires: [], conflicts: [] }]);
    const f = await fixture(t, { [source]: '' });
    await fs.writeFile(f.file(source), bytes);
    const receipt = await f.receipt('Pack', source, bytes);
    await setModEnabled(registry, f.profile, 'Pack', false);
    await f.save();
    await setModEnabled(registry, f.profile, 'Pack', true);
    const file = await f.storage();
    const saved = JSON.parse(await fs.readFile(file, 'utf8')).body;
    const lstat = fs.lstat;
    let changed = false;
    t.mock.method(fs, 'lstat', async (...args: Parameters<typeof lstat>) => {
      try { return await lstat(...args); }
      catch (error) {
        if (!changed && path.resolve(String(args[0])) === f.file(dest)) {
          changed = true;
          if (edit === 'destination') await fs.writeFile(f.file(dest), 'outside');
          if (edit === 'source') await fs.writeFile(f.file(source), 'outside');
          if (edit === 'receipt') await fs.appendFile(receipt, ' ');
          if (edit === 'catalog') {
            saved.profiles[0].name = 'Other';
            await fs.writeFile(file, JSON.stringify({ checksum: digest(saved), body: saved }));
          }
        }
        throw error;
      }
    });
    assert.deepEqual(await f.run({ action: 'compare', name: 'Base' }), expected('stale'));
    assert.equal(changed, true);
    assert.deepEqual(await fs.readFile(f.file(source)), edit === 'source' ? Buffer.from('outside') : bytes);
    if (edit === 'destination') assert.equal(await fs.readFile(f.file(dest), 'utf8'), 'outside');
    if (edit === 'receipt') assert.ok((await fs.readFile(receipt, 'utf8')).endsWith(' '));
    if (edit === 'catalog') assert.equal((await f.list()).profiles[0]!.name, 'Other');
  });
}

test('only live loader paths supply a transition even if the stored display path is replaced', async t => {
  const f = await fixture(t, { [bep]: '' });
  const bytes = makeBepDll([{ id: 'Pair', version: '1.0', requires: [], conflicts: [] }]);
  await fs.writeFile(f.file(bep), bytes);
  await f.receipt('Pair', bep, bytes);
  await f.save();
  const catalog = await f.storage();
  const saved = JSON.parse(await fs.readFile(catalog, 'utf8')).body;
  const unrelated = 'Saves/fixture-private.sav';
  saved.profiles[0].mods[0].file = unrelated;
  await fs.writeFile(catalog, JSON.stringify({ checksum: digest(saved), body: saved }));
  await setModEnabled(registry, f.profile, 'Pair', false);
  const seen: string[] = [];
  const lstat = fs.lstat;
  t.mock.method(fs, 'lstat', async (...args: Parameters<typeof lstat>) => {
    seen.push(String(args[0]));
    return lstat(...args);
  });
  const comparison = await f.compare();
  assert.equal(comparison.transition!.steps[0]!.to, bep);
  assert.ok(!seen.includes(f.file(unrelated)));
  assert.doesNotMatch(JSON.stringify(comparison), /fixture-private/);
});

test('missing and duplicate plugin registrations cannot be saved as cleanly disabled', async t => {
  const f = await fixture(t, { 'js/plugins/Test.js': 'fixture' });
  f.profile.engineId = 'rpgmaker-mz';
  f.profile.installedLoaders = [];
  assert.equal((await f.preview()).canSave, false);
  const item = '{"name":"Test","status":true}';
  await write(f.file('js/plugins.js'), '[' + item + ',' + item + ']');
  assert.equal((await f.preview()).canSave, false);
  await write(f.file('js/plugins.js'), '[' + item + ']');
  assert.equal((await f.save()).profiles[0]?.enabled, 1);
  await write(f.file('js/plugins.js'), '[' + item.replace('true', 'false') + ']');
  assert.equal((await f.compare()).rows?.[0]?.status, 'enable');
});

test('ambiguous names and canonically equivalent paths are conflicts at preview time', async t => {
  for (const pair of [['X.dll', 'X.dll.dll'], ['한.dll', '한'.normalize('NFD') + '.dll']]) {
    const f = await fixture(t, { ['Mods/' + pair[0]]: 'one', ['Mods/' + pair[1]]: 'two' });
    if ((await fs.readdir(f.file('Mods'))).length < 2) continue;
    const result = await f.preview();
    assert.equal(result.canSave, false);
    assert.deepEqual(result.rows?.map(r => r.status), ['conflict', 'conflict']);
    assert.deepEqual(await f.run({ action: 'save', name: 'A', revision: result.revision }), expected('conflict'));
  }
});

test('a same-size edit to an earlier mod during a later read invalidates that scan', async t => {
  const f = await fixture(t);
  const revision = (await f.preview()).revision;
  const open = fs.open;
  let changed = false;
  t.mock.method(fs, 'open', async (...args: Parameters<typeof open>) => {
    const handle = await open(...args);
    if (!changed && path.resolve(String(args[0])) === f.file(melon)) {
      changed = true;
      await fs.writeFile(f.file(bep), 'XXX');
      await fs.utimes(f.file(bep), 100, 100);
    }
    return handle;
  });
  assert.deepEqual(await f.run({ action: 'save', name: 'Old', revision }), expected('stale'));
  assert.equal(changed, true);
  assert.deepEqual((await f.list()).profiles, []);
});

test('a competing edit during staging preserves the previous catalog and removes only its own stage', async t => {
  const f = await fixture(t);
  await f.save();
  const file = await f.storage();
  const before = await fs.readFile(file);
  const revision = (await f.compare()).revision;
  const open = fs.open;
  let fired = false;
  t.mock.method(fs, 'open', async (...args: Parameters<typeof open>) => {
    const handle = await open(...args);
    if (String(args[0]) === file + '.pending') {
      fired = true;
      await write(f.file('Mods/After.dll'), 'new');
    }
    return handle;
  });
  assert.deepEqual(await f.run({ action: 'replace', name: 'Base', revision }), expected('stale'));
  assert.equal(fired, true);
  assert.deepEqual(await fs.readFile(file), before);
  await assert.rejects(fs.stat(file + '.pending'), { code: 'ENOENT' });
});

test('review bound to the game, selected name, operation, saved revision and live file evidence', async t => {
  const f = await fixture(t), other = await fixture(t);
  const review = await f.preview();
  const save = { action: 'save', name: 'Base', revision: review.revision };
  assert.deepEqual(await other.run(save), expected('stale'));
  await fs.rename(f.file(bep), f.file(bep + '.old'));
  await write(f.file(bep), 'one');
  assert.deepEqual(await f.run(save), expected('stale'));
  await f.save();
  await f.save('Modded');
  const old = await f.compare();
  assert.deepEqual(await f.run({ action: 'replace', name: 'Modded', revision: old.revision }), expected('stale'));
  assert.deepEqual(await f.run({ action: 'save', name: 'Third', revision: old.revision }), expected('stale'));
  assert.deepEqual(await f.run({ action: 'replace', name: 'Base', revision: (await f.preview()).revision }), expected('stale'));
  await f.receipt('New', bep, 'one');
  assert.deepEqual(await f.run({ action: 'replace', name: 'Base', revision: old.revision }), expected('stale'));
  const removed = ok(await f.run({ action: 'delete', name: 'Base', revision: old.catalogRevision }));
  assert.equal(removed.profiles.length, 1);
  assert.deepEqual(await f.run({ action: 'delete', name: 'Modded', revision: old.catalogRevision }), expected('stale'));
});

test('concurrent saves share one reservation, and an interrupted writer is never overwritten', async t => {
  const f = await fixture(t);
  const revision = (await f.preview()).revision;
  const results = await Promise.all(['A', 'B'].map(name => f.run({ action: 'save', name, revision })));
  assert.equal(results.filter(r => r.ok).length, 1);
  assert.ok(results.some(r => !r.ok && ['stale', 'busy'].includes(r.reason)));
  const catalog = await f.list();
  assert.equal(catalog.profiles.length, 1);
  const file = await f.storage();
  await write(file + '.pending', 'do not discard');
  assert.deepEqual(await f.run({ action: 'delete', name: catalog.profiles[0]!.name, revision: catalog.catalogRevision }), expected('busy'));
  assert.deepEqual(await f.list(), catalog);
  assert.equal(await fs.readFile(file + '.pending', 'utf8'), 'do not discard');
});

test('validation protects display and storage even when a malformed envelope has a new checksum', async t => {
  const f = await fixture(t);
  await f.save();
  const file = await f.storage();
  const text = await fs.readFile(file, 'utf8');
  const { body } = JSON.parse(text);
  body.profiles[0].mods[0].file = '../fixture-private/file';
  const damaged = JSON.stringify({ checksum: digest(body), body });
  for (const data of [text.slice(0, -2), damaged]) {
    await write(file, data);
    assert.deepEqual(await f.run({ action: 'list' }), expected('damaged'));
    assert.deepEqual(await f.run({ action: 'preview' }), expected('damaged'));
    assert.equal(await fs.readFile(file, 'utf8'), data);
  }
});

test('commands reject path inputs, unreviewed changes and unknown fields', async t => {
  const f = await fixture(t);
  const revision = (await f.preview()).revision;
  for (const name of ['../x', 'a/b', 'A\\B', ' A', 'name.', '-', '…', 'a'.repeat(49), 'a\u202eb', 'a\n']) {
    assert.deepEqual(await f.run({ action: 'save', name, revision }), expected('input'));
  }
  for (const command of [{action:'apply'}, {action:'list', file:bep}, {action:'save', name:'Demo'},
    {action:'delete', name:'Demo', revision, game:f.profile.path}, {action:'replace', name:'Demo', revision:'bad'}]) {
    assert.deepEqual(await f.run(command), expected('input'));
  }
  await assert.rejects(fs.stat(f.home), { code: 'ENOENT' });
  await f.save('한글 A');
  assert.deepEqual(await f.run({ action: 'save', name: '한글 a'.normalize('NFD'), revision: (await f.preview()).revision }), expected('exists'));
});

test('catalog capacity is enforced without pruning existing profiles', async t => {
  const f = await fixture(t, {});
  let current = await f.preview();
  for (let n = 0; n < 24; n++) current = ok(await f.run({ action: 'save', name: 'Profile ' + n, revision: current.revision }));
  assert.equal(current.profiles.length, 24);
  const file = await f.storage();
  const before = await fs.readFile(file);
  assert.deepEqual(await f.run({ action: 'save', name: 'Extra', revision: current.revision }), expected('limit'));
  assert.deepEqual(await fs.readFile(file), before);
  const reviewed = await f.compare('Profile 1');
  const replaced = ok(await f.run({ action: 'replace', name: 'Profile 1', revision: reviewed.revision }));
  assert.equal(replaced.profiles.length, 24);
});

test('a damaged receipt blocks observation without concealing the saved list', async t => {
  const f = await fixture(t);
  await f.save();
  await write(f.file('.indiedeck/receipts/mod-private.json'), '{"private":true}');
  assert.deepEqual(await f.run({ action: 'preview' }), expected('unavailable'));
  assert.equal((await f.list()).profiles.length, 1);
});

test('observations and profile storage both reject linked files and nested storage', async t => {
  const f = await fixture(t);
  const cmd = { action: 'preview' };
  assert.deepEqual(await runModProfiles(registry, f.profile, cmd, f.game), expected('storage'));
  assert.deepEqual(await runModProfiles(registry, f.profile, cmd, f.file('subfolder')), expected('storage'));
  await fs.mkdir(f.home);
  const alias = path.join(f.home, 'mod-profiles');
  await fs.symlink(f.game, alias, process.platform === 'win32' ? 'junction' : 'dir');
  assert.deepEqual(await f.run(cmd), expected('storage'));
  await fs.unlink(alias);
  await f.save();
  const file = await f.storage();
  const copy = path.join(f.root, 'copy');
  await fs.link(file, copy);
  assert.deepEqual(await f.run(cmd), expected('storage'));
  await fs.unlink(copy);
  await fs.link(f.file(bep), copy);
  assert.deepEqual(await f.run(cmd), expected('unsafe'));
});

test('a nested link is not traversed, and unrelated configuration contents are never opened', async t => {
  const f = await fixture(t, { 'BepInEx/plugins/Safe/nested/data.ini': 'private' });
  const dest = path.join(f.root, 'foreign');
  await write(path.join(dest, 'External.dll'), 'other');
  const link = f.file('BepInEx/plugins/Safe/nested/alias');
  await fs.symlink(dest, link, process.platform === 'win32' ? 'junction' : 'dir');
  const seen: string[] = [];
  const open = fs.open;
  t.mock.method(fs, 'open', async (...args: Parameters<typeof open>) => { seen.push(String(args[0])); return open(...args); });
  assert.deepEqual(await f.run({ action: 'preview' }), expected('unsafe'));
  assert.equal(seen.length, 0);
  await fs.unlink(link);
  await f.save();
  assert.ok(!seen.some(p => p.includes('data.ini') || p.includes('External.dll')));
});

test('a BepInEx 5 folder switch changes the estimate without changing or persisting the plugin declarations', async t => {
  const base = 'BepInEx/plugins/';
  const f = await fixture(t, { [base + 'Pack/bin/More.dll']: '', [base + 'Consumer.dll']: '' });
  const dependency = { id: 'org.example.Framework', version: '2.10', requires: [], conflicts: [] };
  const plugin = { id: 'org.example.Overlay', version: '1.1', requires: [
    { id: dependency.id, min: '2.10' }, { id: 'Optional', optional: true },
  ], conflicts: [] };
  await fs.writeFile(f.file(base + 'Consumer.dll'), makeBepDll([plugin], { displayName: 'fixture-private-name' }));
  await fs.writeFile(f.file(base + 'Pack/bin/More.dll'), makeBepDll([dependency]));
  const report = (await f.save()).dependencies!;
  assert.deepEqual(report.current, { plugins: 2, unchecked: 0, total: 0, issues: [] });
  assert.equal(report.proposed, undefined);
  await setModEnabled(registry, f.profile, 'Pack', false);
  const held = 'BepInEx/plugins.disabled/Pack/bin/More.dll';
  const before = await fs.readFile(f.file(held));
  const stored = await fs.readFile(await f.storage(), 'utf8');
  const preview = await f.compare();
  assert.equal(preview.rows?.find(row => row.name === 'Pack')?.status, 'enable');
  assert.deepEqual(preview.dependencies?.current.issues.map(i => [i.kind, i.id, i.target]), [['disabled', plugin.id, dependency.id]]);
  assert.deepEqual(preview.dependencies?.proposed, report.current);
  assert.deepEqual(await fs.readFile(f.file(held)), before);
  assert.equal(await fs.readFile(await f.storage(), 'utf8'), stored);
  assert.doesNotMatch(stored, /org.example|fixture-private|More.dll/);
  assert.doesNotMatch(JSON.stringify(preview), /fixture-private|More.dll/);
  await fs.writeFile(f.file(held), makeBepDll([{ ...dependency, version: '2.9' }]));
  const changed = await f.compare();
  assert.equal(changed.rows?.find(row => row.name === 'Pack')?.status, 'changed');
  assert.equal(changed.dependencies?.proposed?.issues[0]?.kind, 'disabled');
  await setModEnabled(registry, f.profile, 'Pack', true);
  const current = (await f.preview()).dependencies!.current;
  assert.deepEqual(current.issues.map(i => [i.kind, i.min, i.version]), [['version', '2.10', '2.9']]);
});

test('unsupported and invalid Unity files remain unchecked and do not contribute declarations', async t => {
  const f = await fixture(t);
  const plugin = { id: 'Real', version: '1.0', requires: [{ id: 'Unseen' }], conflicts: [] };
  await fs.writeFile(f.file(bep), makeBepDll([plugin]));
  await fs.writeFile(f.file(melon), makeBepDll([{ ...plugin, id: 'Unseen' }]));
  const first = (await f.preview()).dependencies!.current;
  assert.deepEqual([first.plugins, first.unchecked, first.issues[0]?.kind], [1, 1, 'missing']);
  await write(f.file('BepInEx/plugins/Unknown.dll'), 'BepInPlugin Unseen 1.0');
  const next = (await f.preview()).dependencies!.current;
  assert.deepEqual([next.plugins, next.unchecked, next.issues[0]?.kind], [1, 2, 'incomplete']);
});

test('GDWeave manifest contents bind the review and a changed declaration requires a fresh comparison', async t => {
  const model = (Id: string, Dependencies: string[]) => JSON.stringify({ Id, Dependencies, Metadata: { Description: 'fixture-private' } });
  const file = 'GDWeave/mods/Overlay/manifest.json';
  const f = await fixture(t, { [file]: model('Overlay', ['One']), 'GDWeave/mods/Dep/manifest.json': model('One', []) });
  f.profile.engineId = 'godot';
  f.profile.installedLoaders = [{ loaderId: 'gdweave', markers: [] }];
  const saved = await f.save();
  const before = await f.compare();
  assert.equal(saved.dependencies?.current.total, 0);
  assert.equal(before.rows?.every(row => row.status === 'same'), true);
  const time = await fs.stat(f.file(file));
  await write(f.file(file), model('Overlay', ['Two']));
  await fs.utimes(f.file(file), time.atime, time.mtime);
  assert.deepEqual(await f.run({ action: 'replace', name: 'Base', revision: before.revision }), expected('stale'));
  const next = await f.compare();
  assert.equal(next.rows?.find(row => row.name === 'Overlay')?.status, 'changed');
  assert.equal(next.dependencies?.current.issues[0]?.kind, 'missing');
  assert.equal(next.dependencies?.current.issues[0]?.target, 'Two');
  assert.doesNotMatch(JSON.stringify(next) + await fs.readFile(await f.storage(), 'utf8'), /fixture-private/);
  await write(f.file(file), model('Overlay', ['X'.repeat(66000)]));
  assert.equal((await f.preview()).dependencies?.current.unchecked, 1);
});
