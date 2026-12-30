// Real Electron, IPC, renderer and filesystem. Fixtures stop in another
// process. Native dialogs and the antivirus provider are replaced locally.
import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import { syncBuiltinESMExports } from 'node:module';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as pause } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { restrictModListen } from './fixtures/mod-ipc.mjs';
import { markScenario, runModDesktop, waitForModUI } from './fixtures/mod-desktop.mjs';
import { createMixedInstall, variants, verifyRemovalCopies } from './fixtures/mod-mixed-installations.mjs';
import { checkFirstFiles, checkFirstReceipt, checkFirstRemoval, checkFirstRoot,
  checkFirstRow, createFirstInstall, firstInstalls } from './fixtures/mod-first-install.mjs';
import { saveScreenshot } from './offline/screenshots.mjs';

const base = fileURLToPath(new URL('..', import.meta.url));
const prefix = /^indiedeck-installations-[a-zA-Z0-9]+$/;
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const cases = {
  opened: ['original', 'missing', 'close'],
  write: ['original', 'missing', 'close'],
  renamed: ['replaced', 'missing', 'finish'],
  publish: ['replaced', 'missing', 'restore'],
  emptyReceipt: ['unverified', 'empty'],
  published: ['recorded', 'verified', 'close'],
};

function snapshot(game) {
  return Object.fromEntries(fs.readdirSync(game, { recursive: true }).sort().flatMap(file => {
    const abs = path.join(game, file);
    const st = fs.lstatSync(abs, { bigint: true });
    assert.ok(!st.isSymbolicLink());
    return st.isFile() ? [[file.split(path.sep).join('/'), [st.ino, st.mtimeNs, st.ctimeNs, hash(fs.readFileSync(abs))]]] : [];
  }));
}

async function launch(locale) {
  assert.ok(['ko', 'en'].includes(locale));
  const { loadRegistry, refreshLibrary, saveConfig } = await import('../packages/core/dist/index.js');
  const { createStoppedInstall, pauses } = await import('./fixtures/mod-installations.mjs');
  assert.deepEqual(Object.keys(cases), pauses);
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'indiedeck-installations-'));
  const original = fs.lstatSync(root);
  const games = path.join(root, 'games'), home = path.join(root, 'home');
  try {
    fs.mkdirSync(games);
    fs.mkdirSync(path.join(home, 'mod-installs'), { recursive: true });
    const runs = [];
    for (const loader of ['bepinex5', 'melonloader']) for (const stage of pauses) {
      const { game, output, home: owned } = await createStoppedInstall(games, loader, stage);
      shareRecords(owned, 1);
      runs.push({ game, loader, stage, output });
    }
    for (const variant of variants) {
      const { game, home: owned, linked, other } = await createMixedInstall(games, variant);
      shareRecords(owned, 2);
      runs.push({ game, linked, other });
    }
    for (const first of firstInstalls(locale)) {
      const { game, home: owned } = await createFirstInstall(games, locale, first);
      shareRecords(owned, 1);
      runs.push({ game, first });
    }
    function shareRecords(owned, count) {
      const folder = path.join(owned, 'mod-installs');
      const names = fs.readdirSync(folder);
      assert.equal(names.length, count);
      for (const record of names) {
        assert.match(record, /^[a-f0-9]{64}\.json$/);
        fs.copyFileSync(path.join(folder, record), path.join(home, 'mod-installs', record), fs.constants.COPYFILE_EXCL);
      }
    }
    fs.writeFileSync(path.join(root, 'runs.json'), JSON.stringify(runs));
    await saveConfig({ roots: [games], locale, scanDepth: 3, scanOnLaunch: false, externalTools: { mtoolRoot: null },
      defaults: { targetLanguage: 'ko', sourceLanguage: 'ja', endpoint: 'GoogleTranslate' } }, home);
    const index = await refreshLibrary(loadRegistry(), { dataDir: home });
    assert.deepEqual(index.games.map(game => game.path).sort(), runs.map(run => run.game).sort());
    const config = path.join(home, 'config.json'), initial = fs.readFileSync(config);
    const { version } = JSON.parse(fs.readFileSync(path.join(base, 'package.json'), 'utf8'));
    fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({
      name: 'indiedeck-installations-smoke', version, main: fileURLToPath(import.meta.url),
    }));
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
      /^(SystemRoot|windir|TEMP|TMP|PATH|ComSpec|PATHEXT|SystemDrive|LANG|DISPLAY|XAUTHORITY|INDIEDECK_CHECK_SCREENSHOTS)$/i.test(key)));
    await runModDesktop(base, root, home, env, '[mod-installations] passed');
    assert.deepEqual(fs.readFileSync(config), initial);
    console.log('[mod-installations] ' + locale + ' passed. 12 interrupted replacements, 2 mixed-loader reviews, 4 interrupted first installs, link finalization, cancellation, stale approval, scanned restore and removal verified.');
  } finally {
    const current = fs.lstatSync(root);
    assert.equal(path.dirname(root), path.resolve(os.tmpdir()));
    assert.match(path.basename(root), prefix);
    assert.ok(current.isDirectory() && !current.isSymbolicLink() && current.ino === original.ino && current.dev === original.dev);
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 });
  }
}

