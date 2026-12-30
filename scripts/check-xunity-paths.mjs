// Offline checks against the built CLI and the desktop app, with a separate
// Chromium profile. No game is launched and no download is required.
import { modListenGuard } from './fixtures/mod-ipc.mjs';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { screenshotDirectory } from './offline/screenshots.mjs';
import { spawnSync } from 'node:child_process';
import { loadRegistry, refreshLibrary, saveConfig } from '../packages/core/dist/index.js';

const locale = process.argv[2] ?? 'ko';
assert.ok(['ko', 'en'].includes(locale));
const temp = await fs.mkdtemp(path.join(os.tmpdir(), 'indiedeck-xunity-paths-'));
const dataDir = path.join(temp, 'profile');
const root = path.join(temp, 'games');
const env = { ...process.env, INDIEDECK_HOME: dataDir, INDIEDECK_DISABLE_UPDATES: '1' };
const sha = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
const contents = async (base = root) => {
  const files = (await fs.readdir(base, { recursive: true })).sort();
  return Promise.all(files.map(async rel => {
    const file = path.join(base, rel);
    const info = await fs.lstat(file);
    return [rel, info.isDirectory() ? null : [info.ino, info.mtimeMs, sha(await fs.readFile(file))]];
  }));
};
function run(program, args, extraEnv = {}, code = 0, combined = false) {
  const result = spawnSync(program, args, {
    windowsHide: true, timeout: 75_000, encoding: 'utf8', env: { ...env, ...extraEnv },
  });
  if (result.error) throw result.error;
  assert.doesNotMatch(result.stdout + result.stderr, /P9Q7|fixture-private|\[renderer:error\]/);
  assert.equal(result.status, code, result.stderr.slice(-1200));
  return combined ? result.stdout + result.stderr : result.stdout;
}

// Standalone fonts have no CLI command. Exercise the same built installer and
// a freshly detected game in the same offline sandbox as the CLI below.
async function standaloneFont() {
  const { applyPlan, detectGame, loadRegistry, resolveFontPlan, setLocale } = await import('./packages/core/dist/index.js');
  const [folder, language, mode] = process.argv.slice(1);
  setLocale(language);
  const reg = loadRegistry();
  const game = detectGame(reg, folder, { deep: true });
  const plan = resolveFontPlan(reg, game, { targetLanguage: 'ko' });
  if (plan?.purpose !== 'font' || plan.fontBundle.file !== 'arialuni_sdf_u2021' ||
      plan.steps.map(step => step.action).join(',') !== 'download,copy,config') throw new Error('Missing font plan');
  let downloads = 0;
  try {
    const result = await applyPlan(plan, { dryRun: mode === 'preview', onDownloadEvent() { downloads++; } });
    console.log(JSON.stringify({ downloads, result }));
  } catch (err) {
    console.log(JSON.stringify({ downloads, code: err.code, error: err.message }));
    process.exitCode = 1;
  }
}

