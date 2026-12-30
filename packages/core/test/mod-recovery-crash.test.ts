import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { readReceipts, uninstallReceipt, writeReceipt } from '../src/install/apply.ts';
import { prepareModRemovalPreview, reviewModRemovalProgress, reviewModRemovalState } from '../src/install/mod-removal-progress.ts';
import { reviewModRemovalCopies } from '../src/install/mod-recovery-review.ts';
import { withinWithdrawalBudget } from '../src/install/mod-removal-restore.ts';
import { sha256 } from './fixtures.ts';
import { assertPublicReview, crashExit, crashStages, privateData, snapshot } from './fixtures/mod-recovery-crash.ts';

const worker = fileURLToPath(new URL('./fixtures/mod-recovery-crash.ts', import.meta.url));
const addon = 'Mods/Addon.dll', main = 'Mods/Main.dll', backup = '.indiedeck/backups/initial/Main.dll';
const marker = '.indiedeck/mod-removal.pending';

async function logFiles(home: string) {
  return (await fs.readdir(home, { recursive: true, withFileTypes: true })).filter(entry => entry.isFile());
}

type Stage = typeof crashStages[number];
type Placement = 'active' | 'parked-main' | 'parked-addon';
const expectedPhase = {
  staged: 'ready', first: 'removing', middle: 'uncertain', receipt: 'receipt', committed: 'cleanup', cleanup: 'cleanup',
} as const;
const added = 'fixture-private-added', installed = 'fixture-private-installed', original = 'fixture-private-original';

function expectedPreview(stage: Stage, addonSlot: string, mainSlot: string) {
  const add = { path: addonSlot, replace: false };
  const modify = mainSlot === main ? { path: main, replace: true } : { path: mainSlot, replace: false, remove: main };
  switch (stage) {
    case 'staged': return { action: 'keep', copies: 2, retained: 2, files: [] };
    case 'first': return { action: 'restore', copies: 2, retained: 1, files: [add], canRestore: true };
    case 'middle': return { action: 'hold', reason: 'uncertain' };
    case 'receipt': return { action: 'restore', copies: 2, retained: 0, files: [add, modify],
      canRestore: true, includesOriginals: true };
    case 'committed': return { action: 'cleanup', copies: 2, retained: 0, files: [] };
    case 'cleanup': return { action: 'cleanup', copies: 1, retained: 0, files: [] };
  }
}

async function setup(t: TestContext, placement: Placement) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'indiedeck-removal-crash-'));
  const identity = await fs.lstat(root, { bigint: true });
  t.after(async () => {
    const st = await fs.lstat(root, { bigint: true });
    assert.equal(path.dirname(root), path.resolve(os.tmpdir()));
    assert.match(path.basename(root), /^indiedeck-removal-crash-[a-zA-Z0-9]+$/);
    assert.equal(path.relative(root, await fs.realpath(root)), '');
    assert.ok(st.isDirectory() && !st.isSymbolicLink() && st.dev === identity.dev && st.ino === identity.ino);
    await fs.rm(root, { recursive: true, force: true, maxRetries: 3 });
  });
  await fs.writeFile(path.join(root, '.fixture'), String(process.pid), { flag: 'wx' });
  const game = path.join(root, 'game'), home = path.join(root, 'home');
  await fs.mkdir(home);
  const file = (rel: string) => path.join(game, rel);
  const read = (rel: string) => fs.readFile(file(rel), 'utf8');
  const addonSlot = placement === 'parked-addon' ? addon + '.disabled' : addon;
  const mainSlot = placement === 'parked-main' ? main + '.disabled' : main;
  for (const [rel, bytes] of Object.entries({
    [addonSlot]: added, [mainSlot]: installed, [backup]: original,
    'Mods/options.ini': 'fixture-private-options', 'Saves/slot': 'fixture-private-save',
  })) {
    await fs.mkdir(path.dirname(file(rel)), { recursive: true });
    await fs.writeFile(file(rel), bytes, { flag: 'wx' });
  }
  const record = await writeReceipt(game, { kind: 'mod', componentId: 'Probe', version: 'local', entries: [
    { operation: 'create', path: addon, sha256: sha256(added) },
    { operation: 'modify', path: main, sha256: sha256(installed), backup, backupSha256: sha256(original) },
  ] });
  const receipt = '.indiedeck/receipts/mod-Probe.json';
  const receiptBytes = await read(receipt);
  async function checkFiles(stage: Stage) {
    const mods: Record<string, string> = { 'Mods/options.ini': 'fixture-private-options' };
    if (stage === 'staged') mods[addonSlot] = added;
    if (stage === 'staged' || stage === 'first') {
      mods[mainSlot] = installed;
    } else if (stage === 'middle' && placement === 'active') {
      mods[main] = '';
    } else {
      mods[main] = original;
      if (stage === 'middle') mods[mainSlot] = installed;
    }
    assert.deepEqual((await fs.readdir(file('Mods'))).sort(), Object.keys(mods).map(rel => path.basename(rel)).sort());
    for (const [rel, bytes] of Object.entries(mods)) assert.equal(await read(rel), bytes);
    assert.equal(await read(backup), original);
    assert.equal(await read('Saves/slot'), 'fixture-private-save');
  }
  return { root, game, home, file, read, record, receipt, receiptBytes, checkFiles, addonSlot, mainSlot };
}

