// Exercise only the built CLI. The synthetic game and both mod loaders are inert.
import { modListenGuard } from './fixtures/mod-ipc.mjs';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { assertOnlyCleanup, assertOnlyRestore, mixedArchive } from './fixtures/mixed-removal-fault.mjs';
import { assertBatchChanges, batchIds, prepareBatch, stopAt } from './fixtures/mod-batch.mjs';
import {
  assertOverlayChanges, overlayNotice, overlayPlan, overlayStop, prepareOverlay,
} from './fixtures/font-removal-batch.mjs';

const repo = fileURLToPath(new URL('../', import.meta.url));
const cli = path.join(repo, 'packages/cli/dist/index.js');
const root = await fs.mkdtemp(path.join(os.tmpdir(), 'indiedeck-mod-target-'));
const game = path.join(root, 'Unity test');
const env = {
  ...process.env, INDIEDECK_HOME: path.join(root, 'profile'), INDIEDECK_DISABLE_UPDATES: '1',
  INDIEDECK_REGISTRY: path.join(repo, 'registry'), INDIEDECK_LOCALES: path.join(repo, 'locales'),
};
const guard = 'data:text/javascript,' + encodeURIComponent([
  "import cp from 'node:child_process'; import net from 'node:net';",
  "import {syncBuiltinESMExports} from 'node:module';",
  "let attempted = false; const block = () => {attempted = true; throw Error('Unexpected runtime action');};",
  "for (const key of ['spawn','spawnSync','exec','execSync','execFile','execFileSync','fork']) cp[key] = block;",
  'net.Socket.prototype.connect = globalThis.fetch = block;',
  modListenGuard('block'),
  "syncBuiltinESMExports(); process.on('exit', () => {if (attempted) process.exitCode = 80;});",
].join('\n'));
let calls = 0;
async function snapshot(folder = game, includeFolderTimes = false) {
  const files = (await fs.readdir(folder, { recursive: true })).sort();
  return Promise.all(files.map(async rel => {
    const file = path.join(folder, rel);
    const stat = await fs.lstat(file, { bigint: true });
    return [rel, stat.ino, stat.isDirectory() ? (includeFolderTimes ? stat.mtimeNs : null) : [stat.mtimeNs, await fs.readFile(file)]];
  }));
}

// Exercise both the JSON contract and the localized summary. Matching a name
// somewhere on screen is insufficient: it must be in the correct category.
function checkStopText(text, catalog, stop, error) {
  const labels = catalog.ui.operation.removalBatch;
  assert.ok(text.includes(catalog.ui.operation.modRemovalStopped + ' · ' + labels[stop.phase]) && text.includes(error));
  assert.equal(text.includes(catalog.ui.operation.modRemovalPrior), stop.completed > 0);
  for (const [label, expected] of [
    [labels.completed.replace('{count}', String(stop.completed)), batchIds.slice(0, stop.completed)],
    [labels.blocked, [stop.item.componentId]],
    [labels.untouched.replace('{count}', String(stop.untouched.length)), stop.untouched.map(ref => ref.componentId)],
  ]) {
    const lines = text.split(/\r?\n/).filter(line => line.includes(label));
    assert.equal(lines.length, 1, text);
    assert.deepEqual(batchIds.filter(id => lines[0].includes(id)), expected);
  }
}

async function checkBatch(run, catalog, locale) {
  const labels = catalog.ui.operation;
  const blocked = {
    both: 'conflict', backup: 'backup', missing: 'missing', changed: 'changed',
    legacy: 'changed', last: 'changed', pending: 'pending',
  };
  for (const scenario of [...Object.keys(blocked), 'clear', 'parked', 'single', 'rollback', 'rollback-text']) {
    const folder = path.join(root, 'batch-' + locale + '-' + scenario);
    await fs.cp(game, folder, { recursive: true, force: false, errorOnExist: true });
    await prepareBatch(folder, scenario);
    const inspect = () => Promise.all([snapshot(folder, true), snapshot(env.INDIEDECK_HOME, true)]);
    const before = await inspect();
    const component = scenario === 'single' ? 'Alpha' : 'mod';
    const preview = code => run('uninstall', [component, '--dry-run', '--json'], code, folder);
    const execute = (code, fault) => run('uninstall', [component, '--json'], code, folder, fault);
    if (scenario === 'clear') {
      for (const flags of [['mod', '--dry-run', '--dry-run'], ['mod', '--dry-run=false'], ['mod', '--dry-rum'],
        ['mod', 'Alpha'], ['']]) {
        assert.deepEqual(run('uninstall', [...flags, '--json'], 2, folder), { error: catalog.cli.msg.uninstallUsage });
        assert.deepEqual(await inspect(), before);
      }
    }
    if (scenario in blocked) {
      const reason = blocked[scenario];
      const item = scenario === 'last' ? 'Charlie' : scenario === 'pending' ? 'Alpha' : 'Bravo';
      const target = scenario === 'legacy' ? 'Legacy/extension.dat' :
        scenario === 'last' ? 'BepInEx/plugins/Charlie.dll' : 'Mods/Bravo.dll';
      const stop = stopAt(reason, item);
      const error = reason === 'pending' ? catalog.ui.mods.removalPending : labels.removalBatch.reason[reason];
      const results = reason === 'pending' ? [] : [{
        receipt: item, receiptRetained: true, removed: [], restored: [],
        missing: reason === 'missing' ? [target] : [], keptModified: reason === 'missing' ? [] : [target],
      }];
      assert.deepEqual(preview(1), { error, results, stop });
      assert.deepEqual(await inspect(), before);
      assert.deepEqual(execute(1), { error, results, stop });
      assert.deepEqual(await inspect(), before);
      if (scenario === 'both') {
        checkStopText(run('uninstall', [component], 1, folder), catalog, stop, error);
        assert.deepEqual(await inspect(), before);
      }
      continue;
    }
    if (scenario === 'rollback-text') {
      const text = run('uninstall', [component], 1, folder, 'batch-deny');
      checkStopText(text, catalog, stopAt('rolled-back', 'Bravo', 1), labels.modRemovalRolledBack);
      await assertBatchChanges(folder, before, await inspect(), 'rollback');
      continue;
    }
    const plan = preview(0);
    assert.deepEqual(await inspect(), before);
    assert.deepEqual(plan.map(row => row.receipt), scenario === 'single' ? ['Alpha'] : batchIds);
    assert.deepEqual(plan[0].removed, ['Mods/Alpha.dll']);
    if (scenario !== 'single') {
      assert.deepEqual(plan[1].restored, ['Mods/Bravo.dll']);
      assert.deepEqual(plan[1].removed, scenario === 'parked' ? ['Mods/Bravo.dll.disabled'] : []);
      assert.deepEqual(plan[2].removed, ['BepInEx/plugins/Charlie.dll']);
    }
    let previous = before;
    if (scenario === 'rollback') {
      assert.deepEqual(execute(1, 'batch-deny'), {
        error: labels.modRemovalRolledBack, results: [plan[0]], stop: stopAt('rolled-back', 'Bravo', 1),
      });
      previous = await inspect();
      await assertBatchChanges(folder, before, previous, 'rollback');
      assert.deepEqual(preview(0), plan.slice(1));
      assert.deepEqual(await inspect(), previous);
    }
    assert.deepEqual(execute(0), scenario === 'rollback' ? plan.slice(1) : plan);
    const stage = scenario === 'rollback' ? 'retry' : ['single', 'parked'].includes(scenario) ? scenario : 'complete';
    await assertBatchChanges(folder, previous, await inspect(), stage);
  }
}