async function capture(win, execute, locale, scenario = 'review') {
  const rect = await execute([
    'card.scrollIntoView({block:"center"});await document.fonts.ready;',
    'await new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r)));',
    'const detail=document.getElementById("detail");',
    'const sticky=detail.querySelector(".detail-sticky");',
    'const margin=card.getBoundingClientRect().y-sticky.getBoundingClientRect().bottom;',
    'if(margin<0)detail.scrollTop+=margin-1;',
    'const bounds=card.getBoundingClientRect();',
    'if(card.scrollWidth>card.clientWidth+1||bounds.y<sticky.getBoundingClientRect().bottom-1||',
    'bounds.bottom>detail.getBoundingClientRect().bottom+1)throw Error("Clipped install review");',
    'return {x:Math.floor(bounds.x),y:Math.floor(bounds.y),width:Math.ceil(bounds.width),height:Math.ceil(bounds.height)}',
  ].join(''));
  const hex = await execute('return getComputedStyle(card).borderLeftColor');
  const [r, g, b] = hex.match(/\d+/g).map(Number);
  let previous;
  for (let i = 0; i < 20; i++) {
    const image = await win.webContents.capturePage(rect, { stayHidden: true, stayAwake: true });
    const pixels = image.isEmpty() ? undefined : image.toBitmap();
    if (pixels && previous && pixels.equals(previous)) {
      let count = 0;
      for (let p = 0; p < pixels.length; p += 4) {
        if (pixels[p] === b && pixels[p + 1] === g && pixels[p + 2] === r && pixels[p + 3] === 255) count++;
      }
      if (count > 120) {
        fs.mkdirSync(path.join(base, 'out'), { recursive: true });
        saveScreenshot('mod-installation-' + scenario + '-' + locale + '.png', image.toPNG());
        return;
      }
    }
    previous = pixels;
    await pause(80);
  }
  throw Error('Missing stable installation review frame');
}

async function ordinaryRemoval(id, game, execute, until) {
  assert.ok(await execute('if(state.selected!==' + JSON.stringify(id) +
    '||state.detail.profile.path!==' + JSON.stringify(game) + ')throw Error("Unexpected removal target");' +
    'document.querySelector("#detail .uninstall:enabled").click();' +
    'return state.operation?.kind==="uninstall" && state.operation.gameId===state.selected && !state.operation.outcome;'));
  await until('ready && !!state.operation?.outcome && !!document.querySelector("#detail .operation-card .operation-phase")');
  const removal = await execute('return state.operation.outcome');
  assert.deepEqual([removal.status, removal.mutationStatus, removal.refreshStatus, removal.removalStop],
    ['success', 'committed', 'complete', undefined]);
  assert.ok(await execute('return !card && review.status==="clear" && state.detail.modRemovalReview.status==="clear" && ' +
    '!state.detail.receipts.length && !document.querySelector("#detail .uninstall")'));
  return removal.result;
}

