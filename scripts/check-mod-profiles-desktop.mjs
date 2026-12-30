// After building: node --experimental-strip-types scripts/check-mod-profiles-desktop.mjs ko (or en).
// Only an approved switch and recovery may change the seeded games. Verify
// the affected files and compare every unrelated file with its initial state.
import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import { createRequire, syncBuiltinESMExports } from 'node:module';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { saveScreenshot } from './offline/screenshots.mjs';
import { setTimeout as pause } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

const base = fileURLToPath(new URL('..', import.meta.url));
const prefix = /^indiedeck-mod-profiles-[a-zA-Z0-9]+$/;
const games = ['Aster', 'Birch', 'Cinder', 'Dawn', 'Ember', 'Frost', 'Glade'];
const privateText = 'fixture-private-description';
const privateLocation = 'fixture-private-location';
const names = {
  ko: { past: '기본 구성', current: '함께 쓰는 모드', concurrent: '별도 저장' },
  en: { past: 'Base profile', current: 'Both mods', concurrent: 'Separate save' },
};
const bep = 'BepInEx/plugins/Same.dll', melon = 'Mods/Same.dll';
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');

function fakeExe() {
  const exe = Buffer.alloc(512);
  exe.writeUInt16LE(0x5a4d); exe.writeUInt32LE(0x80, 0x3c);
  exe.writeUInt32LE(0x4550, 0x80); exe.writeUInt16LE(0x8664, 0x84);
  return exe;
}

function seedGame(dir, disabled) {
  writeFiles(dir, {
    'Game.exe': fakeExe(), 'UnityPlayer.dll': 'fixture', 'Game_Data/globalgamemanagers': '2021.3.16f1',
    'Game_Data/Managed/Assembly-CSharp.dll': 'fixture',
    'BepInEx/core/BepInEx.dll': 'fixture loader 1', 'MelonLoader/net35/MelonLoader.dll': 'fixture loader 2',
    [bep]: 'BepInEx sample', [melon + (disabled ? '.disabled' : '')]: 'MelonLoader sample',
  });
}

function seedGodot(dir, mods) {
  const files = {
    'Game.exe': fakeExe(), 'Game.pck': Buffer.concat([Buffer.from('GDPC'), Buffer.alloc(16)]),
    'GDWeave/core/GDWeave.dll': 'fixture loader',
  };
  for (const [folder, Id, Dependencies = []] of mods) {
    files['GDWeave/mods/' + folder + '/manifest.json'] = JSON.stringify({
      Id, Dependencies, Description: privateText + ' X:\\' + privateLocation + '\\private.txt',
    });
  }
  writeFiles(dir, files);
}

function writeFiles(dir, files) {
  for (const [relative, bytes] of Object.entries(files)) {
    const file = path.join(dir, relative);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, bytes);
  }
}

function recordMod(dir, name, relative) {
  writeFiles(dir, {
    ['.indiedeck/receipts/mod-' + name + '.json']: JSON.stringify({
      id: name, componentId: name, kind: 'mod', schemaVersion: 2, version: '1.2.0',
      gamePath: dir, installedAt: new Date(0).toISOString(),
      entries: [{ path: relative, operation: 'create', sha256: sha256(fs.readFileSync(path.join(dir, relative))) }],
    }),
  });
}

function checkPrivate(text) {
  for (const marker of [privateText, privateLocation]) {
    assert.ok(!text.includes(marker), 'Unexpected manifest data outside the game');
  }
}

function snapshot(root) {
  return fs.readdirSync(root, { recursive: true, encoding: 'utf8' }).sort().map(relative => {
    const file = path.join(root, relative);
    const stat = fs.lstatSync(file, { bigint: true });
    assert.ok(!stat.isSymbolicLink());
    return [relative, stat.ino, stat.mtimeNs, stat.ctimeNs, stat.isFile() ? fs.readFileSync(file) : null];
  });
}

function verifySwitch(library, before, recovered = false) {
  const inactive = path.join('Ember', bep + '.disabled');
  const active = path.join('Ember', bep);
  const bytes = before.find(row => row[0] === inactive)?.[4];
  assert.ok(bytes?.length);
  const after = snapshot(library);
  assert.ok(!after.some(row => row[0] === inactive));
  assert.deepEqual(after.find(row => row[0] === active)?.[4], bytes);
  // Creating the reservation and moving the DLL change their parent
  // directories' timestamps. Their identities must still match.
  const parents = new Set([path.dirname(active), path.join('Ember', '.indiedeck')]);
  if (recovered) {
    for (const rel of ['.indiedeck', 'GDWeave/mods', 'GDWeave/mods.disabled', 'GDWeave/mods/A']) {
      parents.add(path.join('Glade', rel));
    }
  }
  const other = (entries, omit) => entries.filter(row => row[0] !== omit)
    .map(row => parents.has(row[0]) ? [row[0], row[1], row[4]] : row);
  assert.deepEqual(other(after, active), other(before, inactive));
}

function verifyBackup(home, managed, recoveryId) {
  const storage = path.join(home, 'mod-switches');
  const rows = snapshot(storage).filter(([file]) => file !== recoveryId && file !== recoveryId + '.json'
    && !file.startsWith(recoveryId + path.sep));
  const copies = rows.filter(row => row[0].endsWith('.bak'));
  assert.equal(copies.length, 1, 'Back up only the approved BepInEx DLL');
  assert.deepEqual(copies[0][4], managed);
  const records = rows.filter(row => row[0].endsWith('.json'));
  assert.equal(records.length, 1);
  const text = records[0][4].toString('utf8');
  checkPrivate(text);
  const { body } = JSON.parse(text);
  assert.deepEqual(body.items.map(item => [item.loaderId, item.name, item.copies]),
    [['bepinex5', 'Same.dll', [sha256(managed)]]]);
  assert.equal(fs.readFileSync(path.join(storage, path.dirname(copies[0][0]), 'closed'), 'utf8'), 'applied');
  assert.equal(fs.readFileSync(path.join(storage, recoveryId, 'closed'), 'utf8'), 'recovered');
}

