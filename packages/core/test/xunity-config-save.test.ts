import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { spawnSync } from 'node:child_process';
import { inspectXUnityPaths, pendingConfigFile } from '../src/config/xunity-paths.ts';
import { inspectXUnityRecovery } from '../src/config/xunity-recovery.ts';
import {
  compareXUnityPaths, configWriteRevision, planConfigChanges, readGameConfig, writeGameConfig, type ConfigSchema,
} from '../src/config/index.ts';
import { t as translate } from '../src/i18n/index.ts';
import { BACKUP_DIR, RECEIPT_DIR } from '../src/install/apply.ts';
import { removalMarker } from '../src/install/mod-removal-record.ts';
import { switchMarker } from '../src/mods/switch-guard.ts';
import { loadRegistry } from '../src/registry/index.ts';
import type { GameProfile, InstallReceipt } from '../src/types.ts';
import { parseIni } from '../src/util/ini.ts';

const registry = loadRegistry();
const schemas = registry.configSchemas as Map<string, ConfigSchema>;
const schema = schemas.get('xunity-autotranslator')!;
const runtime = 'AutoTranslator/Config.ini';
const marker = 'Mods/XUnity.AutoTranslator.Plugin.MelonMod.dll';
const original = '[General]\r\nLanguage=en\r\n; preserve\r\n[Migrations]\r\nTag=5.6.1\r\n';
const external = '[General]\r\nLanguage=ja\r\n';

async function fixture(t: TestContext, exists = true, variantId: 'melonmod' | 'bepinex' = 'melonmod') {
  const pluginName = variantId === 'melonmod' ? marker
    : 'BepInEx/plugins/XUnity.AutoTranslator/XUnity.AutoTranslator.Plugin.Core.dll';
  const configName = variantId === 'melonmod' ? runtime : 'BepInEx/config/AutoTranslatorConfig.ini';
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'indiedeck-config-save-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const game: GameProfile = {
    path: root, name: 'Fixture', engineId: 'unity', engineName: 'Unity', confidence: 1,
    alternatives: [], arch: 'x64', captures: {}, installedLoaders: [], installedFontBundles: [],
    installedTranslators: [{ translatorId: schema.translator, variantId, markers: [pluginName] }],
    notes: [], scannedAt: new Date().toISOString(),
  };
  const ini = path.join(root, configName);
  const plugin = path.join(root, pluginName);
  const competitor = path.join(root, 'UserData/AutoTranslatorConfig.ini');
  const receipt = path.join(root, RECEIPT_DIR, 'fixture.json');
  const backups = path.join(root, BACKUP_DIR);
  const put = async (file: string, bytes: string) => {
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, bytes);
  };
  await put(plugin, 'fixture plugin');
  if (exists) await put(ini, original);
  async function review(comparisonVariant?: string) {
    const config = await readGameConfig(registry, schemas, game, schema.translator, { comparisonVariant });
    assert.equal(config.location.path, configName);
    assert.equal(config.location.exists, exists);
    const plan = planConfigChanges(schema, config, [{ id: 'xunity.targetLanguage', value: 'ko' }]);
    assert.ok(plan.valid && plan.changes.length === 1);
    const save = () => writeGameConfig(game, config, plan);
    return { config, save, plan };
  }
  return { root, game, ini, plugin, competitor, receipt, backups, put, review };
}

const absent = (file: string) => assert.rejects(fs.lstat(file), { code: 'ENOENT' });

test('legacy comparison lists public option names without source values, provider fields or unrelated keys', async t => {
  const f = await fixture(t);
  const legacy = external + '[DeepLLegitimate]\nApiKey=private-API-marker\n[Other]\nName=private-string-marker\n';
  await f.put(f.competitor, legacy);
  const comparison = await compareXUnityPaths(registry, f.game);
  assert.equal(comparison.expectedPath, runtime);
  assert.equal(comparison.status, 'conflict');
  assert.deepEqual(comparison.changes.map(o => [o.id, o.difference]), [['xunity.targetLanguage', 'different']]);
  assert.doesNotMatch(JSON.stringify(comparison), /private-|ApiKey|DeepLLegitimate|"(en|ja)"/);
  assert.equal(await fs.readFile(f.competitor, 'utf8'), legacy);
  assert.equal(await fs.readFile(f.ini, 'utf8'), original);
  await f.put(f.competitor, external + 'Language=ko\n');
  await assert.rejects(compareXUnityPaths(registry, f.game), { code: 'CONFIG_UNSAFE' });
  await f.put(f.competitor, legacy);
  await f.put(path.join(f.root, 'Plugins/AutoTranslatorConfig.ini'), external);
  await assert.rejects(compareXUnityPaths(registry, f.game), { code: 'CONFIG_UNSAFE' });
  await absent(f.backups);
});