function runWorker(root: string, home: string, stage: Stage | 'contender') {
  const child = spawnSync(process.execPath, ['--experimental-strip-types', worker, '--crash-removal', stage], {
    cwd: root, windowsHide: true, timeout: 25_000, encoding: 'utf8',
    env: {
      SystemRoot: process.env.SystemRoot, TMPDIR: os.tmpdir(), TEMP: os.tmpdir(), TMP: os.tmpdir(),
      HOME: home, USERPROFILE: home, INDIEDECK_HOME: home, INDIEDECK_DISABLE_UPDATES: '1',
    },
  });
  if (child.error) throw child.error;
  assert.equal(child.status, stage === 'contender' ? 0 : crashExit, child.stderr + child.stdout);
  return child.pid;
}

test('a second process cannot force removal while the first is about to unlink', async t => {
  const { root, game, home, file, record, checkFiles } = await setup(t, 'active');
  const unlink = fs.unlink;
  let attempted = false;
  t.mock.method(fs, 'unlink', async (target: string) => {
    if (target === file(addon)) {
      const before = await snapshot(root);
      runWorker(root, home, 'contender');
      assert.deepEqual(await snapshot(root), before);
      attempted = true;
    }
    return unlink(target);
  });
  await uninstallReceipt(record, { root: game, recoveryHome: home });
  assert.ok(attempted);
  await checkFiles('committed');
  assert.deepEqual(await logFiles(home), []);
});

