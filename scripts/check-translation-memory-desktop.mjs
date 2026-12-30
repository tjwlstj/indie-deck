// Run after building: node scripts/check-translation-memory-desktop.mjs ko (or en).
// Load the real Electron window, renderer and preload against two disposable games.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import { createRequire, syncBuiltinESMExports } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { saveScreenshot } from './offline/screenshots.mjs';
import { setTimeout as pause } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

const base = fileURLToPath(new URL('..', import.meta.url));
const names = ['Aster', 'Birch'];
const marker = 'translation-memory-private-fixture';
const source = '春の森で月の欠片を見つけた。';
const translated = '봄의 숲에서 달의 조각을 찾았다.';
const otherTranslation = '봄 숲에서 달빛 조각을 발견했다.';
const term = '月の欠片', termTranslation = '달의 조각';

function gameTree(root) {
  return fs.readdirSync(root, { recursive: true, encoding: 'utf8' }).sort().map(rel => {
    const file = path.join(root, rel);
    const stat = fs.lstatSync(file, { bigint: true });
    assert.ok(!stat.isSymbolicLink());
    return [rel, stat.ino, stat.mtimeNs, stat.ctimeNs,
      stat.isFile() ? crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex') : null];
  });
}

async function launch(locale) {
  assert.ok(['ko', 'en'].includes(locale));
  const { loadRegistry, refreshLibrary, saveConfig } = await import('../packages/core/dist/index.js');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'indiedeck-memory-'));
  const original = fs.lstatSync(root);
  const home = path.join(root, 'home'), games = path.join(root, 'games');
  try {
    const exe = Buffer.alloc(512);
    exe.writeUInt16LE(0x5a4d); exe.writeUInt32LE(0x80, 0x3c);
    exe.writeUInt32LE(0x4550, 0x80); exe.writeUInt16LE(0x8664, 0x84);
    for (const name of names) {
      const files = {
        'Game.exe': exe, 'UnityPlayer.dll': 'fixture', 'Game_Data/globalgamemanagers': '2021.3.16f1',
        'Game_Data/Managed/Assembly-CSharp.dll': 'fixture', 'Mods/Other.dll': 'mod',
        'AutoTranslator/Config.ini': '[General]\r\nLanguage=ko\r\n[Custom]\r\nKeep=' + marker + '\r\n',
        'AutoTranslator/Translation/ko/Text/custom.txt': 'original=사용자 번역문',
        'arialuni_sdf_u2021': 'preserved font',
      };
      for (const [relative, bytes] of Object.entries(files)) {
        const file = path.join(games, name, relative);
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, bytes);
      }
    }
    const before = gameTree(games);
    await saveConfig({ roots: [games], locale, scanDepth: 2, scanOnLaunch: false, externalTools: { mtoolRoot: null },
      defaults: { targetLanguage: 'ko', sourceLanguage: 'ja', endpoint: 'GoogleTranslate' } }, home);
    const index = await refreshLibrary(loadRegistry(), { dataDir: home });
    assert.deepEqual(index.games.map(game => game.name).sort(), names);
    const config = path.join(home, 'config.json');
    const originalConfig = fs.readFileSync(config);
    const { version } = JSON.parse(fs.readFileSync(path.join(base, 'package.json'), 'utf8'));
    fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({
      name: 'indiedeck-memory-smoke', version, main: fileURLToPath(import.meta.url),
    }));
    fs.mkdirSync(path.join(base, 'out'), { recursive: true });
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
      /^(SystemRoot|windir|TEMP|TMP|PATH|ComSpec|PATHEXT|SystemDrive|LANG|DISPLAY|XAUTHORITY|INDIEDECK_CHECK_SCREENSHOTS)$/i.test(key)));
    // Verify the actual compiled CLI and Electron share the same persistent
    // namespace in both directions, including across process shutdown.
    function cli(command) {
      const result = spawnSync(process.execPath, [
        path.join(base, 'packages/cli/dist/index.js'), 'memory', names[0], '--json',
        ...(command.revision ? ['--write'] : []),
      ], {
        windowsHide: true, timeout: 15000, encoding: 'utf8', cwd: base,
        env: { ...env, INDIEDECK_HOME: home, INDIEDECK_DISABLE_UPDATES: '1' },
        input: JSON.stringify({ from: 'ja', to: 'ko', provider: 'manual', model: '', ...command }),
      });
      assert.equal(result.status, 0);
      const reply = JSON.parse(result.stdout);
      assert.equal(reply.ok, true);
      return reply;
    }
    const first = cli({ action: 'inspect' });
    cli({ action: 'remember', source, translation: otherTranslation, revision: first.revision });
    const result = spawnSync(createRequire(import.meta.url)('electron'), [root], {
      cwd: base, windowsHide: true, timeout: 90000, encoding: 'utf8',
      env: { ...env, HOME: home, USERPROFILE: home, APPDATA: home, LOCALAPPDATA: home,
        INDIEDECK_HOME: home, INDIEDECK_SMOKE: '1', INDIEDECK_DISABLE_UPDATES: '1', INDIEDECK_MEMORY_LOCALE: locale },
    });
    if (result.error) throw result.error;
    const output = result.stdout + result.stderr;
    for (const text of [marker, source, translated, otherTranslation]) assert.ok(!output.includes(text), 'Private fixture in logs');
    if (result.status !== 0 || !output.includes('[memory] passed')) throw new Error(output.slice(-1900));
    assert.ok(cli({ action: 'lookup', source }).translation === translated, 'Desktop save missing from CLI');
    assert.deepEqual(gameTree(games), before);
    assert.deepEqual(fs.readFileSync(config), originalConfig);
    assert.ok(!fs.existsSync(path.join(home, 'deepl-vault.bin')));
    console.log('[memory] ' + locale + ' desktop passed. Games and settings unchanged. No network calls.');
  } finally {
    const current = fs.lstatSync(root);
    assert.equal(path.dirname(root), path.resolve(os.tmpdir()));
    assert.match(path.basename(root), /^indiedeck-memory-[a-zA-Z0-9]+$/);
    assert.ok(current.isDirectory() && !current.isSymbolicLink() && current.ino === original.ino && current.dev === original.dev);
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 });
  }
}

