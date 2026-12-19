import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { after, test } from 'node:test';
import { detectGame } from '../src/detect/index.ts';
import { loadRegistry } from '../src/registry/index.ts';
import { resolvePlans } from '../src/resolve/index.ts';
import { cmdInstall } from '../../cli/src/commands.ts';
import {
  previewTranslatorMaintenance, runTranslatorMaintenance, type TranslatorMaintenanceResult,
} from '../../desktop/src/translator-maintenance.ts';
import { cleanupFixtures, dllWithVersion, fakeExe, makeGame, sha256, writeReceiptFile } from './fixtures.ts';

const reg = loadRegistry();
const RECEIPT = '.indiedeck/receipts/translator-xunity-autotranslator.json';
const CONFIG = 'UserData/AutoTranslatorConfig.ini';
const IPA_CORE = 'Plugins/Plugins/XUnity.AutoTranslator.Plugin.Core.dll';
const MELON = 'Mods/XUnity.AutoTranslator.Plugin.MelonMod.dll';
const NESTED = 'BepInEx/plugins/Language pack/Plugins/XUnity.AutoTranslator.Plugin.Core.dll';
const settings = '[General]\nLanguage=ko\n[Behaviour]\nFallbackFontTextMeshPro=arialuni_sdf_u2021\n[Custom]\nKeep=yes\n';
const userFiles = {
  'Game.exe': fakeExe(0x8664), 'UnityPlayer.dll': 'fixture',
  'Game_Data/Managed/Assembly-CSharp.dll': 'game assembly', 'Game_Data/globalgamemanagers': '2021.3.16f1',
  'MelonLoader/net6/MelonLoader.dll': dllWithVersion('0.7.0'),
  'MelonLoader/net35/MelonLoader.dll': dllWithVersion('0.7.0'),
  'version.dll': 'bootstrap', [CONFIG]: settings, 'arialuni_sdf_u2021': 'user font',
  'UserData/AutoTranslator/Translation/ko/Text/manual.txt': 'hello=안녕',
  'UserLibs/XUnity.Common.dll': 'shared MelonLoader dependency', 'Mods/AnotherMod.dll': 'user mod',
};
// Earlier IPA installs extracted an archive already rooted at Plugins/ into Plugins/.
const managed = {
  [IPA_CORE]: dllWithVersion('5.6.1'),
  'Plugins/Plugins/XUnity.AutoTranslator.Plugin.IPA.dll': dllWithVersion('5.6.1'),
  'Plugins/Plugins/XUnity.AutoTranslator.Plugin.ExtProtocol.dll': dllWithVersion('1.0.1'),
  'Plugins/Plugins/XUnity.Common.dll': 'managed helper',
  'Plugins/Plugins/0Harmony.dll': 'managed runtime',
  'Plugins/Plugins/Translators/GoogleTranslate.dll': 'managed provider',
  'Plugins/Plugins/Translators/FullNET/Newtonsoft.Json.dll': dllWithVersion('13.0.1'),
};
const manual = {
  [MELON]: dllWithVersion('5.5.2'),
  'UserLibs/XUnity.AutoTranslator.Plugin.Core.dll': dllWithVersion('5.5.2'),
  [NESTED]: dllWithVersion('5.4.0'),
  'BepInEx/plugins/Language pack/Plugins/Translators/GoogleTranslate.dll': 'manual provider',
  'Plugins/XUnity.AutoTranslator/XUnity.AutoTranslator.Plugin.IPA.dll': dllWithVersion('5.5.2'),
};
const neighbours = {
  'BepInEx/core/BepInEx.dll': dllWithVersion('5.4.23.5'), 'Plugins/IPA.dll': 'IPA loader',
  'BepInEx/config/AutoTranslatorConfig.ini': settings, 'BepInEx/Translation/ko/Text/manual.txt': 'manual translation',
  'BepInEx/plugins/Language pack/Plugins/MonoMod.Utils.dll': 'shared runtime',
  'BepInEx/plugins/Language pack/Backups/XUnity.AutoTranslator.Plugin.Core.dll': 'old backup',
  'Plugins/XUnity.AutoTranslator/XUnity.Common.dll': 'manual helper',
  'Plugins/Plugins/AnotherPlugin.dll': 'unrelated IPA mod',
};
after(() => cleanupFixtures());

