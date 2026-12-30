import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { screenshotDirectory } from './offline/screenshots.mjs';
import { createRequire } from 'node:module';
import { spawn, spawnSync } from 'node:child_process';
import { loadRegistry, refreshLibrary, saveConfig } from '../packages/core/dist/index.js';
import { metadataFromProductUrl, serializeStoreLink } from '../extensions/browser-companion/store-link.js';

// End-to-end desktop verification against disposable games and mocked release
// downloads. No real executable is launched and no external service is called.
const locale = process.argv[2] ?? 'ko';
const shots = screenshotDirectory(process.env.INDIEDECK_CHECK_SCREENSHOTS);
const screenshot = path.join(shots, `desktop-flow-${locale}.png`);
const progressScreenshot = path.join(shots, `desktop-progress-${locale}.png`);
const tempParent = path.resolve(os.tmpdir());
const temp = await fs.mkdtemp(path.join(tempParent, 'indiedeck-desktop-flow-'));
const dataDir = path.join(temp, 'data');
const gamesRoot = path.join(temp, 'games');
const archive = path.join(temp, 'translator.zip');
const fontArchive = path.join(temp, 'fonts.7z');
const mtoolRoot = path.join(temp, 'local-mtool');
const mtoolExecutable = path.join(mtoolRoot, 'Tool', 'MTool.exe');
const gameArchive = path.join(temp, 'Delta-v1.0.zip');
const gameArchiveV2 = path.join(temp, 'Delta-v2.0.zip');
const storeLink = path.join(temp, 'steam.indiedeck-link.json');
const manualCover = path.join(temp, 'selected-cover.png');
const registry = loadRegistry();
const version = registry.translators.find((t) => t.id === 'xunity-autotranslator').versions[0].version;

function fakeExe() {
  const buffer = Buffer.alloc(512);
  buffer.writeUInt16LE(0x5a4d, 0);
  buffer.writeUInt32LE(0x80, 0x3c);
  buffer.writeUInt32LE(0x4550, 0x80);
  buffer.writeUInt16LE(0x8664, 0x84);
  return buffer;
}

function zip(files) {
  const chunks = [];
  const central = [];
  let offset = 0;
  for (const [name, data] of files) {
    let crc = 0xffffffff;
    for (const byte of data) {
      crc ^= byte;
      for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1));
    }
    crc = (crc ^ 0xffffffff) >>> 0;
    const nameBytes = Buffer.from(name);
    const header = Buffer.alloc(30 + nameBytes.length);
    header.writeUInt32LE(0x04034b50, 0);
    header.writeUInt16LE(20, 4);
    header.writeUInt32LE(crc, 14);
    header.writeUInt32LE(data.length, 18);
    header.writeUInt32LE(data.length, 22);
    header.writeUInt16LE(nameBytes.length, 26);
    nameBytes.copy(header, 30);
    const entry = Buffer.alloc(46 + nameBytes.length);
    entry.writeUInt32LE(0x02014b50, 0);
    entry.writeUInt16LE(20, 4);
    entry.writeUInt16LE(20, 6);
    entry.writeUInt32LE(crc, 16);
    entry.writeUInt32LE(data.length, 20);
    entry.writeUInt32LE(data.length, 24);
    entry.writeUInt16LE(nameBytes.length, 28);
    entry.writeUInt32LE(offset, 42);
    nameBytes.copy(entry, 46);
    chunks.push(header, data);
    central.push(entry);
    offset += header.length + data.length;
  }
  const directory = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(files.length, 8);
  end.writeUInt16LE(files.length, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...chunks, directory, end]);
}

