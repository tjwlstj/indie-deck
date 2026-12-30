// Run with node --experimental-strip-types after building. The Electron main
// process, preload, offline scanner and panels are real. The EXEs are inert
// headers. No OCR program, game or network connection is ever started.
import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { saveScreenshot } from './offline/screenshots.mjs';
import { setTimeout as pause } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { interceptLaunches } from './fixtures/managed-process.mjs';

const base = fileURLToPath(new URL('..', import.meta.url));
const out = path.join(base, 'out');
const prefix = /^ocr-test-[a-zA-Z0-9]+$/;
const marker = 'fixture-only-private-012345';
const filesFor = root => ['MORT', 'LunaTranslator'].map(tool => path.join(root, 'Tools', tool, tool + '.exe'));
const games = ['Aster', 'Birch'];
function snapshot(root) {
  return fs.readdirSync(root, { recursive: true, encoding: 'utf8' }).sort().map(relative => {
    const file = path.join(root, relative);
    const stat = fs.lstatSync(file, { bigint: true });
    assert.ok(!stat.isSymbolicLink());
    return [relative, stat.ino, stat.mtimeNs, stat.ctimeNs, stat.isFile() ? fs.readFileSync(file) : null];
  });
}


async function launch(locale) {
  assert.ok(['ko', 'en'].includes(locale));
  const { loadRegistry, refreshLibrary, saveConfig } = await import('../packages/core/dist/index.js');
  const { ocrImage } = await import('../packages/core/test/fixtures/ocr-image.ts');
  fs.mkdirSync(out, { recursive: true });
  assert.equal(fs.realpathSync(out).toLowerCase(), out.toLowerCase());
  const root = fs.mkdtempSync(path.join(out, 'ocr-test-'));
  const original = fs.lstatSync(root);
  const home = path.join(root, 'home');
  const library = path.join(root, 'games');
  try {
    for (const game of games) {
      const dir = path.join(library, game);
      const data = path.join(dir, 'Game_Data');
      fs.mkdirSync(path.join(data, 'Managed'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'Game.exe'), ocrImage());
      fs.writeFileSync(path.join(dir, 'UnityPlayer.dll'), 'fixture');
      fs.writeFileSync(path.join(data, 'globalgamemanagers'), '2021.3.16f1');
      fs.writeFileSync(path.join(data, 'Managed', 'Assembly-CSharp.dll'), 'fixture');
      fs.writeFileSync(path.join(dir, 'save.dat'), marker);
    }
    for (const tool of filesFor(root)) {
      fs.mkdirSync(path.dirname(tool), { recursive: true });
      fs.writeFileSync(tool, ocrImage());
    }
    await saveConfig({ roots: [library], locale, scanDepth: 2, scanOnLaunch: false, externalTools: { mtoolRoot: null },
      defaults: { targetLanguage: 'ko', sourceLanguage: 'ja', endpoint: 'GoogleTranslate' } }, home);
    const index = await refreshLibrary(loadRegistry(), { dataDir: home });
    assert.deepEqual(index.games.map(game => game.path).sort(), games.map(name => path.join(library, name)));
    const preserved = snapshot(library);
    const config = path.join(home, 'config.json');
    const initial = fs.readFileSync(config);
    const { version } = JSON.parse(fs.readFileSync(path.join(base, 'package.json'), 'utf8'));
    fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({
      name: 'indiedeck-ocr-smoke', version, main: fileURLToPath(import.meta.url),
    }));
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
      /^(SystemRoot|windir|TEMP|TMP|PATH|ComSpec|PATHEXT|SystemDrive|LANG|DISPLAY|XAUTHORITY|INDIEDECK_CHECK_SCREENSHOTS)$/i.test(key)));
    const result = childProcess.spawnSync(createRequire(import.meta.url)('electron'), [root], {
      cwd: base, windowsHide: true, timeout: 90000, encoding: 'utf8',
      env: { ...env, HOME: home, USERPROFILE: home, APPDATA: home, LOCALAPPDATA: home,
        INDIEDECK_HOME: home, INDIEDECK_SMOKE: '1', INDIEDECK_SMOKE_SECURITY: '1',
        INDIEDECK_DISABLE_UPDATES: '1', FIXTURE_PRIVATE: marker },
    });
    if (result.error) throw result.error;
    const output = result.stdout + result.stderr;
    assert.ok(!output.includes(marker), 'Unexpected fixture value in process logs');
    if (result.status !== 0 || !output.includes('[ocr] passed')) throw new Error(output.slice(-1900));
    assert.deepEqual(snapshot(library), preserved);
    assert.deepEqual(fs.readFileSync(config), initial);
    assert.ok(!fs.existsSync(path.join(home, 'deepl-vault.bin')));
    const links = path.join(home, 'ocr-links');
    assert.equal(fs.readdirSync(links).length, 1);
    const record = fs.readFileSync(path.join(links, fs.readdirSync(links)[0]), 'utf8');
    assert.equal(JSON.parse(record).body.link, null);
    assert.ok(!record.includes(marker) && !record.includes('.exe'));
    console.log('[ocr] ' + locale + ' passed. Link, preview, ownership, cancellation, isolation and no game writes verified.');
  } finally {
    const current = fs.lstatSync(root);
    assert.equal(path.dirname(root), out);
    assert.match(path.basename(root), prefix);
    assert.ok(current.isDirectory() && !current.isSymbolicLink() && current.ino === original.ino && current.dev === original.dev);
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 });
  }
}