async function checkFirst({ id, run, initial, execute, until, decisions, invoke, stale, scan, win, locale, parent }) {
  const { game, first } = run;
  const beforeScan = await scan();
  const stages = [first.stop];
  if (first.stop === 'dll-linked') stages.push('added');
  if (first.stop === 'linked') stages.push('recorded');
  let alias;
  for (const state of stages) {
    const item = await execute('if(review.status!=="found"||review.items.length!==1)throw Error("First install review missing");' +
      'return row;');
    assert.match(item.token, /^[a-f0-9-]{36}$/);
    assert.ok(!Object.hasOwn(item, 'revision'));
    const { key, action, paths } = checkFirstRow(item, first, state);
    if (item.temporary) alias = item.temporary;
    const rendered = await execute([
      'const key=' + JSON.stringify(key) + ';',
      'const visible=card.innerText;',
      'for(const tag of ["firstInstall","state."+row.state,"receipt."+row.receipt,key+".button"])',
      'if(!visible.includes(label(tag)))throw Error("Missing first install label "+tag);',
      'for(const tag of ["verified","unverified","restore.button"])',
      'if(visible.includes(label(tag)))throw Error("Unexpected backup label "+tag);',
      'const lines=[state.detail.profile.path,row.file];',
      'if(row.temporary)lines.push(label("temporary")+" — "+row.temporary);',
      'const retain=row.temporary?key+".retain":"firstRetain";',
      'const dialog={type:"warning",title:label("title"),message:label(key+".question"),',
      'detail:[...lines,"",label(key+".scope"),label(retain)].join("\\n"),',
      'buttons:[t("ui.mods.cancel"),label(key+".button")],defaultId:0,cancelId:0};',
      'const mods=state.detail.mods,toggles=[...document.querySelectorAll("#detail .mod .toggle")];',
      'const target=mods.findIndex(m=>m.file===row.file);',
      'const peer=mods.findIndex(m=>m.file!==row.file&&m.file.endsWith("/새 모드.dll"));',
      'return {visible,dialog,held:target<0?null:toggles[target]?.disabled,peerEnabled:!!toggles[peer]&&!toggles[peer].disabled,',
      'paths:[...card.querySelectorAll("code")].filter(n=>n.tabIndex===0&&getComputedStyle(n).userSelect==="all").map(n=>n.textContent),',
      'actions:[...card.querySelectorAll("[data-action]:enabled")].map(n=>n.dataset.action),',
      'remove:!!document.querySelector("#detail .uninstall:enabled")};',
    ].join(''));
    assert.deepEqual(rendered.paths, paths);
    assert.deepEqual(rendered.actions, [action]);
    assert.equal(rendered.held, state === 'vacant' ? null : true);
    assert.ok(rendered.peerEnabled && !rendered.remove && !rendered.visible.includes(game));
    assert.doesNotMatch(rendered.visible, /ui\.mod|[a-f0-9]{64}|fixture-private|undefined/);
    if (state === 'dll-linked') await capture(win, execute, locale, 'first');
    const old = snapshot(game);
    assert.equal(await invoke(id, item.token, 'restore'), stale);
    // A cancel consumes the token. Reopen the confirmation from the refreshed
    // card with a new token before changing anything in this synthetic game.
    for (const response of [0, 1]) {
      const token = await execute('return row.token');
      if (response) assert.ok(token && token !== item.token);
      decisions.push({ expected: rendered.dialog, response });
      assert.ok(await execute('const b=card.querySelector("[data-action=' + action + ']:enabled");' +
        'b.focus();b.click();return [...card.querySelectorAll("button")].every(n=>n.disabled)'));
      await until('ready && review && !review.items.some(r=>r.token===' + JSON.stringify(token) + ')');
      assert.equal(await invoke(id, token, action), stale);
      assert.equal(await execute('return document.getElementById("status").textContent'),
        await execute('return label(' + JSON.stringify(response ? key + '.done' : 'cancelled') + ')'));
      if (!response) assert.deepEqual(snapshot(game), old);
      assert.deepEqual(await scan(), beforeScan);
    }
  }
  assert.ok(await execute('return !card && review.status==="clear"'));
  const final = snapshot(game);
  checkFirstFiles(first, initial, final, alias);
  if (first.stop === 'vacant') {
    assert.ok(await execute('return !state.detail.receipts.length && !document.querySelector("#detail .uninstall")'));
    return;
  }
  await checkFirstReceipt(game, first);
  await checkFirstRoot(path.dirname(game), parent, game, process.ppid);
  const result = await ordinaryRemoval(id, game, execute, until);
  checkFirstRemoval(first, result, final, snapshot(game));
  assert.deepEqual(await scan(), beforeScan);
}