async function check({ app }) {
  const locale = process.env.INDIEDECK_MEMORY_LOCALE;
  const home = process.env.INDIEDECK_HOME;
  const root = path.dirname(home);
  assert.ok(['ko', 'en'].includes(locale));
  assert.equal(process.env.INDIEDECK_SMOKE, '1');
  assert.equal(path.dirname(root), path.resolve(os.tmpdir()));
  assert.match(path.basename(root), /^indiedeck-memory-[a-zA-Z0-9]+$/);
  assert.equal(path.basename(home), 'home');
  const config = JSON.parse(fs.readFileSync(path.join(home, 'config.json'), 'utf8'));
  assert.deepEqual(config.roots, [path.join(root, 'games')]);
  assert.equal(config.scanOnLaunch, false);
  const library = JSON.parse(fs.readFileSync(path.join(home, 'library.json'), 'utf8'));
  assert.deepEqual(library.games.map(game => game.path).sort(), names.map(name => path.join(root, 'games', name)));
  const profile = path.join(home, 'electron-profile');
  fs.mkdirSync(profile);
  app.setPath('userData', profile);
  app.setPath('sessionData', profile);
  for (const flag of ['disable-background-networking', 'disable-background-timer-throttling', 'disable-renderer-backgrounding']) {
    app.commandLine.appendSwitch(flag);
  }
  app.commandLine.appendSwitch('force-device-scale-factor', '1.5');
  let networkCalls = 0;
  const deny = () => { networkCalls++; throw new Error('No network access in the memory fixture'); };
  http.request = http.get = https.request = https.get = globalThis.fetch = deny;
  syncBuiltinESMExports();
  const created = new Promise(resolve => app.once('browser-window-created', (_, win) => {
    // The offline scanner has been selected. This runner drives the UI.
    delete process.env.INDIEDECK_SMOKE;
    win.show = () => {};
    win.webContents.setBackgroundThrottling(false);
    win.webContents.once('did-finish-load', () => resolve(win));
  }));
  await import('../packages/desktop/dist/main.js');
  const win = await created;
  win.setSize(1340, 990);
  const execute = code => win.webContents.executeJavaScript(
    '(async()=>{const $=id=>document.getElementById(id); const {state}=await import("./store.js"); ' + code + '})()');
  const until = async (expression, label = expression) => {
    for (let n = 0; n < 150; n++) {
      if (await execute('return ' + expression)) return;
      await pause(40);
    }
    throw new Error('Timeout at ' + label + ', state=' + await execute("return $('tmStatus')?.dataset.state"));
  };
  const click = async id => {
    const selector = id.startsWith('.') ? id : '#' + id;
    const find = 'document.querySelector(' + JSON.stringify(selector) + ')';
    await until('!!' + find + '?.getClientRects().length && !' + find + '.disabled', 'enabled ' + id);
    await execute(find + '.click()');
  };
  const input = (id, value) => execute('const f=$(' + JSON.stringify(id) + ');f.value=' + JSON.stringify(value) +
    ";f.dispatchEvent(new Event(f.tagName==='SELECT'?'change':'input',{bubbles:true}))");
  const expect = status => until("$('tmStatus')?.dataset.state===" + JSON.stringify(status), status);
  const selectGame = async name => {
    await until("document.body.dataset.libraryState==='ready' && state.games.length===2");
    const game = 'state.games.find(game=>game.name===' + JSON.stringify(name) + ')';
    await execute('const game=' + game + ";[...document.querySelectorAll('#gameList .game')].find(row=>row.dataset.gameId===game.id).click()");
    await until('state.detail?.profile.id===' + game + '.id && state.selected===' + game + '.id');
  };
  const open = async name => {
    await selectGame(name);
    await until("!$('translationMemoryDialog')");
    await click('translationMemoryButton');
    await until("$('translationMemoryDialog')?.open");
    await expect('inspect');
    assert.equal(await execute('return document.documentElement.lang'), locale);
    assert.ok(await execute("return !$('tmSource').value && !$('tmTranslation').value && !$('tmTermSource').value && $('tmHit').hidden"));
  };
  const close = async () => {
    await click('tmClose');
    await until("!$('translationMemoryDialog')");
  };
  const confirm = async (id, status, invalidated, preview = []) => {
    await click(id);
    await until("$('tmConfirm')?.open && document.activeElement===$('tmCancel')", 'cancel initially focused');
    if (invalidated !== undefined) {
      const impact = await execute("const d=$('tmConfirm');return [d.dataset.invalidated,d.querySelector('.tm-warning').textContent]");
      assert.equal(impact[0], String(invalidated));
      assert.ok(impact[1].includes(String(invalidated)), 'Missing number of affected translations before approval');
    }
    for (const text of preview) {
      assert.ok(await execute("return $('tmConfirm').textContent.includes(" + JSON.stringify(text) + ')'), 'Missing confirmation detail');
    }
    await click(status ? 'tmApply' : 'tmCancel');
    await until("!$('tmConfirm')");
    if (status) await expect(status);
    if (status === 'remember') assert.ok(await execute("return !$('tmTranslation').value"));
    if (status === 'set-term') assert.ok(await execute("return !$('tmTermSource').value && !$('tmTermTranslation').value"));
  };
  const counts = async (cache, scope, terms) => {
    const result = await execute("const d=$('tmSummary').dataset;return [+d.cacheCount,+d.scopeCount,+d.termCount]");
    assert.deepEqual(result, [cache, scope, terms]);
  };
  const inspect = async (provider, model = '', language = 'ko') => {
    await input('tmTo', language);
    await input('tmProvider', provider);
    if (provider !== 'manual') await input('tmModel', model);
    assert.ok(await execute("return $('tmHit').hidden && $('tmRemember').disabled && $('tmForget').disabled && $('tmClearGame').disabled"));
    await click('tmInspect');
    await expect('inspect');
  };
  const lookup = async expected => {
    await input('tmSource', source);
    await click('tmLookup');
    await expect('lookup');
    const hit = await execute("return $('tmHit').hidden ? null : $('tmHit').textContent");
    assert.ok(hit === expected, 'Unexpected translation memory lookup');
  };
  const save = async translation => {
    await input('tmSource', source);
    await input('tmTranslation', translation);
    await click('tmRemember');
    await expect('remember');
    assert.ok(await execute("return !$('tmTranslation').value"));
  };
  const capture = async () => {
    const rect = await execute(
      "const d=$('translationMemoryDialog');await document.fonts.ready;" +
      'await new Promise(done=>requestAnimationFrame(()=>requestAnimationFrame(done)));' +
      'const box=d.getBoundingClientRect();' +
      "if(['tmTranslation','tmTermSource','tmTermTranslation'].some(id=>$(id).value))throw Error('Saved draft was retained');" +
      "if(box.top<0||box.bottom>innerHeight+1||d.scrollWidth>d.clientWidth+1) throw Error('Clipped memory dialog');" +
      "if(d.textContent.includes('ui.translationMemory.'))throw Error('Untranslated message');" +
      'return {x:Math.floor(box.x),y:Math.floor(box.y),width:Math.ceil(box.width),height:Math.ceil(box.height)}');
    const image = await win.webContents.capturePage(rect, { stayHidden: true, stayAwake: true });
    assert.ok(!image.isEmpty());
    saveScreenshot('translation-memory-' + locale + '.png', image.toPNG());
  };
  await open(names[0]);
  await counts(1, 1, 0);
  await lookup(otherTranslation);
  await confirm('tmForget', 'forget');
  await counts(0, 0, 0);
  await input('tmFrom', 'ko');
  await click('tmInspect');
  await expect('input');
  assert.ok(await execute("return $('tmLookup').disabled && $('tmRemember').disabled"));
  await input('tmFrom', 'ja');
  await click('tmInspect');
  await expect('inspect');
  await lookup(null);
  await save(otherTranslation);
  await lookup(otherTranslation);
  await click('tmEdit');
  await expect('editing');
  assert.ok(await execute("return $('tmTranslation').value===" + JSON.stringify(otherTranslation)));
  await click('tmRemember');
  await expect('unchanged');
  assert.ok(await execute("return !$('tmConfirm')"));
  await input('tmTranslation', translated);
  await click('tmEdit');
  await expect('draft');
  assert.ok(await execute("return $('tmTranslation').value===" + JSON.stringify(translated)));
  await confirm('tmRemember', undefined, undefined, [source, otherTranslation, translated]);
  await lookup(otherTranslation);
  await input('tmTranslation', translated);
  await confirm('tmRemember', 'remember', undefined, [otherTranslation, translated]);
  await lookup(translated);
  await counts(1, 1, 0);
  await input('tmTranslation', otherTranslation);
  await inspect('ollama', 'fixture-a');
  await lookup(null);
  assert.ok(await execute("return $('tmRemember').disabled && !$('tmUseDraft').hidden"));
  await click('tmUseDraft');
  await click('tmRemember');
  await expect('remember');
  await lookup(otherTranslation);
  await counts(2, 1, 0);
  await inspect('ollama', 'fixture-b');
  await counts(2, 0, 0);
  await lookup(null);
  await inspect('llama.cpp', 'fixture-a');
  await lookup(null);
  await inspect('manual', '', 'en');
  await lookup(null);
  await save('I found a moon shard in the spring forest.');
  await inspect('manual');
  await lookup(translated);
  await counts(3, 1, 0);
  const firstMeaning = '달빛 조각';
  await input('tmTermSource', term);
  await input('tmTermTranslation', firstMeaning);
  await confirm('tmSetTerm', undefined, 2, [term, firstMeaning]);
  await lookup(translated);
  await counts(3, 1, 0);
  await confirm('tmSetTerm', 'set-term', 2);
  await lookup(null);
  await counts(1, 0, 1);
  assert.ok(await execute("return $('tmMatched').textContent.includes(" + JSON.stringify(firstMeaning) + ')'));
  await inspect('ollama', 'fixture-a');
  await lookup(null);
  assert.ok(await execute("return $('tmMatched').childElementCount===1"));
  await inspect('manual', '', 'en');
  await lookup('I found a moon shard in the spring forest.');
  assert.ok(await execute("return !$('tmMatched').childElementCount && !document.querySelector('.tm-remove-term')"));
  await inspect('manual');
  await save(otherTranslation);
  await click('.tm-edit-term');
  await expect('editing');
  assert.ok(await execute("return $('tmTermSource').value===" + JSON.stringify(term) +
    " && $('tmTermTranslation').value===" + JSON.stringify(firstMeaning)));
  await click('tmSetTerm');
  await expect('unchanged');
  assert.ok(await execute("return !$('tmConfirm')"));
  await input('tmTermTranslation', termTranslation);
  await click('.tm-edit-term');
  await expect('draft');
  assert.ok(await execute("return $('tmTermTranslation').value===" + JSON.stringify(termTranslation)));
  await confirm('tmSetTerm', 'set-term', 1, [term, firstMeaning, termTranslation]);
  await counts(1, 0, 1);
  await lookup(null);
  assert.ok(await execute("return $('tmMatched').textContent.includes(" + JSON.stringify(termTranslation) + ')'));
  await save(translated);
  await lookup(translated);
  await counts(2, 1, 1);
  await capture();
  win.setSize(968, 670);
  await until('innerWidth<=980', 'compact window');
  assert.ok(await execute("const d=$('translationMemoryDialog');return d.scrollWidth<=d.clientWidth+1 && d.getBoundingClientRect().bottom<=innerHeight+1"));
  win.setSize(1340, 990);
  await until('innerWidth>=1200', 'regular window');
  // A game switch while deletion confirmation is open must discard both dialogs.
  await click('tmClearGame');
  await until("$('tmConfirm')?.open");
  await open(names[1]);
  assert.ok(await execute("return !$('tmConfirm')"));
  await counts(0, 0, 0);
  await lookup(null);
  await save(otherTranslation);
  assert.ok(await execute(
    "const run=(id,cmd)=>window.indiedeck.translationMemory.run(id,{from:'ja',to:'ko',provider:'manual',model:'',...cmd});" +
    "const other=state.games.find(game=>game.id!==state.selected),review=await run(other.id,{action:'inspect'});" +
    "const result=await run(state.selected,{action:'clear-game',revision:review.revision});" +
    "return review.ok && !result.ok && result.reason==='stale'"));
  await lookup(otherTranslation);
  await close();
  const loaded = new Promise(resolve => win.webContents.once('did-finish-load', resolve));
  win.webContents.reload();
  await loaded;
  await open(names[0]);
  await lookup(translated);
  await counts(2, 1, 1);
  // A second client changes the same store after confirmation was displayed.
  await click('tmForget');
  await until("$('tmConfirm')?.open && document.activeElement===$('tmCancel')");
  assert.ok(await execute(
    'const game=state.selected, run=cmd=>window.indiedeck.translationMemory.run(game,' +
    "{from:'ja',to:'ko',provider:'manual',model:'',...cmd});" +
    "const r=await run({action:'inspect'});return r.ok && (await run({action:'remember',revision:r.revision,source:" +
    JSON.stringify(marker) + ",translation:'temporary'})).ok"));
  await click('tmApply');
  await expect('stale');
  assert.ok(await execute("return $('tmForget').disabled && $('tmRemember').disabled && $('tmHit').hidden"));
  await click('tmInspect');
  await expect('inspect');
  await lookup(translated);
  await counts(3, 2, 1);
  await confirm('tmForget');
  await lookup(translated);
  await confirm('tmForget', 'forget');
  await lookup(null);
  await counts(2, 1, 1);
  await confirm('.tm-remove-term', undefined, 1, [term, termTranslation]);
  await counts(2, 1, 1);
  await confirm('.tm-remove-term', 'remove-term', 1);
  await counts(1, 0, 0);
  await input('tmTermSource', term);
  await input('tmTermTranslation', termTranslation);
  await confirm('tmSetTerm', 'set-term', 0);
  await save(translated);
  await confirm('tmClearCache');
  await counts(2, 1, 1);
  await confirm('tmClearCache', 'clear-cache');
  await counts(0, 0, 1);
  await lookup(null);
  assert.ok(await execute("return $('tmMatched').childElementCount===1"));
  await save(translated);
  await confirm('tmClearGame', 'clear-game');
  await counts(0, 0, 0);
  await close();
  await open(names[1]);
  await lookup(otherTranslation);
  await counts(1, 1, 0);
  await confirm('tmClearGame', 'clear-game');
  await counts(0, 0, 0);
  await close();
  await open(names[0]);
  await lookup(null);
  await counts(0, 0, 0);
  await save(translated);
  await close();
  assert.equal(networkCalls, 0);
  console.log('[memory] passed');
}

if (process.versions.electron) {
  const electron = (await import('electron')).default;
  void check(electron).then(() => electron.app.exit(0), error => { console.error(error); electron.app.exit(1); });
} else {
  await launch(process.argv[2] ?? 'ko');
}