function checkOverlayText(text, fixture, labels, reason) {
  const { lines, files, partial } = overlayNotice(fixture, labels, reason);
  const rows = text.split(/\r?\n/).map(line => line.trim());
  for (const value of Object.values(lines)) assert.ok(rows.some(line => line.endsWith(value)), value);
  assert.equal(rows.includes(labels.removalBatch.partial), !!partial);
  for (const { label, value } of files) {
    const index = rows.indexOf(label);
    assert.ok(index >= 0, label);
    assert.equal(rows[index + 1], JSON.stringify(value));
  }
  assert.doesNotMatch(text, /fixture-private|ui\.operation\.|FallbackFontTextMeshPro|Language=ko/);
  assert.ok(!text.includes(path.basename(root)));
}

async function checkOverlay(run, catalog, locale) {
  const labels = catalog.ui.operation;
  for (const scenario of ['clear', 'with-mod', 'changed', 'changed-mod', 'backup', 'deny', 'deny-text']) {
    const folder = path.join(root, 'overlay-' + locale + '-' + scenario);
    await fs.cp(game, folder, { recursive: true, force: false, errorOnExist: true });
    const withMod = scenario.endsWith('mod') || scenario.startsWith('deny');
    const variant = withMod === (locale === 'ko') ? 'bepinex' : 'melonmod';
    const edit = scenario.startsWith('changed');
    const fixture = await prepareOverlay(folder, variant, edit ? 'changed' : scenario, withMod);
    const inspect = () => Promise.all([snapshot(folder, true), snapshot(env.INDIEDECK_HOME, true)]);
    const before = await inspect();
    const preview = code => run('uninstall', ['--dry-run', '--json'], code, folder);
    const execute = (code, fault) => run('uninstall', ['--json'], code, folder, fault);
    if (edit || scenario === 'backup') {
      const reason = edit ? 'changed' : 'backup';
      const expected = { ...overlayStop(fixture, reason), error: labels.removalBatch.reason[reason] };
      assert.deepEqual(preview(1), expected);
      assert.deepEqual(await inspect(), before);
      assert.deepEqual(execute(1), expected);
      assert.deepEqual(await inspect(), before);
      if (!withMod) {
        checkOverlayText(run('uninstall', [], 1, folder), fixture, labels, reason);
        assert.deepEqual(await inspect(), before);
      }
      continue;
    }
    const fault = 'ini-' + variant;
    if (scenario === 'deny-text') {
      checkOverlayText(run('uninstall', [], 1, folder, fault), fixture, labels, 'failed');
      assertOverlayChanges(fixture, before, await inspect(), 'partial');
      continue;
    }
    const plan = preview(0);
    assert.deepEqual(plan, overlayPlan(fixture));
    assert.deepEqual(await inspect(), before);
    if (scenario === 'deny') {
      assert.deepEqual(execute(1, fault), { ...overlayStop(fixture, 'failed'), error: labels.removalBatch.reason.failed });
      const partial = await inspect();
      assertOverlayChanges(fixture, before, partial, 'partial');
      const retry = preview(0);
      assert.deepEqual(retry, overlayPlan(fixture, true));
      assert.deepEqual(await inspect(), partial);
      assert.deepEqual(execute(0), retry);
      assertOverlayChanges(fixture, partial, await inspect(), 'retry');
    } else {
      assert.deepEqual(execute(0), plan);
      assertOverlayChanges(fixture, before, await inspect(), 'complete');
    }
  }
}

// This library entry has lost the engine, loader and receipts. The dedicated
// read-only command must still work by path and name without consulting them.
async function checkRecoveryReview(run, folder, catalog) {
  const labels = catalog.ui.modRemovalReview;
  const review = (args, code = 0, target = folder) => run('recovery', args, code, target);
  const unavailable = () => {
    for (const action of ['cleanup', 'restore']) {
      assert.deepEqual(review(['--' + action, '--yes', '--json'], 1), { error: labels[action].unavailable });
    }
  };
  const before = await snapshot(folder, true);
  assert.deepEqual(review(['--json']), { status: 'clear', folders: [], issues: [] });
  assert.ok(review([]).includes(labels.clear));
  unavailable();
  const ambiguous = process.platform === 'win32'
    ? ['\\fixture-private', '/fixture-private', path.parse(folder).root.slice(0, 2) + 'fixture-private']
    : ['//fixture-private', '../fixture-private', folder + ':fixture-private'];
  for (const target of [folder + '/../' + path.basename(folder), ...ambiguous]) {
    assert.deepEqual(review(['--json'], 1, target), { status: 'incomplete', folders: [], issues: ['unsafe'] });
  }
  assert.deepEqual(await snapshot(folder, true), before);
  const relative = '.indiedeck/mod-recovery-12345678-1234-4123-a123-123456789abc';
  const dir = path.join(folder, relative);
  await fs.mkdir(dir, { recursive: true });
  const found = copies => ({ status: 'found', issues: [], folders: [{ path: relative, copies, issues: [] }] });
  assert.deepEqual(review(['--json']), found(0));
  assert.ok(review([]).includes(labels.empty));
  for (const name of ['0.bin', '1.bin']) {
    await fs.writeFile(path.join(dir, name), 'fixture-private', { flag: 'wx' });
  }
  const kept = await snapshot(folder, true);
  assert.deepEqual(review(['--json'], 0, 'ObsoleteGame'), found(2));
  unavailable();
  const text = review([]);
  for (const label of [labels.title, labels.found, labels.disclaimer, labels.count.replace('{count}', '2'), relative]) {
    assert.ok(text.includes(label));
  }
  assert.deepEqual(await snapshot(folder, true), kept);
  await fs.writeFile(path.join(dir, 'fixture-private.ini'), 'fixture-private', { flag: 'wx' });
  const unknown = await snapshot(folder, true);
  const partial = review(['--json'], 1);
  assert.equal(partial.status, 'incomplete');
  unavailable();
  assert.deepEqual(partial.folders, [{ path: relative, copies: 2, issues: ['unexpected'] }]);
  const notice = review([], 1, 'ObsoleteGame');
  assert.ok(notice.includes(labels.incomplete) && notice.includes(labels.issue.unexpected));
  const usage = catalog.cli.modTarget.recoveryUsage;
  for (const extra of ['fixture-private', '--write', '--trace', '--json']) {
    assert.deepEqual(review([extra, '--json'], 1), { error: usage });
  }
  for (const flags of [['--yes'], ['--cleanup', '--cleanup', '--yes'], ['--cleanup=true', '--yes'],
    ['--cleanup', '--yes', '--yes'], ['--cleanup', '--yes=true'], ['--restore', '--restore', '--yes'],
    ['--restore=true', '--yes'], ['--restore', '--yes=true'], ['--cleanup', '--restore', '--yes'],
    ['--restore', '--cleanup', '--yes'], ['--include-originals'], ['--cleanup', '--yes', '--include-originals'],
    ['--restore', '--include-originals'], ['--restore', '--yes', '--include-originals', '--include-originals'],
    ['--restore', '--yes', '--include-originals=true']]) {
    assert.deepEqual(review([...flags, '--json'], 1), { error: usage });
  }
  assert.ok(review([], 0, '--help').includes(usage));
  assert.deepEqual(await snapshot(folder, true), unknown);
}

