import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { detectGame, isGameExecutableName, scanLibrary } from '../src/detect/index.ts';
import { loadRegistry } from '../src/registry/index.ts';
import { findGames, libraryPath, loadLibrary, refreshLibraryGame } from '../src/library/index.ts';
import { peArchFromBuffer } from '../src/util/pe.ts';
import { FsProbe } from '../src/util/fsx.ts';

const reg = loadRegistry();
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'indiedeck-detect-'));
after(() => fs.rmSync(tmp, { recursive: true, force: true }));

/** Builds a PE header with the given machine type, enough for peArch. */
function fakeExe(machine: number): Buffer {
  const buf = Buffer.alloc(512);
  buf.writeUInt16LE(0x5a4d, 0);
  buf.writeUInt32LE(0x80, 0x3c);
  buf.writeUInt32LE(0x00004550, 0x80);
  buf.writeUInt16LE(machine, 0x84);
  return buf;
}

function makeGame(name: string, files: Record<string, string | Buffer>): string {
  const root = path.join(tmp, name);
  for (const [rel, content] of Object.entries(files)) {
    const target = path.join(root, rel);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, content);
  }
  return root;
}

test('reads the machine type out of a PE header', () => {
  assert.equal(peArchFromBuffer(fakeExe(0x8664)), 'x64');
  assert.equal(peArchFromBuffer(fakeExe(0x014c)), 'x86');
  assert.equal(peArchFromBuffer(Buffer.from('not an exe')), 'unknown');
});

test('versioned game folders prefer a matching title and exclude installation utilities', () => {
  const root = makeGame('Starlight_v1.2', {
    'Starlight.exe': fakeExe(0x8664),
    'GameLauncher.exe': Buffer.alloc(700),
    'Setup.exe': Buffer.alloc(1000),
    'Update.exe': Buffer.alloc(800),
    'renpy/__init__.py': '# stub', 'game/script.rpa': 'fixture',
  });
  assert.equal(detectGame(reg, root)?.executable, 'Starlight.exe');
  for (const name of ['Setup.exe', 'Update.exe', 'Installer-x64.EXE', 'Uninstaller.exe', 'unins000.exe']) {
    assert.equal(isGameExecutableName(name), false, name);
  }
  assert.equal(isGameExecutableName('Setup Story.exe'), true);
});

test('detects a Mono Unity game and its version', () => {
  const root = makeGame('unity-mono', {
    'Game.exe': fakeExe(0x8664),
    'UnityPlayer.dll': 'stub',
    'UnityCrashHandler64.exe': 'stub',
    'Game_Data/globalgamemanagers': Buffer.concat([Buffer.alloc(48), Buffer.from('2021.3.16f1\0')]),
    'Game_Data/Managed/Assembly-CSharp.dll': 'stub',
    'MonoBleedingEdge/x86_64/mono-2.0-bdwgc.dll': 'stub',
  });

  const profile = detectGame(reg, root);
  assert.ok(profile);
  assert.equal(profile.engineId, 'unity');
  assert.equal(profile.unity?.backend, 'mono');
  assert.equal(profile.unity?.version, '2021.3.16f1');
  assert.equal(profile.unity?.versionSource, 'globalgamemanagers');
  assert.equal(profile.arch, 'x64');
  assert.equal(profile.executable, 'Game.exe', 'the exe paired with _Data wins over helpers');
});