async function checkMixed({ id, run, initial, execute, until, decisions, invoke, stale, scan, win, locale }) {
  const { game, linked, other } = run;
  const review = () => execute('return review');
  const beforeScan = await scan();
  const start = await review();
  assert.equal(start.items.length, 2);
  const item = start.items.find(r => r.loaderId === linked.loaderId);
  const held = start.items.find(r => r.loaderId === other.loaderId);
  assert.deepEqual([item.state, item.receipt, item.actions, item.file, item.name, item.backupVerified],
    ['linked', 'linked', ['finalize'], linked.file, linked.name, true]);
  assert.deepEqual([held.state, held.file, held.name, held.token, held.actions,
    held.receipt, held.backupVerified, held.waitingForPublication],
    ['unverified', other.file, other.name, undefined, [], 'missing', true, true]);
  assert.match(item.temporary, /^\.indiedeck\/receipts\/\.indiedeck-receipt-[a-f0-9-]{36}\.tmp$/);
  assert.ok(!Object.hasOwn(item, 'revision'));
  const rendered = await execute([
    'const verified=card.querySelector(".mod-installation-item[data-state=linked]");',
    'const peer=card.querySelector(".mod-installation-item[data-state=unverified]");',
    'for(const key of ["waitingForPublication","receipt.missing","verified"])',
    'if(!peer.innerText.includes(label(key)))throw Error("Missing waiting label "+key);',
    'for(const key of ["state.linked","receipt.linked","temporary","finalize.button"])',
    'if(!verified.innerText.includes(label(key)))throw Error("Missing linked label "+key);',
    'return {paths:[...verified.querySelectorAll("code")].map(n=>n.textContent),',
    'actions:[...card.querySelectorAll("[data-action]:enabled")].map(n=>n.dataset.action),',
    'visible:card.innerText,remove:!!document.querySelector("#detail .uninstall:enabled")};',
  ].join(''));
  assert.deepEqual(rendered.paths, [item.file, item.backup, item.temporary]);
  assert.deepEqual(rendered.actions, ['finalize']);
  assert.ok(!rendered.remove && !rendered.visible.includes(game));
  assert.doesNotMatch(rendered.visible, /ui\.mod|[a-f0-9]{64}|fixture-private/);
  if (linked.loaderId === 'bepinex6-mono') {
    win.setContentSize(1280, 1100);
    await capture(win, execute, locale, 'linked');
  }
  const canonical = '.indiedeck/receipts/mod-' + item.name + '.json';
  const record = path.join(game, canonical);
  assert.equal(fs.lstatSync(record).nlink, 2);
  assert.deepEqual(initial[canonical], initial[item.temporary]);
  const decide = async (choice, token, response) => {
    const expected = await execute([
      'const key=' + JSON.stringify(choice) + ';',
      'const r=review.items.find(r=>r.token===' + JSON.stringify(token) + ');',
      'const lines=[state.detail.profile.path,r.file,r.backup];',
      'if(key==="finalize")lines.push(label("temporary")+" — "+r.temporary);',
      'return {type:"warning",title:label("title"),message:label(key+".question"),',
      'detail:[...lines,"",label(key+".scope"),label(key==="finalize"?"finalize.retain":"retain")].join("\\n"),',
      'buttons:[t("ui.mods.cancel"),label(key+".button")],defaultId:0,cancelId:0};',
    ].join(''));
    decisions.push({ expected, response });
    assert.ok(await execute('const b=card.querySelector("[data-action=' + choice + ']:enabled");' +
      'b.focus();b.click();return [...card.querySelectorAll("button")].every(x=>x.disabled)'));
    await until('ready && !review.items.some(item=>item.token===' + JSON.stringify(token) + ')');
    assert.equal(await invoke(id, token, choice), stale);
    if (response) {
      assert.equal(await execute('return document.getElementById("status").textContent'),
        await execute('return label("' + choice + '.done")'));
    }
  };
  assert.equal(await invoke(id, item.token, 'close'), stale);
  await decide('finalize', item.token, 0);
  const retry = (await review()).items.find(row => row.file === item.file);
  assert.ok(retry.token && retry.token !== item.token);
  assert.deepEqual(snapshot(game), initial);
  await decide('finalize', retry.token, 1);
  const after = snapshot(game);
  assert.equal(fs.lstatSync(record).nlink, 1);
  const expected = { ...initial };
  delete expected[item.temporary];
  // Removing an alias may update ctime. The canonical inode, write time,
  // bytes and every other file must be unchanged.
  expected[canonical] = [...initial[canonical]];
  expected[canonical][2] = after[canonical][2];
  assert.deepEqual(after, expected);
  const current = (await review()).items;
  const done = current.find(r => r.file === linked.file);
  assert.deepEqual([done.state, done.actions, done.temporary], ['recorded', ['close'], undefined]);
  const released = current.find(r => r.file === other.file);
  assert.equal(released.state, 'replaced');
  assert.ok(!released.waitingForPublication);
  assert.ok(await execute('return !card.innerText.includes(label("waitingForPublication"))'));
  assert.ok(await execute('return !!document.querySelector("#detail .uninstall:disabled")'));
  await decide('close', done.token, 1);
  const remaining = (await review()).items;
  assert.equal(remaining.length, 1);
  const [pending] = remaining;
  assert.deepEqual([pending.file, pending.actions], [other.file, ['finish', 'restore']]);
  assert.ok(await execute('return !!document.querySelector("#detail .uninstall:enabled")'));
  await decide('finish', pending.token, 1);
  assert.deepEqual(await review(), { status: 'clear', items: [] });
  assert.ok(await execute('return !card && state.detail.receipts.length===2 && !!document.querySelector("#detail .uninstall:enabled")'));
  assert.deepEqual(await scan(), beforeScan);
  const final = snapshot(game);
  const peerReceipt = '.indiedeck/receipts/mod-' + other.name + '.json';
  const newRecord = JSON.parse(fs.readFileSync(path.join(game, peerReceipt), 'utf8'));
  assert.deepEqual(newRecord.entries, [{ path: other.file, operation: 'modify', sha256: hash(other.after),
    backup: pending.backup, backupSha256: hash(other.before) }]);
  for (const name of Object.keys(expected)) if (name.startsWith('.indiedeck/mod-installs/')) delete expected[name];
  expected[peerReceipt] = final[peerReceipt];
  assert.deepEqual(final, expected);

  // Exercise the ordinary removal control only for this synthetic game.
  // Neither recovery should have left a stale hold or a forced removal path.
  assert.equal(fs.realpathSync(game), game);
  assert.equal(path.basename(game), '두 로더');
  assert.match(path.basename(path.dirname(game)), /^indiedeck-dual-[a-zA-Z0-9]+$/);
  const result = await ordinaryRemoval(id, game, execute, until);
  assert.equal(result.length, 2);
  const removed = snapshot(game);
  for (const file of verifyRemovalCopies([linked, other], final, removed)) expected[file] = removed[file];
  delete expected[canonical];
  delete expected[peerReceipt];
  for (const mod of [linked, other]) {
    const output = result.find(entry => entry.receipt === mod.name);
    assert.deepEqual([output.removed, output.restored, output.keptModified, output.missing], [[], [mod.file], [], []]);
    assert.equal(fs.readFileSync(path.join(game, mod.file), 'utf8'), mod.before);
    expected[mod.file] = removed[mod.file];
  }
  assert.deepEqual(removed, expected);
  assert.deepEqual(await scan(), beforeScan);
}

