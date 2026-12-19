import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { after, test, type TestContext } from 'node:test';
import { auditGame } from '../src/audit/index.ts';
import { readGameConfig } from '../src/config/index.ts';
import { detectGame } from '../src/detect/index.ts';
import { collectTranslatorEvidence, readReceiptEvidence } from '../src/health/index.ts';
import { applyPlan, uninstallReceipt } from '../src/install/apply.ts';
import { extractZip } from '../src/install/unzip.ts';
import { loadRegistry } from '../src/registry/index.ts';
import { resolveFontPlan, resolvePlans, summarisePlans } from '../src/resolve/index.ts';
import type { GameProfile } from '../src/types.ts';
import { fontWriteBlockKey } from '../../desktop/src/font-guard.ts';
import { previewTranslatorMaintenance, runTranslatorMaintenance } from '../../desktop/src/translator-maintenance.ts';
import { cleanupFixtures, dllWithVersion, fakeExe, fixtureRoot, makeGame, sha256, writeReceiptFile } from './fixtures.ts';

const reg = loadRegistry();
const translatorId = 'xunity-autotranslator';
const variantId = 'bepinex-il2cpp';
const pin = { translatorId, variantId, version: '5.6.4', includeFont: false };
const source = {
  type: 'github-release', repo: 'bbepis/XUnity.AutoTranslator', tag: 'v5.6.4',
  asset: 'XUnity.AutoTranslator-BepInEx-IL2CPP-5.6.4.zip', size: 764228,
  sha256: '0f3419c7c68bb0aa664bb594efeae15ad7c557e912f9d079f59d184282e7af6d',
};
const plugin = 'BepInEx/plugins/XUnity.AutoTranslator/XUnity.AutoTranslator.Plugin.';
const ini = 'BepInEx/config/AutoTranslatorConfig.ini';
const config = '[General]\nLanguage=ko\nFromLanguage=ja\n[Behaviour]\nFallbackFontTextMeshPro=\n[Custom]\nUserValue=keep\n';
const loader = 'BepInEx/core/BepInEx.Unity.IL2CPP.dll';
after(cleanupFixtures);

function game(name: string, version?: string) {
  const root = makeGame('xunity564-' + name, {
    'Game.exe': fakeExe(0x8664), 'UnityPlayer.dll': 'fixture', 'GameAssembly.dll': fakeExe(0x8664),
    'Game_Data/globalgamemanagers': '6000.1.24f1', 'Game_Data/il2cpp_data/Metadata/global-metadata.dat': 'TMPro',
    [loader]: dllWithVersion('6.0.0'), [ini]: config,
    ...(version ? { [plugin + 'Core.dll']: dllWithVersion(version), [plugin + 'BepInEx-IL2CPP.dll']: dllWithVersion(version) } : {}),
  });
  return detectGame(reg, root, { deep: true })!;
}

test('5.6.4 leaves ordinary resolution, scores, audits and 5.6.1 maintenance unchanged', async () => {
  const baseline = loadRegistry();
  const xunity = baseline.translators.find((item) => item.id === translatorId)!;
  xunity.versions = xunity.versions.filter((item) => item.version !== pin.version);
  for (const profile of [game('default'), game('installed', '5.6.1.0')]) {
    const options = { translatorId, targetLanguage: 'ko', includeNonViable: true };
    const plans = resolvePlans(reg, profile, options);
    assert.deepEqual(plans, resolvePlans(baseline, profile, options));
    assert.equal(summarisePlans(plans)[0]?.version, '5.6.1');
    assert.equal(plans.some((item) => item.version === pin.version), false);
    const preview = await previewTranslatorMaintenance(reg, profile, {}, profile.installedTranslators.length ? 'standard' : 'fresh');
    assert.equal(preview.version, '5.6.1');
    const offDisk = { ...profile, path: path.join(profile.path, 'absent') };
    assert.deepEqual(auditGame(reg, offDisk).issues, auditGame(baseline, offDisk).issues);
  }
});

