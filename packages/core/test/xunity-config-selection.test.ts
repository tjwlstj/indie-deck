import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { after, test } from 'node:test';
import {
  configWriteRevision, planConfigChanges, readGameConfig, writeGameConfig, type ConfigSchema,
} from '../src/config/index.ts';
import {
  canApplyXUnityFont, inspectXUnityPaths, pendingConfigFile, xunityEditChoices, xunityTarget,
} from '../src/config/xunity-paths.ts';
import { detectGame } from '../src/detect/index.ts';
import { loadRegistry } from '../src/registry/index.ts';
import { cleanupFixtures, dllWithVersion, fakeExe, fixtureRoot, makeGame, sha256, writeReceiptFile } from './fixtures.ts';

after(cleanupFixtures);
const registry = loadRegistry();
const schemas = registry.configSchemas as Map<string, ConfigSchema>;
const schema = schemas.get('xunity-autotranslator')!;
const bep = 'BepInEx/config/AutoTranslatorConfig.ini';
const melon = 'AutoTranslator/Config.ini';
const ipa = 'Plugins/AutoTranslatorConfig.ini';
const old = 'UserData/AutoTranslatorConfig.ini';
const bepDll = 'BepInEx/plugins/XUnity.AutoTranslator/XUnity.AutoTranslator.Plugin.Core.dll';
const melonDll = 'Mods/XUnity.AutoTranslator.Plugin.MelonMod.dll';
const reiDll = 'AutoTranslator/XUnity.AutoTranslator.Plugin.Core.dll';
const target = { id: 'xunity.targetLanguage', value: 'ko' };
const settings = (name: string) => '\uFEFF; 사용자 설정\r\n[General]\r\nLanguage=en ; keep\r\n' +
  '[DeepLLegitimate]\r\nApiKey=fixture-key-' + name + '\r\n[Migrations]\r\nTag=5.6.1\r\n';

// Compare the complete game, including the files that are outside the editor.
function files(root: string) {
  const result: Record<string, string> = {};
  for (const relative of fs.readdirSync(root, { recursive: true, encoding: 'utf8' })) {
    const file = path.join(root, relative);
    if (fs.lstatSync(file).isFile()) result[relative.replaceAll('\\', '/')] = sha256(fs.readFileSync(file));
  }
  return result;
}

function fixture(name: string, hosts: Record<string, string | Buffer>, il2cpp = false) {
  const root = makeGame(name, {
    'Game.exe': fakeExe(0x8664), 'UnityPlayer.dll': 'fixture', 'Game_Data/globalgamemanagers': '2021.3.16f1',
    ...(il2cpp ? { 'GameAssembly.dll': fakeExe(0x8664), 'Game_Data/il2cpp_data/Metadata/global-metadata.dat': 'TMPro' }
      : { 'Game_Data/Managed/Assembly-CSharp.dll': 'fixture' }),
    'arialuni_sdf_u2021': 'font', 'Mods/UserMod.dll': 'mod',
    'AutoTranslator/Translation/ko/Text/Custom.txt': '사용자 번역문',
    ...hosts,
  });
  const profile = detectGame(registry, root, { deep: true })!;
  assert.equal(profile.engineId, 'unity');
  const recoveryHome = path.join(fixtureRoot(), name + '-profile');
  const read = (selectedHost?: string) => readGameConfig(registry, schemas, profile, schema.translator, { selectedHost });
  const review = async (host = 'melonmod') => {
    const config = await read(host);
    const plan = planConfigChanges(schema, config, [target]);
    assert.equal(plan.valid, true);
    assert.equal(plan.changes.length, 1);
    return { config, plan, save: (dryRun = false) => writeGameConfig(profile, config, plan, { recoveryHome, dryRun }) };
  };
  return { root, profile, read, review, recoveryHome };
}

const both = {
  [bepDll]: dllWithVersion('4.9.0'), [bep]: settings('bep'),
  [melonDll]: dllWithVersion('5.6.1'), [melon]: settings('melon'), [old]: settings('legacy'),
};