async function checkInstallGuards(exe, plugin, config, ini) {
  const scope = path.join(temp, 'install-guards');
  const home = path.join(scope, 'home');
  const fresh = path.join(scope, 'new');
  const font = path.join(scope, 'font');
  const source = path.join(scope, 'NewMod.dll');
  const games = [fresh, font];
  await fs.mkdir(home, { recursive: true });
  await fs.writeFile(source, 'new fixture', { flag: 'wx' });
  for (const game of games) {
    await fs.mkdir(path.join(game, '.indiedeck'), { recursive: true });
    const files = {
      'Game.exe': exe, 'UnityPlayer.dll': 'stub', 'Game_Data/globalgamemanagers': '2021.3.16f1',
      'Game_Data/Managed/Assembly-CSharp.dll': 'stub', 'Game_Data/Managed/Unity.TextMeshPro.dll': 'TMP',
      'BepInEx/core/BepInEx.dll': Buffer.from('ProductVersion5.4.23.5', 'utf16le'),
      'BepInEx/Translation/ko/Text/manual.txt': 'fixture-private', 'Saves/slot.sav': 'manual save',
      ...(game === fresh && { 'BepInEx/plugins/Live.dll': 'on', 'BepInEx/plugins/Parked.dll.disabled': 'off' }),
      ...(game === font && { [plugin]: Buffer.from('ProductVersion5.6.1', 'utf16le'), [config]: ini }),
    };
    for (const [rel, bytes] of Object.entries(files)) {
      const file = path.join(game, rel);
      await fs.mkdir(path.dirname(file), { recursive: true });
      await fs.writeFile(file, bytes, { flag: 'wx' });
    }
  }
  const snapshot = async () => Promise.all((await fs.readdir(scope, { recursive: true })).sort().map(async rel => {
    const file = path.join(scope, rel);
    const info = await fs.lstat(file, { bigint: true });
    return [rel, info.ino, info.ctimeNs, info.mtimeNs, info.isDirectory() ? null : sha(await fs.readFile(file))];
  }));
  // Block all network and process launches before any product module loads.
  // Fail even when the product catches and translates the resulting exception.
  const offline = 'data:text/javascript,' + encodeURIComponent([
    "import cp from 'node:child_process'; import net from 'node:net'; import { syncBuiltinESMExports } from 'node:module';",
    "let attempted = false; const deny = () => { attempted = true; throw Error('unexpected install action'); };",
    "for (const key of ['spawn','spawnSync','exec','execSync','execFile','execFileSync','fork']) cp[key] = deny;",
    'net.Socket.prototype.connect = globalThis.fetch = deny;',
    modListenGuard('deny'),
    "syncBuiltinESMExports(); process.on('exit', () => { if (attempted) process.exitCode = 82; });",
  ].join('\n'));
  const child = (args, status = 0) => run(process.execPath, ['--import', offline, ...args], {
    INDIEDECK_HOME: home, HOME: home, USERPROFILE: home, GH_TOKEN: '', GITHUB_TOKEN: '',
    INDIEDECK_REGISTRY: path.resolve('registry'), INDIEDECK_LOCALES: path.resolve('locales'),
  }, status, true);
  const command = ['packages/cli/dist/index.js', '--locale', locale, '--no-color'];
  const cli = (args, status) => child([...command, ...args], status);
  const checkFont = blocked => JSON.parse(child(['--input-type=module', '-e', 'await (' + standaloneFont.toString() + ')()',
    font, locale, blocked ? 'install' : 'preview'], blocked ? 1 : 0));
  const id = 'xunity-autotranslator';
  const options = ['--translator', id, '--variant', 'bepinex', '--lang', 'ko'];
  const install = ['install', fresh, ...options, '--yes', '--allow-run'];
  const plan = ['plan', fresh, ...options];
  const mods = [['add', source], ['disable', 'Live'], ['enable', 'Parked']].map(([action, name]) =>
    ['mods', action, fresh, name, '--loader', 'bepinex5']);
  const edit = ['config', font, '--set', 'xunity.targetLanguage=en', '--yes'];
  const previews = () => {
    const [add, off, on] = mods.map(args => JSON.parse(cli([...args, '--dry-run', '--json'])));
    assert.deepEqual(add.files.map(file => file.split(path.sep).join('/')), ['BepInEx/plugins/NewMod.dll']);
    assert.equal(path.normalize(off.to), path.normalize('BepInEx/plugins/Live.dll.disabled'));
    assert.equal(path.normalize(on.to), path.normalize('BepInEx/plugins/Parked.dll'));
    const view = JSON.parse(cli([...edit, '--set=xunity.sourceLanguage=fr', '--dry-run', '--json']));
    assert.equal(view.plan.valid, true);
    assert.equal(view.result.path, config);
    assert.deepEqual(view.plan.changes.map(change => change.id), ['xunity.targetLanguage', 'xunity.sourceLanguage']);
  };
  const noWrites = result => {
    assert.deepEqual(result.filesWritten, []);
    assert.deepEqual(result.receipts, []);
    assert.equal(result.receiptStatus, 'not-run');
  };
  const preview = (versionArgs, expected) => {
    const { plan, result } = JSON.parse(cli([...install, ...versionArgs, '--json', '--dry-run']));
    assert.equal(plan.translatorId, id);
    assert.equal(plan.version, expected);
    assert.equal(plan.fontBundle.file, 'arialuni_sdf_u2021');
    assert.ok(plan.steps.some(step => step.action === 'download'));
    noWrites(result);
    const check = checkFont(false);
    assert.equal(check.downloads, 0);
    noWrites(check.result);
  };
  const catalog = JSON.parse(await fs.readFile(path.resolve('locales', locale + '.json'), 'utf8'));
  const version = JSON.parse(await fs.readFile('packages/cli/package.json', 'utf8')).version;
  const initial = await snapshot();
  for (const args of [['--version'], ['-v'], [...install, '--version'], ['--version=5.6.0', ...install],
    ['--version', '5.6.0', ...install]]) {
    assert.equal(cli(args).trim(), version);
  }
  const usage = catalog.cli.msg.installUsage;
  assert.ok(usage);
  const selected = [...install, '--version', '5.6.0'];
  for (const args of [
    ['install'], ['install', ''], [...selected, 'extra'],
    ...[['--dry-run=false'], ['--dry-run', '--dry-run'], ['--dry-rum'], ['--unknown', 'fixture-private'],
      ['--yes'], ['--allow-run=false'], ['--variant', 'melonmod'], ['--translator', id], ['--lang', 'ja'],
      ['--from'], ['--endpoint='], ['--version=5.6.1'], ['-j'], ['--color']].map(flags => [...selected, ...flags]),
    [...install, '--version='], [...install, '--dry-run=false'],
  ]) {
    assert.deepEqual(JSON.parse(cli([...args, '--json'], 2)), { error: usage });
  }
  assert.equal(cli([...selected, '--dry-rum'], 2).trim(), usage);
  assert.deepEqual(JSON.parse(cli([...install, '--version=0.0.999', '--json'], 1)), { error: catalog.cli.msg.noViablePlan });
  preview(['--version', '5.6.0', '--from', 'ja', '--endpoint', 'GoogleTranslate', '--stable-only', '--all'], '5.6.0');
  assert.equal(JSON.parse(cli([...plan, '--json'])).installBlock, undefined);
  assert.match(cli(plan), /indiedeck install/);
  const configUsage = catalog.cli.msg.configUsage;
  assert.ok(configUsage);
  for (const flags of [
    ['--dry-run=false'], ['--dry-rum'], ['--dry-run', '--dry-run'], ['--yes'], ['--set'],
    ['--set', 'fixture-private'], ['--set', '=fixture-private'], ['--set', 'fixture-private=value'],
    ['--set', 'xunity.targetLanguage=fr'], ['--set', ' xunity.targetLanguage =fr'], ['--set', 'xunity.sourceLanguage=ja\nfixture-private'],
    ['--set=fixture-private', '--reveal'], ['--json'], ['extra'],
  ]) {
    assert.deepEqual(JSON.parse(cli([...edit, ...flags, '--json'], 2)), { error: configUsage });
  }
  assert.equal(cli(['config', font, '--set', 'fixture-private', '--reveal'], 2).trim(), configUsage);
  previews();
  assert.deepEqual(await snapshot(), initial);
  for (const [code, marker, key] of [
    ['pending', 'mod-removal.pending', 'modRemovalPending'],
    ['switch', 'mod-switch.json', 'modSwitchPending'],
    ['saving', 'config-write.pending.json', 'configPending'],
  ]) {
    const error = catalog.ui.maintenance.reason[key];
    assert.ok(error);
    const markers = games.map(game => path.join(game, '.indiedeck', marker));
    for (const file of markers) await fs.writeFile(file, 'fixture-private', { flag: 'wx' });
    const before = await snapshot();
    const review = JSON.parse(cli([...plan, '--json']));
    assert.deepEqual(review.installBlock, { code, error });
    assert.ok(review.plans.some(item => item.viable && item.translatorId === id));
    const text = cli(plan);
    assert.ok(text.includes(error));
    assert.doesNotMatch(text, /indiedeck install/);
    for (const flags of [[], ['--version', '5.6.0'], ['--dry-run']]) {
      assert.deepEqual(JSON.parse(cli([...install, ...flags, '--json'], 1)), { code, error });
    }
    assert.equal(cli(install, 1).trim(), error);
    // Simulate a new marker between CLI approval and applyPlan. Hide it
    // exactly once, then require a second real observation inside core.
    const late = file => 'data:text/javascript,' + encodeURIComponent([
      "import fs from 'node:fs/promises'; const stat = fs.lstat; let checks = 0;",
      'fs.lstat = async (file, ...args) => {',
      '  if (file === ' + JSON.stringify(file) + ' && ++checks === 1)',
      "    throw Object.assign(new Error('absent'), { code: 'ENOENT' });",
      '  return stat(file, ...args);',
      '};',
      "process.on('exit', () => { if (checks < 2) process.exitCode = 83; });",
    ].join('\n'));
    for (const args of [install, ...mods]) {
      assert.deepEqual(JSON.parse(child(['--import', late(markers[0]), ...command, ...args, '--json'], 1)), { code, error });
    }
    for (const args of [edit, ...mods]) {
      assert.deepEqual(JSON.parse(cli([...args, '--json'], 1)), { code, error });
      assert.equal(cli(args, 1).trim(), error);
    }
    assert.equal(JSON.parse(cli(['mods', 'list', fresh, '--json'])).mods.length, 2);
    if (code !== 'saving') {
      assert.deepEqual(JSON.parse(child(['--import', late(markers[1]), ...command, ...edit, '--json'], 1)), { code, error });
      previews();
    } else {
      // The interrupted INI itself is unavailable until its save is reviewed.
      for (const args of mods) assert.ok(JSON.parse(cli([...args, '--dry-run', '--json'])));
    }
    if (code === 'pending') {
      const recovery = JSON.parse(cli(['mods', 'recovery', fresh, '--json'], 1));
      assert.equal(recovery.status, 'incomplete');
      assert.equal(recovery.preview.action, 'hold');
    }
    assert.deepEqual(checkFont(true), { downloads: 0, code, error: code === 'saving' ? catalog.core.paths.interrupted : error });
    assert.deepEqual(await snapshot(), before);
    for (const file of markers) await fs.unlink(file);
    const clear = await snapshot();
    preview(['--version=5.6.1'], '5.6.1');
    previews();
    assert.deepEqual(await snapshot(), clear);
  }
}