test('IL2CPP bulk scans skip metadata; a deep scan shares one capped read for both features', (context) => {
  const root = makeGame('unity-il2cpp', {
    'Yog.exe': fakeExe(0x8664),
    'UnityPlayer.dll': 'stub',
    'GameAssembly.dll': 'stub',
    'Yog_Data/globalgamemanagers': Buffer.concat([Buffer.alloc(48), Buffer.from('2021.3.23f1c1\0')]),
    'Yog_Data/il2cpp_data/Metadata/global-metadata.dat': 'TMProUnityEngine.InputSystem',
  });

  const head = context.mock.method(FsProbe.prototype, 'head');
  const metadataReads = () => head.mock.calls.filter(call => call.arguments[0].endsWith('/global-metadata.dat'));
  const shallow = detectGame(reg, root);
  assert.equal(metadataReads().length, 0);
  assert.equal(shallow?.unity?.usesTextMeshPro, undefined);
  const profile = detectGame(reg, root, { deep: true });
  assert.ok(profile);
  assert.equal(profile.unity?.backend, 'il2cpp');
  assert.equal(profile.unity?.version, '2021.3.23f1c1');
  assert.equal(profile.unity?.usesTextMeshPro, true);
  assert.equal(profile.unity?.usesNewInputSystem, true);
  assert.deepEqual(metadataReads().map(call => call.arguments[1]), [24 * 1024 * 1024]);
  fs.truncateSync(path.join(root, 'Yog_Data/il2cpp_data/Metadata/global-metadata.dat'));
  const empty = detectGame(reg, root, { deep: true });
  assert.equal(empty?.unity?.usesTextMeshPro, undefined);
  assert.equal(empty?.unity?.usesNewInputSystem, undefined);
});

test('ambiguous unpaired Unity payloads cannot supply another game title', () => {
  const root = makeGame('Renamed', {
    'Game.exe': fakeExe(0x8664), 'UnityPlayer.dll': 'fixture',
    'Other_Data/app.info': 'Studio\nOther', 'Unrelated_Data/app.info': 'Studio\nUnrelated',
  });
  assert.equal(detectGame(reg, root)?.title, undefined);
  fs.renameSync(path.join(root, 'Unrelated_Data'), path.join(root, 'Ignored'));
  assert.equal(detectGame(reg, root)?.title, 'Other');
});

test('an unrelated _Data folder does not hide the Unity executable and its matching payload', () => {
  const root = makeGame('MultiData', {
    'A_Data/app.info': 'Other studio\nOther game', 'Starlight_Data/Managed/Assembly-CSharp.dll': 'fixture',
    'Starlight_Data/app.info': '\ufeffStudio\r\n  별빛 이야기  \r\n',
    'Starlight.exe': fakeExe(0x8664), 'LaunchConfig.exe': Buffer.alloc(1000), 'UnityPlayer.dll': 'fixture',
  });
  const profile = detectGame(reg, root);
  assert.equal(profile?.executable, 'Starlight.exe');
  assert.equal(profile?.unity?.backend, 'mono');
  assert.equal(profile?.unity?.dataDir, 'Starlight_Data');
  assert.equal(profile?.title, '별빛 이야기');
  assert.equal(profile?.name, 'MultiData');
});

test('refresh updates the stored title in place and still finds the original folder', async () => {
  const root = makeGame('RJFixture_v2', {
    'Game.exe': fakeExe(0x8664), 'UnityPlayer.dll': 'fixture', 'Game_Data/app.info': 'Studio only',
  });
  const dataDir = path.join(tmp, 'title-refresh-index');
  const first = await refreshLibraryGame(reg, root, { dataDir, deep: false });
  assert.equal(first.profile?.title, undefined);
  // Older RPG Maker imports could persist a JSON value instead of display text.
  const legacy = JSON.parse(fs.readFileSync(libraryPath(dataDir), 'utf8'));
  legacy.games[0].title = { invalid: true };
  fs.writeFileSync(libraryPath(dataDir), JSON.stringify(legacy));
  assert.equal((await loadLibrary(dataDir)).games[0]?.title, undefined);
  fs.writeFileSync(path.join(root, 'Game_Data', 'app.info'), 'Studio\n달의 문');
  await refreshLibraryGame(reg, root, { dataDir, deep: false });
  const index = await loadLibrary(dataDir);
  assert.equal(index.games.length, 1);
  assert.equal(findGames(index, '달의 문')[0]?.path, root);
  assert.equal(findGames(index, 'RJFixture_v2')[0]?.title, '달의 문');
  fs.writeFileSync(path.join(root, 'Game_Data', 'app.info'), 'Studio\nTitle\n' + 'x'.repeat(4096));
  assert.equal(detectGame(reg, root)?.title, undefined);
});