for (const il2cpp of [false, true]) test('conflict selects only the reviewed Melon INI on ' + (il2cpp ? 'IL2CPP' : 'Mono'), async () => {
  const f = fixture('dual-' + il2cpp, both, il2cpp);
  const suffix = il2cpp ? '-il2cpp' : '';
  // Detection has one preferred translator even when two hosts are present.
  assert.equal(f.profile.installedTranslators.find(x => x.translatorId === schema.translator)?.variantId, 'bepinex' + suffix);
  writeReceiptFile(f.root, { variantId: 'bepinex' + suffix, version: '4.9.0', entries: [{ path: bepDll }] });
  const before = files(f.root);
  const paths = await inspectXUnityPaths(f.profile);
  assert.equal(paths.status, 'conflict');
  assert.deepEqual(xunityEditChoices(paths), [{ host: 'bepinex', path: bep }, { host: 'melonmod', path: melon }]);
  assert.equal(xunityTarget(paths, 'melonmod' + suffix), undefined);
  assert.equal(canApplyXUnityFont(paths, 'melonmod' + suffix, melon), false);
  await assert.rejects(f.read());
  const { config, plan, save } = await f.review();
  assert.equal(config.location.path, melon);
  assert.equal(config.location.variant, 'melonmod' + suffix);
  assert.equal(config.repair, undefined);
  assert.ok(configWriteRevision(config));
  // The BepInEx receipt and DLL would map Language into [AutoTranslator].
  assert.notEqual(config.detected.version, '4.9.0');
  assert.equal(plan.changes[0]?.section, 'General');
  const preview = await save(true);
  assert.equal(preview.path, melon);
  assert.doesNotMatch(JSON.stringify({ paths, config, preview }), /fixture-key-/);
  assert.deepEqual(files(f.root), before);
  assert.ok(!fs.existsSync(f.recoveryHome));
  const result = await save();
  assert.equal(result.path, melon);
  assert.ok(result.backup?.endsWith('/' + melon));
  assert.ok(!result.recoveryPending);
  const expected = { ...before, [melon]: sha256(settings('melon').replace('Language=en', 'Language=ko')),
    [result.backup!]: before[melon]! };
  assert.deepEqual(files(f.root), expected);
  await assert.rejects(save());
  await assert.rejects(f.read());
  assert.deepEqual(files(f.root), expected);
});

test('one active host with old settings offers only its current file and leaves all other INIs intact', async () => {
  const f = fixture('leftovers', { [bepDll]: dllWithVersion('5.6.1'), [bep]: settings('bep'),
    [melon]: settings('melon'), [old]: settings('old') });
  const before = files(f.root);
  assert.deepEqual(xunityEditChoices(await inspectXUnityPaths(f.profile)), [{ host: 'bepinex', path: bep }]);
  for (const invalid of [undefined, '', 'melonmod', 'ipa', 'legacy', 'bepinex-il2cpp', bep, '../' + melon]) {
    await assert.rejects(f.read(invalid));
  }
  const { config, save } = await f.review('bepinex');
  assert.equal(config.repair, undefined);
  assert.deepEqual(files(f.root), before);
  const result = await save();
  assert.ok(result.backup);
  assert.deepEqual(files(f.root), { ...before, [bep]: sha256(settings('bep').replace('Language=en', 'Language=ko')),
    [result.backup]: before[bep] });
});

test('a shared Melon and Rei file cannot be selected while an independent BepInEx INI remains eligible', async () => {
  const f = fixture('shared-and-independent', { ...both, [reiDll]: 'other' });
  const before = files(f.root);
  assert.deepEqual(xunityEditChoices(await inspectXUnityPaths(f.profile)), [{ host: 'bepinex', path: bep }]);
  for (const host of ['reipatcher', 'melonmod']) await assert.rejects(f.read(host));
  assert.equal((await f.read('bepinex')).location.path, bep);
  assert.deepEqual(files(f.root), before);
});

