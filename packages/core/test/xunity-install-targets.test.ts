import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { after, test } from 'node:test';
import { crc32 } from 'node:zlib';
import { detectGame } from '../src/detect/index.ts';
import { applyPlan, readReceipts, uninstallReceipt } from '../src/install/apply.ts';
import { pendingConfigFile } from '../src/config/xunity-paths.ts';
import { t as translate } from '../src/i18n/index.ts';
import { loadRegistry } from '../src/registry/index.ts';
import { resolveFontPlan, resolvePlans } from '../src/resolve/index.ts';
import { cleanupFixtures, dllWithVersion, fakeExe, fixtureRoot, makeGame, sha256, writeReceiptFile } from './fixtures.ts';

const registry = loadRegistry();
const translatorId = 'xunity-autotranslator';
const bep = 'BepInEx/config/AutoTranslatorConfig.ini';
const melon = 'AutoTranslator/Config.ini';
const ipa = 'Plugins/AutoTranslatorConfig.ini';
const legacy = 'UserData/AutoTranslatorConfig.ini';
const plugin = 'Mods/XUnity.AutoTranslator.Plugin.MelonMod.dll';
const loader = 'MelonLoader/net35/MelonLoader.dll';
const font = 'arialuni_sdf_u2021';
const settings = '\uFEFF; user-owned\r\n[Service]\r\nEndpoint=CustomTranslate\r\n[Private]\r\nValue=fixture-only-value\r\n';
after(cleanupFixtures);

function game(name: string, files: Record<string, string | Buffer>, il2cpp = false) {
  const root = makeGame(name, {
    'Game.exe': fakeExe(0x8664), 'UnityPlayer.dll': 'fixture', 'Game_Data/globalgamemanagers': '2021.3.16f1',
    ...(il2cpp ? { 'GameAssembly.dll': fakeExe(0x8664), 'Game_Data/il2cpp_data/Metadata/global-metadata.dat': 'TMPro' }
      : { 'Game_Data/Managed/Assembly-CSharp.dll': 'fixture', 'Game_Data/Managed/Unity.TextMeshPro.dll': 'TMP' }),
    ...files,
  });
  return detectGame(registry, root, { deep: true })!;
}

test('receipt removal cannot override a pending save, even when forced', async () => {
  const { path: root } = game('pending-uninstall', { [plugin]: 'translator', [melon]: settings, [pendingConfigFile]: 'incomplete' });
  writeReceiptFile(root, { variantId: 'melonmod', entries: [plugin, melon].map(file => ({ path: file, operation: 'create' })) });
  const receipt = (await readReceipts(root))[0]!;
  for (const force of [false, true]) {
    await assert.rejects(uninstallReceipt(receipt, { root, force }), { message: translate('core.paths.interrupted') });
    assert.equal(fs.readFileSync(path.join(root, melon), 'utf8'), settings);
    assert.equal(fs.readFileSync(path.join(root, plugin), 'utf8'), 'translator');
    assert.equal(fs.readFileSync(path.join(root, pendingConfigFile), 'utf8'), 'incomplete');
    assert.deepEqual(await readReceipts(root), [receipt]);
  }
});

test('a save starting after install preflight blocks config creation', async () => {
  const profile = game('pending-install', { [loader]: 'host' });
  const plan = resolvePlans(registry, profile, { translatorId, variantId: 'melonmod', includeFont: false }).find(item => item.viable)!;
  plan.steps = plan.steps.filter(item => item.action === 'config');
  const marker = path.join(profile.path, pendingConfigFile);
  fs.mkdirSync(path.dirname(marker), { recursive: true });
  await assert.rejects(applyPlan(plan, { onEvent(event) {
    if (event.phase === 'configure' && event.status === 'started') fs.writeFileSync(marker, 'incomplete');
  } }), { message: translate('core.paths.interrupted') });
  assert.equal(fs.readFileSync(marker, 'utf8'), 'incomplete');
  assert.equal(fs.existsSync(path.join(profile.path, melon)), false);
  assert.deepEqual(await readReceipts(profile.path), []);
});