const competing = [[switchMarker, 'switch'], [removalMarker, 'pending']] as const;

for (const loader of ['bepinex', 'melonmod'] as const) for (const exists of [true, false]) {
  for (const [record, code] of competing) for (const when of ['before', 'approved', 'claimed', 'write', 'closed']) {
    test('competing mod operation stops an INI save / ' + [loader, exists ? 'update' : 'create', code, when].join(' / '), async t => {
      const f = await fixture(t, exists, loader);
      const other = path.join(f.root, record), own = path.join(f.root, pendingConfigFile);
      const home = await fs.mkdtemp(path.join(os.tmpdir(), 'indiedeck-guard-home-'));
      t.after(() => fs.rm(home, { recursive: true, force: true }));
      const protectedFiles = ['Saves/game.sav', 'arialuni_sdf_u2021', 'Mods/User.dll', 'AutoTranslator/Translation/ko/Text/User.txt'];
      for (const rel of protectedFiles) await f.put(path.join(f.root, rel), 'keep ' + rel);
      let injected = false;
      const start = async () => {
        await fs.mkdir(path.dirname(other), { recursive: true });
        await fs.writeFile(other, 'other operation', { flag: 'wx' });
        injected = true;
      };
      if (when === 'before') await start();
      const { config, plan } = await f.review();
      if (when === 'approved') await start();
      const preview = await writeGameConfig(f.game, config, plan, { dryRun: true, recoveryHome: home });
      assert.equal(preview.changed, 1);
      await absent(own);
      await absent(f.backups);
      const open = fs.open;
      const mock = t.mock.method(fs, 'open', async (...args: Parameters<typeof open>) => {
        const h = await open(...args);
        const target = args[0] === f.ini && args[1] === (exists ? 'r+' : 'wx');
        if (injected) return h;
        if (when === 'write' && target && exists) {
          const truncate = h.truncate.bind(h);
          h.truncate = async (len?: number) => { await truncate(len); await start(); };
        } else if (when === 'write' && target) {
          await start();
        } else if ((when === 'claimed' && args[0] === own && args[1] === 'wx') || (when === 'closed' && target)) {
          const close = h.close.bind(h);
          h.close = async () => { await close(); await start(); };
        }
        return h;
      });
      await assert.rejects(writeGameConfig(f.game, config, plan, { recoveryHome: home }), { code });
      mock.mock.restore();
      assert.ok(injected);
      await absent(own);
      assert.equal(await fs.readFile(other, 'utf8'), 'other operation');
      if (exists) assert.equal(await fs.readFile(f.ini, 'utf8'), original);
      else await absent(f.ini);
      if (when === 'before' || when === 'approved') await absent(f.backups);
      assert.ok((await fs.readdir(home, { recursive: true, withFileTypes: true })).every(entry => entry.isDirectory()));
      for (const rel of protectedFiles) assert.equal(await fs.readFile(path.join(f.root, rel), 'utf8'), 'keep ' + rel);
      await fs.unlink(other);
      const retry = await f.review();
      const result = await writeGameConfig(f.game, retry.config, retry.plan, { recoveryHome: home });
      assert.ok(!result.recoveryPending);
      assert.equal(parseIni(await fs.readFile(f.ini, 'utf8')).General?.Language, 'ko');
      if (exists) assert.equal(await fs.readFile(path.join(f.root, result.backup!), 'utf8'), original);
    });
  }
}

test('competing save replaced after exclusive publication never authorizes a write or marker cleanup', async t => {
  const f = await fixture(t);
  const markerFile = path.join(f.root, pendingConfigFile);
  const { save } = await f.review();
  const open = fs.open;
  let replaced = false;
  t.mock.method(fs, 'open', async (...args: Parameters<typeof open>) => {
    const handle = await open(...args);
    if (args[0] === markerFile && args[1] === 'wx') {
      const close = handle.close.bind(handle);
      handle.close = async () => {
        await close();
        await fs.rename(markerFile, markerFile + '.previous');
        await fs.copyFile(markerFile + '.previous', markerFile);
        replaced = true;
      };
    }
    return handle;
  });
  await assert.rejects(save);
  assert.ok(replaced);
  assert.equal(await fs.readFile(f.ini, 'utf8'), original);
  assert.deepEqual(await fs.readFile(markerFile), await fs.readFile(markerFile + '.previous'));
});

