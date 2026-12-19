import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { after, test } from 'node:test';
import { diagnoseFonts } from '../../desktop/src/font-diagnostics.ts';
import { readGameConfig } from '../src/config/index.ts';
import { loadRegistry } from '../src/registry/index.ts';
import { recommendGameFont } from '../src/resolve/index.ts';
import type { GameProfile } from '../src/types.ts';
import { cleanupFixtures, dllWithVersion, makeGame, sha256, writeReceiptFile } from './fixtures.ts';

after(cleanupFixtures);
const reg = loadRegistry();
const atlas = 'arialuni_sdf_u6000';
const ini = 'BepInEx/config/AutoTranslatorConfig.ini';
const log = 'BepInEx/LogOutput.log';
const dll = 'BepInEx/plugins/XUnity.AutoTranslator/XUnity.AutoTranslator.Plugin.Core.dll';
const loaded = '[Info   :XUnity.AutoTranslator] Loaded fallback font for TextMesh Pro: ';
const failed = '[Warning:XUnity.AutoTranslator] Could not load fallback font for TextMesh Pro: ';
const error = '[Error  :XUnity.AutoTranslator] An error occurred while loading text mesh pro fallback font: ';
const icall = 'System.Exception: ICall with signature UnityEngine.AssetBundle::LoadFromFile_Internal(System.String,System.UInt32,System.UInt64) was not resolved';
const image = 'synthetic atlas bytes';

function game(name: string, engineId: string, files: Record<string, string | Buffer>): GameProfile {
  return { path: makeGame(name, files), engineId, name, engineName: engineId, confidence: 100,
    alternatives: [], arch: 'x64', captures: {}, installedLoaders: [], installedTranslators: [],
    installedFontBundles: [], notes: [], scannedAt: new Date().toISOString() };
}

async function unity(name: string, fallback = atlas, override = '') {
  const profile = game(name, 'unity', {
    [dll]: dllWithVersion('5.6.1.0'), [atlas]: image,
    [ini]: '[Behaviour]\nFallbackFontTextMeshPro=' + fallback + '\nOverrideFontTextMeshPro=' + override + '\n',
  });
  profile.unity = { version: '6000.3.5f2', backend: 'il2cpp', usesTextMeshPro: true };
  profile.installedFontBundles = [atlas];
  profile.installedTranslators = [{ translatorId: 'xunity-autotranslator', variantId: 'bepinex-il2cpp',
    version: '5.6.1.0', configPath: ini, markers: [dll] }];
  const config = await readGameConfig(reg, reg.configSchemas, profile, 'xunity-autotranslator');
  const recommendation = recommendGameFont(reg, profile, { targetLanguage: 'ko', currentFallbackFontTextMeshPro: fallback });
  const file = (name: string) => path.join(profile.path, name);
  return { profile, config, recommendation, file,
    check: () => diagnoseFonts(profile, recommendation, config),
    withLog: (text: string) => { fs.writeFileSync(file(log), text); return diagnoseFonts(profile, recommendation, config); } };
}

test('both integrated and standalone font receipts compare the selected atlas without writing any game files', async () => {
  for (const kind of ['translator', 'font'] as const) {
    const { profile, file, check } = await unity('hash-' + kind);
    assert.equal((await check()).integrity, 'unverified');
    writeReceiptFile(profile.path, { kind, componentId: kind === 'font' ? atlas : 'xunity-autotranslator',
      entries: [{ path: atlas, operation: 'create', sha256: sha256(image) }] });
    const iniBytes = fs.readFileSync(file(ini));
    const checked = await check();
    assert.equal(checked.integrity, 'receipt-match');
    assert.equal(checked.fallback, 'recommended');
    assert.equal(checked.hasFontFiles, true);
    assert.equal(checked.limited, false);
    fs.writeFileSync(file(atlas), 'modified');
    assert.equal((await check()).integrity, 'mismatch');
    assert.equal(fs.readFileSync(file(atlas), 'utf8'), 'modified');
    fs.unlinkSync(file(atlas));
    assert.equal((await check()).integrity, 'missing');
    assert.deepEqual(fs.readFileSync(file(ini)), iniBytes);
  }
});

test('link-only, ambiguous and invalid receipts do not authenticate an external atlas', async () => {
  const { profile, check } = await unity('ambiguous', '');
  const entry = { path: atlas, operation: 'create' as const, sha256: sha256(image) };
  writeReceiptFile(profile.path, { kind: 'font', componentId: atlas, entries: [{ ...entry, path: ini }] });
  const initial = await check();
  assert.equal(initial.fallback, 'unset');
  assert.equal(initial.integrity, 'unverified');
  for (const entries of [[entry, entry], [{ ...entry, sha256: 'invalid' }], [{ ...entry, operation: 'snapshot' as const }]]) {
    writeReceiptFile(profile.path, { entries });
    const next = await check();
    assert.equal(next.integrity, 'unverified');
    assert.equal(next.limited, true);
  }
});