for (const [host, plugin, current, previous] of [
  ['ipa', 'Plugins/XUnity.AutoTranslator.Plugin.Core.dll', ipa, old],
  ['unityinjector', 'UnityInjector/XUnity.AutoTranslator.Plugin.Core.dll',
    'UnityInjector/Config/AutoTranslatorPlugin.ini', 'UnityInjector/Config/AutoTranslatorConfig.ini'],
  ['reipatcher', reiDll, melon, bep],
] as const) test('manual selection edits only the canonical ' + host + ' INI', async () => {
  const f = fixture(host, { [plugin]: dllWithVersion('5.6.1'), [current]: settings('current'), [previous]: settings('old') });
  const before = files(f.root);
  assert.deepEqual(xunityEditChoices(await inspectXUnityPaths(f.profile)), [{ host, path: current }]);
  const { save } = await f.review(host);
  const result = await save();
  assert.equal(result.path, current);
  assert.ok(result.backup && !result.recoveryPending);
  assert.deepEqual(files(f.root), { ...before, [current]: sha256(settings('current').replace('Language=en', 'Language=ko')),
    [result.backup]: before[current] });
});

test('selection uses its own numeric tag and excludes credentials, private fields and unrelated receipt data', async () => {
  const f = fixture('tag', { ...both, [melonDll]: 'without version resource',
    [melon]: settings('melon') + '[Private]\r\nNote=fixture-private-note\r\n' });
  writeReceiptFile(f.root, { variantId: 'bepinex', version: '4.9.0' });
  const before = files(f.root);
  const config = await readGameConfig(registry, schemas, f.profile, schema.translator,
    { selectedHost: 'melonmod', revealSecrets: true });
  assert.equal(config.detected.source, 'config-tag');
  assert.equal(config.detected.version, '5.6.1');
  assert.doesNotMatch(JSON.stringify(config), /fixture-key-|fixture-private-note/);
  assert.deepEqual(config.unknown, []);
  assert.ok(config.values.every(value => value.category !== 'font' &&
    ['boolean', 'integer', 'number', 'enum', 'language', 'provider-select'].includes(value.type)));
  await assert.rejects(readGameConfig(registry, schemas, f.profile, schema.translator,
    { selectedHost: 'melonmod', comparisonVariant: 'bepinex' }));
  assert.deepEqual(files(f.root), before);
});

const blocked: [string, Record<string, string>][] = [
  ['unambiguous', { [melonDll]: 'plugin', [melon]: settings('melon') }],
  ['missing', { [melonDll]: 'plugin', [bepDll]: 'other' }],
  ['orphan', { [melon]: settings('melon'), [bep]: settings('bep') }],
  ['legacy-only', { [melonDll]: 'plugin', [old]: settings('old') }],
  ['shared', { [melonDll]: 'plugin', [reiDll]: 'other', [melon]: settings('melon') }],
  ['nested', { [melonDll]: 'plugin', [melon]: settings('melon'), 'Plugins/Plugins/XUnity.AutoTranslator.Plugin.IPA.dll': 'other' }],
  ['interrupted', { [melonDll]: 'plugin', [melon]: settings('melon'), [old]: settings('old'), [pendingConfigFile]: 'pending' }],
];
for (const [name, filesOnDisk] of blocked) test('explicit selection cannot override ' + name + ' evidence', async () => {
  const f = fixture(name, filesOnDisk);
  const before = files(f.root);
  assert.deepEqual(xunityEditChoices(await inspectXUnityPaths(f.profile)), []);
  await assert.rejects(f.read('melonmod'));
  assert.deepEqual(files(f.root), before);
});

test('selected conflict refuses credentials, forged patches, copied authority and target substitution', async () => {
  const f = fixture('authority', both);
  const before = files(f.root);
  const { config, plan, save } = await f.review();
  for (const change of [
    { id: 'provider:DeepLTranslateLegitimate:ApiKey', value: 'fixture-key-injected' },
    { id: 'provider:DeepLTranslateLegitimate:Free', value: 'True' },
    { id: 'xunity.translationDirectory', value: 'alternate' },
    { id: 'xunity.fallbackFontTextMeshPro', value: 'arialuni_sdf_u2021' },
    { ...target, value: 'fr' },
  ]) {
    const invalid = planConfigChanges(schema, config, [target, change]);
    assert.equal(invalid.valid, false, change.id);
    await assert.rejects(writeGameConfig(f.profile, config, invalid, { recoveryHome: f.recoveryHome }));
  }
  const multiline = planConfigChanges(schema, config, [{ ...target, value: 'ko\r\n[DeepLLegitimate]\r\nApiKey=fixture-injected' }]);
  assert.equal(multiline.valid, false);
  await assert.rejects(writeGameConfig(f.profile, structuredClone(config), plan, { recoveryHome: f.recoveryHome }));
  plan.patch.DeepLLegitimate = { ApiKey: 'fixture-key-injected' };
  await assert.rejects(save());
  const second = await f.review();
  second.config.location.path = bep;
  await assert.rejects(second.save());
  assert.deepEqual(files(f.root), before);
});