test('only an explicit Unity 6 BepInEx IL2CPP pin yields the named, checksummed package', () => {
  const profile = game('pin');
  const plans = resolvePlans(reg, profile, { ...pin, variantId: undefined, targetLanguage: 'ko' });
  assert.equal(plans.length, 1);
  const plan = plans[0]!;
  assert.deepEqual([plan.variantId, plan.version, plan.tag, plan.viable], [variantId, '5.6.4', 'v5.6.4', true]);
  assert.deepEqual(plan.steps.filter((s) => s.action === 'download').map((s) => s.source), [source]);
  assert.equal(plan.fontBundle, undefined);
  assert.equal(plan.config.Behaviour, undefined);
  const clean = { ...profile, installedLoaders: [] };
  assert.equal(resolvePlans(reg, clean, pin)[0]?.loader?.loaderId, 'bepinex6-il2cpp');
  assert.equal(resolvePlans(reg, clean, { ...pin, allowPrerelease: false }).length, 0);
  for (const variant of ['bepinex', 'melonmod', 'melonmod-il2cpp', 'reipatcher', 'ipa', 'unityinjector']) {
    assert.deepEqual(resolvePlans(reg, profile, { ...pin, variantId: variant, includeNonViable: true }), []);
  }
  for (const patch of [
    { unity: { backend: 'mono', version: '6000.1.24f1' } }, { unity: { backend: 'unknown', version: '6000.1.24f1' } },
    { unity: { backend: 'il2cpp' } }, { unity: { backend: 'il2cpp', version: '2022.3.1f1' } },
    { arch: 'unknown' }, { arch: 'arm64' }, { installedLoaders: [{ loaderId: 'melonloader', markers: [] }] },
  ] satisfies Partial<GameProfile>[]) {
    assert.deepEqual(resolvePlans(reg, { ...profile, ...patch }, { ...pin, includeNonViable: true }), []);
  }
  const malformed = loadRegistry();
  const record = malformed.translators.find((t) => t.id === translatorId)!.versions.find((v) => v.version === pin.version)!;
  record.optIn!.sha256 = '';
  assert.deepEqual(resolvePlans(malformed, profile, pin), []);
});

test('an installed 5.6.4.0 retains the selected version for ordinary reinstall and separate font servicing', async () => {
  const profile = game('keep', '5.6.4.0');
  assert.deepEqual(resolvePlans(reg, profile, { translatorId }).map((p) => p.version), ['5.6.4']);
  const preview = await previewTranslatorMaintenance(reg, profile);
  assert.equal(preview.reinstallEligible, true);
  assert.equal(preview.version, '5.6.4');
  assert.equal(resolveFontPlan(reg, profile, { targetLanguage: 'ko' })?.purpose, 'font');
  assert.deepEqual(collectTranslatorEvidence(reg, profile)[0]?.healthIssues, ['unmanaged']);
  const unsupported = { ...profile, unity: { ...profile.unity!, version: '2022.3.1f1' } };
  assert.deepEqual(resolvePlans(reg, unsupported, { translatorId }), [], 'no downgrade if the host no longer matches');
  assert.equal((await previewTranslatorMaintenance(reg, unsupported)).reinstallEligible, false);
  for (const unknown of [game('unknown', '5.6.3.0'), unsupported]) {
    assert.ok(collectTranslatorEvidence(reg, unknown)[0]?.healthIssues.includes('newer-than-registry'));
    assert.equal(resolveFontPlan(reg, unknown, { targetLanguage: 'ko' }), undefined);
  }
});

function mockDownload(t: TestContext, bytes: Buffer) {
  const url = `https://github.com/${source.repo}/releases/download/${source.tag}/${source.asset}`;
  t.mock.method(globalThis, 'fetch', async (input: string) => {
    if (String(input) === `https://api.github.com/repos/${source.repo}/releases/tags/${source.tag}`) {
      return Response.json({ tag_name: source.tag, assets: [{ name: source.asset, size: bytes.length, browser_download_url: url }] });
    }
    assert.equal(String(input), url);
    return new Response(bytes);
  });
}

test('a same-size substitute is rejected before the 5.6.4 maintenance writer changes anything', async (t) => {
  const profile = game('bad-digest', '5.6.1.0');
  const preview = await previewTranslatorMaintenance(reg, profile, pin);
  assert.equal(preview.version, '5.6.4');
  mockDownload(t, Buffer.alloc(source.size));
  await assert.rejects(runTranslatorMaintenance(preview, 'reinstall', { cacheDir: path.join(fixtureRoot(), 'bad-cache') }), /Checksum mismatch/);
  assert.deepEqual(fs.readFileSync(path.join(profile.path, plugin + 'Core.dll')), dllWithVersion('5.6.1.0'));
  assert.equal(fs.readFileSync(path.join(profile.path, ini), 'utf8'), config);
  assert.equal(fs.existsSync(path.join(profile.path, '.indiedeck')), false);
});

