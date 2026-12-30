import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { after, test, type TestContext } from 'node:test';
import { KOREAN_SYSTEM_FONT, koreanSystemFallback } from '../../desktop/src/font-guard.ts';
import { fontPresentation } from '../../desktop/renderer/font-options.js';
import { planConfigChanges, readGameConfig, writeGameConfig, type ConfigChange, type GameConfig } from '../src/config/index.ts';
import { detectGame } from '../src/detect/index.ts';
import { readEntryData, readZipEntries } from '../src/install/unzip.ts';
import { loadRegistry } from '../src/registry/index.ts';
import type { GameProfile } from '../src/types.ts';
import { cleanupFixtures, dllWithVersion, fakeExe, makeGame, sha256 } from './fixtures.ts';

const reg = loadRegistry();
const translator = 'xunity-autotranslator';
const schema = reg.configSchemas.get(translator)!;
const fallback = 'xunity.fallbackFontTextMeshPro';
const override = 'xunity.overrideFontTextMeshPro';
const atlas = 'arialuni_sdf_u6000';
const ini = 'BepInEx/config/AutoTranslatorConfig.ini';
const core = 'BepInEx/plugins/XUnity.AutoTranslator/XUnity.AutoTranslator.Plugin.Core.dll';
const plugin = 'BepInEx/plugins/XUnity.AutoTranslator/XUnity.AutoTranslator.Plugin.BepInEx-IL2CPP.dll';
const original = [
  '[Service]', 'Endpoint=GoogleTranslate', '[General]', 'Language=ko', 'FromLanguage=ja',
  '[Behaviour]', 'FallbackFontTextMeshPro=' + atlas + ' ; user comment', 'OverrideFontTextMeshPro=',
  '[Custom]', 'UserValue=untouched', '',
].join('\r\n');
const change = { id: fallback, value: 'Malgun Gothic' };
const context = { fontBundles: [atlas], systemFallbacks: [change.value] };
after(cleanupFixtures);

async function fixture(name: string, dlls?: Record<string, Buffer>) {
  const root = makeGame(name, {
    'Game.exe': fakeExe(0x8664), 'UnityPlayer.dll': 'fixture', 'GameAssembly.dll': fakeExe(0x8664),
    'Game_Data/globalgamemanagers': '6000.1.24f1', 'Game_Data/il2cpp_data/Metadata/global-metadata.dat': 'TMPro',
    'BepInEx/core/BepInEx.Unity.IL2CPP.dll': dllWithVersion('6.0.0'),
    [ini]: original, [atlas]: 'existing atlas',
    ...(dlls ?? { [core]: dllWithVersion('5.6.4.0'), [plugin]: dllWithVersion('5.6.4.0') }),
  });
  const profile = detectGame(reg, root, { deep: true })!;
  const config = await readGameConfig(reg, reg.configSchemas, profile, translator);
  return { root, profile, config, read: (name: string) => fs.readFileSync(path.join(root, name), 'utf8') };
}

/** Probe only a synthetic Windows font directory in this test worker. No
 * system font is required on the host and no binary from the ZIP is run. */
function windowsFixture(t: TestContext, name: string) {
  const previous = process.env.SystemRoot;
  const windows = makeGame('windows-' + name, { 'Fonts/malgun.ttf': 'synthetic marker' });
  process.env.SystemRoot = windows;
  t.after(() => {
    if (previous === undefined) delete process.env.SystemRoot;
    else process.env.SystemRoot = previous;
  });
  return path.join(windows, 'Fonts', 'malgun.ttf');
}

test('a matching installation offers one Windows fallback only with OS font evidence', async t => {
  const font = windowsFixture(t, 'available');
  const { profile, config, read } = await fixture('eligible');
  assert.equal(KOREAN_SYSTEM_FONT, change.value);
  assert.equal(config.detected.source, 'assembly');
  assert.equal(profile.installedTranslators[0]?.variantId, 'bepinex-il2cpp');
  assert.deepEqual(await koreanSystemFallback(profile, config), process.platform === 'win32' ? [change.value] : []);
  fs.truncateSync(font, 0);
  assert.deepEqual(await koreanSystemFallback(profile, config), []);
  fs.unlinkSync(font);
  assert.deepEqual(await koreanSystemFallback(profile, config), []);
  assert.equal(read(ini), original);
});