test("detects Ren'Py and reads its version", () => {
  const root = makeGame('renpy', {
    'Eternum.exe': fakeExe(0x8664),
    'Eternum.py': 'import renpy',
    'renpy/__init__.py': '# renpy',
    'renpy/vc_version.py': "branch = 'fix'\nversion = '8.3.2.24090902'\n",
    'game/script.rpa': 'archive',
    'lib/py3-windows-x86_64/python.exe': 'stub',
  });

  const profile = detectGame(reg, root);
  assert.ok(profile);
  assert.equal(profile.engineId, 'renpy');
  assert.equal(profile.engineVersion, '8.3.2.24090902');
  assert.equal(profile.captures['renpyOnlyCompiled'], 'true', 'an .rpa-only build is flagged for offline translators');
});

test('separates RPG Maker MV from MZ and reads the game title', () => {
  const mv = makeGame('rpg-mv', {
    'Game.exe': fakeExe(0x8664),
    'nw.dll': 'stub',
    'package.json': '{"name":"mv"}',
    'js/rpg_core.js': '//',
    'data/System.json': JSON.stringify({ gameTitle: 'Old School', locale: 'ja_JP' }),
  });
  const mz = makeGame('rpg-mz', {
    'Game.exe': fakeExe(0x8664),
    'nw.dll': 'stub',
    'package.json': '{"name":"mz"}',
    'js/rmmz_core.js': '//',
    'www/data/System.json': JSON.stringify({ gameTitle: 'Unrelated folder' }),
    'data/System.json': '\ufeff' + JSON.stringify({ gameTitle: 'New School' }),
  });

  assert.equal(detectGame(reg, mv)?.engineId, 'rpgmaker-mv');
  assert.equal(detectGame(reg, mv)?.title, 'Old School');
  assert.equal(detectGame(reg, mz)?.engineId, 'rpgmaker-mz');
  assert.equal(detectGame(reg, mz)?.title, 'New School');
});

test('RPG Maker nested deployment uses an explicit window title when System.json has an invalid title', () => {
  const root = makeGame('rpg-nested', {
    'Game.exe': fakeExe(0x8664), 'www/js/rpg_core.js': '//',
    'www/data/System.json': '{"gameTitle":{"invalid":true}}',
    'www/package.json': '\ufeff{"name":"internal-id","window":{"title":"  夜の庭  "}}',
    'data/System.json': '{"gameTitle":"Stray root data"}',
  });
  assert.equal(detectGame(reg, root)?.title, '夜の庭');
  fs.writeFileSync(path.join(root, 'www', 'package.json'), '{"name":"internal-id","window":{"title":" "}}');
  assert.equal(detectGame(reg, root)?.title, undefined);
});

test('RGSS uses a complete Title field from the Game section of UTF-16 Game.ini', () => {
  const ini = '[Other]\r\nTitle=Unrelated\r\n[Game]\r\nSubtitle=Decoy\r\nTitle=별빛\r\nLibrary=RGSS301.dll\r\n';
  const root = makeGame('rgss-title', {
    'Game.exe': fakeExe(0x014c), 'Game.rgss3a': 'fixture',
    'Game.ini': Buffer.from('\ufeff' + ini, 'utf16le'),
  });
  assert.equal(detectGame(reg, root)?.title, '별빛');
  fs.writeFileSync(path.join(root, 'Game.ini'), ini.replace('Title=별빛', 'Title='));
  assert.equal(detectGame(reg, root)?.title, undefined);
});