// Reopen the stopped game in fresh, registry-free CLI processes. The public
// JSON view must expose only the verified relative paths, never the journal.
async function checkRemovalPreview(run, game, catalog, phase, preview) {
  const labels = catalog.ui.modRemovalReview;
  const snapshotAfterExit = async () => [await snapshot(game, true), await snapshot(env.INDIEDECK_HOME, true)];
  const held = await snapshotAfterExit();
  const blocked = preview.action === 'hold';
  const status = blocked ? 1 : 0;
  const review = run('recovery', ['--json'], status, game);
  const folder = review.folders[0].path;
  assert.match(folder, /^\.indiedeck\/mod-recovery-[a-f0-9-]{36}$/);
  assert.deepEqual(review, {
    status: blocked ? 'incomplete' : 'found', progress: { phase }, preview,
    folders: [{ path: folder, copies: 2, issues: [] }], issues: [],
  });
  const text = run('recovery', [], status, game);
  const copy = labels.preview;
  for (const value of [labels.progressTitle, labels.progress[phase], labels.progressNote, copy.action[preview.action], folder]) {
    assert.ok(text.includes(value), value);
  }
  if (blocked) {
    assert.ok(text.includes(copy.reason[preview.reason]));
    assert.doesNotMatch(text, /Main\.dll|Addon\.dll/);
  } else {
    const counts = copy.counts.replace('{copies}', String(preview.copies)).replace('{retained}', String(preview.retained));
    assert.ok(text.includes(counts));
    const lines = text.split(/\r?\n/);
    const contains = (operation, file) => lines.some(line => line.includes(copy.file[operation]) && line.includes(file));
    for (const file of preview.files) {
      assert.ok(contains(file.replace ? 'replace' : 'restore', file.path));
      if (file.remove) assert.ok(contains('remove', file.remove));
    }
    if (!preview.files.length) assert.doesNotMatch(text, /Main\.dll|Addon\.dll/);
    if (preview.includesOriginals) {
      assert.ok(text.includes(labels.restore.originalsScope) && text.includes(labels.restore.requireOriginals));
    } else if (preview.action === 'restore') {
      assert.ok(text.includes(preview.canRestore ? labels.restore.available : labels.restore.unavailable));
    }
  }
  assert.deepEqual(await snapshotAfterExit(), held);
  if (preview.canRestore) {
    assert.deepEqual(run('recovery', ['--restore', '--json'], 1, game), { error: catalog.cli.modTarget.recoveryUsage });
  } else {
    assert.deepEqual(run('recovery', ['--restore', '--yes', '--json'], 1, game), { error: labels.restore.unavailable });
  }
  assert.deepEqual(await snapshotAfterExit(), held);
  const cleanup = labels.cleanup;
  const approved = (code, fault) => run('recovery', ['--cleanup', '--yes', '--json'], code, game, fault);
  if (blocked || preview.action === 'restore') {
    assert.deepEqual(approved(1), { error: cleanup.unavailable });
    assert.deepEqual(await snapshotAfterExit(), held);
    return folder;
  }
  assert.deepEqual(run('recovery', ['--cleanup', '--json'], 1, game), { error: catalog.cli.modTarget.recoveryUsage });
  const answer = (input, code, tty = true, fault) => run('recovery', ['--cleanup'], code, game, fault, { input, tty });
  assert.ok(answer('cleanup\n', 1, false).includes(cleanup.console));
  const question = cleanup[preview.action].replace('{copies}', String(preview.copies)).replace('{retained}', String(preview.retained));
  for (const input of ['\n', 'CLEANUP\n']) {
    const cancelled = answer(input, 1);
    for (const value of [question, cleanup.scope, cleanup.prompt, cleanup.cancelled]) assert.ok(cancelled.includes(value), value);
    assert.deepEqual(await snapshotAfterExit(), held);
  }
  for (const fault of ['cleanup-EACCES', 'cleanup-ENOSPC']) {
    assert.deepEqual(approved(1, fault), { error: catalog.ui.mods.removalPending });
    assert.deepEqual(await snapshotAfterExit(), held);
  }
  const expired = answer('cleanup\n', 1, true, 'cleanup-expired');
  for (const value of [question, cleanup.scope, cleanup.prompt, catalog.ui.mods.stale]) assert.ok(expired.includes(value), value);
  assert.ok(!expired.includes(cleanup.cancelled));
  assert.deepEqual(await snapshotAfterExit(), held);
  if (preview.action === 'keep') {
    assert.deepEqual(approved(0), { removed: preview.copies });
  } else {
    const done = answer('cleanup\n', 0);
    for (const value of [question, cleanup.scope, cleanup.prompt, cleanup.done.replace('{removed}', String(preview.copies))]) {
      assert.ok(done.includes(value), value);
    }
  }
  assert.deepEqual(run('recovery', ['--json'], 0, game), { status: 'clear', folders: [], issues: [] });
  assertOnlyCleanup(game, folder, preview.copies, held, await snapshotAfterExit());
}