test('reject unrelated engines, ambiguous installs, older binaries, config-only versions and unsupported settings', async t => {
  windowsFixture(t, 'versions');
  const { profile, config } = await fixture('excluded');
  const active = profile.installedTranslators[0]!;
  for (const patch of [
    { engineId: 'other' }, { unity: { ...profile.unity!, version: '2022.3.1f1' } },
    { unity: { ...profile.unity!, backend: 'mono' } }, { unity: { ...profile.unity!, usesTextMeshPro: undefined } },
    { installedLoaders: [] }, { installedLoaders: [...profile.installedLoaders, { loaderId: 'melonloader', markers: [] }] },
    { installedLoaders: [{ loaderId: 'bepinex5', markers: [] }] },
    { installedTranslators: [] }, { installedTranslators: [active, active] },
    { installedTranslators: [{ ...active, version: '5.6.1.0' }] },
    { installedTranslators: [{ ...active, variantId: 'melonmod-il2cpp' }] },
  ] satisfies Partial<GameProfile>[]) {
    assert.deepEqual(await koreanSystemFallback({ ...profile, ...patch }, config), []);
  }
  for (const patch of [
    { detected: { ...config.detected, source: 'config-tag' } },
    { detected: { ...config.detected, version: '5.6.40' } },
    { location: { ...config.location, exists: false } }, { location: { ...config.location, variant: 'bepinex' } },
    { location: { ...config.location, path: 'Game.exe' } },
    { values: config.values.map(v => v.id === fallback ? { ...v, key: 'OverrideFontTextMeshPro' } : v) },
    { values: config.values.map(v => v.id === fallback ? { ...v, assumed: true } : v) },
    { values: config.values.map(v => v.id === 'xunity.targetLanguage' ? { ...v, value: 'ja' } : v) },
  ] satisfies Partial<GameConfig>[]) {
    assert.deepEqual(await koreanSystemFallback(profile, { ...config, ...patch }), []);
  }
  fs.unlinkSync(path.join(profile.path, core));
  assert.deepEqual(await koreanSystemFallback(profile, config), []);
});

test('re-checking at save time rejects a new shadowing file or directory and a hard-linked INI', async t => {
  windowsFixture(t, 'collision');
  const { root, profile, config, read } = await fixture('collision');
  const check = async () => planConfigChanges(schema, config, [change], {
    fontBundles: profile.installedFontBundles, systemFallbacks: await koreanSystemFallback(profile, config),
  });
  assert.equal((await check()).valid, process.platform === 'win32');
  const collision = path.join(root, change.value);
  fs.writeFileSync(collision, 'keep');
  assert.equal((await check()).valid, false);
  assert.equal(read(change.value), 'keep');
  fs.unlinkSync(collision);
  fs.mkdirSync(collision);
  assert.equal((await check()).valid, false);
  fs.rmdirSync(collision);
  fs.linkSync(path.join(root, ini), path.join(root, 'duplicate.ini'));
  assert.equal((await check()).valid, false);
  assert.equal(read(ini), original);
});

test('a system font permits only an explicit fallback selection, with or without local bundles', async () => {
  const { config } = await fixture('validation');
  for (const fontBundles of [undefined, [], [atlas]]) {
    const options = { fontBundles, systemFallbacks: [change.value] };
    const allowed = planConfigChanges(schema, config, [change], options);
    assert.equal(allowed.valid, true);
    assert.deepEqual(allowed.patch, { Behaviour: { FallbackFontTextMeshPro: change.value } });
    for (const input of [{ ...change, id: override }, { ...change, value: 'other' },
      { ...change, value: '../Malgun Gothic' }, { ...change, value: change.value + '\nInjected=True' }]) {
      const denied = planConfigChanges(schema, config, [input], options);
      assert.equal(denied.valid, false);
      assert.deepEqual(denied.patch, {});
    }
    assert.equal(planConfigChanges(schema, config, [change], { fontBundles, systemFallbacks: [] }).valid, false);
  }
  for (const id of [fallback, override]) {
    assert.ok(planConfigChanges(schema, config, [{ id, value: atlas }], context).valid);
    assert.ok(planConfigChanges(schema, config, [{ id, value: '' }], context).valid);
  }
});