async function interrupt(t: TestContext, placement: Placement, stage: Stage) {
  const data = await setup(t, placement);
  const { root, game, home, file, read, record, receipt, receiptBytes, checkFiles } = data;
  const owner = runWorker(root, home, stage);
  await checkFiles(stage);
  const before = await snapshot(root);
  const committed = stage === 'committed' || stage === 'cleanup';
  assert.deepEqual(await readReceipts(game), committed ? [] : [record]);
  if (committed) await assert.rejects(fs.lstat(file(receipt)), { code: 'ENOENT' });
  else assert.equal(await read(receipt), receiptBytes);
  if (stage === 'receipt') {
    const plan = await uninstallReceipt(record, { root: game, recoveryHome: home, force: true, dryRun: true });
    assert.equal(plan.receiptRetained, true);
    assert.deepEqual(plan.missing, [addon]);
  }

  const dirs = (await fs.readdir(file('.indiedeck'))).filter(name => name.startsWith('mod-recovery-'));
  assert.equal(dirs.length, 1);
  assert.match(dirs[0]!, /^mod-recovery-[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/);
  const [token, binding, ...extra] = (await read(marker)).split('\n');
  assert.equal(token, dirs[0]!.slice('mod-recovery-'.length));
  assert.match(binding!, /^[a-f0-9]{64}$/);
  assert.deepEqual(extra, []);
  const folder = '.indiedeck/' + dirs[0];
  const copies = stage === 'cleanup' ? ['1.bin'] : ['0.bin', '1.bin'];
  assert.deepEqual((await fs.readdir(file(folder))).sort(), copies);
  if (stage !== 'cleanup') assert.equal(await read(folder + '/0.bin'), added);
  assert.equal(await read(folder + '/1.bin'), installed);
  // A listing alone cannot tell a completed removal from an interrupted one.
  assert.deepEqual(await reviewModRemovalCopies(game), {
    status: 'found', folders: [{ path: folder, copies: copies.length, issues: [] }], issues: [],
  });
  const progress = await reviewModRemovalProgress(game, home);
  assert.equal(progress?.phase, expectedPhase[stage]);
  const state = await reviewModRemovalState(game, home);
  assertPublicReview(state, owner);
  assert.deepEqual(state.progress, progress);
  const preview = state.preview;
  assert.ok(preview);
  const actual = preview.action === 'hold' ? preview :
    { ...preview, files: [...preview.files].sort((a, b) => a.path.localeCompare(b.path)) };
  assert.deepEqual(actual, expectedPreview(stage, data.addonSlot, data.mainSlot));
  const logs = await logFiles(home);
  assert.deepEqual(logs.map(entry => path.extname(entry.name)).sort(), ['.json', '.log']);
  for (const entry of logs) {
    const text = await fs.readFile(path.join(entry.parentPath, entry.name), 'utf8');
    assert.ok(text.length);
    assert.doesNotMatch(text, privateData);
  }
  assert.deepEqual(await snapshot(root), before);
  return { ...data, folder, owner };
}

for (const placement of ['active', 'parked-main', 'parked-addon'] as const) {
  for (const stage of crashStages) {
    // Keep both original receipt-boundary tests for a parked add-on.
    if (placement === 'parked-addon' && stage !== 'receipt' && stage !== 'committed') continue;
    test('removal exit at ' + stage + ', ' + placement, async t => {
      await interrupt(t, placement, stage);
    });
  }
}

test('repeated original checks are bounded independently by entry count and bytes', () => {
  const mib = 1024 * 1024;
  assert.equal(withinWithdrawalBudget(0, 2048, 128 * mib), true);
  assert.equal(withinWithdrawalBudget(64, 64, 8 * mib), true);
  assert.equal(withinWithdrawalBudget(64, 65, 1), false);
  assert.equal(withinWithdrawalBudget(4, 1024, 128 * mib), true);
  assert.equal(withinWithdrawalBudget(5, 5, 128 * mib), false);
});

for (const host of ['BepInEx/plugins', 'GDWeave/mods']) {
  async function parkedPlugin(t: TestContext) {
    const data = await setup(t, 'active');
    const { root, game, home, file, receipt } = data;
    const slot = host + '/Pack/lib/Main.dll', parked = host + '.disabled/Pack/lib/Main.dll';
    await fs.mkdir(path.dirname(file(parked)), { recursive: true });
    await fs.rename(file(main), file(parked));
    await fs.writeFile(file(host + '.disabled/Pack/options.ini'), 'user', { flag: 'wx' });
    await fs.unlink(file(receipt));
    await writeReceipt(game, { kind: 'mod', componentId: 'Probe', version: 'local', entries: [
      { operation: 'create', path: addon, sha256: sha256(added) },
      { operation: 'modify', path: slot, sha256: sha256(installed), backup, backupSha256: sha256(original) },
    ] });
    runWorker(root, home, 'receipt');
    return { ...data, slot, parked };
  }

  for (const fault of ['none', 'busy', 'occupied', 'replaced'] as const) {
    test('retire only empty temporary plugin folders: ' + host + ', ' + fault, async t => {
      const { root, game, home, file, read, receipt, slot, parked } = await parkedPlugin(t);
      const parent = host + '/Pack', child = parent + '/lib';
      const settings = host + '.disabled/Pack/options.ini';
      const saved = await read(receipt);
      const initial = await prepareModRemovalPreview(game, home);
      assert.ok(initial.restore && initial.review.preview?.action === 'restore');
      assert.deepEqual(initial.review.preview.files[0],
        { path: parked, replace: false, remove: slot, directories: [child, parent] });
      const rmdir = fs.rmdir;
      let interrupted = false;
      const calls: string[] = [];
      t.mock.method(fs, 'rmdir', async (target: string) => {
        calls.push(target);
        if (target === file(parent) && fault !== 'none' && !interrupted) {
          interrupted = true;
          if (fault === 'occupied') {
            await fs.writeFile(file(parent + '/user.ini'), 'new', { flag: 'wx' });
            return rmdir(target);
          }
          if (fault === 'replaced') {
            await fs.rename(target, file(parent + '-saved'));
            await fs.mkdir(target);
          }
          throw Object.assign(new Error('fixture'), { code: 'EBUSY' });
        }
        return rmdir(target);
      });
      const consent = { includeOriginals: true };
      if (fault === 'none') {
        assert.deepEqual(await initial.restore(undefined, consent), { restored: 2 });
      } else {
        await assert.rejects(initial.restore(undefined, consent), { message: 'ui.mods.removalPending' });
        assert.deepEqual(calls, [file(child), file(parent)]);
        assert.equal(await read(parked), installed);
        assert.equal(await read(settings), 'user');
        assert.equal(await read(backup), original);
        assert.equal(await read(receipt), saved);
        const before = await snapshot(root);
        const next = await prepareModRemovalPreview(game, home);
        assert.deepEqual(await snapshot(root), before);
        if (fault !== 'busy') {
          assert.deepEqual(next.review.preview, { action: 'hold', reason: 'conflict' });
          assert.ok(!next.restore && !next.cleanup);
          if (fault === 'occupied') assert.equal(await read(parent + '/user.ini'), 'new');
          return;
        }
        assert.ok(next.restore && next.review.preview?.action === 'restore');
        assert.deepEqual(next.review.preview.files[0],
          { path: parked, replace: false, alreadyRestored: true, directories: [parent] });
        const ready = await fs.lstat(file(parked), { bigint: true });
        assert.deepEqual(await next.restore(undefined, consent), { restored: 2 });
        const finished = await fs.lstat(file(parked), { bigint: true });
        assert.equal(finished.ino, ready.ino);
        assert.equal(finished.ctimeNs, ready.ctimeNs);
      }
      assert.deepEqual(calls, [file(child), file(parent), ...(fault === 'busy' ? [file(parent)] : [])]);
      assert.equal(await read(parked), installed);
      assert.equal(await read(addon), added);
      assert.equal(await read(receipt), saved);
      assert.equal(await read(settings), 'user');
      assert.equal(await read(backup), original);
      assert.equal(await read('Saves/slot'), 'fixture-private-save');
      await assert.rejects(fs.lstat(file(parent)), { code: 'ENOENT' });
      assert.ok((await fs.lstat(file(host))).isDirectory());
      const done = await prepareModRemovalPreview(game, home);
      assert.equal(done.review.preview?.action, 'keep');
      assert.ok(!done.restore && done.cleanup);
      assert.deepEqual(await done.cleanup(), { removed: 2 });
      assert.equal(await read(backup), original);
      assert.equal(await read(settings), 'user');
    });
  }

  test('a new user file in a restored plugin folder blocks reversal: ' + host, async t => {
    const { root, game, home, file, slot, parked } = await parkedPlugin(t);
    const initial = await snapshot(root);
    const { review, recheck } = await prepareModRemovalPreview(game, home);
    assert.ok(review.preview?.action === 'restore' && recheck);
    assert.ok(review.preview.files.some(f => f.path === parked && f.remove === slot && !f.replace));
    assert.deepEqual(await snapshot(root), initial);
    await fs.writeFile(file(host + '/Pack/lib/user.ini'), 'new user setting', { flag: 'wx' });
    const after = await snapshot(root);
    await assert.rejects(recheck(), { message: 'ui.mods.stale' });
    assert.deepEqual((await reviewModRemovalState(game, home)).preview, { action: 'hold', reason: 'conflict' });
    assert.deepEqual(await snapshot(root), after);
  });
}

test('a preview of a parked restore cannot be redirected or reused after a slot changes', async t => {
  const { root, game, home, file, mainSlot } = await interrupt(t, 'parked-main', 'receipt');
  const before = await snapshot(root);
  const initial = await prepareModRemovalPreview(game, home);
  assert.ok(initial.review.preview?.action === 'restore' && initial.recheck);
  await initial.recheck();
  await assert.rejects(initial.recheck(), { message: 'ui.mods.stale' });
  const redirected = await prepareModRemovalPreview(game, home);
  assert.ok(redirected.review.preview?.action === 'restore' && redirected.recheck);
  redirected.review.preview.files[0]!.path = 'Mods/SomeoneElse.dll';
  await assert.rejects(redirected.recheck(), { message: 'ui.mods.stale' });
  const stale = await prepareModRemovalPreview(game, home);
  assert.ok(stale.recheck);
  assert.deepEqual(await snapshot(root), before);
  await fs.writeFile(file(mainSlot), 'independent replacement', { flag: 'wx' });
  const changed = await snapshot(root);
  await assert.rejects(stale.recheck(), { message: 'ui.mods.stale' });
  assert.deepEqual((await reviewModRemovalState(game, home)).preview, { action: 'hold', reason: 'conflict' });
  assert.deepEqual(await snapshot(root), changed);
});

test('an oversized cursor holds the preview without returning paths or an approval', async t => {
  const { root, game, home } = await interrupt(t, 'active', 'staged');
  const entry = (await logFiles(home)).find(e => e.name.endsWith('.log'))!;
  await fs.truncate(path.join(entry.parentPath, entry.name), 4 * 1024 * 1024 + 1);
  const before = await snapshot(root);
  const { review, recheck } = await prepareModRemovalPreview(game, home);
  assert.deepEqual(review.preview, { action: 'hold', reason: 'limit' });
  assert.equal(recheck, undefined);
  assert.deepEqual(await snapshot(root), before);
});

for (const changed of ['installed', 'copy', 'receipt', 'plan', 'log', 'torn'] as const) {
  test('removal review preserves changed ' + changed + ' evidence and refuses to infer progress', async t => {
    const { root, game, home, file, receipt, folder, owner } = await interrupt(t, 'active', 'first');
    if (changed === 'plan' || changed === 'log' || changed === 'torn') {
      const ext = changed === 'plan' ? '.json' : '.log';
      const entry = (await logFiles(home)).find(e => e.name.endsWith(ext))!;
      const target = path.join(entry.parentPath, entry.name);
      if (changed === 'torn') await fs.appendFile(target, '["done"');
      else {
        await fs.rename(target, path.join(root, 'saved'));
        await fs.copyFile(path.join(root, 'saved'), target);
      }
    } else if (changed === 'receipt') {
      // A whitespace-only change preserves the parsed receipt but not its fingerprint.
      await fs.appendFile(file(receipt), '\n');
    } else {
      // Neither an equal payload nor a matching hash proves file identity.
      const target = file(changed === 'installed' ? main : folder + '/1.bin');
      await fs.rename(target, path.join(root, 'saved'));
      await fs.writeFile(target, installed, { flag: 'wx' });
    }
    const before = await snapshot(root);
    const progress = await reviewModRemovalProgress(game, home);
    assert.equal(progress?.phase, 'uncertain');
    const state = await reviewModRemovalState(game, home);
    assertPublicReview(state, owner);
    assert.deepEqual(state.progress, progress);
    assert.equal(state.preview?.action, 'hold');
    assert.ok(!('files' in state.preview));
    assert.deepEqual(await snapshot(root), before);
  });
}

test('a completed removal leaves no copies or pending progress to review', async t => {
  const { root, game, home, record, checkFiles } = await setup(t, 'parked-addon');
  const result = await uninstallReceipt(record, { root: game, recoveryHome: home });
  assert.deepEqual(result.removed, [addon + '.disabled']);
  assert.deepEqual(result.restored, [main]);
  await checkFiles('committed');
  assert.deepEqual(await readReceipts(game), []);
  await assert.rejects(fs.lstat(path.join(game, marker)), { code: 'ENOENT' });
  assert.deepEqual(await logFiles(home), []);
  assert.ok(!(await fs.readdir(path.join(game, '.indiedeck'))).some(name => name.startsWith('mod-recovery-')));
  const before = await snapshot(root);
  assert.deepEqual(await reviewModRemovalCopies(game), { status: 'clear', folders: [], issues: [] });
  assert.equal(await reviewModRemovalProgress(game, home), undefined);
  assert.equal((await reviewModRemovalState(game, home)).preview, undefined);
  assert.deepEqual(await snapshot(root), before);
});