async function check({ app, dialog }) {
  const home = process.env.INDIEDECK_HOME;
  const root = path.dirname(home);
  assert.equal(process.env.INDIEDECK_SMOKE, '1');
  assert.equal(process.env.INDIEDECK_SMOKE_SECURITY, '1');
  assert.equal(path.dirname(root), path.resolve(os.tmpdir()));
  assert.match(path.basename(root), prefix);
  assert.equal(path.basename(home), 'home');
  const config = JSON.parse(fs.readFileSync(path.join(home, 'config.json'), 'utf8'));
  const runs = JSON.parse(fs.readFileSync(path.join(root, 'runs.json'), 'utf8'));
  assert.deepEqual(config.roots, [path.join(root, 'games')]);
  assert.equal(runs.length, 18);
  const files = runs.map(({ game }) => {
    assert.equal(path.dirname(path.dirname(game)), config.roots[0]);
    assert.equal(fs.realpathSync(game), game);
    return snapshot(game);
  });
  const profile = path.join(home, 'electron-profile');
  fs.mkdirSync(profile);
  app.setPath('userData', profile);
  app.setPath('sessionData', profile);
  for (const flag of ['disable-background-networking', 'disable-background-timer-throttling', 'disable-renderer-backgrounding']) {
    app.commandLine.appendSwitch(flag);
  }
  let denied = 0, dialogCount = 0;
  const decisions = [];
  const deny = () => { denied++; throw Error('Unexpected dialog, network or external process'); };
  dialog.showMessageBoxSync = dialog.showOpenDialogSync = dialog.showOpenDialog = deny;
  dialog.showMessageBox = async (_, options) => {
    if (!decisions.length) return deny();
    const { expected, response, beforeAnswer } = decisions.shift();
    for (const [key, value] of Object.entries(expected)) assert.deepEqual(options[key], value, key);
    dialogCount++;
    await beforeAnswer?.();
    return { response };
  };
  http.request = http.get = https.request = https.get = globalThis.fetch = net.createConnection = net.connect = deny;
  restrictModListen(net, deny);
  childProcess.ChildProcess.prototype.spawn = deny;
  for (const name of ['spawn', 'spawnSync', 'exec', 'execSync', 'execFile', 'execFileSync', 'fork']) childProcess[name] = deny;
  syncBuiltinESMExports();
  const created = new Promise(resolve => app.once('browser-window-created', (_, win) => {
    delete process.env.INDIEDECK_SMOKE;
    win.show = () => {};
    win.webContents.setBackgroundThrottling(false);
    win.webContents.once('did-finish-load', () => resolve(win));
  }));
  await import('../packages/desktop/dist/main.js');
  const win = await created;
  const execute = code => win.webContents.executeJavaScript(
    '(async()=>{const {state}=await import("./store.js");const {t}=await import("./i18n.js");' +
    'const card=document.querySelector("#detail .mod-installation-review");' +
    'const review=state.detail?.modInstallationReview,row=review?.items[0];' +
    'const label=key=>t("ui.modInstallationReview."+key);' +
    'const ready=document.getElementById("detail").getAttribute("aria-busy")==="false";' +
    code + '})()');
  const until = waitForModUI(execute, () => denied);
  await until("document.body.dataset.libraryState==='ready' && state.games.length===" + runs.length);
  const select = async game => {
    const id = await execute('return state.games.find(game=>game.path===' + JSON.stringify(game) + ').id');
    await execute('[...document.querySelectorAll("#gameList .game")].find(node=>node.dataset.gameId==="' + id + '").click()');
    await until('ready && state.detail?.profile.id===' + JSON.stringify(id) + ' && !!card');
    return id;
  };
  const scan = () => execute('return (await window.indiedeck.security.current()).task');
  const stale = await execute('return t("ui.mods.stale")');
  const invoke = (gameId, token, action) => execute('try {await window.indiedeck.mods.resolveInstallation(...' +
    JSON.stringify([gameId, token, action]) + ');return null}catch(error){return error.message}');
  const same = () => runs.forEach((run, i) => assert.deepEqual(snapshot(run.game), files[i]));
  for (const [i, run] of runs.entries()) {
    markScenario('installation-' + (i + 1));
    if (run.linked || run.first) {
      const id = await select(run.game);
      const verify = run.first ? checkFirst : checkMixed;
      await verify({ id, run, initial: files[i], execute, until, decisions, invoke, stale, scan, win,
        locale: config.locale, parent: config.roots[0] });
      files[i] = snapshot(run.game);
      same();
      continue;
    }
    const { game, loader, stage, output } = run;
    const [expectedState, expectedReceipt, action] = cases[stage];
    const id = await select(game);
    const result = await execute([
      'if(!row||review.status!=="found"||review.items.length!==1)throw Error("Missing review "+JSON.stringify(review));',
      'const visible=card.innerText;',
      'for(const key of ["title","state."+row.state,"receipt."+row.receipt,"verified"])',
      'if(!visible.includes(label(key)))throw Error("Missing label "+key);',
      'const mod=state.detail.mods.findIndex(m=>m.file===row.file);',
      'const toggles=[...document.querySelectorAll("#detail .mod .toggle")];',
      'return {row,visible,enabled:!toggles[mod]?.disabled,other:toggles.some(btn=>!btn.disabled),',
      'removal:state.detail.modRemovalReview.status,actions:[...card.querySelectorAll("button[data-action]:enabled")].map(btn=>btn.dataset.action),',
      'paths:[...card.querySelectorAll("code")].filter(c=>c.tabIndex===0&&getComputedStyle(c).userSelect==="all").map(c=>c.textContent)};',
    ].join(''));
    assert.deepEqual([result.row.loaderId, result.row.file, result.row.name, result.row.state,
      result.row.receipt, result.row.backupVerified, result.removal, result.enabled, result.other],
    [loader, output, 'Paper', expectedState, expectedReceipt, true, 'clear', false, true]);
    assert.deepEqual(result.paths, [output, result.row.backup]);
    assert.deepEqual(result.actions, !action ? [] : action === 'close' ? ['close'] : ['finish', 'restore']);
    assert.ok(!Object.hasOwn(result.row, 'revision') && !result.visible.includes(root));
    assert.doesNotMatch(result.visible, /ui\.mod|[a-f0-9]{64}|fixture-private/);
    assert.deepEqual(snapshot(game), files[i]);
    if (!action) {
      assert.equal(result.row.token, undefined);
      assert.equal(await invoke(id, 'forged', 'finish'), stale);
      assert.deepEqual(snapshot(game), files[i]);
      continue;
    }
    if (loader === 'melonloader' && stage === 'renamed') await capture(win, execute, config.locale);
    const originalToken = result.row.token;
    assert.match(originalToken, /^[a-f0-9-]{36}$/);
    assert.equal(await invoke(id, originalToken, action === 'close' ? 'finish' : 'close'), stale);
    assert.equal(await invoke(id, { file: output, token: originalToken }, action), stale);
    const expected = await execute([
      'const key=' + JSON.stringify(action) + ';',
      'return {type:"warning",title:label("title"),message:label(key+".question"),',
      'detail:[state.detail.profile.path,row.file,row.backup,"",label(key+".scope"),label("retain")].join("\\n"),',
      'buttons:[t("ui.mods.cancel"),label(key+".button")],defaultId:0,cancelId:0}',
    ].join(''));
    const click = () => execute('const b=card.querySelector("button[data-action=' + action + ']");b.focus();b.click();' +
      'return [...card.querySelectorAll("button")].every(btn=>btn.disabled)');
    const previousScan = await scan();
    decisions.push({ expected, response: 0 });
    assert.ok(await click());
    await until('ready && row?.token && row.token!==' + JSON.stringify(originalToken));
    assert.equal(await invoke(id, originalToken, action), stale);
    assert.deepEqual(snapshot(game), files[i]);
    assert.deepEqual(await scan(), previousScan);

    const token = await execute('return row.token');
    const replacement = loader === 'bepinex5' && stage === 'write';
    const file = path.join(game, output);
    decisions.push({ expected, response: 1, beforeAnswer: () => {
      if (!replacement) return;
      // Replace the fixture during confirmation, preserving even its bytes.
      assert.equal(fs.realpathSync(file), file);
      assert.equal(fs.readFileSync(file, 'utf8'), 'original');
      fs.renameSync(file, path.join(path.dirname(game), 'held.original'));
      fs.writeFileSync(file, 'original', { flag: 'wx' });
      files[i] = snapshot(game);
    } });
    assert.ok(await click());
    if (replacement) {
      await until('ready && row?.state==="unverified" && !card.querySelector("[data-action]")');
      assert.deepEqual(snapshot(game), files[i]);
      assert.equal(await execute('return document.querySelector("#status").textContent'), stale);
      // Sticky errors deliberately outrank later successes until dismissed.
      await execute('document.getElementById("dismissStatus").click()');
    } else {
      await until('ready && !card && review?.status==="clear"');
      assert.equal(await execute('return document.querySelector("#status").textContent'),
        await execute('return label("' + action + '.done")'), loader + ' ' + stage + ' ' + action);
      const before = files[i], next = snapshot(game);
      const marker = Object.keys(before).find(file => file.startsWith('.indiedeck/mod-installs/'));
      assert.match(marker, /^\.indiedeck\/mod-installs\/[a-f0-9]{64}\.json$/);
      assert.ok(!(marker in next));
      const expectedFiles = { ...before };
      delete expectedFiles[marker];
      if (action === 'finish') {
        const name = '.indiedeck/receipts/mod-Paper.json';
        const record = JSON.parse(fs.readFileSync(path.join(game, name), 'utf8'));
        assert.deepEqual([record.kind, record.componentId, record.gamePath, record.entries.length], ['mod', 'Paper', game, 1]);
        assert.deepEqual(record.entries[0], { path: output, operation: 'modify',
          sha256: hash('installed'), backup: result.row.backup, backupSha256: hash('original') });
        expectedFiles[name] = next[name];
      } else if (action === 'restore') {
        assert.equal(fs.readFileSync(file, 'utf8'), 'original');
        const actual = await scan();
        assert.equal(actual.kind, 'scan-file');
        assert.equal(actual.status, 'complete');
        assert.equal(actual.result.fingerprint.sha256, hash('original'));
        assert.notEqual(previousScan?.id, actual.id);
        expectedFiles[output] = next[output];
      }
      assert.deepEqual(next, expectedFiles);
      files[i] = next;
    }
    if (action !== 'restore') assert.deepEqual(await scan(), previousScan);
    assert.equal(await invoke(id, token, action), stale);
    same();
  }
  assert.equal(dialogCount, 40);
  assert.equal(decisions.length, 0);
  assert.equal(denied, 0);
  same();
  console.log('[mod-installations] passed');
}

if (process.versions.electron) {
  const electron = (await import('electron')).default;
  void check(electron).then(() => electron.app.exit(0), error => { console.error(error); electron.app.exit(1); });
} else {
  await launch(process.argv[2] ?? 'ko');
}