test('the final target language also governs combined drafts regardless of field order', async () => {
  const { config } = await fixture('language');
  const target = { id: 'xunity.targetLanguage', value: 'en' };
  for (const changes of [[target, change], [change, target]]) {
    const denied = planConfigChanges(schema, config, changes, context);
    assert.equal(denied.valid, false);
    assert.ok(denied.issues.some(issue => issue.messageKey === 'core.config.invalid.system-language'));
  }
  assert.ok(planConfigChanges(schema, config, [{ ...target, value: 'ko' }, change], context).valid);
  assert.ok(planConfigChanges(schema, config, [target, { ...change, value: atlas }], context).valid);
});

test('the font card protects a custom fallback, an override and a changed bundle', () => {
  const diagnostics = { engine: 'unity', fallback: 'recommended', runtime: 'unity6-interop', integrity: 'receipt-match', override: false };
  const present = (patch = {}, value = atlas) => fontPresentation({
    fontDiagnostics: { ...diagnostics, ...patch },
    translatorConfig: { ...context, config: { values: [{ id: fallback, value }] } },
  });
  assert.equal(present().canStage, true);
  assert.equal(present().allowInstall, false);
  for (const patch of [{ fallback: 'custom' }, { override: true }, { integrity: 'mismatch' }, { integrity: 'unsafe' }]) {
    assert.equal(present(patch).canStage, false);
    assert.equal(present(patch).allowInstall, false);
  }
  assert.equal(present({ fallback: 'custom' }, change.value).activeSystem, true);
});

test('reviewing a managed atlas in a different loader requires matching bytes and an unset fallback', () => {
  const present = (patch = {}, block = 'managedFont') => fontPresentation({
    fontDiagnostics: { engine: 'unity', integrity: 'receipt-match', fallback: 'unset', runtime: 'unknown', override: false, ...patch },
    fontRecommendation: { alreadyPresent: true, bundle: { file: atlas }, blockReasonKey: 'ui.font.block.' + block },
    translatorConfig: { fontBundles: [atlas] },
  }).reviewExisting;
  assert.equal(present(), true);
  for (const patch of [{ override: true }, { fallback: 'custom' }, { integrity: 'mismatch' }, { integrity: 'unverified' }, { runtime: 'failed' }]) {
    assert.equal(present(patch), false);
  }
  for (const reason of ['receipt', 'config', 'linkedPath', 'ownedPath', 'payload']) assert.equal(present({}, reason), false);
});