test('a pending record never authorizes reading or restoring a path supplied by a game', async t => {
  const f = await fixture(t);
  const forged = JSON.stringify({ version: 1, target: '../../untrusted', backup: '../../private' });
  await f.put(path.join(f.root, pendingConfigFile), forged);
  const report = await inspectXUnityPaths(f.game);
  assert.equal(report.status, 'interrupted');
  assert.doesNotMatch(JSON.stringify(report), /untrusted|private/);
  await assert.rejects(f.review(), { code: 'CONFIG_UNSAFE' });
  assert.equal(await fs.readFile(f.ini, 'utf8'), original);
  assert.equal(await fs.readFile(path.join(f.root, pendingConfigFile), 'utf8'), forged);
  await absent(f.backups);
});

for (const changed of ['ini', 'plugin', 'competitor'] as const) {
  test('XUnity refuses a stale save after a change to the ' + changed, async t => {
    const f = await fixture(t);
    const { config, save } = await f.review();
    const evidence = configWriteRevision(config);
    assert.ok(evidence && !JSON.stringify(config).includes(evidence));
    if (changed === 'competitor') {
      await f.put(f.competitor, external);
    } else {
      // Keep the old file alive so its file ID cannot be reused.
      const file = f[changed];
      await fs.rename(file, file + '.previous');
      await fs.copyFile(file + '.previous', file);
    }
    await assert.rejects(save, { message: translate('core.paths.stale') });
    await absent(f.backups);
    assert.equal(await fs.readFile(f.ini, 'utf8'), original);
    assert.equal(await fs.readFile(f.plugin, 'utf8'), 'fixture plugin');
    if (changed === 'competitor') assert.equal(await fs.readFile(f.competitor, 'utf8'), external);
  });
}

for (const action of ['appears', 'changes']) {
  test('XUnity invalidates a review when a receipt ' + action + ' at the same version', async t => {
    const f = await fixture(t);
    const record: InstallReceipt = {
      id: 'fixture', schemaVersion: 2, kind: 'translator', componentId: schema.translator,
      variantId: 'melonmod', version: '5.6.1', gamePath: f.root, entries: [],
      installedAt: '2026-01-01T00:00:00.000Z',
    };
    if (action === 'changes') await f.put(f.receipt, JSON.stringify(record));
    const { config, save } = await f.review();
    assert.equal(config.detected.source, action === 'changes' ? 'receipt' : 'config-tag');
    const updated = JSON.stringify({ ...record, installedAt: '2026-01-02T00:00:00.000Z' });
    await f.put(f.receipt, updated);
    await assert.rejects(save, { message: translate('core.paths.stale') });
    await absent(f.backups);
    assert.equal(await fs.readFile(f.ini, 'utf8'), original);
    const fresh = await f.review();
    assert.equal(fresh.config.detected.source, 'receipt');
    assert.equal(fresh.config.detected.version, config.detected.version);
    const result = await fresh.save();
    assert.ok(result.backup);
    assert.equal(await fs.readFile(path.join(f.root, result.backup), 'utf8'), original);
    assert.equal(await fs.readFile(f.ini, 'utf8'), original.replace('Language=en', 'Language=ko'));
    assert.equal(await fs.readFile(f.receipt, 'utf8'), updated);
  });
}

test('XUnity rechecks competing INIs after backup and never journals a rejected write', async t => {
  const f = await fixture(t);
  const { save } = await f.review();
  const copy = fs.cp;
  let backedUp = false;
  t.mock.method(fs, 'cp', async (...args: Parameters<typeof copy>) => {
    await copy(...args);
    if (args[0] !== f.ini) return;
    assert.equal(await fs.readFile(args[1], 'utf8'), original);
    backedUp = true;
    await f.put(f.competitor, external);
  });
  await assert.rejects(save, {
    message: translate('core.paths.stale'),
    rollbackResult: { status: 'complete', attempted: 0, completed: 0, failures: [] },
  });
  assert.ok(backedUp);
  assert.equal(await fs.readFile(f.ini, 'utf8'), original);
  assert.equal(await fs.readFile(f.competitor, 'utf8'), external);
});