test('plans for two hosts with identical changes cannot be interchanged', async () => {
  const f = fixture('swap', { ...both, [bepDll]: dllWithVersion('5.6.1') });
  const before = files(f.root);
  const first = await f.review('bepinex');
  const other = await f.review('melonmod');
  assert.deepEqual(first.plan.patch, other.plan.patch);
  await assert.rejects(writeGameConfig(f.profile, first.config, other.plan, { recoveryHome: f.recoveryHome }));
  await assert.rejects(writeGameConfig(f.profile, other.config, first.plan, { recoveryHome: f.recoveryHome }));
  assert.deepEqual(files(f.root), before);
});

test('a modified selection cannot redirect reads to a different file before rejection', async t => {
  const f = fixture('read-guard', both);
  const { config, save } = await f.review();
  const open = fsp.open;
  let readOther = false;
  t.mock.method(fsp, 'open', async (...args: Parameters<typeof open>) => {
    if (args[0] === path.join(f.root, bep)) readOther = true;
    return open(...args);
  });
  config.location.path = bep;
  await assert.rejects(save());
  assert.equal(readOther, false);
});

test('edits to the caller-owned path and plan after starting a save cannot change what is written', async () => {
  const f = fixture('mutable', both);
  const { config, plan, save } = await f.review();
  const before = files(f.root);
  const pending = save();
  config.location.path = bep;
  plan.patch.DeepLLegitimate = { ApiKey: 'fixture-key-injected' };
  const result = await pending;
  assert.ok(result.backup);
  assert.equal(result.path, melon);
  assert.deepEqual(files(f.root), { ...before, [melon]: sha256(settings('melon').replace('Language=en', 'Language=ko')),
    [result.backup]: before[melon] });
});

test('the final check after backup catches a new competing candidate before touching the approved INI', async t => {
  const f = fixture('backup-race', both);
  const { save } = await f.review();
  const before = files(f.root);
  const copy = fsp.cp;
  let backup: string | undefined;
  t.mock.method(fsp, 'cp', async (...args: Parameters<typeof copy>) => {
    await copy(...args);
    if (args[0] !== path.join(f.root, melon)) return;
    backup = path.relative(f.root, String(args[1])).replaceAll('\\', '/');
    makeGame('backup-race', { [ipa]: settings('new') });
  });
  await assert.rejects(save());
  assert.ok(backup);
  assert.deepEqual(files(f.root), { ...before, [backup]: before[melon], [ipa]: sha256(settings('new')) });
});

for (const change of ['selected', 'other', 'legacy', 'new-file', 'host', 'removed-host', 'receipt', 'linked', 'interrupted']) {
  test('selected INI invalidates the review before writing when evidence changes / ' + change, async () => {
    const f = fixture('stale-' + change, both);
    writeReceiptFile(f.root, { variantId: 'bepinex', entries: [{ path: bepDll }] });
    const { save } = await f.review();
    if (change === 'receipt') writeReceiptFile(f.root, { variantId: 'bepinex', entries: [{ path: bepDll }] });
    else if (change === 'removed-host') fs.unlinkSync(path.join(f.root, bepDll));
    else if (change === 'new-file') makeGame('stale-' + change, { [ipa]: settings('new') });
    else if (change === 'interrupted') makeGame('stale-' + change, { [pendingConfigFile]: 'concurrent save' });
    else if (change === 'linked') fs.linkSync(path.join(f.root, old), path.join(f.root, 'linked.ini'));
    else {
      const relative = change === 'selected' ? melon : change === 'other' ? bep : change === 'legacy' ? old : melonDll;
      const file = path.join(f.root, relative);
      // Identical bytes, different file identity. Keep the old inode alive.
      fs.renameSync(file, file + '.previous');
      fs.copyFileSync(file + '.previous', file);
    }
    const changed = files(f.root);
    await assert.rejects(save());
    assert.deepEqual(files(f.root), changed);
    assert.ok(!fs.existsSync(f.recoveryHome));
  });
}