try {
  await fs.writeFile(manualCover, Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/a0sAAAAASUVORK5CYII=', 'base64'));
  await fs.writeFile(storeLink, serializeStoreLink(metadataFromProductUrl('https://store.steampowered.com/app/440/Example/?private=drop-me#drop-me', 'Offline store fixture')));
  for (const name of ['Aster Test Game', 'Birch Test Game']) {
    const game = path.join(gamesRoot, name);
    const files = {
      'Game.exe': fakeExe(), 'UnityPlayer.dll': 'stub',
      'Game_Data/globalgamemanagers': '2019.4.0f1',
      'Game_Data/Managed/Assembly-CSharp.dll': 'stub',
      'Game_Data/Managed/Unity.TextMeshPro.dll': 'stub',
      'BepInEx/core/BepInEx.dll': Buffer.from('ProductVersion5.4.23.5\0', 'utf16le'),
      'BepInEx/plugins/SecurityProbe.dll.disabled': 'disabled harmless security fixture',
    };
    for (const [file, content] of Object.entries(files)) {
      await fs.mkdir(path.dirname(path.join(game, file)), { recursive: true });
      await fs.writeFile(path.join(game, file), content);
    }
  }
  const rpg = path.join(gamesRoot, 'Cherry RPG Test');
  const rpgFiles = {
    'Game.exe': fakeExe(), 'nw.dll': 'fixture', 'package.json': '{"name":"rpg-smoke"}',
    'js/rpg_core.js': '// offline RPG Maker MV marker',
    'data/System.json': JSON.stringify({ gameTitle: 'Cherry RPG Test', locale: 'ja_JP' }),
  };
  for (const [file, content] of Object.entries(rpgFiles)) {
    await fs.mkdir(path.dirname(path.join(rpg, file)), { recursive: true });
    await fs.writeFile(path.join(rpg, file), content);
  }
  await fs.mkdir(path.join(mtoolRoot, 'Tool', 'www'), { recursive: true });
  await fs.writeFile(mtoolExecutable, fakeExe());
  await fs.writeFile(path.join(mtoolRoot, 'Tool', 'package.json'), JSON.stringify({ name: 'MToolClient_smoke', main: 'www/index.html' }));
  await fs.writeFile(path.join(mtoolRoot, 'Tool', 'www', 'index.html'), '<!doctype html><title>Offline MTool fixture</title>');
  await fs.writeFile(archive, zip([
    ['BepInEx/plugins/XUnity.AutoTranslator/XUnity.AutoTranslator.Plugin.BepInEx.dll', Buffer.from('offline BepInEx entry point')],
    ['BepInEx/plugins/XUnity.AutoTranslator/XUnity.AutoTranslator.Plugin.Core.dll', Buffer.from(`ProductVersion${version}\0`, 'utf16le')],
    ['BepInEx/plugins/XUnity.AutoTranslator/Translators/GoogleTranslate.dll', crypto.randomBytes(4 * 1024 * 1024)],
  ]));
  const importFiles = [
    ['Delta/Game.exe', fakeExe()], ['Delta/UnityPlayer.dll', Buffer.from('offline Unity marker')],
    ['Delta/Game_Data/globalgamemanagers', Buffer.from('2019.4.0f1')],
    ['Delta/Game_Data/Managed/Assembly-CSharp.dll', Buffer.from('offline game logic fixture')],
  ];
  await fs.writeFile(gameArchive, zip(importFiles));
  await fs.writeFile(gameArchiveV2, zip([...importFiles, ['Delta/version.txt', Buffer.from('second offline version')]]));
  // Empty containers exercise cooperative scanning without adding fake game
  // rows. Only the disposable bootstrap can temporarily slow these listings.
  const scanContainers = path.join(gamesRoot, 'Scan Containers');
  for (let n = 0; n < 320; n++) await fs.mkdir(path.join(scanContainers, `Container-${n}`), { recursive: true });
  const fontDir = path.join(temp, 'font-source');
  await fs.mkdir(fontDir);
  for (const bundle of registry.fonts.bundles) await fs.writeFile(path.join(fontDir, bundle.file), `offline atlas fixture ${bundle.id}`);
  // A real libarchive-written 7z fixture exercises the local extractor; these
  // bytes are NOT a Unity atlas or a rendering/real-upstream compatibility test.
  const tarCommand = process.platform === 'win32' ? path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'tar.exe') : 'bsdtar';
  const packed = spawnSync(tarCommand, ['--format=7zip', '-cf', fontArchive, '-C', fontDir, '.'], { windowsHide: true, encoding: 'utf8' });
  if (packed.status !== 0) throw new Error(`Cannot create the offline 7z font fixture: ${packed.stderr || packed.error}`);
  await saveConfig({ roots: [gamesRoot], locale, defaults: {
    targetLanguage: 'ko', sourceLanguage: 'ja', endpoint: 'GoogleTranslate',
  }, scanDepth: 2, externalTools: { mtoolRoot } }, dataDir);
  const index = await refreshLibrary(registry, { dataDir });
  if (index.games.length !== 3) throw new Error('The disposable game fixtures did not detect.');
  await fs.mkdir(path.dirname(screenshot), { recursive: true });
  const appDir = path.join(temp, 'app');
  await fs.mkdir(appDir);
  const packageInfo = JSON.parse(await fs.readFile('package.json', 'utf8'));
  await fs.writeFile(path.join(appDir, 'package.json'), JSON.stringify({
    name: 'indiedeck-flow-smoke', version: packageInfo.version,
    main: path.resolve('scripts/desktop-flow-bootstrap.mjs'),
  }));
  const electron = createRequire(import.meta.url)('electron');
  const child = spawn(electron, [appDir], {
    cwd: path.resolve('.'), windowsHide: true, stdio: ['ignore', 'pipe', 'inherit'],
    // A hidden window can stop producing frames. Fail this disposable run
    // instead of leaving the release job waiting indefinitely.
    timeout: 6 * 60_000,
    env: { ...process.env, INDIEDECK_HOME: dataDir, INDIEDECK_SMOKE: '1', INDIEDECK_SMOKE_FLOW: '1',
      INDIEDECK_SMOKE_ARCHIVE: archive, INDIEDECK_SMOKE_VERSION: version,
      INDIEDECK_SMOKE_FONT_ARCHIVE: fontArchive, INDIEDECK_SMOKE_FONT_ASSET: registry.fonts.source.asset,
      INDIEDECK_SMOKE_MTOOL_EXE: mtoolExecutable,
      INDIEDECK_SMOKE_GAME_EXE: path.join(gamesRoot, 'Aster Test Game', 'Game.exe'),
      INDIEDECK_GAMING_SCREENSHOT: path.join(shots, `desktop-gaming-${locale}.png`),
      INDIEDECK_SMOKE_GAME_ARCHIVE: gameArchive,
      INDIEDECK_SMOKE_GAME_ARCHIVE_V2: gameArchiveV2,
      INDIEDECK_SMOKE_STORE_LINK: storeLink,
      INDIEDECK_SMOKE_COVER: manualCover,
      INDIEDECK_STORES_SCREENSHOT: path.join(shots, `desktop-stores-${locale}.png`),
      INDIEDECK_SCAN_SMOKE_ROOT: scanContainers,
      INDIEDECK_SCAN_SCREENSHOT: path.join(shots, `desktop-scan-${locale}.png`),
      INDIEDECK_THUMBNAIL_SCREENSHOT: path.join(shots, `desktop-thumbnail-${locale}.png`),
      INDIEDECK_STORE_ARTWORK_SCREENSHOT: path.join(shots, `desktop-store-artwork-${locale}.png`),
      INDIEDECK_LIBRARY_CLASSIFICATION_SCREENSHOT: path.join(shots, `desktop-library-classification-${locale}.png`),
      INDIEDECK_FLOW_SCREENSHOT: screenshot, INDIEDECK_FLOW_PROGRESS_SCREENSHOT: progressScreenshot,
      INDIEDECK_FONT_SCREENSHOT: path.join(shots, `desktop-fonts-${locale}.png`),
      INDIEDECK_MTOOL_SCREENSHOT: path.join(shots, `desktop-mtool-${locale}.png`),
      INDIEDECK_MAINTENANCE_SCREENSHOT: path.join(shots, `desktop-maintenance-${locale}.png`),
      INDIEDECK_WRITE_GUARD_SCREENSHOT: path.join(shots, `desktop-game-write-guard-${locale}.png`),
      INDIEDECK_REINSTALL_SCREENSHOT: path.join(shots, `desktop-reinstall-${locale}.png`),
      INDIEDECK_CONFIG_COMPARISON_SCREENSHOT: path.join(shots, `desktop-config-comparison-${locale}.png`),
      INDIEDECK_SECURITY_SCREENSHOT: path.join(shots, `desktop-security-${locale}.png`),
      INDIEDECK_ARCHIVES_SCREENSHOT: path.join(shots, `desktop-archives-${locale}.png`),
      INDIEDECK_UPDATES_SCREENSHOT: path.join(shots, `desktop-updates-${locale}.png`),
      INDIEDECK_DISABLE_UPDATES: '1',
      INDIEDECK_SMOKE_SECURITY: '1',
      INDIEDECK_REGISTRY: path.resolve('registry') },
  });
  let smokeOutput = '';
  child.stdout.on('data', (chunk) => {
    process.stdout.write(chunk);
    smokeOutput = (smokeOutput + chunk.toString()).slice(-64 * 1024);
  });
  const exitCode = await new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('close', (code) => resolve(code));
  });
  if (exitCode !== 0) throw new Error(`Desktop flow failed with exit code ${exitCode}.`);
  if (smokeOutput.includes('[renderer:error]')) throw new Error('A renderer exception occurred during the desktop flow.');
  const requiredSmokeMarkers = [
    '[smoke] rendered 3 game rows', '[smoke] exact-file confirmation',
    '[smoke] duplicate translator invalidated preview and preserved conflicting settings',
    '[smoke] font opt-out', '[smoke] existing external TMP atlas', '[smoke] RPG Maker', '[smoke] ZIP → explicit product/edition grouping',
    '[smoke] launcher update mock flow',
    '[smoke] quick results',
    '[smoke] offline Steam artwork search',
    '[smoke] manual cover picker and native File drop',
    '[smoke] product artwork metadata → explicit preview',
    '[smoke] read-only candidate preview → hidden list image',
    '[smoke] gaming mode and guarded owned-game lifecycle',
    '[smoke] browser companion metadata',
    '[smoke] library keyboard focus and settings navigation',
    '[smoke] old/current options',
    '[smoke] manual dual-loader reinstall',
    '[smoke] nested manual plugin',
    '[smoke] pending save, mod switch and removal blocked install, font, cleanup and fresh actions; late reinstall refused, game unchanged and controls rechecked',
    '[smoke] settings preview and discard available, mod writes held before scanning and recovery priority rechecked',
    '[smoke] one hold notice after recheck, other priorities, cancel, game switch, reload and focusable backup log verified',
    '[smoke] fresh translator install after forced cleanup',
    '[smoke] fresh install conflict → review/cancel',
    '[smoke] fresh font scan failure',
    '[smoke] font evidence, runtime recheck and message priority verified',
    '[smoke] selected game readable during full scan',
    '[smoke] translation file access',
    '[smoke] targeted translation settings repair',
    '[smoke] live installation log retained',
    '[smoke] mocked security gates',
  ];
  if (requiredSmokeMarkers.some((marker) => !smokeOutput.includes(marker))) {
    throw new Error('Desktop exited without completing every required smoke flow.');
  }
  console.log(`[desktop-flow] ${locale} passed; screenshot: ${screenshot}`);
} finally {
  if (path.dirname(path.resolve(temp)) !== tempParent || !path.basename(temp).startsWith('indiedeck-desktop-flow-')) {
    throw new Error('Refusing to clean up a fixture directory outside the expected temporary scope.');
  }
  await fs.rm(temp, { recursive: true, force: true });
}