test('distinguishes BepInEx 5 from BepInEx 6 by its negative marker', () => {
  const five = makeGame('bep5', {
    'Game.exe': fakeExe(0x8664),
    'UnityPlayer.dll': 'stub',
    'Game_Data/Managed/Assembly-CSharp.dll': 'stub',
    'BepInEx/core/BepInEx.dll': 'stub',
    'BepInEx/core/BepInEx.Preloader.dll': 'stub',
    'winhttp.dll': 'stub',
  });
  const six = makeGame('bep6', {
    'Game.exe': fakeExe(0x8664),
    'UnityPlayer.dll': 'stub',
    'Game_Data/Managed/Assembly-CSharp.dll': 'stub',
    'BepInEx/core/BepInEx.dll': 'stub',
    'BepInEx/core/BepInEx.Core.dll': 'stub',
    'BepInEx/core/BepInEx.Unity.Mono.dll': 'stub',
    'winhttp.dll': 'stub',
  });

  assert.deepEqual(
    detectGame(reg, five)?.installedLoaders.map((l) => l.loaderId),
    ['bepinex5'],
  );
  assert.deepEqual(
    detectGame(reg, six)?.installedLoaders.map((l) => l.loaderId),
    ['bepinex6-mono'],
    'BepInEx 6 must not also report as BepInEx 5',
  );
});

test('a bare mods/ folder is not mistaken for an installed translator', () => {
  const root = makeGame('godot-mods', {
    'game.exe': fakeExe(0x8664),
    'game.console.exe': fakeExe(0x8664),
    'game.pck': Buffer.concat([Buffer.from('GDPC'), Buffer.alloc(16)]),
    'mods/readme.txt': 'community mods live here',
    'Mods/whatever.txt': 'not a plugin',
  });
  const profile = detectGame(reg, root);
  assert.equal(profile?.engineId, 'godot');
  assert.deepEqual(profile?.installedTranslators, []);
});

test('preserved XUnity config, translations and empty plugin directories are not an installed payload', () => {
  const root = makeGame('cleaned-translator', {
    'Game.exe': fakeExe(0x8664), 'UnityPlayer.dll': 'stub',
    'Game_Data/Managed/Assembly-CSharp.dll': 'stub',
    'BepInEx/core/BepInEx.dll': 'loader retained',
    'BepInEx/core/XUnity.Common.dll': 'shared trace, not translator core',
    'BepInEx/config/AutoTranslatorConfig.ini': '[General]\nLanguage=ko',
    'BepInEx/Translation/ko/_AutoGeneratedTranslations.txt': 'saved translations',
  });
  fs.mkdirSync(path.join(root, 'BepInEx/plugins/XUnity.AutoTranslator'), { recursive: true });
  assert.deepEqual(detectGame(reg, root)?.installedTranslators, []);
  fs.writeFileSync(path.join(root, 'BepInEx/plugins/XUnity.AutoTranslator/XUnity.AutoTranslator.Plugin.Core.dll'), 'payload');
  assert.equal(detectGame(reg, root)?.installedTranslators[0]?.translatorId, 'xunity-autotranslator');
  assert.ok(fs.existsSync(path.join(root, 'BepInEx/config/AutoTranslatorConfig.ini')));
});

test('finds installed TMP font bundles in the game root', () => {
  const root = makeGame('fonts', {
    'Game.exe': fakeExe(0x8664),
    'UnityPlayer.dll': 'stub',
    'Game_Data/globalgamemanagers': Buffer.concat([Buffer.alloc(48), Buffer.from('2022.3.10f1\0')]),
    'Game_Data/Managed/Assembly-CSharp.dll': 'stub',
    arialuni_sdf_u2018: 'bundle',
    arialuni_sdf_u2019: 'bundle',
  });
  assert.deepEqual(detectGame(reg, root)?.installedFontBundles, ['arialuni_sdf_u2018', 'arialuni_sdf_u2019']);
});

test('scan finds games nested one level down and does not descend into a match', () => {
  const outer = path.join(tmp, 'nested');
  makeGame('nested/Release_v1/Game_Data/x', { placeholder: 'x' });
  makeGame('nested/Release_v1', {
    'Game.exe': fakeExe(0x8664),
    'UnityPlayer.dll': 'stub',
    'Game_Data/globalgamemanagers': Buffer.concat([Buffer.alloc(48), Buffer.from('2019.4.1f1\0')]),
    'Game_Data/Managed/Assembly-CSharp.dll': 'stub',
  });

  const found = scanLibrary(reg, [outer], { depth: 2 });
  assert.equal(found.length, 1);
  assert.equal(found[0]?.name, 'Release_v1');
});