test('current fallback logs distinguish terminal outcomes, retries and scoped Unity 6 IL2CPP errors', async () => {
  const { profile, withLog } = await unity('runtime');
  const lines = [error + atlas, icall, '   at UnityEngine.AssetBundleProxy.LoadFromFile(String path)', failed + atlas];
  assert.equal((await withLog(lines.join('\n'))).runtime, 'unity6-interop');
  assert.equal((await withLog([...lines, loaded + atlas].join('\r\n'))).runtime, 'loaded');
  assert.equal((await withLog([loaded + atlas, failed + atlas].join('\n'))).runtime, 'failed');
  assert.equal((await withLog([icall, failed + atlas].join('\n'))).runtime, 'failed');
  const retry = '[Warning:XUnity.AutoTranslator] An error occurred while loading text mesh pro fallback font. Retrying load with custom proxies...';
  const missing = 'System.MissingMethodException: Method not found: Il2CppSystem.ReadOnlySpan.GetPinnableReference()';
  assert.equal((await withLog([retry, missing].join('\n'))).runtime, 'unknown');
  assert.equal((await withLog([retry, missing, failed + atlas].join('\n'))).runtime, 'unity6-interop');
  assert.equal((await withLog([retry, missing, loaded + atlas].join('\n'))).runtime, 'loaded');
  profile.unity!.backend = 'mono';
  assert.equal((await withLog(lines.join('\n'))).runtime, 'failed');
  profile.unity = { backend: 'il2cpp', version: '2022.3.1f1' };
  assert.equal((await withLog(lines.join('\n'))).runtime, 'failed');
});

test('other fonts, plugin messages, stale sessions and mismatched version lines cannot prove loading', async () => {
  const { withLog } = await unity('sessions');
  for (const entry of [loaded + atlas + '0', loaded.replace('XUnity.AutoTranslator', 'Other') + atlas,
    loaded + atlas + '\n[Message: Preloader] BepInEx 6.0.0 - new session', loaded + atlas + '\n' + failed + 'Other',
    '[Info   :XUnity.AutoTranslator] Loaded TextMesh Pro font uses version: 1.1.0']) {
    assert.equal((await withLog(entry)).runtime, 'unknown');
  }
  const start = '[Info   :   BepInEx] Loading [XUnity Auto Translator ';
  assert.equal((await withLog(start + '5.4.2]\n' + loaded + atlas)).runtime, 'stale');
  assert.equal((await withLog(start + '5.6.1]\n' + loaded + atlas)).runtime, 'loaded');
  assert.equal((await withLog('[Info : BepInEx] Running under Unity 2021.3.16f1\n' + loaded + atlas)).runtime, 'stale');
});

test('small XUnity INI timestamp skew is allowed but pre-change, future and week-old evidence is stale', async () => {
  const { file, check, withLog } = await unity('age');
  await withLog(loaded + atlas);
  const now = Date.now() - 10000;
  const set = (name: string, delay: number) => fs.utimesSync(file(name), new Date(now + delay), new Date(now + delay));
  set(atlas, -5000); set(log, 0); set(ini, 1000);
  assert.equal((await check()).runtime, 'stale', 'replacing the core DLL invalidates earlier logs');
  set(dll, -5000);
  assert.equal((await check()).runtime, 'loaded');
  set(ini, 180000);
  assert.equal((await check()).runtime, 'stale');
  set(ini, -5000); set(atlas, 180000);
  assert.equal((await check()).runtime, 'stale');
  set(atlas, -5000); set(log, 86400000);
  assert.equal((await check()).runtime, 'stale');
  for (const item of [log, ini, atlas, dll]) set(item, -8 * 86400000);
  assert.equal((await check()).runtime, 'stale');
});

test('custom fallback uses literal name matching, with no paths, names, logs or settings in IPC evidence', async () => {
  const name = '맑은 고딕 [테스트]+';
  const { withLog, file } = await unity('custom', name, 'synthetic-private-override');
  fs.unlinkSync(file(atlas));
  const report = await withLog(loaded + name + '\nprivate-log-marker');
  assert.equal(report.runtime, 'loaded');
  assert.equal(report.override, true);
  assert.equal(report.fallback, 'custom');
  assert.equal(report.integrity, 'missing');
  assert.doesNotMatch(JSON.stringify(report), /고딕|private|indiedeck-fixtures|XUnity|arialuni|[\\/]/);
  assert.equal((await withLog(failed + name)).runtime, 'failed');
  assert.equal((await withLog(loaded + atlas)).runtime, 'unknown');
});