test('XUnity restores the exact original after a partial INI write fails', async t => {
  const f = await fixture(t);
  const { save } = await f.review();
  const write = fs.writeFile;
  t.mock.method(fs, 'writeFile', async (...args: Parameters<typeof write>) => {
    if (!Buffer.isBuffer(args[1]) || args[1].toString() !== original.replace('Language=en', 'Language=ko')) return write(...args);
    await write(args[0], '[General]\r\nLang');
    throw new Error('fixture partial write');
  });
  await assert.rejects(save, {
    message: 'fixture partial write',
    rollbackResult: { status: 'complete', attempted: 1, completed: 1, failures: [] },
  });
  assert.equal(await fs.readFile(f.ini, 'utf8'), original);
  await absent(path.join(f.root, pendingConfigFile));
});

test('a failed rollback keeps the recovery reference and blocks another save', async t => {
  const f = await fixture(t);
  const { save } = await f.review();
  const write = fs.writeFile;
  t.mock.method(fs, 'writeFile', async (...args: Parameters<typeof write>) => {
    if (!Buffer.isBuffer(args[1])) return write(...args);
    if (args[1].toString() === original) throw new Error('synthetic rollback failure');
    await write(args[0], '[General]');
    throw new Error('synthetic I/O error');
  });
  await assert.rejects(save, (e: Error & { rollbackResult?: { status: string } }) => e.rollbackResult?.status === 'partial');
  const marker = JSON.parse(await fs.readFile(path.join(f.root, pendingConfigFile), 'utf8'));
  assert.deepEqual(Object.keys(marker).sort(), ['backup', 'id', 'target', 'version']);
  assert.equal(marker.target, runtime);
  assert.equal(await fs.readFile(path.join(f.root, marker.backup), 'utf8'), original);
  assert.equal((await inspectXUnityPaths(f.game)).status, 'interrupted');
  await assert.rejects(f.review(), { code: 'CONFIG_UNSAFE' });
});

for (const phase of ['partial', 'synced']) test('after child exit during ' + phase + ' write the parent preserves both files', async t => {
  const f = await fixture(t);
  const source = new URL('../src/', import.meta.url);
  const child = spawnSync(process.execPath, ['--experimental-strip-types', '--input-type=module', '-e', `
    import fs from 'node:fs/promises';
    import { readGameConfig, planConfigChanges, writeGameConfig } from '${source}config/index.ts';
    import { loadRegistry } from '${source}registry/index.ts';
    const registry = loadRegistry(), profile = JSON.parse(process.argv[1]);
    const id = 'xunity-autotranslator';
    const config = await readGameConfig(registry, registry.configSchemas, profile, id);
    const plan = planConfigChanges(registry.configSchemas.get(id), config, [{id:'xunity.targetLanguage',value:'ko'}]);
    const write = fs.writeFile;
    fs.writeFile = async (file, ...args) => {
      if (process.argv[2] !== 'partial' || typeof file?.fd !== 'number') return write(file, ...args);
      await write(file, 'partial');
      process.exit(74);
    };
    const unlink = fs.unlink;
    fs.unlink = async file => {
      if (process.argv[2] === 'synced' && file.endsWith('config-write.pending.json')) process.exit(74);
      return unlink(file);
    };
    await writeGameConfig(profile, config, plan);
  `, JSON.stringify(f.game), phase], { windowsHide: true, timeout: 20000, encoding: 'utf8' });
  assert.equal(child.status, 74, child.stderr);
  assert.equal((await inspectXUnityPaths(f.game)).status, 'interrupted');
  const marker = await fs.readFile(path.join(f.root, pendingConfigFile), 'utf8');
  assert.ok(!marker.includes('Language') && !marker.includes(f.root));
  assert.equal(await fs.readFile(path.join(f.root, JSON.parse(marker).backup), 'utf8'), original);
  await assert.rejects(f.review(), { code: 'CONFIG_UNSAFE' });
  assert.equal((await inspectXUnityRecovery(f.game)).state, 'different');
  assert.equal(await fs.readFile(f.ini, 'utf8'), phase === 'partial' ? 'partial' : original.replace('Language=en', 'Language=ko'));
});