async function check({ app, dialog, desktopCapturer, clipboard }) {
  const home = process.env.INDIEDECK_HOME;
  const root = path.dirname(home);
  assert.equal(process.env.INDIEDECK_SMOKE, '1');
  assert.equal(process.env.INDIEDECK_SMOKE_SECURITY, '1');
  assert.equal(path.dirname(root), out);
  assert.match(path.basename(root), prefix);
  assert.equal(path.basename(home), 'home');
  const config = JSON.parse(fs.readFileSync(path.join(home, 'config.json'), 'utf8'));
  const libraryDir = path.join(root, 'games');
  assert.deepEqual(config.roots, [libraryDir]);
  assert.equal(config.scanOnLaunch, false);
  const locale = config.locale;
  assert.ok(['ko', 'en'].includes(locale));
  const executables = filesFor(root);
  const [mort, luna] = executables;
  const profile = path.join(home, 'electron-profile');
  fs.mkdirSync(profile);
  app.setPath('userData', profile);
  app.setPath('sessionData', profile);
  for (const flag of ['disable-background-networking', 'disable-background-timer-throttling', 'disable-renderer-backgrounding']) {
    app.commandLine.appendSwitch(flag);
  }
  app.commandLine.appendSwitch('force-device-scale-factor', '1.5');
  const fake = interceptLaunches(dialog, { executables, marker, visible: true });
  const deny = () => { fake.denied++; throw Error('Unexpected screen or clipboard access'); };
  desktopCapturer.getSources = deny;
  for (const name of ['readText', 'read', 'readImage', 'readHTML', 'writeText', 'write', 'writeImage']) {
    clipboard[name] = deny;
  }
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
    '(async()=>{const {state}=await import("./store.js");const $=id=>document.getElementById("ocr"+id);' +
    'const api=window.indiedeck.ocr;' + code + '})()');
  const until = async expression => {
    for (let i = 0; i < 150; i++) {
      if (await execute('return ' + expression)) return;
      await pause(40);
    }
    throw Error('Timeout at ' + expression + ', state=' + await execute('return $("Status")?.dataset.state') + ', denied=' + fake.denied);
  };
  const click = async id => {
    const target = '$(' + JSON.stringify(id) + ')';
    await until('!!' + target + '?.getClientRects().length && !' + target + '.disabled');
    await execute(target + '.click()');
  };
  const input = (id, value) => execute('const f=$(' + JSON.stringify(id) + ');f.value=' + JSON.stringify(value) +
    ";f.dispatchEvent(new Event(f.tagName==='SELECT'?'change':'input',{bubbles:true}))");
  const expect = state => until('$("Status")?.dataset.state===' + JSON.stringify(state));
  const capture = async (id = 'Panel', filename = 'ocr-review') => {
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
    // A hidden Electron window can return an opaque, background-only frame
    // even after layout and two animation frames. Require painted content in
    // both halves of this dark panel and consecutive matching frames.
    let previous;
    for (let attempt = 0; attempt < 16; attempt++) {
      const image = await win.webContents.capturePage(rect, { stayHidden: true, stayAwake: true });
      if (!image.isEmpty()) {
        const pixels = image.toBitmap();
        let top = 0, bottom = 0;
        for (let i = 0; i < pixels.length; i += 4) {
          if (pixels[i + 3] > 200 && pixels[i + 1] > 105) {
            if (i < pixels.length / 2) top++; else bottom++;
          }
        }
        if (top > 100 && bottom > 100 && previous?.equals(pixels)) {
          saveScreenshot(filename + '-' + locale + '.png', image.toPNG());
          return;
        }
        previous = pixels;
      } else previous = undefined;
      await pause(80);
    }
    throw new Error('Could not capture a stable, painted OCR panel for ' + locale);
  };

  const open = async (game, phase = 'idle') => {
    await until("document.body.dataset.libraryState==='ready' && state.games.length===" + games.length);
    const target = 'state.games.find(item=>item.name===' + JSON.stringify(game) + ').id';
    await execute('const id=' + target + ';[...document.querySelectorAll("#gameList .game")].find(row=>row.dataset.gameId===id).click()');
    await until('state.detail?.profile.id===' + target + ' && state.selected===' + target + ' && !!$("Panel")');
    assert.equal(await execute('return document.documentElement.lang'), locale);
    await execute('if(!$("Panel").open)$("Panel").querySelector("summary").click()');
    await expect(phase);
    assert.ok(await execute('return $("Panel").open && !$("Panel").textContent.includes("ui.ocr.")'));
  };
  const choose = async (file, phase = 'ready') => {
    fake.picks.push(file);
    await click('Choose');
    await expect(phase);
  };
  const link = () => execute('return api.link(state.selected)');
  const status = () => execute('return api.status()');
  const reload = async () => {
    const loaded = once(win.webContents, 'did-finish-load');
    win.webContents.reload();
    await loaded;
  };
  const binding = path.join(home, 'ocr-links');
  await open('Aster');
  const initial = await link();
  assert.equal(initial.link, null);
  assert.ok(await execute('return $("Manual").querySelectorAll("li").length >= 3'));
  await choose(null, 'cancelled');
  await choose(Object.assign(new Error(marker), { code: 'EACCES' }), 'failed');
  assert.ok(await execute('return !$("Panel").textContent.includes(' + JSON.stringify(marker) + ')'));
  await choose(luna, 'executable');
  await choose(mort);
  assert.equal(await execute('return document.activeElement.id'), 'ocrCancel');
  await capture();
  win.setSize(960, 760);
  await until('innerWidth <= 980');
  assert.ok(await execute('return [$("Panel"),$("Plan"),$("Launch"),$("Save"),$("Cancel")].every(e => ' +
    'e.getClientRects().length && e.scrollWidth <= e.clientWidth + 1 && e.getBoundingClientRect().right <= innerWidth + 1)'));
  win.setSize(1440, 1180);
  await until('innerWidth >= 1400');
  await click('Cancel');
  await expect('cancelled');
  assert.ok(!fs.existsSync(binding));
  await choose(mort);
  await click('Save');
  await expect('saved');
  assert.deepEqual((await link()).link, { executable: mort, provider: 'mort' });
  assert.equal(fake.launches.length + fake.probes.length, 0);
  assert.equal((await execute('return api.preview(state.selected,' + JSON.stringify(initial.revision) + ')')).reason, 'stale');
  await click('Preview');
  await expect('ready');
  await open('Birch');
  assert.equal((await link()).link, null);
  assert.ok(await execute('return $("Plan").hidden && !$("Panel").textContent.includes("MORT.exe")'));
  await reload();
  await open('Aster');
  assert.equal((await link()).link.executable, mort);
  assert.equal(fake.launches.length + fake.probes.length, 0);
  await click('Preview');
  await expect('ready');
  assert.ok(await execute('return $("Save").hidden'));
  // Abort while the launcher's own process timestamp is pending.
  fake.pauseProbe = true;
  await click('Launch');
  await expect('starting');
  for (let i = 0; !fake.resume && i < 100; i++) await pause(20);
  assert.ok(fake.resume);
  await click('Abort');
  fake.pauseProbe = false;
  fake.resume();
  await expect('cancelled');
  assert.equal(fake.launches.length, 0);
  await click('Preview');
  await expect('ready');
  await click('Launch');
  await expect('running');
  await until('!$("Stop").disabled');
  await capture('Panel', 'ocr-running');
  const running = await status();
  assert.ok(running.sessionId && !JSON.stringify(running).includes('.exe'));
  assert.equal(fake.launches.length, 1);
  const first = fake.launches[0];
  assert.equal(first.file, mort);
  assert.deepEqual(first.args, []);
  assert.equal(first.options.cwd, path.dirname(mort));
  assert.ok(!JSON.stringify(first.options.env).includes('games'));
  assert.equal((await execute('return api.stop("unknown")')).reason, 'ownership');
  await open('Birch', 'other');
  assert.ok(await execute('return $("Stop").hidden'));
  await reload();
  await open('Aster', 'running');
  await click('Stop');
  await until('$("Confirm")?.open && document.activeElement === $("Keep")');
  await click('Keep');
  assert.equal(fake.stops.length, 0);
  await click('Stop');
  await click('Apply');
  await expect('stopped');
  assert.deepEqual(fake.stops, [first.child.pid]);
  // A stale stored path does not prevent disconnecting or a one-time launch.
  fs.renameSync(mort, mort + '.old');
  await click('Preview');
  await expect('executable');
  fs.copyFileSync(mort + '.old', mort);
  await click('Preview');
  await expect('stale');
  await input('Provider', 'lunatranslator');
  await choose(luna);
  await click('Launch');
  await expect('running');
  await until('!$("Stop").disabled');
  assert.equal(fake.launches.length, 2);
  assert.equal(fake.launches[1].file, luna);
  assert.deepEqual(fake.launches[1].args, []);
  assert.equal((await link()).link.executable, mort);
  const last = fake.launches[1].child;
  last.exitCode = 0;
  last.emit('exit', 0, null);
  await expect('stopped');
  await click('Clear');
  await until('$("Confirm")?.open && document.activeElement === $("Keep")');
  await click('Keep');
  assert.equal((await link()).link.executable, mort);
  await click('Clear');
  await click('Apply');
  await expect('cleared');
  assert.equal((await link()).link, null);
  // A bad launcher-side record must not block manual help, another game or
  // a subsequent retry. Only this test restores the original fixture bytes.
  const stored = path.join(binding, fs.readdirSync(binding)[0]);
  const preserved = fs.readFileSync(stored);
  await open('Birch');
  fs.writeFileSync(stored, '{');
  await open('Aster', 'storage');
  assert.ok(await execute('return $("Choose").disabled && $("Link").hidden'));
  await execute('$("Manual").querySelector("summary").click()');
  assert.ok(await execute('return !!$("Manual").querySelector("li").getClientRects().length'));
  await click('Refresh');
  await expect('storage');
  await open('Birch');
  assert.equal((await link()).link, null);
  assert.equal(fs.readFileSync(stored, 'utf8'), '{');
  await open('Aster', 'storage');
  fs.writeFileSync(stored, preserved);
  await click('Refresh');
  await expect('idle');
  assert.equal((await link()).link, null);
  assert.equal(fake.launches.length, 2);
  assert.equal(fake.binds + fake.picks.length + fake.denied, 0);
  assert.equal(fake.stops.length, 1);
  assert.ok(executables.every(file => fs.existsSync(file)));
  console.log('[ocr] passed');
}

if (process.versions.electron) {
  const electron = (await import('electron')).default;
  void check(electron).then(() => electron.app.exit(0), error => { console.error(error); electron.app.exit(1); });
} else {
  await launch(process.argv[2] ?? 'ko');
}
