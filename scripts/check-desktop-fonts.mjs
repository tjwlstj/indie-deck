// Exercise the real Electron UI on isolated fixtures. No game, download,
// installer or production profile is used. Optionally point at win-unpacked.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { loadRegistry, refreshLibrary, saveConfig } from '../packages/core/dist/index.js';
import { cleanupFixtures, dllWithVersion, fakeExe, fixtureRoot, makeGame } from '../packages/core/test/fixtures.ts';

const locale = process.argv[2] ?? 'ko';
assert.ok(['ko', 'en'].includes(locale));
const unpacked = process.argv[3];
const executable = unpacked ? path.resolve(unpacked) : createRequire(import.meta.url)('electron');
const dataDir = path.join(fixtureRoot(), 'profile');
const games = path.join(fixtureRoot(), 'games');
const ini = 'BepInEx/config/AutoTranslatorConfig.ini';
const settings = '[General]\nLanguage=ko\nFromLanguage=ja\n[Behaviour]\nFallbackFontTextMeshPro=arialuni_sdf_u6000\n';
const log = '[Error  :XUnity.AutoTranslator] An error occurred while loading text mesh pro fallback font: arialuni_sdf_u6000\n' +
  'System.Exception: ICall with signature UnityEngine.AssetBundle::LoadFromFile_Internal(System.String,System.UInt32,System.UInt64) was not resolved\n' +
  '[Warning:XUnity.AutoTranslator] Could not load fallback font for TextMesh Pro: arialuni_sdf_u6000\n';
const plugin = 'BepInEx/plugins/XUnity.AutoTranslator/XUnity.AutoTranslator.Plugin.';
try {
  for (const [name, version] of [['Aster', '5.6.1.0'], ['Birch', '5.6.4.0'], ['Cedar']]) {
    makeGame('games/' + name, {
      'Game.exe': fakeExe(0x8664), 'UnityPlayer.dll': 'fixture', 'GameAssembly.dll': fakeExe(0x8664),
      'Game_Data/globalgamemanagers': '6000.0.59f2', 'Game_Data/il2cpp_data/Metadata/global-metadata.dat': 'TMPro',
      'BepInEx/core/BepInEx.Unity.IL2CPP.dll': dllWithVersion('6.0.0'),
      ...(version ? { [ini]: settings, [plugin + 'Core.dll']: dllWithVersion(version),
        [plugin + 'BepInEx-IL2CPP.dll']: dllWithVersion(version), arialuni_sdf_u6000: 'fixture',
        'BepInEx/LogOutput.log': log } : {}),
    });
  }
  makeGame('games/Dawn', {
    'Game.exe': fakeExe(0x8664), 'js/rpg_core.js': 'var Utils = {}; Utils.RPGMAKER_NAME = "MV";',
    'data/System.json': '{}', 'fonts/gamefont.css': '@font-face{src:url(a.ttf)}', 'fonts/a.ttf': 'fixture',
  });
  await saveConfig({ roots: [games], locale, scanDepth: 2, defaults: {
    targetLanguage: 'ko', sourceLanguage: 'ja', endpoint: 'GoogleTranslate',
  } }, dataDir);
  const index = await refreshLibrary(loadRegistry(), { dataDir });
  assert.equal(index.games.length, 4);
  fs.mkdirSync('out', { recursive: true });
  const run = spawnSync(executable, unpacked ? [] : ['packages/desktop'], {
    windowsHide: true, encoding: 'utf8', timeout: 60000,
    env: { ...process.env, INDIEDECK_HOME: dataDir, INDIEDECK_SMOKE: '1', INDIEDECK_DISABLE_UPDATES: '1',
      INDIEDECK_SMOKE_FONT_PANEL: '1', INDIEDECK_SCREENSHOT_SELECTOR: '.font-heading',
      INDIEDECK_SCREENSHOT: path.resolve('out', 'font-review-' + locale + '.png') },
  });
  console.log(run.stdout);
  assert.equal(run.status, 0, run.error?.message ?? run.stderr);
  assert.match(run.stdout, /reviewed Unity 6 fallback failure/);
  for (const name of ['Aster', 'Birch']) assert.equal(fs.readFileSync(path.join(games, name, ini), 'utf8'), settings);
} finally {
  cleanupFixtures();
}