// The first interruption needs only the missing Addon. The other one also
// has to replace a verified active original or put Main back in its parked slot.
async function checkFileRestore(run, catalog, locale, parked, mixed) {
  const scenario = mixed ? 'original' : 'addon';
  const dir = path.join(root, 'mixed-' + locale + '-' + scenario + '-' + (parked ? 'parked' : 'active'));
  await fs.cp(game, dir, { recursive: true, errorOnExist: true, force: false });
  assert.equal(await fs.realpath(dir), dir);
  const archive = dir + '.zip';
  const modifyFirst = mixed && locale === 'en';
  await fs.writeFile(archive, mixedArchive(modifyFirst), { flag: 'wx' });
  await fs.writeFile(path.join(dir, 'Mods/Main.dll'), 'original', { flag: 'wx' });
  await fs.writeFile(path.join(dir, 'Mods/user.ini'), 'fixture-private', { flag: 'wx' });
  run('add', [archive, '--loader=melonloader', '--name', 'Mixed', '--json'], 0, dir);
  if (parked) run('disable', [mixed ? 'Main' : 'Addon', '--loader=melonloader', '--json'], 0, dir);
  run('uninstall', ['Mixed'], 86, dir, 'mixed-stop-' + scenario);
  const slot = 'Mods/Addon.dll' + (!mixed && parked ? '.disabled' : '');
  const main = 'Mods/Main.dll', installed = main + (mixed && parked ? '.disabled' : '');
  const target = path.join(dir, slot);
  await assert.rejects(fs.lstat(target), { code: 'ENOENT' });
  assert.equal(await fs.readFile(path.join(dir, main), 'utf8'), mixed ? 'original' : 'modified');
  const files = [{ path: slot, replace: false }];
  if (mixed) {
    files.push({ path: installed, replace: !parked, ...(parked && { remove: main }) });
    if (!modifyFirst) files.reverse();
  }
  const folder = await checkRemovalPreview(run, dir, catalog, mixed ? 'receipt' : 'removing', {
    action: 'restore', canRestore: true, copies: 2, retained: mixed ? 0 : 1, files, ...(mixed && { includesOriginals: true }),
  });
  const labels = catalog.ui.modRemovalReview.restore;
  const state = async () => [await snapshot(dir, true), await snapshot(env.INDIEDECK_HOME, true)];
  const held = await state();
  const answer = (input, code, fault, tty = true) => run('recovery', ['--restore'], code, dir, fault, { input, tty });
  const approved = (code, fault, originals = mixed) => run('recovery',
    ['--restore', '--yes', ...(originals ? ['--include-originals'] : []), '--json'], code, dir, fault);
  assert.deepEqual(approved(1, undefined, !mixed), {
    error: mixed ? labels.requireOriginals : catalog.cli.modTarget.recoveryUsage,
  });
  assert.ok(answer('restore\n', 1, undefined, false).includes(mixed ? labels.requireOriginals : labels.console));
  const question = mixed ? [labels.originalsMessage.replace('{count}', '2'), labels.originalsScope, labels.prompt]
    : [labels.message.replace('{count}', '1'), labels.scope, labels.prompt, slot];
  function checkPrompt(text) {
    for (const value of question) assert.ok(text.includes(value), value);
    if (!mixed) return;
    const operations = catalog.ui.modRemovalReview.preview.file;
    const lines = text.split(/\r?\n/);
    let previous = -1;
    const expect = (operation, file) => {
      const index = lines.findIndex((line, i) => i > previous && line.includes(operations[operation] + ' — ') && line.includes(file));
      assert.ok(index > previous, operation + ' ' + file);
      previous = index;
    };
    for (const file of files) {
      expect(file.replace ? 'replace' : 'restore', file.path);
      if (file.remove) expect('remove', file.remove);
    }
  }
  for (const input of ['\n', 'cleanup\n']) {
    const cancelled = answer(input, 1);
    checkPrompt(cancelled);
    assert.ok(cancelled.includes(labels.cancelled));
    assert.deepEqual(await state(), held);
  }
  const expired = answer('restore\n', 1, 'restore-expired');
  checkPrompt(expired);
  assert.ok(expired.includes(catalog.ui.mods.stale));
  assert.deepEqual(await state(), held);
  for (const fault of ['EACCES', 'ENOSPC']) {
    assert.deepEqual(approved(1, 'restore-' + fault), { error: catalog.ui.mods.removalPending });
    assert.deepEqual(await state(), held);
  }
  const scanFailures = [['attention', 'attention'], ['not-checked', 'notChecked'], ['throw', 'notChecked'], ['wrong', 'changed']];
  // Exercise malformed clean results on the last copy in a multi-file restore.
  if (mixed && parked) {
    for (const fault of ['bad-provider', 'bad-engine', 'missing-signature', 'directory', 'multiple-files', 'fractional-bytes', 'oversized', 'bad-hash']) {
      scanFailures.push([fault, 'notChecked']);
    }
  }
  for (const [fault, key] of scanFailures) {
    assert.deepEqual(approved(1, 'restore-' + fault), { error: catalog.ui.security.block[key] });
    assert.deepEqual(await state(), held);
  }
  const conflict = answer('restore\n', 1, 'restore-collision');
  assert.ok(conflict.includes(catalog.ui.mods.stale));
  assert.equal(await fs.realpath(target), target);
  assert.equal(await fs.readFile(target, 'utf8'), 'fixture-private-late');
  await fs.unlink(target);
  const comparable = ([rows, home]) => [rows.map(row => row[0] === 'Mods' ? row.slice(0, 2) : row), home];
  const before = await state();
  assert.deepEqual(comparable(before), comparable(held));
  if (parked) {
    const done = answer('restore\n', 0, 'restore-clean');
    checkPrompt(done);
    assert.ok(done.includes((mixed ? labels.originalsDone : labels.done).replace('{restored}', String(files.length))));
  } else assert.deepEqual(approved(0, 'restore-clean'), { restored: files.length });
  assert.equal(await fs.readFile(target, 'utf8'), 'addon');
  assert.equal(await fs.readFile(path.join(dir, installed), 'utf8'), 'modified');
  if (mixed && parked) await assert.rejects(fs.lstat(path.join(dir, main)), { code: 'ENOENT' });
  const restored = await state();
  assertOnlyRestore(dir, folder, slot, before, restored, mixed ? [[main, installed]] : []);
  assert.deepEqual(run('recovery', ['--json'], 0, dir), {
    status: 'found', progress: { phase: 'ready' },
    preview: { action: 'keep', copies: 2, retained: 2, files: [] },
    folders: [{ path: folder, copies: 2, issues: [] }], issues: [],
  });
  assert.deepEqual(approved(1, undefined, false), { error: labels.unavailable });
  assert.deepEqual(await state(), restored);
  assert.deepEqual(run('recovery', ['--cleanup', '--yes', '--json'], 0, dir), { removed: 2 });
  assert.deepEqual(run('recovery', ['--json'], 0, dir), { status: 'clear', folders: [], issues: [] });
  assertOnlyCleanup(dir, folder, 2, restored, await state(), true);
}