const fixture = process.env.INDIEDECK_XUNITY_564_FIXTURE;
const officialPackage = {
  skip: fixture ? false : 'Set INDIEDECK_XUNITY_564_FIXTURE to the official BepInEx IL2CPP 5.6.4 ZIP.',
};
function useOfficialPackage(t: TestContext) {
  const stat = fs.lstatSync(fixture!);
  assert.ok(stat.isFile() && stat.size === source.size);
  const archive = fs.readFileSync(fixture!);
  assert.equal(sha256(archive), source.sha256);
  mockDownload(t, archive);
}

test('official 5.6.4 ZIP survives fresh install, redetection, reinstall and removal in an isolated fixture', officialPackage, async (t) => {
  useOfficialPackage(t);
  const options = { cacheDir: path.join(fixtureRoot(), 'official-cache') };
  const clean = game('regular');
  const applied = await applyPlan(resolvePlans(reg, clean, pin)[0]!, {
    ...options, beforeUseAsset: async (asset) => {
      assert.equal(asset.integrity, 'verified');
      assert.equal(asset.sha256, source.sha256);
    },
  });
  assert.equal(applied.mutationStatus, 'committed');
  assert.equal(applied.receipts[0]?.version, pin.version);
  await uninstallReceipt(applied.receipts[0]!, { root: clean.path });
  assert.equal(fs.readFileSync(path.join(clean.path, ini), 'utf8'), config);

  const profile = game('official');
  const preview = await previewTranslatorMaintenance(reg, profile, pin, 'fresh');
  assert.ok(preview.freshInstallEligible, preview.freshBlockReasonKey);
  const result = await runTranslatorMaintenance(preview, 'fresh-install', options);
  assert.equal(result.mutationStatus, 'committed');
  assert.equal(result.receipts[0]?.version, '5.6.4');
  const read = (rel: string) => fs.readFileSync(path.join(profile.path, rel));
  assert.equal(sha256(read(plugin + 'Core.dll')), '87b7cfb5d3dc5479e670249c8efef7b2d3497fff2219697a2b216916dae4aec9');
  assert.equal(sha256(read(plugin + 'BepInEx-IL2CPP.dll')), 'bc581342c73cf3170b50d4987b0e2d6be8010b2c6e67e65a7664272962f50bea');
  const installed = detectGame(reg, profile.path, { deep: true })!;
  const evidence = collectTranslatorEvidence(reg, installed);
  assert.equal(evidence[0]?.primaryStatus, 'healthy');
  const current = await readGameConfig(reg, reg.configSchemas, installed, translatorId);
  assert.match(current.detected.version!, /^5\.6\.4(?:\.0)?$/);
  const font = resolveFontPlan(reg, installed, { targetLanguage: 'ko' })!;
  assert.equal(await fontWriteBlockKey(installed, font, readReceiptEvidence(profile.path), evidence, current), undefined);
  const again = await previewTranslatorMaintenance(reg, installed);
  assert.ok(again.reinstallEligible, again.reinstallBlockReasonKey);
  assert.equal(again.version, '5.6.4');
  const repaired = await runTranslatorMaintenance(again, 'reinstall', options);
  assert.equal(repaired.mutationStatus, 'committed');
  await uninstallReceipt(repaired.receipts[0]!, { root: profile.path });
  assert.equal(fs.existsSync(path.join(profile.path, plugin + 'Core.dll')), false);
  assert.equal(read(ini).toString(), config);
  assert.deepEqual(read(loader), dllWithVersion('6.0.0'));
});

