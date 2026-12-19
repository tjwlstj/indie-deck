import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { after, test } from 'node:test';
import { detectGame } from '../src/detect/index.ts';
import { applyPlan, uninstallReceipt } from '../src/install/apply.ts';
import { readEntryData, readZipEntries } from '../src/install/unzip.ts';
import { loadRegistry } from '../src/registry/index.ts';
import { resolvePlans } from '../src/resolve/index.ts';
import { cleanupFixtures, fakeExe, fixtureRoot, makeGame, sha256 } from './fixtures.ts';

const registry = loadRegistry();
const host = 'Plugins/XUnity.AutoTranslator.Plugin.IPA.dll';
const core = 'Plugins/XUnity.AutoTranslator.Plugin.Core.dll';
const nested = 'Plugins/Translators/FullNET/Common.ExtProtocol.dll';
const archive = new URL('../../../out/ipa-561.zip', import.meta.url);
after(cleanupFixtures);

function ipaPlan(name: string, version: string) {
  const root = makeGame(name, {
    'Game.exe': fakeExe(0x8664), 'UnityPlayer.dll': 'stub',
    'Game_Data/globalgamemanagers': '2021.3.16f1', 'Game_Data/Managed/Assembly-CSharp.dll': 'stub',
    'IPA.exe': 'stub', 'Plugins/OtherPlugin.dll': 'preserve',
  });
  const game = detectGame(registry, root)!;
  const plan = resolvePlans(registry, game, {
    translatorId: 'xunity-autotranslator', variantId: 'ipa', version, includeFont: false,
  }).find(p => p.viable);
  assert.ok(plan?.loader?.alreadyInstalled);
  return plan;
}

test('IPA archives already contain Plugins, including nested translator helpers', () => {
  const translator = registry.translators.find(item => item.id === 'xunity-autotranslator')!;
  const versions = translator.versions.filter(item => item.variants.includes('ipa'));
  assert.ok(versions.length);
  for (const { version } of versions) {
    const plan = ipaPlan('ipa-' + version, version);
    assert.equal(plan.steps.find(step => step.action === 'download')?.source?.asset,
      `XUnity.AutoTranslator-IPA-${version}.zip`);
    const extracts = plan.steps.filter(step => step.action === 'extract');
    assert.equal(extracts.length, 1);
    for (const entry of [host, core, nested]) {
      assert.equal(path.posix.join(extracts[0]!.dest!, entry), entry, version);
    }
  }
});

test('official IPA 5.6.1 payload installs once, hashes each path and uninstalls without disturbing other plugins',
  { skip: !fs.existsSync(archive) && 'Optional official out/ipa-561.zip is absent' }, async t => {
    const bytes = fs.readFileSync(archive);
    assert.equal(sha256(bytes), '7808187aa2609c8e7ee508cd13cacfa88f84e9b0caf33c8bccd370781eace1b4');
    const files = readZipEntries(bytes).filter(entry => !entry.isDirectory);
    assert.equal(files.length, 34);
    assert.ok(files.every(entry => entry.name.startsWith('Plugins/')));
    const plan = ipaPlan('ipa-official', '5.6.1');
    const download = plan.steps.find(step => step.action === 'download')!;
    download.source = { type: 'url', url: 'https://github.com/bbepis/XUnity.AutoTranslator/releases/download/v5.6.1/XUnity.AutoTranslator-IPA-5.6.1.zip', sha256: sha256(bytes) };
    t.mock.method(globalThis, 'fetch', async () => new Response(bytes));
    const result = await applyPlan(plan, { cacheDir: path.join(fixtureRoot(), 'cache') });
    assert.equal(result.receiptStatus, 'complete');
    assert.equal(result.receipts.length, 1);
    const receipt = result.receipts[0]!;
    assert.equal(receipt.variantId, 'ipa');
    assert.ok(!fs.existsSync(path.join(plan.gamePath, 'Plugins/Plugins')));
    for (const entry of files) {
      const expected = sha256(readEntryData(bytes, entry));
      assert.equal(sha256(fs.readFileSync(path.join(plan.gamePath, entry.name))), expected);
      assert.equal(receipt.entries.find(row => row.path === entry.name)?.sha256, expected);
    }
    assert.equal(detectGame(registry, plan.gamePath)?.installedTranslators[0]?.variantId, 'ipa');
    await uninstallReceipt(receipt);
    assert.ok(files.every(entry => !fs.existsSync(path.join(plan.gamePath, entry.name))));
    assert.equal(fs.readFileSync(path.join(plan.gamePath, 'Plugins/OtherPlugin.dll'), 'utf8'), 'preserve');
  });