for (const [variantId, target, host] of [
  ['bepinex', bep, 'BepInEx/core/BepInEx.dll'],
  ['bepinex-il2cpp', bep, 'BepInEx/core/BepInEx.Unity.IL2CPP.dll'],
  ['melonmod', melon, loader],
  ['melonmod-il2cpp', melon, 'MelonLoader/net6/MelonLoader.dll'],
  ['ipa', ipa, 'IPA.exe'],
  ['reipatcher', melon, 'ReiPatcher/ReiPatcher.exe'],
  ['unityinjector', 'UnityInjector/Config/AutoTranslatorPlugin.ini', 'UnityInjector/Other.dll'],
] as const) {
  test(variantId + ' creates only its own missing INI and leaves legacy settings untouched', async () => {
    const profile = game(variantId, { [host]: 'host', [legacy]: settings }, variantId.endsWith('-il2cpp'));
    const plan = resolvePlans(registry, profile, { translatorId, variantId, targetLanguage: 'ko', includeFont: false }).find(item => item.viable)!;
    plan.steps = plan.steps.filter(item => item.action === 'config');
    assert.equal(plan.steps[0]?.dest, target);
    assert.equal(plan.steps[0]?.descriptionKey, 'core.step.keep-config');
    const result = await applyPlan(plan);
    assert.deepEqual(result.filesWritten, [target]);
    const created = fs.readFileSync(path.join(profile.path, target), 'utf8');
    assert.match(created, /Language=ko/);
    assert.doesNotMatch(created + JSON.stringify(result), /fixture-only-value/);
    await uninstallReceipt(result.receipts[0]!);
    assert.equal(fs.existsSync(path.join(profile.path, target)), false);
    assert.equal(fs.readFileSync(path.join(profile.path, legacy), 'utf8'), settings);
    plan.steps[0]!.dest = legacy;
    await assert.rejects(applyPlan(plan), /selected loader/);
    assert.equal(fs.readFileSync(path.join(profile.path, legacy), 'utf8'), settings);
  });
}

// A tiny uncompressed ZIP. The two mock downloads exercise real extraction,
// receipt creation and removal without using any third-party payload.
function archive(names: string[]): Buffer {
  const data = Buffer.from('archive defaults');
  const files: Buffer[] = [], directory: Buffer[] = [];
  let offset = 0;
  for (const name of names) {
    const local = Buffer.alloc(30 + name.length), central = Buffer.alloc(46 + name.length);
    local.writeUInt32LE(0x04034b50); local.writeUInt16LE(20, 4); local.writeUInt32LE(crc32(data), 14);
    local.writeUInt32LE(data.length, 18); local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(name.length, 26); local.write(name, 30);
    central.writeUInt32LE(0x02014b50); central.writeUInt16LE(20, 4);
    local.copy(central, 6, 4, 30); central.writeUInt32LE(offset, 42); central.write(name, 46);
    files.push(local, data); directory.push(central); offset += local.length + data.length;
  }
  const entries = Buffer.concat(directory), end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50); end.writeUInt16LE(names.length, 8); end.writeUInt16LE(names.length, 10);
  end.writeUInt32LE(entries.length, 12); end.writeUInt32LE(offset, 16);
  return Buffer.concat([...files, entries, end]);
}

test('loader and translator ZIPs cannot replace or claim INIs even without a retained atlas', async t => {
  const profile = game('archives', { [melon]: settings, [legacy]: settings });
  const root = profile.path;
  writeReceiptFile(root, { kind: 'font', componentId: 'old-font', entries: [{ path: melon, operation: 'modify', sha256: sha256(settings) }] });
  const receiptFile = path.join(root, '.indiedeck/receipts/font-old-font.json');
  const originalReceipt = fs.readFileSync(receiptFile);
  const plan = resolvePlans(registry, profile, { translatorId, variantId: 'melonmod', includeFont: false }).find(item => item.viable)!;
  const downloads = plan.steps.filter(step => step.action === 'download');
  assert.equal(downloads.length, 2);
  for (const [index, step] of downloads.entries()) {
    step.source = { type: 'url', url: 'https://builds.bepinex.dev/indiedeck-fixture/' + index + '.zip' };
  }
  t.mock.method(globalThis, 'fetch', async (url: string) =>
    new Response(archive([String(url).endsWith('0.zip') ? loader : plugin, melon.toUpperCase(), legacy, ipa])));
  const result = await applyPlan(plan, { cacheDir: path.join(fixtureRoot(), 'cache') });
  assert.deepEqual(result.filesWritten, [loader, plugin]);
  assert.deepEqual(result.receipts.flatMap(item => item.entries.map(entry => entry.path)), [loader, plugin]);
  assert.doesNotMatch(JSON.stringify(result), /fixture-only-value/);
  for (const receipt of result.receipts.reverse()) await uninstallReceipt(receipt);
  assert.equal(fs.readFileSync(path.join(root, melon), 'utf8'), settings);
  assert.equal(fs.readFileSync(path.join(root, legacy), 'utf8'), settings);
  assert.equal(fs.existsSync(path.join(root, ipa)), false);
  assert.deepEqual(fs.readFileSync(receiptFile), originalReceipt);
});