const bytes = (root: string, rel: string) => fs.readFileSync(path.join(root, rel));
const exists = (root: string, rel: string) => fs.existsSync(path.join(root, rel));
const snapshot = (root: string, files: string[]) => new Map(files.map((file) => [file, bytes(root, file)]));
function unchanged(root: string, before: Map<string, Buffer>) {
  for (const [file, content] of before) assert.deepEqual(bytes(root, file), content, file);
}
function created(file: string, content: Buffer | string) {
  return { path: file, operation: 'create' as const, sha256: sha256(content) };
}
function detect(root: string) {
  const profile = detectGame(reg, root, { deep: true, rejectLinks: true });
  assert.ok(profile);
  assert.equal(profile.engineId, 'unity');
  assert.equal(profile.unity?.backend, 'mono');
  return profile;
}
function mixed(name: string) {
  const root = makeGame('recovery-' + name, { ...userFiles, ...managed, ...manual, ...neighbours });
  const entries = Object.entries(managed).map(([file, data]) => created(file, data));
  writeReceiptFile(root, { variantId: 'ipa', entries: [...entries, created(CONFIG, settings)] });
  writeReceiptFile(root, { kind: 'mod', componentId: 'other', entries: [created('Mods/AnotherMod.dll', userFiles['Mods/AnotherMod.dll'])] });
  return root;
}

test('standard recovery removes managed nested IPA and manual MelonMod and BepInEx copies in one backup', async () => {
  const root = mixed('all');
  const retained = snapshot(root, [...Object.keys(userFiles), ...Object.keys(neighbours), '.indiedeck/receipts/mod-other.json']);
  const expected = [...Object.keys(managed), ...Object.keys(manual)].sort();
  const approved = snapshot(root, [...expected, RECEIPT]);
  const preview = await previewTranslatorMaintenance(reg, detect(root));
  assert.equal(preview.scope, 'standard');
  assert.equal(preview.removeEligible, true, preview.blockReasonKey);
  assert.equal(preview.reinstallEligible, false);
  assert.equal(preview.reinstallBlockReasonKey, 'ui.maintenance.reason.loaderChoice');
  for (const warning of ['legacyIPA', 'mixedCopies', 'stackedLoaders']) {
    assert.ok(preview.warningKeys.includes('ui.maintenance.' + warning), warning);
  }
  assert.deepEqual(preview.retiredRecords, [RECEIPT]);
  assert.deepEqual(preview.files.map((item) => item.path).sort(), expected);
  for (const file of preview.files) {
    assert.equal(file.managed, Object.hasOwn(managed, file.path), file.path);
    assert.equal(file.sha256, sha256(approved.get(file.path)!), file.path);
  }
  assert.equal(exists(root, '.indiedeck/backups'), false);
  unchanged(root, approved);
  await assert.rejects(runTranslatorMaintenance(preview, 'force-remove'), /ui\.maintenance\.reason\.stale/);
  const result = await runTranslatorMaintenance(preview, 'remove');
  assert.equal(result.mutationStatus, 'committed');
  assert.deepEqual(result.removed.slice().sort(), expected);
  for (const [file, content] of approved) {
    assert.equal(exists(root, file), false, file);
    assert.deepEqual(bytes(result.backupDirectory, 'files/' + file), content, file);
  }
  assert.equal(JSON.parse(fs.readFileSync(result.manifestPath, 'utf8')).status, 'committed');
  unchanged(root, retained);
  const remaining = detect(root);
  assert.deepEqual(remaining.installedTranslators.filter((t) => t.translatorId === 'xunity-autotranslator'), []);
  assert.equal((await previewTranslatorMaintenance(reg, remaining)).removeEligible, false);
  assert.equal((await previewTranslatorMaintenance(reg, remaining, {}, 'fresh')).freshBlockReasonKey,
    'ui.maintenance.reason.loaderChoice');
  for (const variantId of ['bepinex', 'melonmod']) {
    const selected = await previewTranslatorMaintenance(reg, remaining, { variantId }, 'fresh');
    assert.equal(selected.freshInstallEligible, true, selected.freshBlockReasonKey);
    assert.equal(selected.variantId, variantId);
    assert.equal(selected.context.plan?.loader?.alreadyInstalled, true);
  }
});