async function launch(locale) {
  assert.ok(['ko', 'en'].includes(locale));
  const { detectGame, loadRegistry, refreshLibrary, runModProfiles, saveConfig } = await import('../packages/core/dist/index.js');
  // Build inert CLI metadata in the Node parent only. Electron never loads TypeScript.
  const { makeBepDll } = await import('../packages/core/test/fixtures/bepinex-dll.ts');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'indiedeck-mod-profiles-'));
  const original = fs.lstatSync(root);
  const home = path.join(root, 'home'), library = path.join(root, 'games');
  try {
    const dirs = games.map(name => path.join(library, name));
    seedGame(dirs[0], true);
    seedGame(dirs[1], true);
    seedGodot(dirs[2], [['Alpha', 'Alpha', ['Beta']], ['Beta', 'Beta']]);
    seedGodot(dirs[3], [
      ['CopyOne', 'Shared'], ['CopyTwo', 'Shared'], ['Orphan', 'Orphan', ['Missing']],
      ['Left', 'Left', ['Right']], ['Right', 'Right', ['Left']],
    ]);
    // Both loaders have Same.dll. Only BepInEx has recorded ownership and
    // a complete plugin declaration, so only its state may be proposed.
    seedGame(dirs[4], true);
    const managed = makeBepDll([{ id: 'org.example.Ember', version: '1.2.0', requires: [], conflicts: [] }],
      { displayName: privateText });
    writeFiles(dirs[4], {
      [bep]: managed,
      'BepInEx/config/User.ini': '[User]\nStyle=' + privateText,
      'BepInEx/Translation/ko/Text/manual.txt': 'example=' + privateText,
      'Game_Data/Saves/slot.sav': privateText,
    });
    recordMod(dirs[4], 'Ember', bep);
    // A managed provider may be eligible on disk, but restoring it alone
    // would leave its manually installed dependency disabled.
    seedGodot(dirs[5], [['Lens', 'Lens', ['Helper']], ['Helper', 'Helper']]);
    recordMod(dirs[5], 'Lens', 'GDWeave/mods/Lens/manifest.json');
    const glade = dirs[6];
    seedGodot(glade, [['A', 'A'], ['B', 'B']]);
    for (const id of ['A', 'B']) recordMod(glade, id, 'GDWeave/mods/' + id + '/manifest.json');
    writeFiles(glade, { 'saves/user.dat': privateText, 'translations/manual.txt': privateText });
    const folder = (mod, active) => path.join(glade, 'GDWeave', active ? 'mods' : 'mods.disabled', mod);
    fs.mkdirSync(path.dirname(folder('A', false)));
    fs.renameSync(folder('A', true), folder('A', false));
    await saveConfig({ roots: [library], locale, scanDepth: 2, scanOnLaunch: false, externalTools: { mtoolRoot: null },
      defaults: { targetLanguage: 'ko', sourceLanguage: 'ja', endpoint: 'GoogleTranslate' } }, home);
    const registry = loadRegistry();
    const first = detectGame(registry, dirs[0]);
    assert.equal(first.engineId, 'unity');
    const preview = await runModProfiles(registry, first, { action: 'preview' }, home);
    assert.ok(preview.ok && preview.canSave, 'Different loaders can host identically named files');
    const past = await runModProfiles(registry, first, {
      action: 'save', name: names[locale].past, revision: preview.revision,
    }, home);
    assert.ok(past.ok && past.profiles[0].total === 2 && past.profiles[0].enabled === 1);
    // Seed another profile before disabling its dependency in the fixture.
    const godot = detectGame(registry, dirs[2]);
    assert.equal(godot.engineId, 'godot');
    assert.ok(godot.installedLoaders.some(loader => loader.loaderId === 'gdweave'));
    const baseline = await runModProfiles(registry, godot, { action: 'preview' }, home);
    assert.ok(baseline.ok && baseline.canSave);
    assert.deepEqual(baseline.dependencies.current.issues, []);
    const saved = await runModProfiles(registry, godot, {
      action: 'save', name: names[locale].past, revision: baseline.revision,
    }, home);
    assert.ok(saved.ok && saved.profiles[0].total === 2 && saved.profiles[0].enabled === 2);
    checkPrivate(JSON.stringify([baseline, saved]));
    const mixed = detectGame(registry, dirs[4]);
    const observed = await runModProfiles(registry, mixed, { action: 'preview' }, home);
    assert.ok(observed.ok && observed.canSave);
    assert.equal(observed.rows.find(row => row.file === bep)?.owner, 'verified');
    const recorded = await runModProfiles(registry, mixed, {
      action: 'save', name: names[locale].past, revision: observed.revision,
    }, home);
    assert.ok(recorded.ok && recorded.profiles[0].enabled === 1);
    const frost = detectGame(registry, dirs[5]);
    const linked = await runModProfiles(registry, frost, { action: 'preview' }, home);
    assert.ok(linked.ok && linked.canSave);
    assert.equal(linked.rows.find(row => row.name === 'Lens')?.owner, 'verified');
    assert.equal(linked.dependencies.current.total, 0);
    const full = await runModProfiles(registry, frost, {
      action: 'save', name: names[locale].past, revision: linked.revision,
    }, home);
    assert.ok(full.ok && full.profiles[0].enabled === 2);
    const pair = detectGame(registry, glade);
    const pairView = await runModProfiles(registry, pair, { action: 'preview' }, home);
    assert.ok(pairView.ok && pairView.canSave);
    const pairSaved = await runModProfiles(registry, pair, {
      action: 'save', name: names[locale].past, revision: pairView.revision,
    }, home);
    assert.ok(pairSaved.ok && pairSaved.profiles[0].enabled === 1);
    for (const reply of [preview, past, baseline, saved, observed, recorded, linked, full, pairView, pairSaved]) {
      assert.equal(reply.transition, undefined, 'Transition plans are limited to comparisons');
      checkPrivate(JSON.stringify(reply));
    }
    // The fixtures now diverge from the recorded profiles.
    fs.renameSync(path.join(dirs[0], melon + '.disabled'), path.join(dirs[0], melon));
    fs.mkdirSync(path.join(dirs[2], 'GDWeave/mods.disabled'));
    fs.renameSync(path.join(dirs[2], 'GDWeave/mods/Beta'), path.join(dirs[2], 'GDWeave/mods.disabled/Beta'));
    fs.renameSync(path.join(dirs[4], bep), path.join(dirs[4], bep + '.disabled'));
    fs.renameSync(path.join(dirs[4], melon + '.disabled'), path.join(dirs[4], melon));
    fs.mkdirSync(path.join(dirs[5], 'GDWeave/mods.disabled'));
    for (const folder of ['Lens', 'Helper']) {
      fs.renameSync(path.join(dirs[5], 'GDWeave/mods', folder), path.join(dirs[5], 'GDWeave/mods.disabled', folder));
    }
    fs.renameSync(folder('A', false), folder('A', true));
    fs.renameSync(folder('B', true), folder('B', false));
    const index = await refreshLibrary(registry, { dataDir: home });
    assert.deepEqual(index.games.map(game => game.path).sort(), dirs);
    const preserved = snapshot(library);
    const config = path.join(home, 'config.json');
    const initial = fs.readFileSync(config);
    const { version } = JSON.parse(fs.readFileSync(path.join(base, 'package.json'), 'utf8'));
    fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({
      name: 'indiedeck-mod-profiles-smoke', version, main: fileURLToPath(import.meta.url),
    }));
    fs.mkdirSync(path.join(base, 'out'), { recursive: true });
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
      /^(SystemRoot|windir|TEMP|TMP|TMPDIR|PATH|ComSpec|PATHEXT|SystemDrive|LANG|DISPLAY|XAUTHORITY|INDIEDECK_CHECK_SCREENSHOTS)$/i.test(key)));
    // Exit a separate, fixture-only Node process after the first folder
    // move but before its progress note. Electron gets no injected state.
    const plan = await runModProfiles(registry, pair, { action: 'compare', name: names[locale].past }, home);
    assert.ok(plan.ok && plan.transition.canApply && plan.transition.steps.length === 2);
    fs.writeFileSync(path.join(root, '.fixture'), String(process.pid));
    const worker = path.join(base, 'packages/core/test/fixtures/mod-switch-crash.ts');
    const stopped = childProcess.spawnSync(process.execPath, ['--experimental-strip-types', worker, '--crash-switch',
      'apply', 'after-1', plan.transition.revision, names[locale].past], {
      cwd: root, windowsHide: true, timeout: 25000, encoding: 'utf8',
      env: { ...env, HOME: home, USERPROFILE: home, INDIEDECK_HOME: home, INDIEDECK_DISABLE_UPDATES: '1' },
    });
    if (stopped.error) throw stopped.error;
    assert.equal(stopped.status, 86, stopped.stderr + stopped.stdout);
    const recoveryId = fs.readFileSync(path.join(glade, '.indiedeck/mod-switch.json'), 'utf8');
    assert.match(recoveryId, /^[a-f0-9]{64}$/);
    assert.ok(fs.existsSync(folder('A', false)) && fs.existsSync(folder('B', false)));
    const result = childProcess.spawnSync(createRequire(import.meta.url)('electron'), [root], {
      cwd: base, windowsHide: true, timeout: 90000, encoding: 'utf8',
      env: { ...env, HOME: home, USERPROFILE: home, APPDATA: home, LOCALAPPDATA: home, INDIEDECK_HOME: home,
        INDIEDECK_SMOKE: '1', INDIEDECK_SMOKE_SECURITY: '1', INDIEDECK_DISABLE_UPDATES: '1' },
    });
    if (result.error) throw result.error;
    const output = result.stdout + result.stderr;
    checkPrivate(output);
    if (result.status !== 0 || !output.includes('[mod-profiles] passed')) throw new Error(output.slice(-1900));
    verifySwitch(library, preserved, true);
    verifyBackup(home, managed, recoveryId);
    assert.deepEqual(fs.readFileSync(config), initial);
    const catalog = path.join(home, 'mod-profiles');
    for (const name of fs.readdirSync(catalog).filter(file => file.endsWith('.json'))) {
      checkPrivate(fs.readFileSync(path.join(catalog, name), 'utf8'));
    }
    console.log('[mod-profiles] ' + locale + ' passed. Dependency gates, cancellation, scanned switch, crash recovery and game isolation verified.');
  } finally {
    const current = fs.lstatSync(root);
    assert.equal(path.dirname(root), path.resolve(os.tmpdir()));
    assert.match(path.basename(root), prefix);
    assert.ok(current.isDirectory() && !current.isSymbolicLink() && current.ino === original.ino && current.dev === original.dev);
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 });
  }
}

