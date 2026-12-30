// After building: node scripts/check-mod-target-desktop.mjs ko (or en).
// The real detail panel must toggle and install only on the selected loader.
import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import http from 'node:http';
import https from 'node:https';
import { syncBuiltinESMExports } from 'node:module';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { saveScreenshot } from './offline/screenshots.mjs';
import { markScenario, runModDesktop, waitForModUI } from './fixtures/mod-desktop.mjs';
import { denyReceipt } from './fixtures/mod-removal-fault.mjs';
import { assertOnlyCleanup, assertOnlyRestore, removalKey } from './fixtures/mixed-removal-fault.mjs';
import { assertBatchChanges, batchIds, denyBravo, prepareBatch, stopAt } from './fixtures/mod-batch.mjs';
import {
  assertOverlayChanges, denyIni, overlayNotice, overlayPlan, overlayStop, prepareOverlay,
} from './fixtures/font-removal-batch.mjs';
import { setTimeout as pause } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

const base = fileURLToPath(new URL('..', import.meta.url));
const prefix = /^indiedeck-mod-target-[a-zA-Z0-9]+$/;
const bep = 'BepInEx/plugins/Same.dll';
const melon = 'Mods/Same.dll';
const overlap = { loaderId: 'melonloader', dir: 'Mods', name: 'Same', bytes: 'cancelled replacement' };
const melonFile = enabled => enabled ? melon : melon + '.disabled';
const gamePath = root => path.join(root, 'games', 'TwinPlugins');
const additions = [
  { loaderId: 'melonloader', dir: 'Mods', name: 'NewMelon', bytes: 'selected MelonLoader source' },
  { loaderId: 'bepinex5', dir: 'BepInEx/plugins', name: 'NewBep', bytes: 'selected BepInEx source' },
];
const source = (root, mod) => path.join(root, 'inbox', mod.name + '.dll');
const digest = bytes => createHash('sha256').update(bytes).digest('hex');

function files(enabled) {
  const exe = Buffer.alloc(512);
  exe.writeUInt16LE(0x5a4d); exe.writeUInt32LE(0x80, 0x3c);
  exe.writeUInt32LE(0x4550, 0x80); exe.writeUInt16LE(0x8664, 0x84);
  return {
    'Game.exe': exe, 'UnityPlayer.dll': 'fixture', 'Game_Data/globalgamemanagers': '2021.3.16f1',
    'Game_Data/Managed/Assembly-CSharp.dll': 'fixture',
    'BepInEx/core/BepInEx.dll': 'fixture loader 1', 'MelonLoader/net35/MelonLoader.dll': 'fixture loader 2',
    [bep]: 'BepInEx mod to preserve', [melonFile(enabled)]: 'MelonLoader mod to toggle',
  };
}

function verify(root, enabled, installed = []) {
  const game = gamePath(root);
  const expected = files(enabled);
  const entries = fs.readdirSync(game, { recursive: true, encoding: 'utf8' }).filter(relative => {
    const stat = fs.lstatSync(path.join(game, relative));
    assert.ok(!stat.isSymbolicLink());
    return stat.isFile();
  }).map(relative => relative.split(path.sep).join('/'));
  const receipts = [];
  for (const mod of installed) {
    const file = mod.dir + '/' + mod.name + '.dll';
    expected[file] = mod.bytes;
    const receipt = '.indiedeck/receipts/mod-' + mod.name + '.json';
    receipts.push(receipt);
    const record = JSON.parse(fs.readFileSync(path.join(game, receipt), 'utf8'));
    assert.equal(record.kind, 'mod');
    assert.equal(record.componentId, mod.name);
    assert.deepEqual(record.entries.map(entry => [entry.path, entry.operation, entry.sha256]),
      [[file, 'create', digest(mod.bytes)]]);
  }
  assert.deepEqual(entries.sort(), [...Object.keys(expected), ...receipts].sort());
  for (const [relative, bytes] of Object.entries(expected)) {
    assert.deepEqual(fs.readFileSync(path.join(game, relative)), Buffer.from(bytes), relative);
  }
  const other = fs.lstatSync(path.join(game, bep), { bigint: true });
  return [other.ino, other.mtimeNs, other.ctimeNs];
}