test('UnityInjector ZIP protection is relative to the non-root extraction directory', async t => {
  const ini = 'UnityInjector/Config/AutoTranslatorPlugin.ini';
  const old = 'UnityInjector/Config/AutoTranslatorConfig.ini';
  const profile = game('nested-archive', { [ini]: settings, [old]: settings });
  const plan = resolvePlans(registry, profile, { translatorId, variantId: 'unityinjector', includeFont: false }).find(item => item.viable)!;
  const download = plan.steps.find(step => step.action === 'download')!;
  download.source = { type: 'url', url: 'https://builds.bepinex.dev/indiedeck-fixture/injector.zip' };
  const dll = 'XUnity.AutoTranslator.Plugin.Core.dll';
  t.mock.method(globalThis, 'fetch', async () =>
    new Response(archive([dll, 'Config/AutoTranslatorPlugin.ini', 'Config/AutoTranslatorConfig.ini'])));
  const result = await applyPlan(plan, { cacheDir: path.join(fixtureRoot(), 'injector-cache') });
  assert.deepEqual(result.filesWritten, ['UnityInjector/' + dll]);
  await uninstallReceipt(result.receipts[0]!);
  for (const file of [ini, old]) assert.equal(fs.readFileSync(path.join(profile.path, file), 'utf8'), settings);
});

const installed = { [loader]: 'loader', [plugin]: dllWithVersion('5.6.1'), [font]: 'external atlas' };
const options = { targetLanguage: 'ko' };

test('ambiguous and unsafe targets stop before a font or translator download', async t => {
  const profile = game('blocked-font', { [loader]: 'loader', [plugin]: dllWithVersion('5.6.1'), [melon]: settings, [legacy]: settings });
  const fetch = t.mock.method(globalThis, 'fetch', async () => { throw new Error('unexpected download'); });
  const fontPlan = resolveFontPlan(registry, profile, options)!;
  assert.equal(fontPlan.steps[0]?.action, 'download');
  await assert.rejects(applyPlan(fontPlan), /unique installed/);
  const config = path.join(profile.path, melon);
  fs.linkSync(config, path.join(profile.path, 'other.ini'));
  const installPlan = resolvePlans(registry, profile, { translatorId, variantId: 'melonmod', includeFont: false }).find(item => item.viable)!;
  await assert.rejects(applyPlan(installPlan), /unsafe or inaccessible/);
  assert.equal(fetch.mock.callCount(), 0);
  assert.equal(fs.readFileSync(config, 'utf8'), settings);
  assert.equal(fs.existsSync(path.join(profile.path, '.indiedeck')), false);
});

test('a legacy-only Melon profile cannot redirect a font plan to UserData or create an INI', async () => {
  const profile = game('legacy-font', { ...installed, [legacy]: settings });
  assert.equal(profile.installedTranslators[0]?.configPath, legacy);
  assert.equal(resolveFontPlan(registry, profile, options), undefined);
  const valid = game('valid-font', { ...installed, [melon]: settings });
  const plan = resolveFontPlan(registry, valid, options)!;
  assert.deepEqual(plan.steps.map(step => step.dest), [melon]);
  await assert.rejects(applyPlan({ ...plan, gamePath: profile.path }), /unique installed/);
  assert.equal(fs.existsSync(path.join(profile.path, melon)), false);
  assert.equal(fs.readFileSync(path.join(profile.path, legacy), 'utf8'), settings);
  const result = await applyPlan(plan);
  assert.deepEqual(result.filesWritten, [melon]);
  assert.match(fs.readFileSync(path.join(valid.path, melon), 'utf8'), /FallbackFontTextMeshPro=arialuni_sdf_u2021/);
  await uninstallReceipt(result.receipts[0]!);
  assert.equal(fs.readFileSync(path.join(valid.path, melon), 'utf8'), settings);
});

for (const [name, extra] of [
  ['second-ini', legacy], ['second-host', 'Plugins/XUnity.AutoTranslator.Plugin.IPA.dll'],
  ['changed-host', plugin], ['changed-ini', melon],
] as const) {
  test('font-only apply checks again before writing after ' + name, async () => {
    const profile = game(name, { ...installed, [melon]: settings });
    const plan = resolveFontPlan(registry, profile, options)!;
    const file = path.join(profile.path, extra);
    await assert.rejects(applyPlan(plan, { onEvent(event) {
      if (event.phase !== 'configure' || event.status !== 'started') return;
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, 'changed during install');
    } }), /changed before the font/);
    assert.equal(fs.readFileSync(path.join(profile.path, melon), 'utf8'), extra === melon ? 'changed during install' : settings);
    assert.equal(fs.readFileSync(path.join(profile.path, font), 'utf8'), 'external atlas');
    assert.equal(fs.existsSync(path.join(profile.path, '.indiedeck/receipts')), false);
  });
}