try {
  const exe = Buffer.alloc(512);
  exe.writeUInt16LE(0x5a4d);
  exe.writeUInt32LE(0x80, 0x3c);
  exe.writeUInt32LE(0x4550, 0x80);
  exe.writeUInt16LE(0x8664, 0x84);
  const bep = 'BepInEx/plugins/Same.dll';
  const melon = 'Mods/Same.dll';
  const single = 'BepInEx/plugins/Unique.dll';
  for (const [rel, bytes] of Object.entries({
    'Game.exe': exe, 'UnityPlayer.dll': 'stub', 'Game_Data/globalgamemanagers': '2021.3.16f1',
    'Game_Data/Managed/Assembly-CSharp.dll': 'stub', 'BepInEx/core/BepInEx.dll': 'stub',
    'MelonLoader/net35/MelonLoader.dll': 'stub', [bep]: 'first', [melon]: 'second', [single]: 'single',
  })) {
    const file = path.join(game, rel);
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, bytes);
  }
  const initial = await snapshot();
  await fs.mkdir(env.INDIEDECK_HOME);
  for (const locale of ['ko', 'en']) {
    const catalog = JSON.parse(await fs.readFile(path.join(repo, 'locales', locale + '.json'), 'utf8'));
    function run(sub, args, code = 0, target = game, fault, consoleInput) {
      calls++;
      const command = sub === 'uninstall' ? ['uninstall'] : ['mods', sub];
      const cleanup = fault?.startsWith('cleanup-');
      const mixed = cleanup || fault?.startsWith('mixed-');
      const stop = fault?.startsWith('mixed-stop-') ? ', ' + JSON.stringify(fault.slice('mixed-stop-'.length)) : '';
      const fixture = new URL(mixed ? './fixtures/mixed-removal-fault.mjs' : './fixtures/mod-removal-fault.mjs', import.meta.url).href;
      const inject = [];
      if (sub === 'recovery' && args.some(arg => /^--restore(?:=|$)/.test(arg))) {
        const probe = new URL('./fixtures/mod-restore-probe.mjs', import.meta.url).href;
        assert.ok(!fault || fault.startsWith('restore-'));
        const params = [target, fault?.slice('restore-'.length), catalog.ui.modRemovalReview.restore.prompt, process.pid];
        inject.push('--import', 'data:text/javascript,' + encodeURIComponent(
          'import {probeRestore} from ' + JSON.stringify(probe) + '; await probeRestore(...' + JSON.stringify(params) + ');'));
      } else if (fault?.startsWith('ini-')) {
        const overlay = new URL('./fixtures/font-removal-batch.mjs', import.meta.url).href;
        const params = [target, fault.slice(4), process.pid];
        inject.push('--import', 'data:text/javascript,' + encodeURIComponent(
          'import {denyIni} from ' + JSON.stringify(overlay) + '; await denyIni(...' + JSON.stringify(params) + ');'));
      } else if (fault === 'batch-deny') {
        const batch = new URL('./fixtures/mod-batch.mjs', import.meta.url).href;
        inject.push('--import', 'data:text/javascript,' + encodeURIComponent(
          'import {denyBravo} from ' + JSON.stringify(batch) + '; await denyBravo(' + JSON.stringify(target) + ', ' + process.pid + ');'));
      } else if (fault) {
        const hook = cleanup ? 'failCleanup' : 'denyReceipt';
        const params = cleanup ? JSON.stringify(fault.slice('cleanup-'.length)) + ', ' + JSON.stringify(catalog.ui.modRemovalReview.cleanup.prompt)
          : (fault === 'conflict' || fault === 'mixed-conflict') + stop;
        inject.push('--import', 'data:text/javascript,' + encodeURIComponent(
          'import {' + hook + '} from ' + JSON.stringify(fixture) + '; await ' + hook + '(' + JSON.stringify(target) + ', ' + params + ');'));
      }
      if (consoleInput) {
        assert.equal(sub, 'recovery');
        assert.equal(path.dirname(target), root);
        // Exercise the built prompt and actual readline with scripted input.
        // Only these fixture children report a terminal on the two pipes.
        if (consoleInput.tty) inject.push('--import', 'data:text/javascript,' + encodeURIComponent(
          'for(const stream of [process.stdin,process.stdout]) Object.defineProperty(stream,"isTTY",{value:true});'));
      }
      const child = spawnSync(process.execPath, ['--import', guard, ...inject, cli, '--locale', locale, ...command, target, ...args], {
        cwd: root, env: sub === 'recovery' ? { ...env, INDIEDECK_REGISTRY: path.join(root, 'missing') } : env,
        input: consoleInput?.input, windowsHide: true, encoding: 'utf8', timeout: 10_000,
      });
      if (child.error) throw child.error;
      const text = child.stdout + child.stderr;
      assert.equal(child.status, code, text);
      assert.doesNotMatch(text, /fixture-private|ui\.mods\.|cli\.modTarget\./);
      if (sub === 'recovery') {
        assert.ok(!text.includes(path.basename(root)));
        assert.doesNotMatch(text, /ObsoleteGame|ui\.modRemovalReview\./);
      }
      return args.includes('--json') ? JSON.parse(child.stdout) : text;
    }
    // The lease belongs to this independent process. The built CLI must
    // render a useful busy message, while previews remain read-only.
    const { claimModWrites } = await import('../packages/core/dist/mods/write-lease.js');
    const lease = await claimModWrites(game, new Set([melon]));
    try {
      const before = await snapshot(game, true);
      const disable = ['Same', '--loader=melonloader'];
      assert.equal(run('disable', [...disable, '--json'], 1).error, catalog.ui.mods.busy);
      assert.ok(run('disable', disable, 1).includes(catalog.ui.mods.busy));
      run('disable', [...disable, '--dry-run', '--json']);
      const input = path.join(root, 'Same.dll');
      await fs.writeFile(input, 'fixture replacement');
      assert.equal(run('add', [input, '--loader=melonloader', '--json'], 1).error, catalog.ui.mods.busy);
      assert.deepEqual(await snapshot(game, true), before);
    } finally { await lease.release(); }
    const list = run('list', ['--json']);
    assert.deepEqual(list.mods.filter(m => m.name === 'Same.dll').map(m => m.loaderId).sort(), ['bepinex5', 'melonloader']);
    const hosts = run('list', []);
    assert.match(hosts, /--loader bepinex5/);
    assert.match(hosts, /--loader melonloader/);
    const ambiguous = run('disable', ['Same.dll', '--json'], 1).error;
    assert.ok(ambiguous.includes(catalog.ui.mods.ambiguous));
    assert.match(ambiguous, /--loader <id>/);
    assert.ok(run('enable', ['Same', '--dry-run'], 1).includes(catalog.ui.mods.ambiguous));
    for (const options of [['Unique', '--loader', 'melonloader'], ['Missing', '--loader=bepinex5'],
      ['Unique', '--loader', '../fixture-private'], ['Unique', '--loader', 'unknown']]) {
      assert.ok(run('disable', [...options, '--json'], 1).error.includes(catalog.ui.mods.stale));
    }
    for (const options of [['--loader'], ['--loader='], ['--loader=bepinex5', '--loader', 'melonloader'],
      ['--loade', 'bepinex5'], ['--dry-run=false'], ['--dry-run', '--dry-run'], ['extra']]) {
      assert.equal(run('disable', ['Unique', ...options, '--json'], 1).error, catalog.cli.modTarget.invalid);
    }
    assert.equal(run('add', [path.join(game, single), '--loader', '--json'], 1).error, catalog.cli.modTarget.invalid);
    const preview = run('disable', ['Same', '--loader=melonloader', '--dry-run', '--json']);
    assert.equal(path.normalize(preview.from), path.normalize(melon));
    assert.equal(path.normalize(preview.to), path.normalize(melon + '.disabled'));
    const human = run('disable', ['Same.dll', '--loader', 'bepinex5', '--dry-run']);
    assert.match(human, locale === 'ko' ? /미리보기/ : /Preview/);
    assert.match(human, /BepInEx[\\/]plugins[\\/]Same\.dll/);
    assert.deepEqual(await snapshot(), initial);

    for (const [file, other, loader, bytes, preserved] of [
      [bep, melon, 'bepinex5', 'first', 'second'], [melon, bep, 'melonloader', 'second', 'first'],
    ]) {
      run('disable', ['Same', '--loader', loader]);
      await assert.rejects(fs.stat(path.join(game, file)), { code: 'ENOENT' });
      assert.equal(await fs.readFile(path.join(game, file + '.disabled'), 'utf8'), bytes);
      assert.equal(await fs.readFile(path.join(game, other), 'utf8'), preserved);
      const disabled = await snapshot();
      run('enable', ['Same.dll'], 1);
      assert.deepEqual(await snapshot(), disabled);
      run('enable', ['Same.dll', '--loader=' + loader]);
      assert.deepEqual(await snapshot(), initial);
    }
    // Legacy unqualified commands remain valid when exactly one mod matches.
    run('disable', ['Unique']);
    assert.equal(await fs.readFile(path.join(game, single + '.disabled'), 'utf8'), 'single');
    run('enable', ['Unique.dll']);
    assert.deepEqual(await snapshot(), initial);

    // A loader ID cannot resolve collisions inside that same loader.
    const duplicate = path.join(game, single + '.disabled');
    await fs.writeFile(duplicate, 'preserve');
    const collision = await snapshot();
    const error = run('disable', ['Unique', '--loader=bepinex5', '--json'], 1).error;
    assert.equal(error, catalog.ui.mods.ambiguous);
    assert.deepEqual(await snapshot(), collision);
    await fs.unlink(duplicate);
    assert.deepEqual(await snapshot(), initial);

    const receipts = path.join(game, '.indiedeck', 'receipts');
    await fs.mkdir(receipts, { recursive: true });
    const record = path.join(receipts, 'mod-Same.json');
    await fs.writeFile(record, 'existing record');
    const source = path.join(root, 'Same.dll');
    await fs.writeFile(source, 'new file');
    const retained = await snapshot();
    for (const flags of [[], ['--dry-run']]) {
      const rejected = run('add', [source, '--loader', 'melonloader', '--json', ...flags], 1);
      assert.equal(rejected.error, catalog.ui.mods.record);
      assert.deepEqual(await snapshot(), retained);
    }
    await fs.unlink(record);
    await fs.rmdir(receipts);
    await fs.rmdir(path.dirname(receipts));
    assert.deepEqual(await snapshot(), initial);

    // Both previews and installs need a loader when multiple hosts are present.
    for (const flags of [[], ['--dry-run']]) {
      for (const option of [[], ['--loader=../fixture-private'], ['--loader', 'bepinex6-mono']]) {
        const denied = run('add', [source, ...option, ...flags, '--json'], 1);
        assert.ok(denied.error.includes(catalog.ui.mods.chooseHost));
        assert.match(denied.error, /--loader <id>/);
      }
    }
    assert.equal(run('add', [source, 'extra', '--loader=melonloader', '--json'], 1).error, catalog.cli.modTarget.invalid);
    const plan = run('add', [source, '--loader=melonloader', '--dry-run', '--json']);
    assert.equal(plan.host.loader.id, 'melonloader');
    assert.deepEqual(plan.overwrites.map(f => path.normalize(f)), [path.normalize(melon)]);
    const overwrite = run('add', [source, '--loader=melonloader', '--dry-run']);
    assert.match(overwrite, locale === 'ko' ? /설치 미리보기/ : /Install preview/);
    assert.match(overwrite, locale === 'ko' ? /덮어씁니다/ : /would overwrite/);
    assert.match(overwrite, /Mods[\\/]+Same\.dll/);
    assert.deepEqual(await snapshot(), initial);

    const one = path.join(root, 'single-' + locale);
    const shared = path.join(root, 'shared-' + locale);
    const obsolete = path.join(root, 'obsolete-' + locale);
    const two = path.join(root, 'two-' + locale);
    await fs.cp(game, one, { recursive: true });
    await fs.cp(game, two, { recursive: true });
    await fs.unlink(path.join(one, 'MelonLoader/net35/MelonLoader.dll'));
    await fs.cp(one, shared, { recursive: true });
    await fs.writeFile(path.join(shared, 'BepInEx/core/BepInEx.Unity.Mono.dll'), 'second host in same folder');
    await fs.mkdir(path.join(obsolete, 'Mods'), { recursive: true });
    await fs.writeFile(path.join(obsolete, melon), 'preserve');
    const library = path.join(env.INDIEDECK_HOME, 'library.json');
    const index = JSON.stringify({ revision: 1, roots: [], scannedAt: '', games: [
      { path: one, name: 'RemovedLoader', engineId: 'unity', installedLoaders: [{ loaderId: 'melonloader' }] },
      { path: obsolete, name: 'ObsoleteGame', engineId: 'unity', installedLoaders: [{ loaderId: 'melonloader' }] },
    ] });
    await fs.writeFile(library, index);
    const extra = path.join(root, 'Extra.dll');
    await fs.writeFile(extra, 'synthetic payload');
    const before = await snapshot(root);
    for (const flags of [[], ['--dry-run']]) {
      const removed = run('add', [source, '--loader=melonloader', '--json', ...flags], 1, 'RemovedLoader');
      assert.ok(removed.error.includes(catalog.ui.mods.chooseHost));
      const gone = run('add', [source, '--loader=melonloader', '--json', ...flags], 1, 'ObsoleteGame');
      assert.equal(gone.error, catalog.cli.modProfiles.game);
      const collision = run('add', [extra, '--loader=bepinex5', '--json', ...flags], 1, shared);
      assert.equal(collision.error, catalog.ui.mods.sharedHost);
    }
    const singlePreview = run('add', [extra, '--dry-run', '--json'], 0, one);
    assert.equal(singlePreview.host.loader.id, 'bepinex5');
    assert.deepEqual(singlePreview.overwrites, []);
    assert.deepEqual(await snapshot(root), before);
    await checkRecoveryReview(run, obsolete, catalog);
    for (const mixed of [false, true]) {
      for (const parked of [false, true]) await checkFileRestore(run, catalog, locale, parked, mixed);
    }
    await checkBatch(run, catalog, locale);
    await checkOverlay(run, catalog, locale);

    run('add', [extra, '--json'], 0, one);
    assert.equal(await fs.readFile(path.join(one, 'BepInEx/plugins/Extra.dll'), 'utf8'), 'synthetic payload');
    run('add', [extra, '--loader=melonloader', '--json'], 0, two);
    assert.equal(await fs.readFile(path.join(two, 'Mods/Extra.dll'), 'utf8'), 'synthetic payload');
    await assert.rejects(fs.stat(path.join(two, 'BepInEx/plugins/Extra.dll')), { code: 'ENOENT' });
    // Changing the new receipt's name cannot take ownership of a managed file.
    await fs.writeFile(extra, 'replacement');
    const protectedState = await snapshot(two);
    for (const flags of [[], ['--dry-run']]) {
      const denied = run('add', [extra, '--loader=melonloader', '--name', 'Another', '--json', ...flags], 1, two);
      assert.equal(denied.error, catalog.ui.mods.claimed);
      assert.deepEqual(await snapshot(two), protectedState);
    }
    // A folder suffix alone would leave nested DLLs discoverable by BepInEx 5.
    const active = 'BepInEx/plugins/Pack';
    const parked = 'BepInEx/plugins.disabled/Pack';
    await fs.mkdir(path.join(one, active, 'nested'), { recursive: true });
    await fs.writeFile(path.join(one, active, 'nested', 'Inside.dll'), 'inert');
    await fs.writeFile(path.join(one, active, 'settings.ini'), 'fixture-private');
    const original = await snapshot(path.join(one, active));
    for (const [action, from, to] of [['disable', active, parked], ['enable', parked, active]]) {
      const args = ['Pack', '--loader=bepinex5', '--json'];
      const unchanged = await snapshot(one);
      const plan = run(action, [...args, '--dry-run'], 0, one);
      assert.equal(plan.strategy, 'move-to-disabled');
      assert.equal(path.normalize(plan.from), path.normalize(from));
      assert.equal(path.normalize(plan.to), path.normalize(to));
      assert.deepEqual(await snapshot(one), unchanged);
      run(action, args, 0, one);
      await assert.rejects(fs.stat(path.join(one, from)), { code: 'ENOENT' });
      assert.deepEqual(await snapshot(path.join(one, to)), original);
      const matches = run('list', ['--json'], 0, one).mods.filter(m => m.name === 'Pack');
      assert.deepEqual(matches.map(m => [m.loaderId, m.enabled]), [['bepinex5', action === 'enable']]);
    }
    // Exercise the public removal entry point, including its exit status.
    for (const format of ['json', 'text']) {
      const directory = path.join(root, 'rollback-' + locale + '-' + format);
      await fs.cp(one, directory, { recursive: true });
      const file = rel => path.join(directory, rel);
      const store = file('.indiedeck/receipts/mod-Extra.json');
      const receipt = JSON.parse(await fs.readFile(store, 'utf8'));
      const first = 'BepInEx/plugins/Extra.dll', second = 'BepInEx/plugins/Other.dll';
      await fs.writeFile(file(second), 'other', { flag: 'wx' });
      receipt.entries.push({ path: second, operation: 'create', sha256: createHash('sha256').update('other').digest('hex') });
      receipt.gamePath = directory;
      const initialReceipt = JSON.stringify(receipt);
      await fs.writeFile(store, initialReceipt);
      const before = await snapshot(directory);
      const plan = run('uninstall', ['mod', '--dry-run', '--json'], 0, directory);
      assert.deepEqual(plan[0].removed, [first, second]);
      assert.deepEqual(await snapshot(directory), before);
      const args = format === 'json' ? ['mod', '--json'] : ['mod'];
      const retry = run('uninstall', args, 1, directory, 'deny');
      const messages = catalog.ui.operation;
      if (format === 'json') assert.deepEqual(retry, { error: messages.modRemovalRolledBack, modRemovalRolledBack: true, results: [] });
      else assert.ok(retry.includes(messages.modRemovalRolledBack));
      assert.equal(await fs.readFile(file(first), 'utf8'), 'synthetic payload');
      assert.equal(await fs.readFile(file(second), 'utf8'), 'other');
      const problem = run('uninstall', args, 1, directory, 'conflict');
      const backup = format === 'json' ? problem[0].recoveryFiles[0].backup :
        problem.match(/\.indiedeck\/mod-recovery-[a-f0-9-]+\/0\.bin/)?.[0];
      assert.match(backup, /^\.indiedeck\/mod-recovery-[a-f0-9-]+\/0\.bin$/);
      if (format === 'json') {
        assert.equal(problem[0].receiptRetained, true);
        assert.deepEqual(problem[0].recoveryFiles, [{ path: first, backup }]);
      } else assert.ok(problem.includes(messages.modRecoveryRequired) && problem.includes(first));
      assert.equal(await fs.readFile(file(first), 'utf8'), 'fixture-private');
      assert.equal(await fs.readFile(file(second), 'utf8'), 'other');
      assert.equal(await fs.readFile(file(backup), 'utf8'), 'synthetic payload');
      assert.equal(await fs.readFile(store, 'utf8'), initialReceipt);
      // Simulate the user moving the conflicting file away and restoring the verified copy.
      await fs.rename(file(first), file('outside.saved'));
      await fs.copyFile(file(backup), file(first), fs.constants.COPYFILE_EXCL);
      assert.deepEqual(run('uninstall', ['mod', '--json'], 0, directory), plan);
      assert.equal(await fs.readFile(file('outside.saved'), 'utf8'), 'fixture-private');
      assert.equal(await fs.readFile(file(backup), 'utf8'), 'synthetic payload');
    }
    // Install the same files in both receipt orders, then fail the final
    // receipt unlink. Retrying must match the original read-only plan.
    const archive = path.join(root, 'mixed-' + locale + '.zip');
    await fs.writeFile(archive, mixedArchive(locale === 'en'), { flag: 'wx' });
    for (const parked of [false, true]) {
      const folder = path.join(root, 'mixed-' + locale + (parked ? '-parked' : '-active'));
      await fs.cp(game, folder, { recursive: true });
      const file = rel => path.join(folder, rel);
      const read = rel => fs.readFile(file(rel), 'utf8');
      const main = 'Mods/Main.dll', addon = 'Mods/Addon.dll', slot = parked ? main + '.disabled' : main;
      const record = '.indiedeck/receipts/mod-Mixed.json';
      const install = () => run('add', [archive, '--loader=melonloader', '--name', 'Mixed', '--json'], 0, folder);
      await fs.writeFile(file(main), 'original', { flag: 'wx' });
      await fs.writeFile(file('Mods/user.ini'), 'fixture-private', { flag: 'wx' });
      const { receipt, overwrites } = install();
      assert.deepEqual(overwrites, [main]);
      assert.deepEqual(receipt.entries.map(e => e.operation), locale === 'en' ? ['modify', 'create'] : ['create', 'modify']);
      const displaced = receipt.entries.find(e => e.path === main);
      assert.equal(displaced.backupSha256, createHash('sha256').update('original').digest('hex'));
      assert.equal(await read(displaced.backup), 'original');
      if (parked) run('disable', ['Main', '--loader=melonloader', '--json'], 0, folder);
      const receiptBytes = await read(record);
      const before = await snapshot(folder);
      const plan = run('uninstall', ['Mixed', '--dry-run', '--json'], 0, folder);
      assert.deepEqual(await snapshot(folder), before);
      assert.deepEqual(plan[0].restored, [main]);
      assert.deepEqual([...plan[0].removed].sort(), parked ? [addon, slot] : [addon]);
      // Stop before any file changes, after one change and on both sides
      // of receipt deletion. Each case has its own isolated game copy.
      const files = receipt.entries.map(entry => entry.path === addon ? { path: addon, replace: false }
        : { path: slot, replace: !parked, ...(parked && { remove: main }) });
      const cases = parked
        ? [['removing', 'restore', 1, files.slice(0, 1)], ['receipt', 'restore', 0, files], ['cleanup', 'cleanup', 0, []]]
        : [['ready', 'keep', 2, []], ['receipt', 'restore', 0, files]];
      for (const [phase, action, retained, targets] of cases) {
        const stopped = path.join(root, 'mixed-' + locale + '-' + phase + (parked ? '-parked' : '-active'));
        assert.equal(path.dirname(stopped), root);
        await assert.rejects(fs.lstat(stopped), { code: 'ENOENT' });
        await fs.cp(folder, stopped, { recursive: true, errorOnExist: true, force: false });
        assert.equal(await fs.realpath(stopped), stopped);
        run('uninstall', ['Mixed'], 86, stopped, 'mixed-stop-' + phase);
        const check = (state, preview) => checkRemovalPreview(run, stopped, catalog, state, preview);
        const includesOriginals = targets.some(file => file.replace || file.remove);
        await check(phase, { action, copies: 2, retained, files: [...targets].reverse(),
          ...(action === 'restore' && { canRestore: true }), ...(includesOriginals && { includesOriginals: true }) });
        if (phase !== 'receipt') continue;
        if (!parked) {
          const held = [await snapshot(stopped, true), await snapshot(env.INDIEDECK_HOME, true)];
          assert.deepEqual(run('uninstall', ['Mixed', '--json'], 1, stopped),
            { error: catalog.ui.mods.removalPending, modRemovalPending: true, results: [] });
          assert.deepEqual([await snapshot(stopped, true), await snapshot(env.INDIEDECK_HOME, true)], held);
        }
        // Occupying an empty slot differs from changing the restored original.
        const changed = path.join(stopped, parked ? addon : main);
        assert.equal(await fs.realpath(path.dirname(changed)), path.dirname(changed));
        if (!parked) await fs.rename(changed, path.join(stopped, 'original.saved'));
        await fs.writeFile(changed, 'fixture-private', { flag: 'wx' });
        await check('uncertain', { action: 'hold', reason: parked ? 'conflict' : 'uncertain' });
      }
      for (const json of [true, false]) {
        const result = run('uninstall', json ? ['Mixed', '--json'] : ['Mixed'], 1, folder, 'mixed-deny');
        const error = catalog.ui.operation.modRemovalRolledBack;
        if (json) assert.deepEqual(result, { error, modRemovalRolledBack: true, results: [] });
        else assert.ok(result.includes(error));
        assert.equal(await read(record), receiptBytes);
        assert.equal(await read(slot), 'modified');
        await assert.rejects(fs.lstat(file(parked ? main : main + '.disabled')), { code: 'ENOENT' });
        assert.equal(await read(addon), 'addon');
        assert.equal(await read(displaced.backup), 'original');
        assert.equal(await read('Mods/user.ini'), 'fixture-private');
      }
      assert.deepEqual(run('uninstall', ['Mixed', '--json'], 0, folder), plan);
      assert.equal(await read(main), 'original');
      for (const rel of [record, addon, main + '.disabled']) await assert.rejects(fs.lstat(file(rel)), { code: 'ENOENT' });
      {
        const installed = install();
        if (parked) run('disable', ['Main', '--loader=melonloader', '--json'], 0, folder);
        const saved = await read(record);
        const [conflict] = run('uninstall', ['Mixed', '--json'], 1, folder, 'mixed-conflict');
        assert.equal(conflict.receiptRetained, true);
        const [{ backup }] = conflict.recoveryFiles;
        assert.deepEqual(conflict.recoveryFiles, [{ path: slot, backup, ...(parked && { reviewPath: main }) }]);
        assert.match(backup, /^\.indiedeck\/mod-recovery-[a-f0-9-]+\/\d+\.bin$/);
        assert.equal(await read(backup), 'modified');
        assert.equal(await read(main), 'fixture-private');
        assert.equal(await read(addon), 'addon');
        assert.equal(await read(installed.receipt.entries.find(e => e.path === main).backup), 'original');
        assert.equal(await read(record), saved);
        if (parked) {
          // Preserve the active replacement and put only the verified mod
          // back in the parked slot, then repeat through the text interface.
          await fs.rename(file(main), file('external.saved'));
          await fs.copyFile(file(backup), file(slot), fs.constants.COPYFILE_EXCL);
          const text = run('uninstall', ['Mixed'], 1, folder, 'mixed-conflict');
          assert.ok(text.includes(catalog.ui.operation.modRecoveryReview) && text.includes(slot));
          assert.ok(text.split(catalog.ui.operation.modRecoveryReview)[1].includes(main));
          assert.equal(await read('external.saved'), 'fixture-private');
          assert.equal(await read(main), 'fixture-private');
          assert.equal(await read(record), saved);
        }
      }
      assert.equal(await read('Mods/user.ini'), 'fixture-private');
      assert.equal(await read(melon), 'second');
      assert.equal(await read(bep), 'first');
    }
    // The parked copy and the receipt must survive a manual active copy.
    for (const [folder, loader, dir] of [[one, 'bepinex5', 'BepInEx/plugins'], [two, 'melonloader', 'Mods']]) {
      const live = path.join(folder, dir, 'Extra.dll');
      run('disable', ['Extra', '--loader', loader, '--json'], 0, folder);
      await fs.writeFile(live, 'fixture-private');
      const conflict = await snapshot(folder);
      const retained = run('uninstall', ['mod', '--json'], 1, folder);
      assert.equal(retained[0].receiptRetained, true);
      assert.deepEqual(await snapshot(folder), conflict);
      await fs.unlink(live);
      const held = await snapshot(folder);
      const planned = run('uninstall', ['mod', '--dry-run', '--json'], 0, folder);
      assert.deepEqual(planned[0].removed.map(path.normalize), [path.normalize(dir + '/Extra.dll.disabled')]);
      assert.deepEqual(await snapshot(folder), held);
      assert.deepEqual(run('uninstall', ['mod', '--json'], 0, folder), planned);
      await assert.rejects(fs.stat(live + '.disabled'), { code: 'ENOENT' });
      assert.equal(await fs.readFile(path.join(folder, bep), 'utf8'), 'first');
      assert.equal(await fs.readFile(path.join(folder, melon), 'utf8'), 'second');
    }
    assert.equal(await fs.readFile(library, 'utf8'), index);
    assert.deepEqual(await snapshot(), initial);
  }
  assert.equal(calls, 660, 'Expected every locale, command and recovery checkpoint');
  console.log('Mod targets OK (ko/en, ' + calls + ' compiled CLI calls, isolated Unity fixture).');
} finally {
  await fs.rm(root, { recursive: true, force: true, maxRetries: 3 });
}