// A hidden window can return the previously scrolled panel after layout has
// settled. Require the panel's theme colour and two matching painted frames.
async function paintedPanel(win, rect, tone) {
  const hex = await win.webContents.executeJavaScript(
    'getComputedStyle(document.documentElement).getPropertyValue(' + JSON.stringify('--' + tone) + ').trim()');
  assert.match(hex, /^#[a-f\d]{6}$/i);
  const [red, green, blue] = Buffer.from(hex.slice(1), 'hex');
  let previous;
  for (let i = 0; i < 20; i++) {
    const image = await win.webContents.capturePage(rect, { stayHidden: true, stayAwake: true });
    const pixels = image.isEmpty() ? undefined : image.toBitmap();
    if (pixels && previous && pixels.equals(previous)) {
      let top = 0, bottom = 0;
      for (let j = 0; j < pixels.length; j += 4) {
        if (pixels[j + 3] < 200 || Math.abs(pixels[j + 1] - green) > 8 ||
            Math.abs(pixels[j] - blue) > 8 || Math.abs(pixels[j + 2] - red) > 8) continue;
        if (j < pixels.length / 2) top++; else bottom++;
      }
      if (top > 8 && bottom > 8) return image;
    }
    previous = pixels;
    await pause(80);
  }
  throw Error('Missing stable mod panel with ' + tone + ' styling');
}

// Start with a selected game and no removal history. Refresh the same game
// after each change so stale data and an empty state cannot pass as a review.
async function checkRemovalCopies(game, locale, win, execute, until) {
  const prefix = '.indiedeck/mod-recovery-0f701dd9-769b-4ad6-86ec-52191ca0604';
  const relative = prefix + '1', empty = prefix + '2';
  const file = p => path.join(game, p);
  const snapshot = () => ['', ...fs.readdirSync(game, { recursive: true }).sort()].map(p => {
    const st = fs.lstatSync(file(p), { bigint: true });
    assert.ok(!st.isSymbolicLink());
    return [p, st.ino, st.mtimeNs, st.ctimeNs, st.isFile() ? digest(fs.readFileSync(file(p))) : null];
  });
  const selector = 'document.querySelector("#detail .mod-removal-review")';
  const refresh = async status => {
    await execute('document.querySelector("#gameList .game").click()');
    await until('state.detail?.modRemovalReview?.status === ' + JSON.stringify(status) +
      ' && document.getElementById("detail").getAttribute("aria-busy")==="false"');
  };
  assert.equal(await execute('return state.detail.modRemovalReview.status'), 'clear');
  assert.equal(await execute('return !!' + selector), false);
  fs.mkdirSync(file(relative), { recursive: true });
  fs.mkdirSync(file(empty));
  const copies = [relative + '/0.bin', relative + '/1.bin'];
  for (const copy of copies) fs.writeFileSync(file(copy), 'fixture-private', { flag: 'wx' });
  const before = snapshot();
  await refresh('found');
  assert.deepEqual(await execute('return state.detail.modRemovalReview.folders'), [
    { path: relative, copies: 2, issues: [] }, { path: empty, copies: 0, issues: [] },
  ]);
  assert.equal(await execute('return ' + selector + '.open'), false);
  assert.equal(await execute('return !!' + selector + '.querySelector("button,input,a,select")'), false);
  assert.deepEqual(snapshot(), before);

  const unexpected = relative + '/fixture-private.ini';
  fs.writeFileSync(file(unexpected), 'fixture-private', { flag: 'wx' });
  const partial = snapshot();
  await refresh('incomplete');
  const card = await execute([
    'const card=' + selector + ';',
    'card.querySelector("summary").click();card.scrollIntoView({block:"center"});',
    'await document.fonts.ready;await new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r)));',
    'const bounds=card.getBoundingClientRect(), detail=document.getElementById("detail");',
    'const sticky=detail.querySelector(".detail-sticky");',
    'const top=sticky?sticky.getBoundingClientRect().bottom:detail.getBoundingClientRect().top;',
    'if(!card.open||card.scrollWidth>card.clientWidth+1||bounds.y<top-1||bounds.bottom>detail.getBoundingClientRect().bottom+1)throw Error("Clipped copy review");',
    'return {paths:[...card.querySelectorAll("code")].filter(el=>getComputedStyle(el).userSelect==="all").map(el=>el.textContent),',
    'text:card.innerText,write:!!card.querySelector("button,a,input,select"),',
    'rect:{x:Math.floor(bounds.x),y:Math.floor(bounds.y),width:Math.ceil(bounds.width),height:Math.ceil(bounds.height)}};',
  ].join(''));
  assert.deepEqual(card.paths, [relative, empty]);
  assert.equal(card.write, false);
  for (const key of ['title', 'partial', 'empty', 'count', 'issue.unexpected', 'disclaimer']) {
    const message = await execute('return t("ui.modRemovalReview.' + key + '",{count:2})');
    assert.ok(card.text.includes(message));
  }
  assert.ok(!card.text.includes(game));
  assert.doesNotMatch(card.text, /fixture-private|ui\.modRemovalReview/);
  const shot = await paintedPanel(win, card.rect, 'warn');
  saveScreenshot('mod-copy-review-' + locale + '.png', shot.toPNG());
  assert.deepEqual(snapshot(), partial);
  for (const name of [...copies, unexpected]) fs.unlinkSync(file(name));
  for (const name of [relative, empty]) fs.rmdirSync(file(name));
  await refresh('clear');
  assert.equal(await execute('return !!' + selector), false);
}

// Extend the actual NewBep installation with an overwritten, disabled DLL.
// The receipt keeps its canonical path while the installed bytes are parked.
function parkSwapped(game, store, record, replace) {
  const relative = 'BepInEx/plugins/Swapped.dll';
  const active = path.join(game, relative);
  const parked = active + '.disabled';
  const backup = '.indiedeck/backups/original/Swapped.dll';
  const saved = path.join(game, backup);
  const original = 'original Swapped', modified = 'installed Swapped';
  const receipt = JSON.parse(record.toString('utf8'));
  receipt.entries.push({ operation: 'modify', path: relative, sha256: digest(modified),
    backup, backupSha256: digest(original) });
  const mixed = Buffer.from(JSON.stringify(receipt));
  fs.mkdirSync(path.dirname(saved), { recursive: true });
  fs.writeFileSync(saved, original, { flag: 'wx' });
  fs.writeFileSync(parked, modified, { flag: 'wx' });
  fs.writeFileSync(store, mixed);
  return {
    relative,
    beforeDenial() {
      assert.deepEqual(fs.readFileSync(store), mixed);
      assert.equal(fs.readFileSync(active, 'utf8'), original);
      assert.throws(() => fs.lstatSync(parked), { code: 'ENOENT' });
      if (replace) fs.writeFileSync(active, 'fixture-private');
    },
    verifyAndReset(copy) {
      assert.deepEqual(fs.readFileSync(store), mixed);
      if (replace) {
        assert.equal(fs.readFileSync(active, 'utf8'), 'fixture-private');
        assert.throws(() => fs.lstatSync(parked), { code: 'ENOENT' });
        assert.equal(fs.readFileSync(copy, 'utf8'), modified);
        const outside = path.dirname(game);
        fs.renameSync(active, path.join(outside, 'replacement.saved'));
        fs.renameSync(copy, parked);
      }
      assert.throws(() => fs.lstatSync(active), { code: 'ENOENT' });
      assert.equal(fs.readFileSync(parked, 'utf8'), modified);
      assert.equal(fs.readFileSync(saved, 'utf8'), original);
      fs.writeFileSync(store, record);
      fs.unlinkSync(parked);
      fs.unlinkSync(saved);
    },
  };
}

const previews = ['keep', 'cleanup'];
const restorePreviews = ['restore', 'addon-active', 'addon-parked'];
const overlays = ['changed', 'backup', 'stale', 'failed'];

// The plan binds the absolute game path and directory identity. Stage each
// interrupted tree at the same disposable path and move it back intact.
function swapPreview(root, name, load) {
  const current = gamePath(root), saved = path.join(root, 'preview-' + name);
  const [from, to] = load ? [saved, current] : [current, saved];
  assert.ok([...previews, ...restorePreviews, 'base', 'batch', ...overlays.map(key => 'overlay-' + key)].includes(name));
  assert.equal(path.dirname(root), path.resolve(os.tmpdir()));
  assert.match(path.basename(root), prefix);
  for (const dir of [root, from, path.dirname(to)]) {
    assert.equal(fs.realpathSync(dir), dir);
    assert.ok(fs.lstatSync(dir).isDirectory());
  }
  assert.ok(!fs.existsSync(to));
  fs.renameSync(from, to);
}

function preparePreviews(root, env) {
  const game = gamePath(root);
  fs.writeFileSync(path.join(root, '.preview-owner'), String(process.pid), { flag: 'wx' });
  swapPreview(root, 'base', false);
  for (const action of [...previews, ...restorePreviews]) {
    fs.cpSync(path.join(root, 'preview-base'), game, { recursive: true, errorOnExist: true, force: false });
    const child = childProcess.spawnSync(process.execPath, [path.join(base, 'scripts/fixtures/mod-preview-game.mjs'), action], {
      env, cwd: root, windowsHide: true, timeout: 15_000, encoding: 'utf8',
    });
    if (child.error) throw child.error;
    assert.equal(child.status, 86, child.stderr + child.stdout);
    swapPreview(root, action, false);
  }
  swapPreview(root, 'base', true);
}

// Observe the main process's offline scanner notifications synchronously.
// Every distinct completion must precede even the first restore ticket.
async function checkScanOrder(win, snapshot, before, mixed, approve) {
  const contents = win.webContents, send = contents.send;
  const pending = new Set(), scans = [];
  contents.send = function (channel, data, ...args) {
    const task = channel === 'security:status' && data?.task;
    if (task?.kind === 'scan-file') {
      if (task.status === 'running') pending.add(task.id);
      else if (pending.delete(task.id)) {
        scans.push({ status: task.status, hash: task.result?.fingerprint?.sha256, state: snapshot() });
      }
    }
    return send.call(this, channel, data, ...args);
  };
  try { await approve(); } finally { contents.send = send; }
  const names = mixed ? ['Legacy', 'Main', 'Addon'] : ['Addon'];
  assert.equal(pending.size, 0);
  assert.deepEqual(scans.map(s => s.hash), names.map(name => digest('fixture-private-' + name)));
  for (const scan of scans) {
    assert.equal(scan.status, 'complete');
    assert.deepEqual(scan.state, before);
  }
}

function removalSnapshot(game, home) {
  return [game, home].map(dir => {
    const names = dir === game ? ['', ...fs.readdirSync(game, { recursive: true })] :
      ['config.json', 'library.json', 'mod-removals', ...fs.readdirSync(path.join(home, 'mod-removals'), { recursive: true })
        .map(name => path.join('mod-removals', name))];
    return names.sort().map(name => {
      const file = path.join(dir, name);
      const st = fs.lstatSync(file, { bigint: true });
      assert.ok(!st.isSymbolicLink());
      return [name, st.ino, st.ctimeNs, st.mtimeNs, st.isFile() ? digest(fs.readFileSync(file)) : null];
    });
  });
}

async function checkPreviews(root, locale, win, execute, until, decisions, cases = previews) {
  const game = gamePath(root);
  const home = path.join(root, 'home');
  const snapshot = () => removalSnapshot(game, home);
  const reload = async action => {
    await execute('document.querySelector("#gameList .game").click()');
    const expected = action ? 'state.detail?.modRemovalReview?.preview?.action===' + JSON.stringify(action) :
      'state.detail?.modRemovalReview?.status==="clear"';
    await until(expected + ' && document.getElementById("detail").getAttribute("aria-busy")==="false"');
  };
  swapPreview(root, 'base', false);
  const ready = 'document.getElementById("detail").getAttribute("aria-busy")==="false"';
  const control = method => 'document.querySelector("#detail .mod-removal-review button.mod-review-' + method + ':enabled")';
  const click = method => execute('const button=' + control(method) + ';button.closest("details").open=true;button.click()');
  const stale = async (method, revision) => {
    const stable = snapshot();
    const error = await execute('try { await window.indiedeck.mods.' + method + '(state.selected,' + revision +
      '); return null } catch(error) {return error.message}');
    assert.equal(error, await execute('return t("ui.mods.stale")'));
    assert.deepEqual(snapshot(), stable);
  };
  const dialog = async (method, action, slot, originals) => {
    const message = originals ? 'originalsMessage' : method === 'restore' ? 'message' : action;
    const labels = await execute([
      'const label=key=>t("ui.modRemovalReview.' + method + '."+key,{count:' + (originals ? 3 : 1) + ',copies:3,retained:' + (action === 'keep' ? 3 : 0) + '});',
      'return {title:label("title"),message:label("' + message + '"),detail:label("' + (originals ? 'originalsScope' : 'scope') + '"),',
      'buttons:[label("cancel"),label("' + (originals ? 'originalsButton' : 'button') + '")],defaultId:0,cancelId:0};',
    ].join(''));
    if (originals) {
      const lines = await execute('return ' + JSON.stringify(originals) +
        '.map(([operation,file])=>t("ui.modRemovalReview.preview.file."+operation)+" — "+file)');
      labels.detail += '\n\n' + lines.join('\n');
    } else if (slot) labels.detail += '\n\n' + slot;
    assert.doesNotMatch(JSON.stringify(labels), /fixture-private|ui\.modRemovalReview/);
    return labels;
  };
  for (const name of cases) {
    markScenario('preview-' + name);
    const restore = restorePreviews.includes(name);
    const mixed = name === 'restore';
    const action = restore ? 'restore' : name;
    const method = restore ? 'restore' : 'cleanup';
    const slot = restore ? 'Mods/Addon.dll' + (name === 'addon-parked' ? '.disabled' : '') : undefined;
    swapPreview(root, name, true);
    let before = snapshot();
    await reload(action);
    const result = await execute([
      'const card=document.querySelector("#detail .mod-removal-review");',
      'card.open=true;card.scrollIntoView({block:"center"});',
      'await document.fonts.ready;await new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r)));',
      'const panel=document.getElementById("detail");',
      'const top=panel.querySelector(".detail-sticky")?.getBoundingClientRect().bottom??panel.getBoundingClientRect().top;',
      'if(card.getBoundingClientRect().top<top)panel.scrollTop-=top-card.getBoundingClientRect().top+1;',
      'const b=card.getBoundingClientRect();',
      'if(card.scrollWidth>card.clientWidth+1 || b.y<top-1 || b.bottom>panel.getBoundingClientRect().bottom+1)throw Error("Invalid recovery preview "+JSON.stringify(b));',
      'return {text:card.innerText,action:card.dataset.action,',
      'controls:[...card.querySelectorAll("button,input,a,select")].map(el=>[el.matches("button.mod-review-' + method + ':enabled"),el.innerText]),',
      'canRestore:state.detail.modRemovalReview.preview.canRestore,',
      'includesOriginals:state.detail.modRemovalReview.preview.includesOriginals,',
      'mixed:!!card.querySelector(".mod-review-restore[data-originals=true]"),',
      'folder:state.detail.modRemovalReview.folders[0].path,',
      'files:[...card.querySelectorAll(".mod-review-file")].map(row=>[row.dataset.operation,row.querySelector("code").textContent]),',
      'rect:{x:Math.floor(b.x),y:Math.floor(b.y),width:Math.ceil(b.width),height:Math.ceil(b.height)}};',
    ].join(''));
    assert.equal(result.action, action);
    assert.equal(result.canRestore, restore ? true : undefined);
    assert.equal(result.includesOriginals, mixed ? true : undefined);
    assert.equal(result.mixed, mixed);
    assert.ok(!result.text.includes(game));
    assert.doesNotMatch(result.text, /fixture-private|ui\.modRemovalReview/);
    const expected = mixed ? [
      ['replace', 'Mods/Legacy.dll'], ['restore', 'Mods/Main.dll.disabled'],
      ['remove', 'Mods/Main.dll'], ['restore', 'Mods/Addon.dll'],
    ] : restore ? [['restore', slot]] : [];
    assert.deepEqual(result.files, expected);
    for (const key of ['action.' + action, 'counts', ...expected.map(([op]) => 'file.' + op)]) {
      const retained = mixed ? 0 : restore ? 2 : action === 'keep' ? 3 : 0;
      const message = await execute('return t("ui.modRemovalReview.preview.' + key + '",{copies:3,retained:' + retained + '})');
      assert.ok(result.text.includes(message), key);
    }
    assert.deepEqual(snapshot(), before);
    if (mixed) {
      assert.ok(result.text.includes(await execute('return t("ui.modRemovalReview.restore.originalsScope")')));
      const shot = await paintedPanel(win, result.rect, 'accent');
      saveScreenshot('mod-removal-preview-' + locale + '.png', shot.toPNG());
      assert.deepEqual(snapshot(), before);
    }
    {
      const labels = await dialog(method, action, slot, mixed ? expected : undefined);
      assert.deepEqual(result.controls, [[true, labels.buttons[1]]]);
      const button = control(method);
      if (name === 'addon-parked') {
        const shot = await paintedPanel(win, result.rect, 'accent');
        saveScreenshot('mod-removal-restore-' + locale + '.png', shot.toPNG());
      }
      for (const response of [0, 1]) {
        markScenario('preview-' + name + (response ? '-confirm' : '-cancel'));
        const revision = await execute('return state.detail.modRemovalRevision');
        assert.ok(Number.isSafeInteger(revision) && revision > 0);
        await stale(restore ? 'cleanup' : 'restore', revision);
        decisions.push({ labels, response });
        if (response !== 1 || !restore) await click(method);
        if (response === 0) {
          await until(ready + ' && !!' + button + ' && state.detail.modRemovalRevision!==' + revision);
          assert.deepEqual(snapshot(), before);
        } else if (restore) {
          await checkScanOrder(win, snapshot, before, mixed, async () => {
            await click(method);
            await until(ready + ' && state.detail?.modRemovalReview?.preview?.action==="keep" && !!' + control('cleanup'));
          });
          assert.equal(await execute('return !!' + button), false);
          assert.deepEqual(await execute('return state.detail.modRemovalReview.preview'), {
            action: 'keep', copies: 3, retained: 3, files: [],
          });
          const restored = snapshot();
          assertOnlyRestore(game, result.folder, slot, before, restored, mixed ? [
            ['Mods/Main.dll', 'Mods/Main.dll.disabled'], ['Mods/Legacy.dll', 'Mods/Legacy.dll'],
          ] : []);
          assert.equal(fs.readFileSync(path.join(game, slot), 'utf8'), 'fixture-private-Addon');
          if (mixed) {
            assert.equal(fs.readFileSync(path.join(game, 'Mods/Main.dll.disabled'), 'utf8'), 'fixture-private-Main');
            assert.throws(() => fs.lstatSync(path.join(game, 'Mods/Main.dll')), { code: 'ENOENT' });
            assert.equal(fs.readFileSync(path.join(game, 'Mods/Legacy.dll'), 'utf8'), 'fixture-private-Legacy');
            assert.ok(await execute('return document.getElementById("status").textContent===t("ui.modRemovalReview.restore.originalsDone",{restored:3})'));
          }
          const scan = await execute('return (await window.indiedeck.security.current()).task');
          assert.equal(scan.kind, 'scan-file');
          assert.equal(scan.status, 'complete');
          assert.equal(scan.result.fingerprint.sha256, digest('fixture-private-Addon'));
          // Returning to keep must require fresh approval, including after a
          // cancelled cleanup. The restore revision cannot clear evidence.
          await stale('cleanup', revision);
          const next = await execute('return state.detail.modRemovalRevision');
          assert.ok(Number.isSafeInteger(next) && next !== revision);
          await stale('restore', next);
          const confirm = await dialog('cleanup', 'keep');
          decisions.push({ labels: confirm, response: 0 });
          await click('cleanup');
          await until(ready + ' && !!' + control('cleanup') + ' && state.detail.modRemovalRevision!==' + next);
          assert.deepEqual(snapshot(), restored);
          await stale('cleanup', next);
          decisions.push({ labels: confirm, response: 1 });
          await click('cleanup');
          await until(ready + ' && state.detail?.modRemovalReview?.status==="clear" && !document.querySelector("#detail .mod-removal-review")');
          assertOnlyCleanup(game, result.folder, 3, restored, snapshot(), true);
        } else {
          await until(ready + ' && state.detail?.modRemovalReview?.status==="clear" && !document.querySelector("#detail .mod-removal-review")');
          assertOnlyCleanup(game, result.folder, 3, before, snapshot());
        }
        assert.equal(decisions.length, 0);
        // An old click must never carry consent over to a newer review.
        await stale(method, revision);
        if (response !== 0) continue;

        // Inject faults only after the native prompt has matched its scope.
        // Keep the clock change in the main process and undo it before reload.
        const logs = path.join(home, 'mod-removals');
        assert.equal(fs.realpathSync(logs), logs);
        const token = result.folder.slice('.indiedeck/mod-recovery-'.length);
        const ticket = path.join(logs, removalKey(game, token) + '.' + method + '-0');
        for (const fault of ['ENOSPC', 'EACCES', 'expired']) {
          markScenario('preview-' + name + '-' + fault.toLowerCase());
          const current = await execute('return state.detail.modRemovalRevision');
          assert.ok(Number.isSafeInteger(current) && current !== revision);
          const open = fsp.open, now = Date.now;
          let injected = false;
          decisions.push({ labels, response: 1, beforeAnswer() {
            if (fault === 'expired') {
              Date.now = () => { injected = true; return now() + 60_000; };
              return;
            }
            fsp.open = async (file, flags, ...args) => {
              if (flags === 'wx' && file === ticket) {
                injected = true;
                throw Object.assign(Error('fixture-private ' + logs), { code: fault });
              }
              return open(file, flags, ...args);
            };
          } });
          let error;
          try {
            error = await execute('try { await window.indiedeck.mods.' + method + '(state.selected,' + current +
              ');return null } catch(error){return error.message}');
          } finally {
            Date.now = now;
            fsp.open = open;
          }
          assert.ok(injected, fault);
          assert.equal(decisions.length, 0);
          assert.equal(error, await execute('return t("ui.mods.' + (fault === 'expired' ? 'stale' : 'removalPending') + '")'));
          assert.doesNotMatch(error, /fixture-private|ENOSPC|EACCES|ui\.mods\./);
          assert.deepEqual(snapshot(), before);
          await reload(action);
          await until(ready + ' && !!' + button + ' && state.detail.modRemovalRevision!==' + current);
          assert.deepEqual(snapshot(), before);
        }

        // A newly occupied DLL slot must invalidate the approved snapshot. Exercise
        // the real button so its error path must refresh into a blocked view.
        const mods = path.join(game, 'Mods'), late = path.join(game, slot ?? 'Mods/Addon.dll.disabled');
        assert.equal(fs.realpathSync(mods), mods);
        assert.throws(() => fs.lstatSync(late), { code: 'ENOENT' });
        let changed;
        decisions.push({ labels, response: 1, beforeAnswer() {
          fs.writeFileSync(late, 'fixture-private-late', { flag: 'wx' });
          changed = snapshot();
        } });
        await click(method);
        await until(ready + ' && state.detail?.modRemovalReview?.preview?.reason==="conflict" && ' +
          'document.getElementById("status").textContent===t("ui.mods.stale")');
        assert.equal(decisions.length, 0);
        assert.equal(await execute('return !!document.querySelector("#detail .mod-removal-review button")'), false);
        await execute('document.getElementById("dismissStatus").click()');
        assert.deepEqual(snapshot(), changed);
        assert.equal(fs.realpathSync(late), late);
        assert.equal(fs.readFileSync(late, 'utf8'), 'fixture-private-late');
        fs.unlinkSync(late);
        // Only the times on Mods can change when adding and removing the fixture.
        const comparable = ([gameRows, homeRows]) => [
          gameRows.map(row => row[0] === 'Mods' ? row.slice(0, 2) : row), homeRows,
        ];
        const restored = snapshot();
        assert.deepEqual(comparable(restored), comparable(before));
        before = restored;
        await reload(action);
        await until(ready + ' && !!' + button);
        assert.deepEqual(snapshot(), before);
      }
    }
    swapPreview(root, name, false);
  }
  swapPreview(root, 'base', true);
  await reload();
}

// Check the same failure in the IPC outcome, painted card and copyable log.
// The retained row on preflight is never counted as a completed removal.
async function checkStopCard(win, execute, until, locale, expected, labels) {
  const result = await execute('return state.operation.outcome');
  assert.equal(result.status, 'failed');
  assert.equal(result.refreshStatus, 'complete');
  assert.deepEqual(result.removalStop, expected);
  const prior = expected.completed === 1;
  assert.equal(result.rollbackStatus, prior ? 'partial' : 'not-run');
  assert.equal(result.mutationStatus, prior ? 'partial' : 'rolled-back');
  assert.deepEqual(result.rollbackFailures, []);
  assert.deepEqual(result.result, prior ? [
    { receipt: 'Alpha', removed: ['Mods/Alpha.dll'], restored: [], missing: [], keptModified: [] },
  ] : [
    { receipt: 'Bravo', receiptRetained: true, removed: [], restored: [], missing: [], keptModified: ['Mods/Bravo.dll'] },
  ]);
  const copy = labels.removalBatch;
  const message = prior ? labels.modRemovalRolledBack + ' ' + labels.modRemovalPrior : copy.reason.conflict;
  assert.equal(result.error, message);
  const card = await readStopCard(execute);
  assert.equal(card.phase, expected.phase);
  assert.equal(card.reason, expected.reason);
  assert.equal(card.title, labels.modRemovalStopped + ' · ' + copy[expected.phase]);
  assert.equal(card.message, message);
  assert.equal(card.blocked, copy.blocked + ' — mod "Bravo"');
  assert.equal(card.completed, copy.completed.replace('{count}', String(expected.completed)) + (prior ? ' — "Alpha"' : ''));
  assert.equal(card.untouched, copy.untouched.replace('{count}', String(expected.untouched.length)) +
    (prior ? ' — mod "Charlie"' : ' — mod "Alpha", mod "Charlie"'));
  assert.doesNotMatch(card.text, /fixture-private|ui\.operation\./);
  if (!prior) saveScreenshot('mod-batch-stop-' + locale + '.png', (await paintedPanel(win, card.rect, 'err')).toPNG());
  await checkStopLog(execute, until, card);
}

function readStopCard(execute) {
  return execute([
    'const panel=document.querySelector("#detail .operation-card");panel.scrollIntoView({block:"center"});',
    'await document.fonts.ready;await new Promise(done=>requestAnimationFrame(()=>requestAnimationFrame(done)));',
    'const summary=panel.querySelector(".removal-batch"),bounds=panel.getBoundingClientRect();',
    'if(panel.scrollWidth>panel.clientWidth+1||bounds.y<0||bounds.bottom>innerHeight||',
    'panel.querySelector(".operation-actions-needed")||summary.getBoundingClientRect().bottom>bounds.bottom)',
    'throw Error("Clipped or ambiguous batch removal notice");',
    'const read=selector=>panel.querySelector(selector).innerText;',
    'const files=[...panel.querySelectorAll(".removal-files>div")].map(group=>({',
    'key:group.className.slice("removal-file-".length),label:group.querySelector("span").innerText,',
    'value:[...group.querySelectorAll("code")].map(code=>code.innerText).join("\\n")}));',
    'const partial=panel.querySelector(".removal-retained")?.innerText??null;',
    'if(panel.querySelector(".removal-more"))throw Error("Unexpected omitted paths");',
    'return {phase:summary.dataset.phase,reason:summary.dataset.reason,title:read(".operation-phase"),',
    'files,partial,message:read(".operation-error"),completed:read(".removal-completed"),blocked:read(".removal-blocked"),',
    'untouched:read(".removal-untouched"),text:panel.innerText,',
    'rect:{x:Math.floor(bounds.x),y:Math.floor(bounds.y),width:Math.ceil(bounds.width),height:Math.ceil(bounds.height)}};',
  ].join(''));
}

async function checkStopLog(execute, until, card) {
  await execute('document.querySelector("#detail .operation-log-open").click()');
  await until('document.getElementById("installationLogDialog").open');
  const log = await execute('return document.getElementById("installationLogText").textContent');
  for (const line of [card.title, card.completed, card.blocked, card.untouched, card.message]) assert.ok(log.includes(line), line);
  if (card.partial) assert.ok(log.includes(card.partial));
  for (const { label, value } of card.files) assert.ok(log.includes(label + '\n  ' + JSON.stringify(value)));
  assert.doesNotMatch(log, /fixture-private|ui\.operation\.|FallbackFontTextMeshPro|Language=ko/);
  await execute('document.getElementById("closeInstallationLog").click()');
}

// Replace the record synchronously at the real main-process progress event.
// Identical bytes and a canonical filename do not convey the original approval.
async function replaceFontReceipt(win, root, fixture, snapshot, remove) {
  const contents = win.webContents, send = contents.send;
  const record = path.join(gamePath(root), fixture.fontReceipt);
  const previous = path.join(root, 'font-receipt.before');
  assert.equal(fs.realpathSync(record), record);
  assert.ok(!fs.existsSync(previous));
  const initial = snapshot();
  let changed, failure, count = 0;
  contents.send = function (channel, data, ...args) {
    if (channel === 'maintenance:progress' && data?.kind === 'uninstall' && data.phase === 'backup' &&
        data.description === 'font ' + JSON.stringify(fixture.font)) {
      try {
        assert.equal(++count, 1);
        assert.equal(data.stepIndex, 1);
        assert.deepEqual(snapshot(), initial);
        fs.renameSync(record, previous);
        fs.copyFileSync(previous, record, fs.constants.COPYFILE_EXCL);
        assert.notEqual(fs.lstatSync(previous).ino, fs.lstatSync(record).ino);
        assert.deepEqual(fs.readFileSync(previous), fs.readFileSync(record));
        changed = snapshot();
      } catch (error) { failure = error; throw error; }
    }
    return send.call(this, channel, data, ...args);
  };
  try { await remove(); } finally { contents.send = send; }
  if (failure) throw failure;
  assert.equal(count, 1);
  assert.deepEqual(snapshot(), changed);
  return changed;
}

async function checkOverlayDesktop(root, locale, win, execute, until, helpers) {
  const { snapshot, afterMutation, labels, reload, remove, receipts } = helpers;
  const game = gamePath(root);
  for (const reason of overlays) {
    markScenario('overlay-' + reason);
    const denied = reason === 'failed';
    const variant = (reason === 'changed' || denied) === (locale === 'ko') ? 'bepinex' : 'melonmod';
    fs.cpSync(path.join(root, 'preview-base'), game, { recursive: true, force: false, errorOnExist: true });
    const fixture = await prepareOverlay(game, variant, reason, denied);
    await reload();
    const installed = overlayPlan(fixture).map(row => row.receipt).sort();
    await until('state.detail?.receipts?.length===' + installed.length);
    assert.deepEqual(await receipts(), installed);
    let before = snapshot();
    const previous = afterMutation();
    if (reason === 'stale') {
      before = await replaceFontReceipt(win, root, fixture, snapshot, remove);
    } else {
      const reset = denied && await denyIni(game, variant);
      try { await remove(); } finally { if (reset) reset(); }
    }
    const outcome = await execute('return state.operation.outcome');
    const { results, stop } = overlayStop(fixture, reason);
    const { lines, files, partial } = overlayNotice(fixture, labels, reason);
    assert.equal(outcome.status, 'failed');
    assert.equal(outcome.refreshStatus, 'complete');
    assert.equal(outcome.mutationStatus, denied ? 'partial' : 'rolled-back');
    assert.equal(outcome.rollbackStatus, 'not-run');
    assert.deepEqual(outcome.removalStop, stop);
    assert.deepEqual(outcome.result, results);
    assert.equal(outcome.error, lines.message);
    assert.deepEqual(await receipts(), installed.filter(id => !denied || id !== 'Previous'));
    const card = await readStopCard(execute);
    assert.equal(card.phase, stop.phase);
    assert.equal(card.reason, reason);
    for (const [name, value] of Object.entries(lines)) assert.equal(card[name], value);
    assert.equal(card.partial, partial);
    assert.deepEqual(card.files, files);
    assert.doesNotMatch(card.text, /fixture-private|ui\.operation\.|FallbackFontTextMeshPro|Language=ko/);
    assert.ok(!card.text.includes(root));
    if (denied || reason === 'changed') {
      const name = denied ? 'font-batch-partial' : 'font-batch-stop';
      saveScreenshot(name + '-' + locale + '.png', (await paintedPanel(win, card.rect, 'err')).toPNG());
    }
    await checkStopLog(execute, until, card);
    if (denied) assertOverlayChanges(fixture, previous, afterMutation(), 'partial');
    else assert.deepEqual(snapshot(), before);

    // A fresh click must use the replacement receipt, or the still-retained
    // font receipt after a denied INI publish. Never repeat an earlier mod.
    if (denied || reason === 'stale') {
      const resume = afterMutation();
      await remove();
      const result = await execute('return state.operation.outcome');
      assert.equal(result.status, denied ? 'needs-user-action' : 'success');
      assert.equal(result.mutationStatus, 'committed');
      assert.equal(result.refreshStatus, 'complete');
      assert.equal(result.rollbackStatus, 'not-run');
      assert.equal(result.removalStop, undefined);
      assert.deepEqual(result.result, overlayPlan(fixture, denied));
      assert.deepEqual(await receipts(), []);
      assert.ok(await execute('return !document.querySelector("#detail .removal-batch,#detail .removal-files,#detail .uninstall")'));
      if (denied) {
        assert.equal(await execute('return document.querySelector("#detail .operation-actions-needed").textContent'),
          labels.missingFiles.replace('{count}', '1'));
      }
      assertOverlayChanges(fixture, resume, afterMutation(), denied ? 'retry' : 'complete');
    }
    swapPreview(root, 'overlay-' + reason, false);
  }
}

async function checkBatch(root, locale, win, execute, until) {
  const game = gamePath(root), home = path.join(root, 'home');
  const labels = JSON.parse(fs.readFileSync(path.join(base, 'locales', locale + '.json'), 'utf8')).ui.operation;
  const snapshot = () => removalSnapshot(game, home);
  const reload = async () => {
    await execute('document.querySelector("#gameList .game").click()');
    await until('document.getElementById("detail").getAttribute("aria-busy")==="false"');
  };
  const remove = async () => {
    await until('!!document.querySelector("#detail .uninstall:enabled")');
    assert.ok(await execute('document.querySelector("#detail .uninstall").click();' +
      'return state.operation?.kind==="uninstall" && !state.operation.outcome'));
    await until('!!state.operation?.outcome && !!document.querySelector("#detail .operation-card .operation-phase")');
  };
  const receipts = () => execute('return state.detail.receipts.map(r=>r.componentId).sort()');
  swapPreview(root, 'base', false);
  fs.cpSync(path.join(root, 'preview-base'), game, { recursive: true, force: false, errorOnExist: true });
  await prepareBatch(game, 'both');
  await reload();
  await until('state.detail?.receipts?.length===3');
  assert.deepEqual(await receipts(), batchIds);
  const blocked = snapshot();
  await remove();
  await checkStopCard(win, execute, until, locale, stopAt('conflict', 'Bravo'), labels);
  assert.deepEqual(await receipts(), batchIds);
  assert.deepEqual(snapshot(), blocked);

  // Resolve just the injected conflict. Operations that actually ran refresh
  // the library cache, but settings and all other removal logs must survive.
  const duplicate = path.join(game, 'Mods/Bravo.dll.disabled');
  assert.equal(fs.readFileSync(duplicate, 'utf8'), 'fixture-private');
  fs.unlinkSync(duplicate);
  const afterMutation = () => {
    const [tree, profile] = snapshot();
    const cache = JSON.parse(fs.readFileSync(path.join(home, 'library.json'), 'utf8'));
    assert.deepEqual(cache.games.map(entry => entry.path), [game]);
    return [tree, profile.filter(([name]) => name !== 'library.json')];
  };
  const before = afterMutation();
  markScenario('batch-rollback');
  const reset = await denyBravo(game);
  try { await remove(); } finally { reset(); }
  await checkStopCard(win, execute, until, locale, stopAt('rolled-back', 'Bravo', 1), labels);
  assert.deepEqual(await receipts(), batchIds.slice(1));
  const partial = afterMutation();
  await assertBatchChanges(game, before, partial, 'rollback');

  markScenario('batch-retry');
  await remove();
  const success = await execute('return state.operation.outcome');
  assert.equal(success.status, 'success');
  assert.equal(success.mutationStatus, 'committed');
  assert.equal(success.refreshStatus, 'complete');
  assert.equal(success.removalStop, undefined);
  assert.deepEqual(success.result.map(row => row.receipt), batchIds.slice(1));
  assert.deepEqual(await receipts(), []);
  assert.ok(await execute('return !document.querySelector("#detail .removal-batch,#detail .uninstall")'));
  await assertBatchChanges(game, partial, afterMutation(), 'retry');
  swapPreview(root, 'batch', false);
  await checkOverlayDesktop(root, locale, win, execute, until, { snapshot, afterMutation, labels, reload, remove, receipts });
  swapPreview(root, 'base', true);
  await reload();
}

async function launch(locale) {
  assert.ok(['ko', 'en'].includes(locale));
  const { loadRegistry, refreshLibrary, saveConfig } = await import('../packages/core/dist/index.js');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'indiedeck-mod-target-'));
  const original = fs.lstatSync(root);
  const home = path.join(root, 'home'), games = path.join(root, 'games');
  try {
    for (const [relative, bytes] of Object.entries(files(true))) {
      const file = path.join(gamePath(root), relative);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, bytes);
    }
    const preserved = verify(root, true);
    fs.mkdirSync(path.join(root, 'inbox'));
    for (const mod of [...additions, overlap]) fs.writeFileSync(source(root, mod), mod.bytes);
    await saveConfig({ roots: [games], locale, scanDepth: 2, scanOnLaunch: false, externalTools: { mtoolRoot: null },
      defaults: { targetLanguage: 'ko', sourceLanguage: 'ja', endpoint: 'GoogleTranslate' } }, home);
    const index = await refreshLibrary(loadRegistry(), { dataDir: home });
    assert.deepEqual(index.games.map(game => game.path), [gamePath(root)]);
    const config = path.join(home, 'config.json');
    const initial = fs.readFileSync(config);
    const { version } = JSON.parse(fs.readFileSync(path.join(base, 'package.json'), 'utf8'));
    fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({
      name: 'indiedeck-mod-target-smoke', version, main: fileURLToPath(import.meta.url),
    }));
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
      /^(SystemRoot|windir|TEMP|TMP|PATH|ComSpec|PATHEXT|SystemDrive|LANG|DISPLAY|XAUTHORITY|INDIEDECK_CHECK_SCREENSHOTS)$/i.test(key)));
    preparePreviews(root, { ...env, HOME: home, USERPROFILE: home, INDIEDECK_HOME: home, INDIEDECK_DISABLE_UPDATES: '1' });
    await runModDesktop(base, root, home, env, '[mod-target] passed');
    assert.deepEqual(verify(root, true, additions), preserved);
    for (const mod of additions) assert.equal(fs.readFileSync(source(root, mod), 'utf8'), mod.bytes);
    assert.deepEqual(fs.readFileSync(config), initial);
    console.log('[mod-target] ' + locale + ' passed. Scoped toggles and installs, cancellation, stale targets, batch preflight and retry, font and translator removal, removal recovery, read-only review, scanned mixed restore and separate copy cleanup verified.');
  } finally {
    const current = fs.lstatSync(root);
    assert.equal(path.dirname(root), path.resolve(os.tmpdir()));
    assert.match(path.basename(root), prefix);
    assert.ok(current.isDirectory() && !current.isSymbolicLink() && current.ino === original.ino && current.dev === original.dev);
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 });
  }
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
  assert.deepEqual(config.roots, [path.join(root, 'games')]);
  assert.equal(config.scanOnLaunch, false);
  const library = JSON.parse(fs.readFileSync(path.join(home, 'library.json'), 'utf8'));
  assert.deepEqual(library.games.map(game => game.path), [gamePath(root)]);
  const preserved = verify(root, true);
  const profile = path.join(home, 'electron-profile');
  fs.mkdirSync(profile);
  app.setPath('userData', profile);
  app.setPath('sessionData', profile);
  for (const flag of ['disable-background-networking', 'disable-background-timer-throttling', 'disable-renderer-backgrounding']) {
    app.commandLine.appendSwitch(flag);
  }
  let denied = 0;
  const deny = () => { denied++; throw Error('Unexpected picker, network or external process'); };
  // Never open a native picker. Only a queued, known fixture may be returned.
  const picks = [];
  let dialogs = 0;
  let onPick;
  const confirmations = [];
  const decisions = [];
  dialog.showMessageBoxSync = deny;
  dialog.showMessageBox = async (_, options) => {
    if (decisions.length) {
      const { labels, response, beforeAnswer } = decisions.shift();
      for (const [key, value] of Object.entries(labels)) assert.deepEqual(options[key], value, key);
      beforeAnswer?.();
      return { response };
    }
    confirmations.push(options);
    return { response: 0 };
  };
  dialog.showOpenDialogSync = deny;
  dialog.showOpenDialog = async (...args) => {
    dialogs++;
    if (!picks.length || !args.at(-1)?.properties?.includes('openFile')) return deny();
    const mod = picks.shift();
    if (!mod) return { canceled: true, filePaths: [] };
    if (!additions.includes(mod) && mod !== overlap) return deny();
    const file = source(root, mod);
    if (!fs.lstatSync(file).isFile() || path.relative(file, fs.realpathSync(file)) || fs.readFileSync(file, 'utf8') !== mod.bytes) return deny();
    onPick?.();
    return { canceled: false, filePaths: [file] };
  };
  http.request = http.get = https.request = https.get = globalThis.fetch = net.createConnection = net.connect = deny;
  childProcess.ChildProcess.prototype.spawn = deny;
  for (const name of ['spawn', 'spawnSync', 'exec', 'execSync', 'execFile', 'execFileSync', 'fork']) childProcess[name] = deny;
  syncBuiltinESMExports();
  const created = new Promise(resolve => app.once('browser-window-created', (_, win) => {
    // Main has selected the offline security scanner. This harness drives the renderer.
    delete process.env.INDIEDECK_SMOKE;
    win.show = () => {};
    win.webContents.setBackgroundThrottling(false);
    win.webContents.once('did-finish-load', () => resolve(win));
  }));
  await import('../packages/desktop/dist/main.js');
  const win = await created;
  const execute = code => win.webContents.executeJavaScript(
    '(async()=>{const {state}=await import("./store.js");const {t}=await import("./i18n.js");' +
    'const rows=[...document.querySelectorAll("#detail .mod")];' +
    'const host=document.getElementById("modInstallHost"),add=document.getElementById("modAdd");' +
    'const toggle=id=>rows.find(row=>row.querySelector(".host")?.textContent===id)?.querySelector(".toggle");' +
    code + '})()');
  const until = waitForModUI(execute, () => denied);
  const checkRows = async enabled => {
    await until('rows.length===2 && toggle("bepinex5")?.classList.contains("on") && ' +
      'toggle("melonloader")?.classList.contains("on")===' + enabled + ' && !toggle("melonloader").disabled');
    const entries = await execute('return state.detail.mods.map(m=>[m.loaderId,m.id,m.file,m.enabled])');
    assert.deepEqual(entries.sort(), [['bepinex5', 'Same', bep, true], ['melonloader', 'Same', melonFile(enabled), enabled]]);
    assert.deepEqual(verify(root, enabled), preserved);
  };
  const reject = async (enabled, reason, target) => {
    const args = ['Same', !enabled, ...(target ? [target] : [])];
    const result = await execute('try { await window.indiedeck.mods.toggle(state.selected,...' + JSON.stringify(args) +
      ');return null }catch(error){return error.message}');
    const key = 'ui.mods.' + reason;
    const localized = await execute('return t(' + JSON.stringify(key) + ')');
    assert.notEqual(localized, key, 'Missing localized mod message');
    assert.equal(result, localized);
    await checkRows(enabled);
  };
  await until("document.body.dataset.libraryState==='ready' && state.games.length===1");
  await execute('document.querySelector("#gameList .game").click()');
  await until('state.detail?.profile.id===state.games[0].id && state.selected===state.games[0].id');
  assert.equal(await execute('return document.documentElement.lang'), config.locale);
  await checkRows(true);
  markScenario('removal-copies');
  await checkRemovalCopies(gamePath(root), config.locale, win, execute, until);
  await checkPreviews(root, config.locale, win, execute, until, decisions);
  markScenario('toggle-and-picker');
  assert.equal(confirmations.length, 0);
  await checkRows(true);
  await reject(true, 'ambiguous');
  await reject(true, 'stale', { loaderId: 'bepinex5', file: melon });
  await execute('toggle("melonloader").click()');
  await checkRows(false);
  await reject(false, 'ambiguous');
  await reject(false, 'stale', { loaderId: 'melonloader', file: melon });
  const scan = () => execute('return (await window.indiedeck.security.current()).task');
  assert.equal(await scan(), null, 'No scan on a disabled or ambiguous entry');
  await execute('toggle("melonloader").click()');
  await checkRows(true);
  // The smoke scanner does not invoke Defender. Its fingerprint still proves
  // which file went through the real pre-enable security gate.
  const task = await scan();
  assert.equal(task.kind, 'scan-file');
  assert.equal(task.status, 'complete');
  assert.equal(task.result.fingerprint.sha256, digest(files(true)[melon]));
  await reject(true, 'stale', { loaderId: 'melonloader', file: melonFile(false) });

  // No implicit first-host choice, including callers using the old preload signature.
  const choose = async loaderId => {
    await until('host && !host.disabled');
    await execute('host.value=' + JSON.stringify(loaderId) + ';host.dispatchEvent(new Event("change",{bubbles:true}))');
    await until('host.value===' + JSON.stringify(loaderId) + ' && !add.disabled');
  };
  const pick = async mod => {
    const before = dialogs;
    picks.push(mod);
    assert.ok(await execute('add.click();return add.disabled && host.disabled'));
    await until('host && !host.disabled');
    assert.equal(dialogs, before + 1);
    assert.equal(picks.length, 0);
  };
  assert.ok(await execute('return host?.value==="" && add?.disabled'));
  assert.deepEqual(await execute('return [...host.options].map(option=>option.value).sort()'), ['', 'bepinex5', 'melonloader']);
  await execute('add.click()');
  const stale = await execute('return t("ui.mods.stale")');
  for (const target of [undefined, { loaderId: 'melonloader', dir: 'BepInEx/plugins' }]) {
    const args = target ? ',' + JSON.stringify(target) : '';
    const message = await execute('try {await window.indiedeck.mods.add(state.selected' + args +
      ');return null}catch(error){return error.message}');
    assert.equal(message, stale);
  }
  assert.equal(dialogs, 0);
  await choose('melonloader');
  const region = await execute([
    'const box=host.closest(".mod-install");box.scrollIntoView({block:"center"});',
    'await document.fonts.ready;await new Promise(done=>requestAnimationFrame(()=>requestAnimationFrame(done)));',
    'const top=document.getElementById("modProfilesPanel").getBoundingClientRect();',
    'const end=rows.at(-1).getBoundingClientRect(), detail=document.getElementById("detail");',
    'if(box.scrollWidth>box.clientWidth+1||top.top<detail.getBoundingClientRect().top||end.bottom>innerHeight)throw Error("Clipped install host selector");',
    'return {x:Math.floor(top.left),y:Math.floor(top.top),width:Math.ceil(top.width),height:Math.ceil(end.bottom-top.top)};',
  ].join(''));
  const capture = await paintedPanel(win, region, 'accent');
  fs.mkdirSync(path.join(base, 'out'), { recursive: true });
  saveScreenshot('mod-install-' + config.locale + '.png', capture.toPNG());
  await pick(null);
  assert.ok(await execute('return host.value==="melonloader" && !add.disabled'));
  assert.deepEqual(await scan(), task, 'Cancellation must not trigger a file scan');
  await checkRows(true);
  await pick(overlap);
  assert.equal(confirmations.length, 1);
  const [prompt] = confirmations;
  assert.equal(prompt.defaultId, 0);
  assert.equal(prompt.cancelId, 0);
  assert.match(prompt.detail, /melonloader\nMods\/Same\.dll\n/);
  assert.equal(prompt.message, await execute('return t("ui.mods.question", {count:1})'));
  assert.ok(await execute('return host.value==="melonloader" && !add.disabled'));
  assert.deepEqual(verify(root, true), preserved);
  await checkRows(true);

  // Replace the selected directory in the temporary game while the
  // picker is open, keeping the loader ID and displayed path unchanged.
  const originalMods = path.join(gamePath(root), 'Mods');
  const savedMods = path.join(root, 'original-mods');
  onPick = () => {
    fs.renameSync(originalMods, savedMods);
    fs.mkdirSync(originalMods);
  };
  picks.push(additions[0]);
  const message = await execute('try {await window.indiedeck.mods.add(state.selected,{loaderId:"melonloader",dir:"Mods"});return null}catch(error){return error.message}');
  assert.equal(message, stale);
  assert.deepEqual(fs.readdirSync(originalMods), []);
  fs.rmdirSync(originalMods);
  fs.renameSync(savedMods, originalMods);
  onPick = undefined;
  await checkRows(true);

  // Restore scans change the scanner's current task. Run them after the
  // earlier assertions about an untouched scanner and cancelled installs.
  await checkPreviews(root, config.locale, win, execute, until, decisions, restorePreviews);
  assert.equal(confirmations.length, 1);
  await checkRows(true);
  markScenario('batch');
  await checkBatch(root, config.locale, win, execute, until);
  await checkRows(true);

  const installed = [];
  for (const mod of additions) {
    markScenario('add-' + mod.loaderId);
    await choose(mod.loaderId);
    await pick(mod);
    installed.push(mod);
    await until('rows.length===' + (2 + installed.length) + ' && host.value==="" && add.disabled');
    const result = await scan();
    assert.equal(result.kind, 'scan-file');
    assert.equal(result.status, 'complete');
    assert.equal(result.result.fingerprint.sha256, digest(mod.bytes));
    const entries = await execute('return state.detail.mods.filter(m=>m.id!=="Same").map(m=>[m.loaderId,m.file,m.enabled])');
    assert.deepEqual(entries.sort(), installed.map(m => [m.loaderId, m.dir + '/' + m.name + '.dll', true]).sort());
    assert.deepEqual(verify(root, true, installed), preserved);
  }
  // Fail the first receipt through the real uninstall button. Confirm the
  // second mod survives both a complete restore and a new-file collision.
  markScenario('pending-removal');
  const game = gamePath(root);
  const relative = 'BepInEx/plugins/NewBep.dll';
  const claimed = path.join(game, relative);
  const store = path.join(game, '.indiedeck/receipts/mod-NewBep.json');
  const record = fs.readFileSync(store);
  const melonStore = path.join(game, '.indiedeck/receipts/mod-NewMelon.json');
  const melonRecord = fs.readFileSync(melonStore);
  const original = fs.readFileSync(claimed);
  // A marker for which this launcher cannot prove ownership must block the
  // actual batch button, without claiming that anything was rolled back.
  const pending = path.join(game, '.indiedeck/mod-removal.pending');
  assert.equal(fs.realpathSync(path.dirname(pending)), path.dirname(pending));
  // First inject the marker while a known fixture is being selected. The
  // second request must stop before the picker, and neither starts a scan.
  const beforePick = dialogs, beforeScan = await scan();
  const addFromPicker = () => execute('try { await window.indiedeck.mods.add(state.selected,' +
    '{loaderId:"melonloader",dir:"Mods"});return null }catch(error){return error.message}');
  const markerReason = await execute('return t("ui.maintenance.reason.modRemovalPending")');
  onPick = () => fs.writeFileSync(pending, 'fixture-private', { flag: 'wx' });
  picks.push(overlap);
  try { assert.equal(await addFromPicker(), markerReason); }
  finally { onPick = undefined; }
  assert.equal(await addFromPicker(), markerReason);
  assert.equal(dialogs, beforePick + 1);
  assert.equal(picks.length, 0);
  assert.deepEqual(await scan(), beforeScan);
  await until('!!document.querySelector("#detail .uninstall:not(:disabled)")');
  await execute('document.querySelector("#detail .uninstall").click()');
  await until('state.operation?.outcome?.status==="failed" && !!document.querySelector("#detail .mod-review-progress")');
  const stopped = await execute('return state.operation.outcome');
  assert.ok(await execute('return add.disabled && rows.length && rows.every(row=>row.querySelector(".toggle").disabled)'));
  assert.deepEqual(stopped.removalStop, stopAt('pending', 'NewBep', 0, ['NewBep', 'NewMelon']));
  assert.equal(stopped.rollbackStatus, 'not-run');
  assert.deepEqual(stopped.result, []);
  assert.equal(stopped.error, await execute('return t("ui.mods.removalPending")'));
  const blocked = await execute([
    'const panel=document.querySelector("#detail .operation-card");',
    'const card=document.querySelector("#detail .mod-removal-review");',
    'card.open=true;card.scrollIntoView({block:"center"});',
    'await document.fonts.ready;await new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r)));',
    'const bounds=card.getBoundingClientRect();',
    'if(card.scrollWidth>card.clientWidth+1||bounds.y<0||bounds.bottom>innerHeight||card.querySelector("button,a,input"))throw Error("Invalid progress card");',
    'return {operation:panel.textContent,progress:card.innerText,phase:card.dataset.phase,',
    'rect:{x:Math.floor(bounds.x),y:Math.floor(bounds.y),width:Math.ceil(bounds.width),height:Math.ceil(bounds.height)}};',
  ].join(''));
  assert.equal(blocked.phase, 'uncertain');
  for (const key of ['progressTitle', 'progress.uncertain', 'progressNote', 'preview.action.hold', 'preview.reason.uncertain']) {
    assert.ok(blocked.progress.includes(await execute('return t("ui.modRemovalReview.' + key + '")')));
  }
  assert.ok(blocked.operation.includes(stopped.error));
  assert.ok(!blocked.operation.includes(await execute('return t("ui.operation.modRemovalRolledBack")')));
  assert.doesNotMatch(blocked.progress + blocked.operation, /fixture-private|ui\.modRemovalReview/);
  saveScreenshot('mod-progress-' + config.locale + '.png', (await paintedPanel(win, blocked.rect, 'warn')).toPNG());
  assert.equal(fs.readFileSync(pending, 'utf8'), 'fixture-private');
  fs.unlinkSync(pending);
  assert.deepEqual(verify(root, true, installed), preserved);
  for (const scenario of ['mixed', 'single', 'mixed-conflict', 'conflict']) {
    markScenario('removal-' + scenario);
    const conflict = scenario.endsWith('conflict');
    await until('!!document.querySelector("#detail .uninstall:not(:disabled)")');
    const mixed = scenario.startsWith('mixed') ? parkSwapped(game, store, record, conflict) : null;
    const reset = await denyReceipt(game, conflict && !mixed, mixed?.beforeDenial);
    try {
      assert.ok(await execute('document.querySelector("#detail .uninstall").click();' +
        'return state.operation?.kind==="uninstall" && !state.operation.outcome'));
      await until('!!state.operation?.outcome && !!document.querySelector("#detail .operation-card .operation-phase")');
    } finally { reset(); }
    const result = await execute('return state.operation.outcome');
    assert.equal(result.status, 'failed');
    assert.deepEqual(result.removalStop, {
      ...stopAt(conflict ? 'recovery' : 'rolled-back', 'NewBep', 0, ['NewBep', 'NewMelon']), phase: 'execution',
    });
    assert.equal(result.rollbackStatus, conflict ? 'partial' : 'complete');
    assert.equal(result.mutationStatus, conflict ? 'partial' : 'rolled-back');
    assert.equal(result.refreshStatus, 'complete');
    assert.deepEqual(fs.readFileSync(melonStore), melonRecord);
    assert.equal(fs.readFileSync(path.join(game, 'Mods/NewMelon.dll'), 'utf8'), additions[0].bytes);
    const body = await execute('return document.querySelector("#detail .operation-card").textContent');
    const msg = conflict ? 'modRecoveryRequired' : 'modRemovalRolledBack';
    assert.ok(body.includes(await execute('return t("ui.operation.modRemovalStopped")')));
    assert.ok(body.includes(await execute('return t("ui.operation.' + msg + '")')));
    assert.ok(!body.includes('fixture-private'));
    if (!conflict || mixed) assert.deepEqual(fs.readFileSync(claimed), original);
    if (!conflict) {
      mixed?.verifyAndReset();
      assert.deepEqual(fs.readFileSync(store), record);
      assert.deepEqual(verify(root, true, additions), preserved);
      continue;
    }
    const [backup] = body.match(/\.indiedeck\/mod-recovery-[a-f0-9-]+\/[01]\.bin/) ?? [];
    assert.ok(backup && backup.endsWith(mixed ? '/1.bin' : '/0.bin'));
    const expected = mixed ? [mixed.relative + '.disabled', backup, mixed.relative] : [relative, backup];
    // A terminal partial result survives a detail refresh. The live guard
    // never replaces its paths, even if another recovery takes priority.
    await execute('window.dispatchEvent(new CustomEvent("indiedeck:refresh-detail"))');
    await until('document.getElementById("detail").getAttribute("aria-busy")==="false" && !!document.querySelector("#detail .mod-recovery-copy")');
    assert.equal(await execute('return document.querySelector("#detail .operation-card").textContent'), body);
    assert.equal(await execute('return !!document.querySelector("#detail .game-write-actions")'), false);
    assert.deepEqual(await execute('return [...document.querySelectorAll("#detail .mod-recovery-paths code")]' +
      '.filter(node=>getComputedStyle(node).userSelect==="all" && node.tabIndex===0).map(node=>node.textContent)'), expected);
    assert.deepEqual(await execute('const copy=document.querySelector("#detail .mod-recovery-copy");copy.focus();' +
      'const enter=new KeyboardEvent("keydown",{key:"Enter",bubbles:true,cancelable:true});copy.dispatchEvent(enter);' +
      'return {focused:document.activeElement===copy,handled:enter.defaultPrevented,selected:window.getSelection().toString()}'),
    { focused: true, handled: true, selected: backup });
    await execute('window.getSelection().removeAllRanges();document.activeElement.blur()');
    if (mixed) {
      mixed.verifyAndReset(path.join(game, backup));
    } else {
      assert.equal(fs.readFileSync(claimed, 'utf8'), 'fixture-private');
      assert.deepEqual(fs.readFileSync(path.join(game, backup)), original);
    }
    assert.deepEqual(fs.readFileSync(store), record);
    const rect = await execute([
      'const card=document.querySelector("#detail .operation-card");card.scrollIntoView({block:"center"});',
      'await document.fonts.ready;await new Promise(done=>requestAnimationFrame(()=>requestAnimationFrame(done)));',
      'const bounds=card.getBoundingClientRect();',
      'if(card.scrollWidth>card.clientWidth+1||bounds.y<0||bounds.bottom>innerHeight)throw Error("Clipped recovery notice");',
      'return {x:Math.floor(bounds.x),y:Math.floor(bounds.y),width:Math.ceil(bounds.width),height:Math.ceil(bounds.height)};',
    ].join(''));
    const shot = await paintedPanel(win, rect, 'err');
    if (mixed) saveScreenshot('mod-recovery-' + config.locale + '.png', shot.toPNG());
    assert.ok(await execute('const b=document.querySelector("#detail .operation-log-open");b.focus();' +
      'if (document.activeElement!==b || b.tabIndex<0) return false;b.click();return true'));
    await until('document.getElementById("installationLogDialog").open');
    assert.ok(await execute('return document.getElementById("installationLogHeading").textContent===t("ui.operation.removalLog")'));
    const log = await execute('return document.getElementById("installationLogText").textContent');
    assert.ok(expected.every(item => log.includes(item)) && !log.includes('fixture-private'));
    if (mixed) assert.ok(log.includes(await execute('return t("ui.operation.modRecoveryReview")')));
    assert.ok(await execute('const log=document.getElementById("installationLogText");log.focus();' +
      'return document.activeElement===log && log.tabIndex===0'));
    await execute('document.getElementById("closeInstallationLog").click()');
    await until('document.activeElement===document.querySelector("#detail .operation-log-open")');
    if (mixed) continue;
    // Restore the synthetic game from the exact copy for outer verification.
    fs.renameSync(claimed, path.join(root, 'external.saved'));
    fs.copyFileSync(path.join(game, backup), claimed, fs.constants.COPYFILE_EXCL);
    fs.renameSync(path.join(game, backup), path.join(root, 'recovery.saved'));
    assert.equal(fs.readFileSync(path.join(root, 'external.saved'), 'utf8'), 'fixture-private');
  }
  assert.equal(denied, 0);
  assert.equal(confirmations.length, 1);
  console.log('[mod-target] passed');
}

if (process.versions.electron) {
  const electron = (await import('electron')).default;
  void check(electron).then(() => electron.app.exit(0), error => { console.error(error); electron.app.exit(1); });
} else {
  await launch(process.argv[2] ?? 'ko');
}