test('new XUnity installs cannot silently add a competing loader in either direction', () => {
  for (const installed of ['bepinex', 'melonmod']) {
    const root = makeGame('recovery-' + installed, userFiles);
    if (installed === 'bepinex') {
      for (const dir of ['net6', 'net35']) fs.unlinkSync(path.join(root, 'MelonLoader', dir, 'MelonLoader.dll'));
      fs.mkdirSync(path.join(root, 'BepInEx/core'), { recursive: true });
      fs.writeFileSync(path.join(root, 'BepInEx/core/BepInEx.dll'), dllWithVersion('5.4.23.5'));
    }
    const options = { translatorId: 'xunity-autotranslator', version: '5.6.1', includeNonViable: true };
    const plans = resolvePlans(reg, detect(root), options);
    const blocked = plans.find((plan) => plan.variantId === (installed === 'bepinex' ? 'melonmod' : 'bepinex'));
    assert.equal(blocked?.viable, false);
    assert.ok(blocked?.findings.some((item) => item.ruleId === 'loader-stacking' && item.severity === 'block'));
    assert.ok(plans.some((plan) => plan.viable && plan.variantId === installed));
  }
});

test('CLI --yes keeps the original XUnity receipt even if the prior IPA files vanished', async () => {
  const root = makeGame('recovery-cli', userFiles);
  writeReceiptFile(root, { variantId: 'ipa', entries: [created(IPA_CORE, managed[IPA_CORE])] });
  const before = bytes(root, RECEIPT);
  const home = process.env.INDIEDECK_HOME;
  const log = console.log;
  const messages: string[] = [];
  try {
    process.env.INDIEDECK_HOME = path.join(root, 'temporary-profile');
    console.log = (line) => { messages.push(String(line)); };
    const code = await cmdInstall({ reg, args: [root], json: true,
      flags: { yes: true, translator: 'xunity-autotranslator', variant: 'melonmod' } });
    assert.equal(code, 1);
    assert.equal(JSON.parse(messages[0]!).code, 'xunity-review');
  } finally {
    console.log = log;
    if (home === undefined) delete process.env.INDIEDECK_HOME;
    else process.env.INDIEDECK_HOME = home;
  }
  assert.deepEqual(bytes(root, RECEIPT), before);
});

test('standard recovery archives a valid XUnity receipt after its last payload vanished', async () => {
  const root = makeGame('recovery-stale', userFiles);
  writeReceiptFile(root, { variantId: 'ipa', entries: [created(IPA_CORE, managed[IPA_CORE])] });
  const original = bytes(root, RECEIPT);
  const retained = snapshot(root, Object.keys(userFiles));
  const preview = await previewTranslatorMaintenance(reg, detect(root));
  assert.equal(preview.removeEligible, true, preview.blockReasonKey);
  assert.deepEqual(preview.files, []);
  assert.deepEqual(preview.retiredRecords, [RECEIPT]);
  assert.ok(preview.warningKeys.includes('ui.maintenance.recoverReceipt'));
  assert.ok(!preview.warningKeys.includes('ui.maintenance.stackedLoaders'), 'net35 and net6 identify one MelonLoader');
  assert.equal(exists(root, '.indiedeck/backups'), false);
  const result = await runTranslatorMaintenance(preview, 'remove');
  assert.equal(result.mutationStatus, 'committed');
  assert.deepEqual(result.removed, []);
  assert.equal(exists(root, RECEIPT), false);
  assert.deepEqual(bytes(result.backupDirectory, 'files/' + RECEIPT), original);
  unchanged(root, retained);
  assert.equal((await previewTranslatorMaintenance(reg, detect(root))).removeEligible, false);
});

test('recovery rejects unknown IPA paths and non-IPA claims on nested shared libraries', async () => {
  const helper = 'Plugins/Plugins/0Harmony.dll';
  for (const variantId of ['ipa', 'melonmod']) {
    const root = makeGame('recovery-untrusted-' + variantId, { ...userFiles, [helper]: 'unrelated runtime' });
    const entries = variantId === 'ipa'
      ? [created(IPA_CORE, managed[IPA_CORE]), created('Plugins/Plugins/Custom.dll', 'unknown missing file')]
      : [created(MELON, manual[MELON]), created(helper, bytes(root, helper))];
    writeReceiptFile(root, { variantId, entries });
    const retained = snapshot(root, [...Object.keys(userFiles), RECEIPT, helper]);
    const preview = await previewTranslatorMaintenance(reg, detect(root));
    assert.equal(preview.removeEligible, false, variantId);
    assert.equal(preview.blockReasonKey, 'ui.maintenance.reason.ownership', variantId);
    await assert.rejects(runTranslatorMaintenance(preview, 'remove'));
    unchanged(root, retained);
    assert.equal(exists(root, '.indiedeck/backups'), false);
  }
});