// Both selected-host saves and save recovery require a fresh decision
// after the console prompt. Simulate an intervening marker by hiding the
// actual fixture file only until the caller approves.
function arriveAtApproval(file, answer) {
  return 'data:text/javascript,' + encodeURIComponent([
    "import fs from 'node:fs/promises'; import rl from 'node:readline'; import { syncBuiltinESMExports } from 'node:module';",
    'const stat = fs.lstat; let approved = false, checked = false;',
    'fs.lstat = async (file, ...args) => {',
    '  if (file === ' + JSON.stringify(file) + ') {',
    "    if (!approved) throw Object.assign(new Error('absent'), { code: 'ENOENT' });",
    '    checked = true;',
    '  }',
    '  return stat(file, ...args);',
    '};',
    "for (const io of [process.stdin, process.stdout]) Object.defineProperty(io, 'isTTY', {value: true});",
    'rl.createInterface = () => ({ once() {}, close() {}, question(q, done) { approved = true; done(' + JSON.stringify(answer) + '); } });',
    "syncBuiltinESMExports(); process.on('exit', () => { if (!approved || !checked) process.exitCode = 84; });",
  ].join('\n'));
}

async function checkConfigGuards(cli, backup, native) {
  const catalog = JSON.parse(await fs.readFile(path.resolve('locales', locale + '.json'), 'utf8'));
  const reasons = catalog.ui.maintenance.reason;
  const profile = await contents(dataDir);
  const before = await contents();
  const recover = [...cli, 'Jade', '--resolve-recovery', 'restore', '--locale', locale, '--no-color'];
  const host = [...cli, 'Clover', '--select-host', 'melonmod', '--set', 'xunity.targetLanguage=en', '--locale', locale, '--no-color'];
  const runCli = (args, status = 0) => run(process.execPath, args, {}, status, true);
  const marker = (name, file) => path.join(root, name, '.indiedeck', file);
  const removal = marker('Jade', 'mod-removal.pending');
  const switching = marker('Jade', 'mod-switch.json');
  for (const file of [removal, switching]) await fs.writeFile(file, 'fixture-private', { flag: 'wx' });
  for (const [code, file, error] of [
    ['switch', switching, reasons.modSwitchPending],
    ['pending', removal, reasons.modRemovalPending],
  ]) {
    const extra = marker('Clover', path.basename(file));
    await fs.writeFile(extra, 'fixture-private', { flag: 'wx' });
    const held = await contents();
    const expected = { state: 'different', target: native, backup, availability: 'busy', choices: [], blockedBy: code, code, error };
    assert.deepEqual(JSON.parse(runCli([...cli, 'Jade', '--check-recovery', '--json'])), expected);
    assert.deepEqual(JSON.parse(runCli([...recover, '--json'])), expected);
    assert.ok(runCli([...recover, '--dry-run']).includes(error));
    assert.ok(runCli(recover, 1).includes(error));
    assert.deepEqual(JSON.parse(runCli([...cli, 'Jade', '--set', 'xunity.targetLanguage=ja', '--yes', '--json'], 1)), { code, error });
    const selected = JSON.parse(runCli([...host, '--json']));
    assert.equal(selected.target, native);
    assert.equal(selected.written, false);
    assert.ok(selected.plan.valid);
    assert.ok(runCli([...host, '--dry-run']).includes(native));
    assert.equal(runCli(host, 1).trim(), error);
    assert.ok(runCli(['--import', arriveAtApproval(extra, 'melonmod'), ...host], 1).includes(error));
    if (code === 'pending') {
      assert.ok(runCli(['--import', arriveAtApproval(file, 'restore'), ...recover], 1).includes(error));
    } else {
      // The lower priority removal cannot be approved ahead of the switch.
      // Standalone recovery deliberately does not read the saved UI locale.
      const cleanup = [cli[0], 'mods', 'recovery', path.join(root, 'Jade'), '--cleanup', '--yes', '--json', '--locale', locale];
      assert.deepEqual(JSON.parse(runCli(cleanup, 1)), { code, error });
    }
    assert.deepEqual(await contents(), held);
    assert.deepEqual(await contents(dataDir), profile);
    for (const entry of [extra, file]) await fs.unlink(entry);
  }
  assert.deepEqual(await contents(), before);
  assert.deepEqual(JSON.parse(runCli([...recover, '--json'])), {
    state: 'different', target: native, backup, availability: 'ready', choices: ['keep', 'restore'],
  });
}