for (const standalone of [false, true]) {
  const kind = standalone ? 'standalone' : 'integrated';
  test(`reviewed 5.6.1 to 5.6.4 upgrade and ordinary reinstall preserve the ${kind} TMP font and INI`, officialPackage, async (t) => {
    useOfficialPackage(t);
    const previous = process.env.INDIEDECK_XUNITY_561_IL2CPP_FIXTURE;
    const { path: root } = game('upgrade-' + kind, previous ? undefined : '5.6.1.0');
    const read = (rel: string) => fs.readFileSync(path.join(root, rel));
    const detect = () => detectGame(reg, root, { deep: true })!;
    let payload = [plugin + 'Core.dll', plugin + 'BepInEx-IL2CPP.dll'];
    if (previous) {
      const stat = fs.lstatSync(previous);
      assert.ok(stat.isFile() && stat.size === 760878);
      const old = await extractZip(previous, root, { expectedSha256: '9d6b26e9d4957459bdb64b6d4852edb39cd5e8d31c28e0a157cefd6510ada811' });
      payload = old.files.map((file) => file.replaceAll('\\', '/'));
    }
    const atlas = 'arialuni_sdf_u6000';
    const active = config.replace('FallbackFontTextMeshPro=', 'FallbackFontTextMeshPro=' + atlas);
    const receipt = '.indiedeck/receipts/translator-xunity-autotranslator.json';
    const backup = '.indiedeck/backups/font-overlay/' + ini;
    const preserved = [ini, atlas, loader];
    fs.writeFileSync(path.join(root, atlas), 'synthetic Unity 6 atlas');
    fs.writeFileSync(path.join(root, ini), active);
    const created = (file: string) => ({ path: file, operation: 'create' as const, sha256: sha256(read(file)) });
    const initial = writeReceiptFile(root, {
      version: '5.6.1', variantId, entries: [...payload.map(created), ...(standalone
        ? [{ path: ini, operation: 'create' as const, sha256: sha256(config) }]
        : [created(ini), created(atlas)])],
    });
    if (standalone) {
      fs.mkdirSync(path.dirname(path.join(root, backup)), { recursive: true });
      fs.writeFileSync(path.join(root, backup), config);
      writeReceiptFile(root, { kind: 'font', componentId: atlas, variantId, version: '5.5.0',
        entries: [created(atlas), { path: ini, operation: 'modify', sha256: sha256(active), backup }] });
      preserved.push(backup, `.indiedeck/receipts/font-${atlas}.json`);
    }
    const before = new Map(preserved.map((file) => [file, read(file)]));
    const original = new Map([...payload, receipt].map((file) => [file, sha256(read(file))]));
    const profile = detect();
    assert.equal(collectTranslatorEvidence(reg, profile)[0]?.primaryStatus, 'healthy');
    const ordinary = await previewTranslatorMaintenance(reg, profile);
    const reviewed = await previewTranslatorMaintenance(reg, profile, { ...pin, targetLanguage: 'ko' });
    reviewed.removeEligible = false; // The dedicated review in main authorises only reinstall.
    assert.equal(ordinary.version, '5.6.1');
    assert.equal(reviewed.version, '5.6.4');
    assert.notEqual(ordinary.fingerprint, reviewed.fingerprint);
    assert.ok(reviewed.reinstallEligible, reviewed.reinstallBlockReasonKey);
    assert.ok(reviewed.files.every((entry) => !before.has(entry.path)));
    for (const [file, bytes] of before) assert.deepEqual(read(file), bytes, file);
    for (const [file, hash] of original) assert.equal(sha256(read(file)), hash, file);
    const options = { cacheDir: path.join(fixtureRoot(), 'upgrade-cache-' + kind) };
    await assert.rejects(runTranslatorMaintenance(reviewed, 'remove', options), /ui\.maintenance\.reason/);
    const upgrade = await runTranslatorMaintenance(reviewed, 'reinstall', options);
    assert.equal(upgrade.mutationStatus, 'committed');
    for (const [file, hash] of original) {
      assert.equal(sha256(fs.readFileSync(path.join(upgrade.backupDirectory, 'files', file))), hash, file);
    }
    const verify = () => {
      for (const [file, bytes] of before) assert.deepEqual(read(file), bytes, file);
      const installed = detect();
      assert.match(installed.installedTranslators[0]!.version!, /^5\.6\.4(?:\.0)?$/);
      assert.equal(collectTranslatorEvidence(reg, installed)[0]?.primaryStatus, 'healthy');
      const record = JSON.parse(read(receipt).toString());
      assert.equal(record.version, '5.6.4');
      assert.equal(record.installedAt, initial.installedAt);
      return installed;
    };
    const again = await previewTranslatorMaintenance(reg, verify());
    assert.equal(again.version, '5.6.4');
    assert.ok(again.reinstallEligible, again.reinstallBlockReasonKey);
    assert.equal((await runTranslatorMaintenance(again, 'reinstall', options)).mutationStatus, 'committed');
    verify();
  });
}