test('a foreign claim on a nested plugin or its parent stops the entire standard cleanup', async () => {
  for (const kind of ['file', 'parent']) {
    const root = makeGame('recovery-foreign-' + kind, { ...userFiles, [NESTED]: manual[NESTED], [MELON]: manual[MELON] });
    const initial = await previewTranslatorMaintenance(reg, detect(root));
    assert.equal(initial.removeEligible, true);
    assert.ok(initial.files.some((file) => file.path === NESTED));
    const backup = '.indiedeck/backups/other/Language pack';
    if (kind === 'parent') fs.mkdirSync(path.join(root, backup), { recursive: true });
    writeReceiptFile(root, { kind: 'mod', componentId: 'translation-pack', entries: [
      kind === 'parent' ? { path: 'BepInEx/plugins/Language pack', operation: 'snapshot', backup } : created(NESTED, manual[NESTED]),
    ] });
    const before = snapshot(root, [NESTED, MELON, CONFIG, '.indiedeck/receipts/mod-translation-pack.json']);
    const preview = await previewTranslatorMaintenance(reg, detect(root));
    assert.equal(preview.removeEligible, false, kind);
    assert.equal(preview.blockReasonKey, 'ui.maintenance.reason.ownership', kind);
    await assert.rejects(runTranslatorMaintenance(preview, 'remove'));
    await assert.rejects(runTranslatorMaintenance(initial, 'remove'), /ui\.maintenance\.reason\.stale/);
    unchanged(root, before);
  }
});

test('a changed manual copy or reappearing IPA payload invalidates the approved file list', async () => {
  for (const change of ['edited', 'reappeared']) {
    const root = mixed(change);
    if (change === 'reappeared') fs.unlinkSync(path.join(root, IPA_CORE));
    const preview = await previewTranslatorMaintenance(reg, detect(root));
    assert.equal(preview.removeEligible, true, preview.blockReasonKey);
    fs.writeFileSync(path.join(root, change === 'edited' ? NESTED : IPA_CORE), 'external change');
    const before = snapshot(root, [RECEIPT, IPA_CORE, NESTED, MELON, CONFIG]);
    await assert.rejects(runTranslatorMaintenance(preview, 'remove'), /ui\.maintenance\.reason\.stale/);
    unchanged(root, before);
    assert.equal(exists(root, '.indiedeck/backups'), false);
  }
});

test('a hard-linked manual DLL cannot be removed as part of standard recovery', async () => {
  const root = makeGame('recovery-linked', { ...userFiles, [MELON]: manual[MELON], [NESTED]: manual[NESTED] });
  const additional = 'Mods/Unrelated.dll';
  fs.linkSync(path.join(root, NESTED), path.join(root, additional));
  const before = snapshot(root, [NESTED, MELON, additional]);
  const preview = await previewTranslatorMaintenance(reg, detect(root));
  assert.equal(preview.removeEligible, false);
  assert.equal(preview.blockReasonKey, 'ui.maintenance.reason.linkedPath');
  await assert.rejects(runTranslatorMaintenance(preview, 'remove'));
  unchanged(root, before);
  assert.equal(fs.statSync(path.join(root, NESTED)).nlink, 2);
});

test('failed IPA receipt removal rolls back manual and managed payloads from the same operation', async () => {
  const root = mixed('rollback');
  const preview = await previewTranslatorMaintenance(reg, detect(root));
  assert.equal(preview.removeEligible, true, preview.blockReasonKey);
  const before = snapshot(root, [...Object.keys(managed), ...Object.keys(manual), RECEIPT]);
  const retained = snapshot(root, [...Object.keys(userFiles), ...Object.keys(neighbours)]);
  const unlink = fsp.unlink;
  let payloadWasRemoved = false;
  fsp.unlink = async (target) => {
    if (String(target) !== path.join(root, RECEIPT)) return unlink(target);
    payloadWasRemoved = !exists(root, IPA_CORE) && !exists(root, NESTED) && !exists(root, MELON);
    throw new Error('isolated receipt lock');
  };
  try {
    await assert.rejects(runTranslatorMaintenance(preview, 'remove'), (error: unknown) => {
      const { maintenanceResult: result } = error as { maintenanceResult: TranslatorMaintenanceResult };
      assert.equal(result.failedStep, 'receipt');
      assert.equal(result.rollbackStatus, 'complete');
      assert.equal(result.mutationStatus, 'rolled-back');
      for (const [file, original] of before) assert.deepEqual(bytes(result.backupDirectory, 'files/' + file), original, file);
      return true;
    });
  } finally { fsp.unlink = unlink; }
  assert.equal(payloadWasRemoved, true);
  unchanged(root, before);
  unchanged(root, retained);
});