test('renderer stages only a draft for the active game and preserves any unsaved edit', async t => {
  const { config, read } = await fixture('editor');
  const previews: ConfigChange[][] = [];
  let writes = 0;
  class Control {
    id = ''; value = ''; textContent = ''; hidden = false; focused = false;
    dataset = {}; children: Control[] = []; listeners = new Map<string, () => unknown>();
    get options() { return this.children; }
    append(...nodes: Control[]) { this.children.push(...nodes); }
    replaceChildren(...nodes: Control[]) { this.children = nodes; }
    setAttribute() {}
    querySelectorAll() { return []; }
    focus() { this.focused = true; }
    scrollIntoView() {}
    addEventListener(key: string, handler: () => unknown) { this.listeners.set(key, handler); }
    find(id: string): Control | undefined {
      if (this.id === id) return this;
      for (const child of this.children) { const found = child.find(id); if (found) return found; }
    }
  }
  const panel = new Control();
  const byId = (id: string) => panel.find(id)!;
  const field = (id: string) => byId('cfg-setting-' + encodeURIComponent(id));
  const env = globalThis as any;
  const saved = { window: env.window, document: env.document };
  t.after(() => {
    for (const [name, value] of Object.entries(saved)) {
      if (value === undefined) delete env[name];
      else env[name] = value;
    }
  });
  env.document = { getElementById: byId, createElement: () => new Control(), querySelectorAll: () => [] };
  env.window = { indiedeck: { translatorConfig: {
    plan: async (_game: string, _translator: string, edits: ConfigChange[]) => {
      previews.push(edits);
      return planConfigChanges(schema, config, edits, context);
    },
    write: () => { writes++; },
  } } };
  const { state } = await import('../../desktop/renderer/store.js');
  const editor = await import('../../desktop/renderer/panels/config.js');
  const game = 'fixture-game';
  const target = 'xunity.targetLanguage';
  state.selected = game;
  state.translatorConfigs.set(game, { ...context, categories: schema.categories, gameRevision: 1,
    config: { ...config, values: config.values.filter(v => [target, fallback, override].includes(v.id)), providers: [] } });
  editor.renderConfigSection(panel);
  const footer = (caption: string) => byId('cfgFooter').children.find(node => node.textContent === caption)!.listeners.get('click')!();
  editor.reviewSystemFallback('another-game');
  editor.reviewExistingFallback(game, 'not-detected');
  editor.reviewExistingFallback('another-game', atlas);
  assert.equal(editor.hasConfigDraft(game), false);
  field(target).value = 'en';
  field(target).listeners.get('change')!();
  editor.reviewSystemFallback(game);
  await footer('Preview');
  assert.deepEqual(previews, [[{ id: target, value: 'en' }]]);
  await footer('Discard');
  editor.reviewSystemFallback(game);
  assert.equal(editor.hasConfigDraft(game), true);
  assert.equal(field(fallback).focused, true);
  assert.equal(field(fallback).value, change.value);
  assert.equal(field(override).options.some(o => o.value === change.value), false);
  await footer('Preview');
  assert.deepEqual(previews[1], [change]);
  await footer('Discard');
  assert.equal(field(fallback).value, atlas);
  assert.equal(editor.hasConfigDraft(game), false);
  assert.equal(writes, 0);
  assert.equal(read(ini), original);
});

test('preview is read-only and saving patches the fallback alone, retaining the atlas and original backup', async () => {
  const { root, config, profile, read } = await fixture('preview');
  const plan = planConfigChanges(schema, config, [change], context);
  assert.equal(plan.valid, true);
  const preview = await writeGameConfig(profile, config, plan, { dryRun: true });
  assert.equal(preview.changed, 1);
  assert.equal(read(ini), original);
  assert.equal(fs.existsSync(path.join(root, '.indiedeck')), false);
  const saved = await writeGameConfig(profile, config, plan);
  assert.equal(saved.changed, 1);
  assert.equal(read(saved.backup!), original);
  assert.equal(read(ini), original.replace(atlas, change.value));
  assert.equal(read(atlas), 'existing atlas');
  assert.equal(fs.existsSync(path.join(root, change.value)), false);
});

const official = process.env.INDIEDECK_XUNITY_564_FIXTURE;
test('the pinned 5.6.4 package provides the IL2CPP assembly evidence without launching a binary', async t => {
  if (!official) return t.skip('Set INDIEDECK_XUNITY_564_FIXTURE to the official BepInEx IL2CPP 5.6.4 ZIP.');
  windowsFixture(t, 'zip');
  const stat = fs.lstatSync(official);
  assert.ok(stat.isFile() && stat.size === 764228);
  const bytes = fs.readFileSync(official);
  assert.equal(sha256(bytes), '0f3419c7c68bb0aa664bb594efeae15ad7c557e912f9d079f59d184282e7af6d');
  const entries = readZipEntries(bytes);
  const dlls = Object.fromEntries([core, plugin].map(name => [name, readEntryData(bytes, entries.find(e => e.name === name)!)]));
  const { profile, config } = await fixture('official', dlls);
  assert.equal(config.detected.source, 'assembly');
  assert.match(config.detected.version!, /^5\.6\.4(?:\.0)?$/);
  assert.deepEqual(await koreanSystemFallback(profile, config), process.platform === 'win32' ? [change.value] : []);
});