async function checkPaths() {
  const bep = 'BepInEx/plugins/XUnity.AutoTranslator/XUnity.AutoTranslator.Plugin.Core.dll';
  const melon = 'Mods/XUnity.AutoTranslator.Plugin.MelonMod.dll';
  const ipa = 'Plugins/XUnity.AutoTranslator.Plugin.Core.dll';
  const legacy = 'UserData/AutoTranslatorConfig.ini';
  const native = 'AutoTranslator/Config.ini';
  const bepIni = 'BepInEx/config/AutoTranslatorConfig.ini';
  const backup = '.indiedeck/backups/2026-12-29T07-05-03-123Z/' + native;
  const games = [
    ['Aster', 'matched', [bep, 'BepInEx/config/AutoTranslatorConfig.ini']],
    ['Birch', 'matched', [melon, native]],
    ['Cedar', 'matched', [ipa, 'Plugins/AutoTranslatorConfig.ini']],
    ['Clover', 'conflict', [bep, melon, 'BepInEx/config/AutoTranslatorConfig.ini', native]],
    ['Dawn', 'legacy', [melon, legacy]],
    ['Echo', 'unknown', [native]],
    ['Fir', 'missing', [ipa]],
    ['Flint', 'unsafe', [bep, 'BepInEx/config/AutoTranslatorConfig.ini']],
    ['Frost', 'interrupted', [melon, native, '.indiedeck/config-write.pending.json']],
    ['Grove', 'conflict', [melon, legacy, native]],
    ['Hazel', 'interrupted', [melon, native, backup]],
    ['Iris', 'interrupted', [melon, native]],
    ['Jade', 'interrupted', [melon, native]],
  ];
  const ini = '\uFEFF[General]\r\nLanguage=ko ; original\r\n[DeepLLegitimate]\r\nApiKey=fixture-only-P9Q7\r\n[Unmapped]\r\nOther=fixture-private\r\n';
  const reviews = [];
  const exe = Buffer.alloc(512);
  exe.writeUInt16LE(0x5a4d); exe.writeUInt32LE(0x80, 0x3c);
  exe.writeUInt32LE(0x4550, 0x80); exe.writeUInt16LE(0x8664, 0x84);
  const settings = process.argv.includes('--settings');
  const cliOnly = process.argv.includes('--cli-only') && !settings;
  if (settings || cliOnly || process.argv.includes('--install-only')) {
    await checkInstallGuards(exe, bep, bepIni, ini);
    if (!settings && !cliOnly) {
      console.log('[install] ' + locale + ' CLI and font guards, version selection and dry-run retries passed.');
      return;
    }
  }
  for (const [name, , paths] of games) {
    const files = {
      'Game.exe': exe, 'UnityPlayer.dll': 'stub', 'Game_Data/globalgamemanagers': '2021.3.16f1',
      'Game_Data/Managed/Assembly-CSharp.dll': 'stub', 'arialuni_sdf_u2021': 'preserved font',
      'AutoTranslator/Translation/ko/Text/custom.txt': 'manual translation',
      '.indiedeck/receipts/mod-fixture.json': JSON.stringify({ schemaVersion: 2, kind: 'mod', componentId: 'fixture',
        id: 'offline', gamePath: path.join(root, name), installedAt: '2026-01-01T00:00:00Z', version: '1.0.0', entries: [] }),
    };
    for (const rel of paths) files[rel] = rel.endsWith('.ini') ? ini : 'synthetic plugin';
    if (name === 'Clover') files[bepIni] = ini.replace('Language=ko', 'Language=ja').replace('fixture-only', 'different');
    if (name === 'Grove') files[legacy] = ini.replace('Language=ko', 'Language=ja');
    if (name === 'Frost') files['.indiedeck/config-write.pending.json'] = '{"backup":"fixture-private"}';
    if (name === 'Hazel') {
      files['.indiedeck/config-write.pending.json'] = JSON.stringify({ version: 1, id: crypto.randomUUID(), target: native, backup });
      files[native] = ini.slice(0, 15);
    }
    for (const [rel, bytes] of Object.entries(files)) {
      const file = path.join(root, name, rel);
      await fs.mkdir(path.dirname(file), { recursive: true });
      await fs.writeFile(file, bytes);
    }
    if (name === 'Flint') {
      await fs.link(path.join(root, name, 'BepInEx/config/AutoTranslatorConfig.ini'), path.join(root, name, 'shared.ini'));
    }
  }
  await saveConfig({ roots: [root], locale, scanOnLaunch: false, externalTools: { mtoolRoot: null },
    defaults: { targetLanguage: 'ko', sourceLanguage: 'ja', endpoint: 'GoogleTranslate' }, scanDepth: 2 }, dataDir);
  const index = await refreshLibrary(loadRegistry(), { dataDir });
  assert.equal(index.games.length, games.length);
  const cli = ['packages/cli/dist/index.js', 'config'];
  // Terminate an actual CLI writer against disposable profiles to exercise
  // cross-process trust in Electron, including a partial write and a late exit.
  const savedFiles = {};
  for (const name of ['Iris', 'Jade']) {
    const folder = path.join(root, name);
    run(process.execPath, ['--input-type=module', '-e', `
      import fs from 'node:fs/promises';
      import path from 'node:path';
      import { main } from './packages/cli/dist/index.js';
      const folder = process.argv[1], write = fs.writeFile, unlink = fs.unlink;
      fs.writeFile = async (file, data, ...args) => {
        if (path.basename(folder) === 'Iris' && typeof file?.fd === 'number' && Buffer.isBuffer(data)) {
          await write(file, data.subarray(0, 15));
          await file.sync();
          process.exit(74);
        }
        return write(file, data, ...args);
      };
      fs.unlink = async file => {
        if (file === path.join(folder, '.indiedeck/config-write.pending.json')) process.exit(74);
        return unlink(file);
      };
      process.exitCode = await main(['config', folder, '--set', 'xunity.targetLanguage=en', '--yes', '--json']);
    `, folder], {}, 74);
    const record = JSON.parse(await fs.readFile(path.join(folder, '.indiedeck/config-write.pending.json'), 'utf8'));
    savedFiles[name] = record.backup;
    assert.ok((await fs.readFile(path.join(folder, record.backup))).equals(Buffer.from(ini)));
  }
  const before = await contents();
  if (settings || cliOnly) await checkConfigGuards(cli, savedFiles.Jade, native);
  for (const [name, status] of games) {
    const output = run(process.execPath, [...cli, path.join(root, name), '--paths', '--json']);
    assert.ok(!output.includes(temp));
    const review = JSON.parse(output);
    assert.equal(review.status, status, name);
    reviews.push(review);
  }
  const human = run(process.execPath, [...cli, '--paths', 'Grove', '--locale', locale]);
  assert.ok(human.includes(native) && human.includes(legacy) && !human.includes('core.paths.'));
  assert.deepEqual(JSON.parse(run(process.execPath, [...cli, '--paths', '--json', 'Grove'])), reviews[games.findIndex(([name]) => name === 'Grove')]);
  const check = name => JSON.parse(run(process.execPath, [...cli, '--check-recovery', '--json', name]));
  assert.deepEqual(check('Aster'), { state: 'clear', availability: 'clear', choices: [] });
  assert.deepEqual(check('Frost'), { state: 'unverified', availability: 'untrusted', choices: [] });
  assert.deepEqual(check('Hazel'), { state: 'different', target: native, backup, availability: 'untrusted', choices: [] });
  for (const name of ['Iris', 'Jade']) {
    const ready = { state: 'different', target: native, backup: savedFiles[name], availability: 'ready',
      choices: name === 'Iris' ? ['restore'] : ['keep', 'restore'] };
    assert.deepEqual(check(name), ready);
    const args = [...cli, name, '--resolve-recovery', 'restore'];
    assert.deepEqual(JSON.parse(run(process.execPath, [...args, '--json'])), ready);
    assert.ok(run(process.execPath, [...args, '--dry-run']).includes(savedFiles[name]));
    run(process.execPath, args, {}, 1); // Non-interactive confirmation is never accepted.
    for (const flag of ['--yes', '--check-recovery', '--set=xunity.targetLanguage=en']) {
      assert.ok(JSON.parse(run(process.execPath, [...args, '--json', flag], {}, 1)).error);
    }
  }
  for (const name of ['Frost', 'Hazel']) {
    const rejected = run(process.execPath, [cli[0], 'uninstall', name, '--json'], {}, 1);
    assert.ok(JSON.parse(rejected).error);
  }
  const report = run(process.execPath, [...cli, 'Hazel', '--check-recovery', '--locale', locale]);
  assert.ok(report.includes(backup) && !report.includes('core.paths.') && !report.includes(temp));
  for (const flag of ['--set=xunity.targetLanguage=en', '--reveal', '--compare-paths', '--paths', '--check-recovery']) {
    assert.ok(JSON.parse(run(process.execPath, [...cli, 'Hazel', '--check-recovery', '--json', flag], {}, 1)).error);
  }
  for (const flags of [['--set', 'xunity.targetLanguage=en'], ['--reveal'], ['--expert'], ['--providers'], ['--paths']]) {
    const error = run(process.execPath, [...cli, 'Aster', '--paths', '--json', ...flags], {}, 1);
    assert.ok(JSON.parse(error).error);
  }
  const edit = ['--set', 'xunity.targetLanguage=en', '--json'];
  for (const [host, target, other, original] of [['melonmod', native, bepIni, 'ko'], ['bepinex', bepIni, native, 'ja']]) {
    const args = [...cli, 'Clover', '--select-host', host];
    const metadata = { host, target, preserved: [other], written: false };
    assert.deepEqual(JSON.parse(run(process.execPath, [...args, '--json'])), metadata);
    const { plan, ...display } = JSON.parse(run(process.execPath, [...args, ...edit]));
    assert.deepEqual(display, metadata);
    assert.equal(plan.valid, true);
    assert.deepEqual(plan.changes.map(item => [item.from, item.to]), [[original, 'en']]);
    assert.doesNotMatch(JSON.stringify(plan), /ApiKey|Unmapped|DeepLLegitimate|patch/);
    const text = run(process.execPath, [...args, '--locale', locale, '--set', 'xunity.targetLanguage=en', '--dry-run']);
    assert.ok(text.includes(target) && text.includes(other) && !text.includes('core.paths.'));
    run(process.execPath, [...args, '--set', 'xunity.targetLanguage=en'], {}, 1);
  }
  for (const extra of [['--yes'], ['--select-host', 'bepinex'], ['--paths'], ['--reveal'], ['--check-recovery'],
    ['--set', 'provider:DeepLTranslateLegitimate:ApiKey=ignored'], ['--set', 'xunity.enableUIResizing=True']]) {
    const args = [...cli, 'Clover', '--select-host', 'melonmod', '--json', ...extra];
    assert.ok(JSON.parse(run(process.execPath, args, {}, 1)).error);
  }
  for (const [name, difference] of [['Dawn', 'absent'], ['Grove', 'different']]) {
    const comparison = JSON.parse(run(process.execPath, [...cli, name, '--compare-paths', '--json']));
    assert.equal(comparison.previousPath, legacy);
    assert.equal(comparison.expectedPath, native);
    assert.deepEqual(comparison.changes.map(item => [item.id, item.difference]), [['xunity.targetLanguage', difference]]);
    assert.doesNotMatch(JSON.stringify(comparison), /ApiKey|Unmapped|DeepLLegitimate|"(ko|ja)"/);
  }
  for (const args of [['Clover'], ['Grove', '--paths'], ['Grove', '--reveal'], ['Grove', '--set', 'xunity.targetLanguage=ja']]) {
    assert.ok(JSON.parse(run(process.execPath, [...cli, ...args, '--compare-paths', '--json'], {}, 1)).error);
  }
  for (const [name, status] of games) {
    const args = [...cli, name, ...edit];
    if (status === 'matched' || status === 'missing') {
      const preview = JSON.parse(run(process.execPath, [...args, '--dry-run']));
      assert.equal(preview.result.path, reviews[games.findIndex(entry => entry[0] === name)].expectedPath);
    } else {
      assert.ok(JSON.parse(run(process.execPath, args, {}, 1)).error);
    }
  }
  assert.deepEqual(await contents(), before);
  console.log('[paths] CLI JSON, text, rejected options and unchanged fixture bytes passed');
  if (cliOnly) return;
  const shots = screenshotDirectory(process.env.INDIEDECK_CHECK_SCREENSHOTS);
  await fs.mkdir(shots, { recursive: true });
  const electron = createRequire(import.meta.url)('electron');
  const output = run(electron, ['packages/desktop'], {
    INDIEDECK_SMOKE: '1', INDIEDECK_SMOKE_PATHS: '1', INDIEDECK_SMOKE_FLOW: '0', INDIEDECK_SMOKE_SETTINGS: '0',
    INDIEDECK_SCREENSHOT: path.join(shots, 'xunity-recovery-' + locale + '.png'),
    INDIEDECK_SCREENSHOT_SELECTOR: '.cfg-path-review',
  });
  const line = output.split(/\r?\n/).find(text => text.startsWith('[smoke] XUnity paths '));
  assert.ok(line, 'Missing path review from desktop');
  assert.deepEqual(JSON.parse(line.slice('[smoke] XUnity paths '.length)), reviews);
  assert.deepEqual(await contents(), before);
  console.log('[paths] ' + locale + ' desktop and CLI agree on all ' + games.length + ' fixtures. Game trees unchanged.');
  if (process.argv.includes('--settings')) {
    const update = run(electron, ['packages/desktop'], {
      INDIEDECK_SMOKE: '1', INDIEDECK_SMOKE_PATHS: '1', INDIEDECK_SMOKE_FLOW: '0',
      INDIEDECK_SMOKE_SETTINGS: '1', INDIEDECK_SCREENSHOT: '',
      INDIEDECK_SELECTION_SHOT: path.join(shots, 'xunity-selection-' + locale + '.png'),
    });
    assert.ok(update.includes('[smoke] Preview and approved save passed'));
    assert.ok(update.includes('[smoke] Approved recovery restored Iris and kept Jade'));
    assert.ok(update.includes('[smoke] Clover selection, cancellation and save passed'));
    const saved = JSON.parse(run(process.execPath, [...cli, 'Cedar', ...edit, '--yes']));
    assert.equal(saved.result.path, 'Plugins/AutoTranslatorConfig.ini');
    const after = await contents();
    const targets = new Set(['Birch/' + native, 'Cedar/' + saved.result.path, 'Clover/' + native]);
    const untouched = rows => rows.filter(([rel]) => {
      const file = rel.split(path.sep).join('/');
      if (file === 'Iris/' + native || /^Iris\/.indiedeck\/backups\//.test(file) ||
          /^(Iris|Jade)\/.indiedeck\/config-write.pending.json$/.test(file)) return false;
      return !targets.has(file) && !/^(Birch|Cedar|Clover)\/.indiedeck\/backups(\/|$)/.test(file);
    });
    assert.deepEqual(untouched(after), untouched(before));
    for (const name of ['Iris', 'Jade']) {
      assert.equal(check(name).state, 'clear');
      assert.equal(await fs.readFile(path.join(root, name, native), 'utf8'),
        name === 'Iris' ? ini : ini.replace('Language=ko', 'Language=en'));
      assert.equal(await fs.readFile(path.join(root, name, savedFiles[name]), 'utf8'), ini);
    }
    const copies = after.filter(([rel]) => rel.split(path.sep).join('/').startsWith('Iris/.indiedeck/backups/') &&
      rel.split(path.sep).join('/').endsWith('/' + native));
    assert.equal(copies.length, 2);
    const retained = copies.find(([rel]) => rel.split(path.sep).join('/') !== 'Iris/' + savedFiles.Iris);
    assert.ok(retained && (await fs.readFile(path.join(root, retained[0]))).equals(Buffer.from(ini).subarray(0, 15)));
    console.log('[recovery] Cancel, confirmed restore and keep verified with all three original files preserved.');
    for (const target of targets) {
      const [game, ...parts] = target.split('/');
      const backups = after.filter(([rel]) => rel.split(path.sep).join('/').startsWith(game + '/.indiedeck/backups/') &&
        rel.split(path.sep).join('/').endsWith('/' + parts.join('/')));
      assert.equal(backups.length, 1);
      assert.ok((await fs.readFile(path.join(root, backups[0][0]))).equals(Buffer.from(ini)));
      assert.ok((await fs.readFile(path.join(root, target))).equals(Buffer.from(ini.replace('Language=ko', 'Language=en'))));
    }
    console.log('[settings] MelonMod UI and IPA CLI saved only reviewed files, with exact backups.');
    console.log('[selection] Dual-host fixture verified. Only the approved MelonMod INI and its backup changed.');
  }
}

try {
  await checkPaths();
} finally {
  assert.equal(path.dirname(temp), path.resolve(os.tmpdir()));
  assert.match(path.basename(temp), /^indiedeck-xunity-paths-[a-zA-Z0-9]+$/);
  await fs.rm(temp, { recursive: true, force: true, maxRetries: 3 });
}