for (const changed of ['target', 'backup']) test('keeps external ' + changed + ' edits on failed writes and leaves the record', async t => {
  const f = await fixture(t);
  const { save } = await f.review();
  const write = fs.writeFile;
  const markerPath = path.join(f.root, pendingConfigFile);
  t.mock.method(fs, 'writeFile', async (...args: Parameters<typeof write>) => {
    if (!Buffer.isBuffer(args[1]) || args[1].toString() !== original.replace('Language=en', 'Language=ko')) return write(...args);
    const record = JSON.parse(await fs.readFile(markerPath, 'utf8'));
    await write(args[0], '[General]');
    await write(changed === 'backup' ? path.join(f.root, record.backup) : f.ini, external);
    throw new Error('Interrupted by another editor');
  });
  await assert.rejects(save, (e: Error & { rollbackResult?: { status: string } }) => e.rollbackResult?.status === 'partial');
  const record = JSON.parse(await fs.readFile(markerPath, 'utf8'));
  assert.equal(await fs.readFile(f.ini, 'utf8'), changed === 'target' ? external : '[General]');
  assert.equal(await fs.readFile(path.join(f.root, record.backup), 'utf8'), changed === 'backup' ? external : original);
  assert.equal((await inspectXUnityRecovery(f.game)).state, 'different');
  await assert.rejects(f.review(), { code: 'CONFIG_UNSAFE' });
});

for (const changed of ['target', 'backup', 'record']) test('does not acknowledge a late change to the ' + changed, async t => {
  const f = await fixture(t);
  const { save } = await f.review();
  const open = fs.open;
  const record = path.join(f.root, pendingConfigFile);
  t.mock.method(fs, 'open', async (...args: Parameters<typeof open>) => {
    const handle = await open(...args);
    if (args[0] !== f.ini || args[1] !== 'r+') return handle;
    const close = handle.close.bind(handle);
    handle.close = async () => {
      await close();
      const marker = JSON.parse(await fs.readFile(record, 'utf8'));
      const file = changed === 'backup' ? path.join(f.root, marker.backup) : changed === 'record' ? record : f.ini;
      await fs.writeFile(file, external);
    };
    return handle;
  });
  const result = await save();
  assert.equal(result.recoveryPending, true);
  assert.equal((await inspectXUnityPaths(f.game)).status, 'interrupted');
  assert.equal((await inspectXUnityRecovery(f.game)).state, changed === 'record' ? 'unverified' : 'different');
  assert.equal(await fs.readFile(f.ini, 'utf8'), changed === 'target' ? external : original.replace('Language=en', 'Language=ko'));
  assert.equal(await fs.readFile(path.join(f.root, result.backup!), 'utf8'), changed === 'backup' ? external : original);
  if (changed === 'record') assert.equal(await fs.readFile(record, 'utf8'), external);
});

test('XUnity creates only the expected missing INI and invalidates the missing-file review', async t => {
  const f = await fixture(t, false);
  const { save } = await f.review();
  await absent(f.ini);
  const result = await save();
  assert.equal(result.path, runtime);
  assert.equal(result.backup, undefined);
  const created = await fs.readFile(f.ini, 'utf8');
  assert.equal(parseIni(created).General?.Language, 'ko');
  await assert.rejects(save, { message: translate('core.paths.stale') });
  assert.equal(await fs.readFile(f.ini, 'utf8'), created);
  await absent(f.competitor);
  await absent(f.backups);
});

test('XUnity exclusive creation leaves a file that won the last-moment race untouched', async t => {
  const f = await fixture(t, false);
  const { save } = await f.review();
  const open = fs.open;
  t.mock.method(fs, 'open', async (...args: Parameters<typeof open>) => {
    if (args[0] === f.ini && args[1] === 'wx') await fs.writeFile(f.ini, external, { flag: 'wx' });
    return open(...args);
  });
  await assert.rejects(save, {
    code: 'EEXIST', rollbackResult: { status: 'complete', attempted: 0, completed: 0, failures: [] },
  });
  assert.equal(await fs.readFile(f.ini, 'utf8'), external);
  await absent(f.backups);
});

test('XUnity replacement comparisons cannot authorize writes even after the conflict disappears', async t => {
  const f = await fixture(t);
  await f.put(f.competitor, external);
  await assert.rejects(f.review(), { code: 'CONFIG_UNSAFE' });
  const conflicted = await f.review('melonmod');
  await fs.unlink(f.competitor);
  const matched = await f.review('melonmod');
  for (const { config, save } of [conflicted, matched]) {
    assert.equal(configWriteRevision(config), undefined);
    assert.equal(config.repair, undefined);
    await assert.rejects(save, { message: translate('core.paths.blocked') });
  }
  assert.equal(await fs.readFile(f.ini, 'utf8'), original);
  await absent(f.backups);
});