test('bounded file reads reject hard links, oversized input and non-regular candidates', async () => {
  const { file, check } = await unity('bounded');
  fs.writeFileSync(file(log), loaded + atlas);
  fs.linkSync(file(log), file('hard-link'));
  fs.linkSync(file(atlas), file('other-hard-link'));
  const unsafe = await check();
  assert.equal(unsafe.integrity, 'unsafe');
  assert.equal(unsafe.runtime, 'unknown');
  assert.equal(unsafe.limited, true);
  fs.unlinkSync(file('hard-link'));
  fs.truncateSync(file(log), 512 * 1024 + 1);
  fs.unlinkSync(file(atlas));
  fs.mkdirSync(file(atlas));
  assert.equal((await check()).runtime, 'unknown');
  assert.equal((await check()).integrity, 'unsafe');
});

test('a linked fonts directory is skipped without reading through it', async () => {
  const external = makeGame('outside', { 'foo.ttf': 'untouched' });
  const profile = game('link', 'renpy', { 'game/gui.rpy': '# placeholder' });
  fs.symlinkSync(external, path.join(profile.path, 'game/fonts'), process.platform === 'win32' ? 'junction' : 'dir');
  const result = await diagnoseFonts(profile);
  assert.equal(result.hasFontFiles, false);
  assert.equal(result.limited, true);
});

test('a large atlas, invalid receipt path and directory budget each leave explicit limits', async () => {
  const { profile, file, check } = await unity('large');
  const entry = { path: atlas, operation: 'create' as const, sha256: sha256(image) };
  writeReceiptFile(profile.path, { entries: [entry] });
  fs.truncateSync(file(atlas), 64 * 1024 * 1024 + 1);
  const large = await check();
  assert.equal(large.integrity, 'unverified');
  assert.equal(large.limited, true);
  fs.writeFileSync(file(atlas), image);
  const record = writeReceiptFile(profile.path, { entries: [entry] });
  fs.writeFileSync(file('.indiedeck/receipts/translator-xunity-autotranslator.json'),
    JSON.stringify({ ...record, gamePath: path.dirname(profile.path) }));
  assert.equal((await check()).integrity, 'unverified');
  const many = game('many', 'renpy', Object.fromEntries(Array.from({ length: 98 }, (_, i) => ['game/fonts/' + i + '.tmp', 'x'])));
  assert.equal((await diagnoseFonts(many)).limited, true);
});

test('engine-specific loose file and configuration evidence is independent and never evaluates script text', async () => {
  const cases: [string, Record<string, string>, boolean][] = [
    ['rpgmaker-mv', { 'www/fonts/Game.woff': 'example', 'www/fonts/gamefont.css': '@font-face {src: url("Game.woff");}' }, true],
    ['rpgmaker-mz', { 'fonts/Test.ttf': 'example', 'data/System.json': '{"advanced":{"fallbackFonts":"private-choice"}}' }, true],
    ['renpy', { 'game/gui.rpy': '# placeholder\ndefine gui.text_font = "private.ttf"\nraise Exception()', 'game/fonts/private.ttf': 'example' }, true],
    ['godot', { 'assets/fonts/test.otf': 'example', 'project.godot': '[gui]\ntheme/custom_font="res://private.tres"' }, true],
    ['unreal', { 'Synthetic/Content/Fonts/private.ttf': 'example' }, false],
  ];
  for (const [id, files, configured] of cases) {
    const result = await diagnoseFonts(game(id, id, files));
    assert.deepEqual(result, { engine: id, hasFontFiles: true, hasFontConfig: configured, limited: false,
      integrity: 'not-applicable', fallback: 'unknown', override: false, runtime: 'unknown' });
  }
  const commented = await diagnoseFonts(game('comment', 'rpgmaker-mv', { 'fonts/gamefont.css': '/* @font-face { src:url(X); } */' }));
  assert.equal(commented.hasFontConfig, false);
  const partial = await diagnoseFonts(game('broken', 'rpgmaker-mz', { 'data/System.json': '{' }));
  assert.equal(partial.hasFontConfig, false);
  assert.equal(partial.limited, true);
  const unknown = await diagnoseFonts(game('unsupported', 'custom-private', { 'fonts/Test.ttf': 'example' }));
  assert.equal(unknown.engine, 'unsupported');
  assert.equal(unknown.hasFontFiles, false);
});