async function check({ app }) {
  const home = process.env.INDIEDECK_HOME;
  const root = path.dirname(home);
  assert.equal(process.env.INDIEDECK_SMOKE, '1');
  assert.equal(process.env.INDIEDECK_SMOKE_SECURITY, '1');
  assert.equal(path.dirname(root), path.resolve(os.tmpdir()));
  assert.match(path.basename(root), prefix);
  assert.equal(path.basename(home), 'home');
  const config = JSON.parse(fs.readFileSync(path.join(home, 'config.json'), 'utf8'));
  const libraryDir = path.join(root, 'games');
  assert.deepEqual(config.roots, [libraryDir]);
  assert.equal(config.scanOnLaunch, false);
  const locale = config.locale;
  assert.ok(['ko', 'en'].includes(locale));
  const { past, current, concurrent } = names[locale];
  const library = JSON.parse(fs.readFileSync(path.join(home, 'library.json'), 'utf8'));
  assert.deepEqual(library.games.map(game => game.path).sort(), games.map(name => path.join(libraryDir, name)));
  const initialGames = snapshot(libraryDir);
  const switches = path.join(home, 'mod-switches');
  const initialRecords = snapshot(switches);
  const profile = path.join(home, 'electron-profile');
  fs.mkdirSync(profile);
  app.setPath('userData', profile);
  app.setPath('sessionData', profile);
  for (const flag of ['disable-background-networking', 'disable-background-timer-throttling', 'disable-renderer-backgrounding']) {
    app.commandLine.appendSwitch(flag);
  }
  app.commandLine.appendSwitch('force-device-scale-factor', '1.5');
  let denied = 0;
  const deny = () => { denied++; throw Error('Unexpected network or external process'); };
  http.request = http.get = https.request = https.get = globalThis.fetch = net.createConnection = net.connect = deny;
  childProcess.ChildProcess.prototype.spawn = deny;
  for (const name of ['spawn', 'spawnSync', 'exec', 'execSync', 'execFile', 'execFileSync', 'fork']) childProcess[name] = deny;
  syncBuiltinESMExports();
  const created = new Promise(resolve => app.once('browser-window-created', (_, win) => {
    // Main has selected the offline security scanner. This script drives the renderer.
    delete process.env.INDIEDECK_SMOKE;
    win.show = () => {};
    win.webContents.setBackgroundThrottling(false);
    win.webContents.once('did-finish-load', () => resolve(win));
  }));
  await import('../packages/desktop/dist/main.js');
  const win = await created;
  win.setSize(1440, 1180);
  const execute = code => win.webContents.executeJavaScript(
    '(async()=>{const {state}=await import("./store.js");const $=id=>document.getElementById("modProfiles"+id);' +
    'const run=command=>window.indiedeck.modProfiles.run(state.selected,command);' + code + '})()');
  const until = async expression => {
    for (let i = 0; i < 150; i++) {
      if (await execute('return ' + expression)) return;
      await pause(40);
    }
    throw Error('Timeout at ' + expression + ', state=' + await execute('return $("Status")?.dataset.state') + ', denied=' + denied);
  };
  const click = async id => {
    const target = '$(' + JSON.stringify(id) + ')';
    await until('!!' + target + '?.getClientRects().length && !' + target + '.disabled');
    await execute(target + '.click()');
  };
  const input = (id, value) => execute('const f=$(' + JSON.stringify(id) + ');f.value=' + JSON.stringify(value) +
    ";f.dispatchEvent(new Event(f.tagName==='SELECT'?'change':'input',{bubbles:true}))");
  const expect = state => until('$("Status")?.dataset.state===' + JSON.stringify(state));
  const capture = async (id = 'Panel', filename = 'mod-profiles') => {
    const rect = await execute([
      'const panel=$(' + JSON.stringify(id) + ');panel.scrollIntoView({block:"center"});',
      'await document.fonts.ready;await new Promise(done=>requestAnimationFrame(()=>requestAnimationFrame(done)));',
      'const box=panel.getBoundingClientRect();const detail=document.getElementById("detail");',
      'const sticky=detail.querySelector(".detail-sticky");',
      'const modal=panel.matches("dialog");',
      'const top=modal?0:(sticky??detail).getBoundingClientRect()[sticky?"bottom":"top"];',
      'const bottom=modal?innerHeight:detail.getBoundingClientRect().bottom;',
      'if(box.top<top||box.bottom>bottom+1||panel.scrollWidth>panel.clientWidth+1)throw Error("Clipped panel");',
      'return {x:Math.floor(box.x),y:Math.floor(box.y),width:Math.ceil(box.width),height:Math.ceil(box.height)};',
    ].join(''));
    const image = await win.webContents.capturePage(rect, { stayHidden: true, stayAwake: true });
    assert.ok(!image.isEmpty());
    saveScreenshot(filename + '-' + locale + '.png', image.toPNG());
  };
  const list = async (...expected) => {
    const result = await execute('return run({action:"list"})');
    assert.ok(result.ok);
    assert.equal(result.transition, undefined);
    assert.deepEqual(result.profiles.map(item => [item.name, item.total, item.enabled]).sort(),
      expected.map(([name, count]) => [name, 2, count]).sort());
    return result.catalogRevision;
  };
  const open = async game => {
    await until("document.body.dataset.libraryState==='ready' && state.games.length===" + games.length);
    const target = 'state.games.find(item=>item.name===' + JSON.stringify(game) + ').id';
    await execute('const id=' + target + ';[...document.querySelectorAll("#gameList .game")].find(row=>row.dataset.gameId===id).click()');
    await until('state.detail?.profile.id===' + target + ' && state.selected===' + target + ' && !!$("Panel")');
    assert.equal(await execute('return document.documentElement.lang'), locale);
    await execute('if(!$("Panel").open)$("Panel").querySelector("summary").click()');
    await expect('list');
    assert.ok(await execute('return $("Panel").open && !$("Panel").textContent.includes("ui.modProfiles.")'));
  };
  const save = async enabled => {
    await click('Inspect');
    await expect('preview');
    const summary = await execute('return {...$("Summary").dataset}');
    assert.equal(summary.canSave, 'true');
    assert.equal(summary.total, '2');
    assert.equal(summary.enabled, String(enabled));
    if (enabled === 2) {
      await input('Name', past);
      await expect('exists');
      assert.ok(await execute('return $("Save").disabled && $("Name").getAttribute("aria-invalid")==="true"'));
    }
    await input('Name', current);
    await click('Save');
    await expect('save');
  };
  const compare = async (name, different = false) => {
    await input('Select', name);
    assert.equal(await execute('return $("Select").value'), name);
    await click('Compare');
    await expect('compare');
    const summary = await execute('return {...$("Summary").dataset}');
    assert.equal(summary.canSave, 'true');
    assert.equal(summary.differences, different ? '1' : '0');
    assert.equal(summary.same, different ? '1' : '2');
    const rows = await execute('return [...$("Rows").querySelectorAll(".mp-row")].map(row=>[row.dataset.status,row.dataset.owner])');
    assert.deepEqual(rows.sort(), [[different ? 'disable' : 'same', 'user'], ['same', 'user']]);
    const result = await execute('return run({action:"compare",name:' + JSON.stringify(name) + '})');
    assert.ok(result.ok);
    const currentGame = await execute('return state.detail.profile.name');
    const enabled = currentGame === games[0];
    assert.deepEqual(result.rows.map(row => [row.loaderId, row.file, row.enabled, row.savedEnabled, row.status]).sort(), [
      ['bepinex5', bep, true, true, 'same'],
      ['melonloader', melon + (enabled ? '' : '.disabled'), enabled, enabled && !different, different ? 'disable' : 'same'],
    ]);
    if (different) {
      assert.deepEqual(result.transition.steps, []);
      assert.deepEqual(result.transition.excluded,
        [{ row: result.rows.findIndex(row => row.file === melon), reason: 'user' }]);
      assert.deepEqual(result.transition.dependencies, result.dependencies.current);
      assert.ok(await execute('return $("Transition").dataset.steps==="0" && $("Transition").dataset.excluded==="1"'));
    }
  };
  const confirmation = async action => {
    await click(action);
    await until('$("Confirm")?.open && document.activeElement===$("Cancel")');
    assert.ok(await execute('return $("Confirm").textContent.includes($("Select").value)'));
  };
  const finish = async result => {
    await click(result ? 'Apply' : 'Cancel');
    await until('!$("Confirm")?.open');
    if (result) await expect(result);
  };
  const dependencies = async (command, expected) => {
    const result = await execute('return run(' + JSON.stringify(command) + ')');
    assert.ok(result.ok && result.dependencies);
    if (command.action !== 'compare') {
      assert.equal(result.transition, undefined);
      assert.ok(await execute('return !$("Transition")'));
    }
    const data = JSON.stringify(result);
    checkPrivate(data);
    assert.ok(!data.includes(path.basename(root)), 'Absolute fixture path in IPC reply');
    assert.ok(await execute('return $("Dependencies") && !$("Dependencies").open'));
    await execute('$("Dependencies").querySelector("summary").click()');
    await until('$("Dependencies").open');
    const panel = await execute('return $("Panel").outerHTML');
    checkPrivate(panel);
    assert.ok(!panel.includes(path.basename(root)) && !panel.includes('ui.modProfiles.'));
    const rendered = await execute([
      'return [...$("Dependencies").querySelectorAll("[data-scope]")].map(s=>({',
      '...s.dataset,issues:[...s.querySelectorAll("[data-issue]")].map(row=>row.dataset.issue).sort()',
      '}))',
    ].join(''));
    assert.deepEqual(rendered.map(r => r.scope), Object.keys(expected));
    for (const report of rendered) {
      const observation = result.dependencies[report.scope];
      const kinds = expected[report.scope];
      assert.deepEqual(observation.issues.map(issue => issue.kind).sort(), kinds);
      assert.equal(observation.total, kinds.length);
      assert.equal(observation.unchecked, 0);
      assert.deepEqual(report.issues, kinds);
      assert.equal(report.total, String(kinds.length));
      assert.equal(report.unchecked, '0');
      assert.equal(report.plugins, String(observation.plugins));
    }
    return result;
  };
  const showTransition = async (result, filename) => {
    const { steps, excluded, dependencies: report, canApply } = result.transition;
    assert.ok(await execute('return $("Transition") && !$("Transition").open'));
    await execute('$("Transition").querySelector("summary").click()');
    await until('$("Transition").open');
    const shown = await execute([
      'const panel=$("Transition");return { counts:{...panel.dataset},markup:panel.outerHTML,',
      'rows:[...panel.querySelectorAll("[data-row]")].map(row=>({...row.dataset, text:row.innerText})),',
      'issues:[...panel.querySelectorAll("[data-scope=candidate] [data-issue]")].map(row=>row.dataset.issue) };',
    ].join(''));
    for (const data of [JSON.stringify(result), shown.markup]) {
      checkPrivate(data);
      assert.ok(!data.includes(path.basename(root)) && !data.includes('ui.modProfiles.'));
    }
    assert.deepEqual(shown.counts, {
      steps: String(steps.length), excluded: String(excluded.length),
      plugins: String(report.plugins), unchecked: String(report.unchecked), total: String(report.total),
      canApply: String(canApply),
    });
    if (steps.length) {
      assert.equal(await execute('return $("Switch")?.disabled'), !canApply);
      if (!canApply) assert.ok(await execute('return $("Blocked")?.innerText && $("Switch").getAttribute("aria-describedby")===$("Blocked").id'));
    } else assert.ok(await execute('return !$("Switch")'));
    assert.deepEqual(shown.issues, report.issues.map(issue => issue.kind));
    assert.equal(shown.rows.length, steps.length + excluded.length);
    for (const item of [...steps, ...excluded]) {
      const display = shown.rows.find(row => row.row === String(item.row));
      const mod = result.rows[item.row];
      assert.ok(display?.text.includes(mod.name) && display.text.includes(mod.loaderId));
      if (item.reason) assert.equal(display.reason, item.reason);
      else {
        assert.equal(display.action, mod.status);
        assert.equal(display.strategy, item.strategy);
        assert.ok(display.text.includes(item.from) && display.text.includes(item.to));
      }
    }
    await capture('Transition', filename);
  };

  await open(games[0]);
  await list([past, 1]);
  await save(2);
  const revision = await list([past, 1], [current, 2]);
  await compare(current);
  await compare(past, true);
  assert.equal(await execute('return $("Dependencies").querySelectorAll(".mp-result").length'), 1);
  assert.match(await execute('return $("Dependencies").querySelector("summary").innerText'), /미확인 2개|Unchecked 2/);
  assert.ok(await execute('return !$("Rows").querySelector(".mp-same").open'));
  await execute('$("Rows").querySelector(".mp-same summary").click()');
  await until('$("Rows").querySelector(".mp-same").open');
  assert.ok(!(await execute('return $("Panel").innerText')).includes(path.basename(root)));
  await capture();
  await confirmation('Update');
  await finish();
  assert.equal(await list([past, 1], [current, 2]), revision);
  await confirmation('Update');
  await execute('$("Panel").open=false');
  await until('!$("Confirm") && !$("Rows").childElementCount && $("Update").disabled');
  await execute('$("Panel").querySelector("summary").click()');
  await expect('list');
  assert.equal(await list([past, 1], [current, 2]), revision);
  await compare(past, true);
  await confirmation('Update');
  await finish('replace');
  assert.notEqual(await list([past, 2], [current, 2]), revision);
  await compare(past);

  // The second game can use the same name with a different set of enabled mods.
  await open(games[1]);
  await list();
  assert.ok(await execute('return ![...$("Select").options].some(option=>option.value)'));
  await save(1);
  await list([current, 1]);
  await compare(current);
  await open(games[0]);
  await compare(past);
  const beforeDelete = await list([past, 2], [current, 2]);
  await confirmation('Delete');
  await finish();
  assert.equal(await list([past, 2], [current, 2]), beforeDelete);

  // A second writer adds another entry between confirmation and approval.
  // The original confirmation must not delete any profile from a changed catalog.
  await confirmation('Delete');
  const other = await execute('const r=await run({action:"preview"});return run({action:"save",name:' +
    JSON.stringify(concurrent) + ',revision:r.revision})');
  assert.ok(other.ok);
  await finish('stale');
  assert.ok(await execute('return $("Delete").disabled && $("Update").disabled'));
  await list([past, 2], [current, 2], [concurrent, 2]);
  await click('Refresh');
  await expect('list');
  await compare(past);
  await confirmation('Delete');
  await finish('delete');
  await list([current, 2], [concurrent, 2]);
  await open(games[1]);
  await list([current, 1]);
  await compare(current);

  // Alpha needs Beta. The current installation has Beta disabled. Comparing
  // the stored state should clear that issue only in the proposed view.
  await open(games[2]);
  const catalog = await list([past, 2]);
  await input('Select', past);
  await click('Compare');
  await expect('compare');
  const report = await dependencies({ action: 'compare', name: past }, { current: ['disabled'], proposed: [] });
  assert.equal(report.dependencies.current.plugins, 1);
  assert.equal(report.dependencies.proposed.plugins, 2);
  const [disabled] = report.dependencies.current.issues;
  assert.deepEqual([disabled.loaderId, disabled.id, disabled.target], ['gdweave', 'Alpha', 'Beta']);
  assert.ok(report.rows.some(row => row.file === 'GDWeave/mods.disabled/Beta' && row.status === 'enable'));
  const relation = await execute('return $("Dependencies").querySelector("[data-issue=disabled]").innerText');
  assert.ok(relation.includes('Alpha') && relation.includes('Beta'));
  await capture('Dependencies', 'mod-dependencies');
  // The full profile projection enables Beta. Keeping a user-owned folder
  // untouched must instead leave Alpha's dependency unresolved.
  const beta = report.rows.findIndex(row => row.file === 'GDWeave/mods.disabled/Beta');
  assert.equal(report.rows[beta].owner, 'user');
  assert.deepEqual(report.transition.steps, []);
  assert.deepEqual(report.transition.excluded, [{ row: beta, reason: 'user' }]);
  assert.deepEqual(report.transition.dependencies, report.dependencies.current);
  assert.equal(report.transition.dependencies.total, 1);
  assert.equal(report.transition.canApply, false);
  await showTransition(report, 'mod-transition-user');
  await click('Inspect');
  await expect('preview');
  await dependencies({ action: 'preview' }, { current: ['disabled'] });
  assert.equal(await list([past, 2]), catalog);

  // Duplicate IDs in separate folders, an absent dependency, and the two
  // members of a cycle must all remain individually visible in preview.
  await open(games[3]);
  await list();
  await click('Inspect');
  await expect('preview');
  const broken = await dependencies({ action: 'preview' },
    { current: ['cycle', 'cycle', 'duplicate', 'duplicate', 'missing'] });
  const issues = broken.dependencies.current.issues;
  assert.deepEqual(issues.filter(issue => issue.kind === 'cycle').map(issue => issue.id).sort(), ['Left', 'Right']);
  assert.deepEqual(issues.filter(issue => issue.kind === 'duplicate').map(issue => issue.id), ['Shared', 'Shared']);
  assert.equal(issues.find(issue => issue.kind === 'missing').target, 'Missing');
  await list();

  const scan = () => execute('return (await window.indiedeck.security.current()).task');
  const request = command => execute('return run(' + JSON.stringify(command) + ')');
  // Lens can be switched, but its required user plugin would stay disabled.
  // Verify that even submitting the reviewed revision over IPC is refused.
  await open(games[5]);
  const frostCatalog = await list([past, 2]);
  await input('Select', past);
  await click('Compare');
  await expect('compare');
  const frost = await request({ action: 'compare', name: past });
  assert.ok(frost.ok && frost.transition);
  assert.equal(frost.dependencies.proposed.total, 0);
  assert.equal(frost.transition.steps.length, 1);
  assert.equal(frost.rows[frost.transition.steps[0].row].name, 'Lens');
  assert.deepEqual(frost.transition.dependencies.issues.map(item => [item.kind, item.id, item.target]),
    [['disabled', 'Lens', 'Helper']]);
  assert.equal(frost.transition.canApply, false);
  await showTransition(frost, 'mod-switch-blocked');
  await execute('$("Switch").click()');
  assert.ok(await execute('return !$("Confirm")'));
  assert.deepEqual(await request({ action: 'apply', name: past, revision: frost.transition.revision }),
    { ok: false, reason: 'blocked' });
  assert.equal(await list([past, 2]), frostCatalog);
  assert.equal(await scan(), null);
  assert.deepEqual(snapshot(libraryDir), initialGames);

  // Only the verified BepInEx file should be offered. The identically named
  // MelonLoader mod remains in its current state through approval and refresh.
  await open(games[4]);
  await list([past, 1]);
  await input('Select', past);
  await click('Compare');
  await expect('compare');
  // A second client changes just the catalog while the comparison is open.
  // The switch must be reviewed again before even displaying a modal.
  const freshView = await request({ action: 'preview' });
  const extraSetup = await request({ action: 'save', name: 'Temporary', revision: freshView.revision });
  assert.ok(extraSetup.ok);
  const cleanedSetup = await request({ action: 'delete', name: 'Temporary', revision: extraSetup.catalogRevision });
  assert.ok(cleanedSetup.ok);
  await click('Switch');
  await expect('stale');
  assert.ok(await execute('return !$("Confirm")'));
  assert.equal(await scan(), null);
  assert.deepEqual(snapshot(libraryDir), initialGames);
  const beforeTransition = await list([past, 1]);
  await input('Select', past);
  await click('Compare');
  await expect('compare');
  const mixed = await request({ action: 'compare', name: past });
  assert.ok(mixed.ok && mixed.transition);
  const candidate = mixed.rows.findIndex(row => row.file === bep + '.disabled');
  const untouched = mixed.rows.findIndex(row => row.file === melon);
  assert.equal(mixed.rows[candidate].owner, 'verified');
  assert.equal(mixed.rows[untouched].owner, 'user');
  assert.deepEqual(mixed.transition.steps,
    [{ row: candidate, from: bep + '.disabled', to: bep, strategy: 'rename-suffix' }]);
  assert.deepEqual(mixed.transition.excluded, [{ row: untouched, reason: 'user' }]);
  assert.deepEqual(mixed.transition.dependencies, { plugins: 1, unchecked: 1, total: 0, issues: [] });
  assert.equal(mixed.transition.canApply, true);
  await showTransition(mixed, 'mod-transition');
  const approved = { action: 'apply', name: past, revision: mixed.transition.revision };
  assert.deepEqual(await request({ ...approved, from: melon }), { ok: false, reason: 'input' });
  await confirmation('Switch');
  assert.equal(await execute('return $("Confirm").dataset.action'), 'apply');
  const modal = await execute('return $("Confirm").outerHTML');
  checkPrivate(modal);
  assert.ok(!modal.includes(path.basename(root)) && !modal.includes('ui.modProfiles.'));
  assert.ok(await execute('return $("Confirm").querySelector("[data-action=enable]")?.innerText.includes("bepinex5") && ' +
    '$("Confirm").querySelector("[data-reason=user]")?.innerText.includes("melonloader")'));
  await capture('Confirm', 'mod-switch-confirm');
  await finish();
  assert.equal(await list([past, 1]), beforeTransition);
  assert.equal(await scan(), null, 'Cancelling a switch must not start the scanner');
  assert.deepEqual(snapshot(libraryDir), initialGames);
  assert.deepEqual(snapshot(switches), initialRecords);

  // Add a second, unrelated operation only inside an existing fixture
  // directory. A late denial must leave the other process's marker intact.
  const withPending = async (game, kind, run) => {
    assert.ok(['Ember', 'Glade'].includes(game) && ['saving', 'pending'].includes(kind));
    const store = path.join(libraryDir, game, '.indiedeck');
    const file = path.join(store, kind === 'saving' ? 'config-write.pending.json' : 'mod-removal.pending');
    assert.equal(fs.realpathSync(store), store);
    const sentinel = 'private-guard-' + randomUUID();
    fs.writeFileSync(file, sentinel, { flag: 'wx' });
    const stamp = fs.lstatSync(file, { bigint: true });
    try { await run(); }
    finally {
      assert.equal(fs.realpathSync(file), file);
      const now = fs.lstatSync(file, { bigint: true });
      assert.ok(now.isFile() && now.nlink === 1n && now.dev === stamp.dev &&
        now.ino === stamp.ino && now.mtimeNs === stamp.mtimeNs);
      assert.equal(fs.readFileSync(file, 'utf8'), sentinel);
      fs.unlinkSync(file);
    }
  };
  const refreshProfile = async priority => {
    await execute('window.dispatchEvent(new CustomEvent("indiedeck:refresh-detail"))');
    await until('state.detail?.recoveryPriority===' + JSON.stringify(priority) +
      ' && document.getElementById("detail").getAttribute("aria-busy")==="false" && !!$("Panel")');
    await execute('if (!$("Panel").open) $("Panel").querySelector("summary").click()');
    await expect('list');
  };
  const compareEmber = async priority => {
    await refreshProfile(priority);
    await input('Select', past);
    await click('Compare');
    await expect('compare');
    assert.equal(await execute('return $("Switch")?.disabled'), !!priority);
    assert.equal(await execute('return $("Transition").dataset.canApply'), 'true');
    await execute('$("Transition").open=true');
  };
  for (const [kind, denial, label] of [['saving', 'saving', 'configPending'], ['pending', 'removing', 'modRemovalPending']]) {
    await confirmation('Switch');
    await withPending('Ember', kind, async () => {
      const held = snapshot(libraryDir);
      await finish(denial);
      assert.ok(await execute('return $("Status").textContent === (await import("./i18n.js")).t("ui.maintenance.reason.' + label + '")'));
      await compareEmber(kind);
      assert.equal(await execute('return $("Switch").getAttribute("aria-describedby")'), 'gameWritePendingReason');
      assert.ok(await execute('return !$("Compare").disabled && !$("Inspect").disabled && !$("Confirm")'));
      assert.deepEqual(await request(approved), { ok: false, reason: denial });
      assert.equal(await scan(), null, 'Blocked approval must precede the scanner');
      assert.deepEqual(snapshot(libraryDir), held);
      assert.deepEqual(snapshot(switches), initialRecords);
    });
    await compareEmber(undefined);
  }

  await confirmation('Switch');
  await click('Apply');
  await until('!$("Confirm") && state.detail?.mods?.some(m=>m.loaderId==="bepinex5" && m.enabled) && $("Panel")?.open');
  await expect('list');
  assert.deepEqual(await execute('return state.detail.mods.map(m=>[m.loaderId,m.file,m.enabled]).sort()'), [
    ['bepinex5', bep, true], ['melonloader', melon, true],
  ]);
  const task = await scan();
  assert.equal(task?.kind, 'scan-file');
  assert.equal(task.status, 'complete');
  assert.equal(task.result.verdict, 'clean');
  assert.equal(task.result.fingerprint.sha256, sha256(fs.readFileSync(path.join(libraryDir, 'Ember', bep))));
  verifySwitch(libraryDir, initialGames);
  assert.equal(await list([past, 1]), beforeTransition);
  await input('Select', past);
  await click('Compare');
  await expect('compare');
  const applied = await request({ action: 'compare', name: past });
  checkPrivate(JSON.stringify(applied));
  assert.ok(applied.ok && !applied.recovery && !applied.transition.canApply);
  assert.deepEqual(applied.transition.steps, []);
  assert.deepEqual(applied.rows.map(row => [row.file, row.status, row.owner]).sort(),
    [[bep, 'same', 'verified'], [melon, 'disable', 'user']]);
  assert.ok(await execute('return $("Summary").dataset.differences==="1" && $("Transition").dataset.steps==="0" && !$("Switch")'));
  const replay = await request(approved);
  assert.ok(!replay.ok && ['stale', 'blocked'].includes(replay.reason), 'A used approval must not run again');
  assert.deepEqual(await scan(), task);
  verifySwitch(libraryDir, initialGames);

  // The real child exited with both GDWeave folders parked. The launcher
  // must offer to undo only the completed move, without replaying the plan.
  await open(games[6]);
  const interrupted = await request({ action: 'list' });
  assert.ok(interrupted.ok && interrupted.recovery?.canRecover);
  assert.deepEqual(interrupted.recovery.items.map(row => [row.name, row.state]), [['A', 'moved'], ['B', 'original']]);
  checkPrivate(JSON.stringify(interrupted));
  const panel = await execute('return $("Recovery").outerHTML');
  checkPrivate(panel);
  assert.ok(!panel.includes(path.basename(root)) && !panel.includes('ui.modProfiles.'));
  assert.deepEqual(await execute('return {...$("Recovery").dataset}'), { canRecover: 'true', total: '2', moved: '1' });
  assert.ok(await execute('return $("Recovery").querySelector("[data-state=moved]").innerText.includes("A") && ' +
    '$("Recovery").querySelector("[data-state=original]").innerText.includes("B") && $("Inspect").disabled'));
  await capture('Recovery', 'mod-switch-recover');
  const pending = snapshot(libraryDir);
  const pendingRecords = snapshot(switches);
  const reviewRecovery = async () => {
    await click('Recover');
    await until('$("Confirm")?.open && $("Confirm").dataset.action==="recover" && document.activeElement===$("Cancel")');
    checkPrivate(await execute('return $("Confirm").outerHTML'));
  };
  await reviewRecovery();
  await capture('Confirm', 'mod-switch-recover-confirm');
  await finish();
  assert.deepEqual(await scan(), task);
  assert.deepEqual(snapshot(libraryDir), pending);
  assert.deepEqual(snapshot(switches), pendingRecords);
  await withPending('Glade', 'saving', async () => {
    await refreshProfile('switch');
    await until('!!document.querySelector(".game-write-order")');
    assert.ok(await execute('return !$("Recover").disabled && !$("Refresh").disabled && $("Inspect").disabled'));
    await reviewRecovery();
    await click('Apply');
    await until('!$("Confirm") && state.detail?.mods?.some(m=>m.name==="A" && m.enabled) && $("Panel")?.open');
    await expect('list');
    assert.equal(await execute('return state.detail.recoveryPriority'), 'saving');
  });
  await refreshProfile(undefined);
  assert.ok(await execute('return !$("Recovery") && !$("Inspect").disabled'));
  assert.deepEqual(await execute('return state.detail.mods.map(m=>[m.file,m.enabled]).sort()'),
    [['GDWeave/mods.disabled/B', false], ['GDWeave/mods/A', true]]);
  const restored = await request({ action: 'list' });
  assert.ok(restored.ok && !restored.recovery);
  assert.equal(restored.catalogRevision, interrupted.catalogRevision);
  const restoreScan = await scan();
  assert.notEqual(restoreScan.id, task.id);
  assert.equal(restoreScan.status, 'complete');
  assert.equal(restoreScan.result.fingerprint.scope, 'directory');
  assert.equal(restoreScan.result.fingerprint.files, 1);
  assert.equal(denied, 0);
  console.log('[mod-profiles] passed');
}

if (process.versions.electron) {
  const electron = (await import('electron')).default;
  void check(electron).then(() => electron.app.exit(0), error => { console.error(error); electron.app.exit(1); });
} else {
  await launch(process.argv[2] ?? 'ko');
}
