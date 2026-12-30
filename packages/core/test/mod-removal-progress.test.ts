import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { after, test, type TestContext } from 'node:test';
import { pendingConfigFile } from '../src/config/xunity-paths.ts';
import { t as translate } from '../src/i18n/index.ts';
import { uninstallReceipt, writeReceipt } from '../src/install/apply.ts';
import { prepareModRemovalPreview, reviewModRemovalProgress, reviewModRemovalState } from '../src/install/mod-removal-progress.ts';
import { inspectModPath } from '../src/mods/target.ts';
import { switchMarker } from '../src/mods/switch-guard.ts';
import { digest } from '../src/util/game-record.ts';
import { cleanupFixtures, fixtureRoot, makeGame, sha256 } from './fixtures.ts';

// Isolate the fallback too, so even a regression ignoring recoveryHome cannot
// write to the user's launcher data when this test file runs on its own.
const previousHome = process.env.INDIEDECK_HOME;
process.env.INDIEDECK_HOME = path.join(fixtureRoot(), 'fallback');
after(() => {
  if (previousHome === undefined) delete process.env.INDIEDECK_HOME;
  else process.env.INDIEDECK_HOME = previousHome;
  cleanupFixtures();
});

const marker = '.indiedeck/mod-removal.pending';
const pending = { message: 'ui.mods.removalPending' };
const stale = { message: 'ui.mods.stale' };
const cleanup = { action: 'cleanup', copies: 1, retained: 0, files: [] };
const first = 'Mods/First.dll', other = 'Mods/Other.dll';

// Include the directory times so a temporary game write followed by a
// rollback still fails the preflight tests. Never traverse links.
function snapshot(file: string): unknown {
  const st = fs.lstatSync(file, { bigint: true });
  const body = st.isSymbolicLink() ? fs.readlinkSync(file) : st.isDirectory()
    ? fs.readdirSync(file).sort().map(name => [name, snapshot(path.join(file, name))])
    : fs.readFileSync(file);
  return [st.dev, st.ino, st.nlink, st.mtimeNs, st.ctimeNs, body];
}

async function setup(name: string) {
  const scope = makeGame('removal-progress-' + name, {
    ['game/' + first]: 'owned', ['game/' + other]: 'sibling',
    'game/Mods/user.ini': 'user', 'game/Saves/slot': 'save', 'home/user.json': 'private',
  });
  const root = path.join(scope, 'game'), home = path.join(scope, 'home');
  const file = (relative: string) => path.join(root, relative);
  const record = await writeReceipt(root, { kind: 'mod', componentId: 'First', version: 'local',
    entries: [{ path: first, operation: 'create', sha256: sha256('owned') }] });
  const sibling = await writeReceipt(root, { kind: 'mod', componentId: 'Other', version: 'local',
    entries: [{ path: other, operation: 'create', sha256: sha256('sibling') }] });
  const remove = (recoveryHome: string) => uninstallReceipt(record, { root, recoveryHome, force: true });
  return { scope, root, home, file, record, sibling, remove };
}

test('a preview and progress check do not create a marker, home or recovery copies', async () => {
  const { scope, root, record } = await setup('dry');
  const recoveryHome = path.join(scope, 'missing-home');
  const before = snapshot(scope);
  assert.equal(await reviewModRemovalProgress(root, recoveryHome), undefined);
  const { review, recheck } = await prepareModRemovalPreview(root, recoveryHome);
  assert.equal(review.preview, undefined);
  assert.equal(recheck, undefined);
  assert.deepEqual(await uninstallReceipt(record, { root, recoveryHome, force: true, dryRun: true }),
    { removed: [first], restored: [], missing: [], keptModified: [] });
  assert.deepEqual(snapshot(scope), before);
});

for (const obstacle of ['same', 'nested', 'file', 'junction']) {
  test('unavailable or unsafe progress storage protects installed files even for force: ' + obstacle, async () => {
    const { scope, root, home, remove } = await setup(obstacle);
    let target = home;
    if (obstacle === 'same') target = root;
    if (obstacle === 'nested') target = path.join(root, 'Saves', 'home');
    if (obstacle === 'file') fs.writeFileSync(path.join(home, 'mod-removals'), 'user file', { flag: 'wx' });
    if (obstacle === 'junction') {
      target = path.join(scope, 'redirect', 'home');
      fs.symlinkSync(path.join(root, 'Saves'), path.join(scope, 'redirect'),
        process.platform === 'win32' ? 'junction' : 'dir');
    }
    const before = snapshot(scope);
    await assert.rejects(remove(target), pending);
    assert.deepEqual(snapshot(scope), before);
  });
}

test('a new save between payload and receipt removal permits rollback but stops commit', async t => {
  const { home, file, remove } = await setup('competing-save');
  const receipt = file('.indiedeck/receipts/mod-First.json');
  const previous = snapshot(receipt), sibling = snapshot(file(other)), unlink = fsp.unlink;
  const trigger = t.mock.method(fsp, 'unlink', async (target: fs.PathLike) => {
    await unlink(target);
    if (target === file(first)) fs.writeFileSync(file(pendingConfigFile), 'other save', { flag: 'wx' });
  });
  await assert.rejects(remove(home), { message: translate('core.paths.interrupted'), modRemovalRolledBack: true });
  trigger.mock.restore();
  assert.equal(fs.readFileSync(file(first), 'utf8'), 'owned');
  assert.equal(fs.readFileSync(file(pendingConfigFile), 'utf8'), 'other save');
  assert.deepEqual(snapshot(receipt), previous);
  assert.deepEqual(snapshot(file(other)), sibling);
  assert.equal(fs.existsSync(file(marker)), false);
  fs.unlinkSync(file(pendingConfigFile));
  assert.deepEqual(await remove(home), { removed: [first], restored: [], missing: [], keptModified: [] });
});

for (const stage of ['access', 'plan', 'log']) {
  test('a storage error before claiming a game leaves payloads and receipts intact: ' + stage, async t => {
    const { root, home, remove } = await setup('storage-' + stage);
    const before = snapshot(root);
    const directory = path.join(home, 'mod-removals') + path.sep;
    const open = fsp.open;
    let injected = false;
    const fail = async () => {
      injected = true;
      throw Object.assign(Error('fixture-private ' + home), { code: stage === 'access' ? 'EACCES' : 'ENOSPC' });
    };
    t.mock.method(fsp, 'open', async (...args: Parameters<typeof open>) => {
      const target = String(args[0]);
      if (!target.startsWith(directory) || args[1] !== 'wx') return open(...args);
      if (stage === 'access') return fail();
      const handle = await open(...args);
      if (stage === 'plan' && target.endsWith('.json')) t.mock.method(handle, 'writeFile', fail);
      if (stage === 'log' && target.endsWith('.log')) t.mock.method(handle, 'sync', fail);
      return handle;
    });
    await assert.rejects(remove(home), pending);
    assert.ok(injected);
    assert.deepEqual(snapshot(root), before);
    assert.deepEqual(fs.readdirSync(directory), []);
    assert.equal(fs.readFileSync(path.join(home, 'user.json'), 'utf8'), 'private');
  });
}

for (const slot of ['marker', 'plan', 'copy', 'log']) for (const identical of [false, true]) {
  const name = slot + (identical ? '-equal' : '-different');
  test('never clean a replacement between exclusive creation and recording its identity: ' + name, async t => {
    const { scope, root, home, file, remove } = await setup('replace-' + name);
    const mods = snapshot(file('Mods')), receipts = snapshot(file('.indiedeck/receipts'));
    const open = fsp.open;
    let replacement = '';
    let expected: unknown;
    t.mock.method(fsp, 'open', async (...args: Parameters<typeof open>) => {
      const handle = await open(...args);
      const target = String(args[0]);
      if (args[1] !== 'wx' || replacement) return handle;
      const matches = slot === 'marker' ? target === file(marker) :
        slot === 'copy' ? target.startsWith(file('.indiedeck/mod-recovery-')) && target.endsWith('0.bin') :
        target.startsWith(path.join(home, 'mod-removals') + path.sep) && target.endsWith('.' + (slot === 'plan' ? 'json' : 'log'));
      if (matches) {
        const close = handle.close.bind(handle);
        t.mock.method(handle, 'close', async () => {
          await close();
          replacement = target;
          const saved = path.join(scope, 'previous');
          fs.renameSync(target, saved);
          fs.writeFileSync(target, identical ? fs.readFileSync(saved) : 'unrelated', { flag: 'wx' });
          expected = snapshot(target);
        });
      }
      return handle;
    });
    await assert.rejects(remove(home));
    assert.ok(replacement);
    assert.deepEqual(snapshot(replacement), expected);
    assert.deepEqual(snapshot(file('Mods')), mods);
    assert.deepEqual(snapshot(file('.indiedeck/receipts')), receipts);
    assert.equal((await reviewModRemovalProgress(root, home))?.phase, slot === 'marker' ? 'uncertain' : undefined);
  });
}

test('no removal starts if the journal runs out of space after staging', async t => {
  const { root, home, file, remove } = await setup('full-after-stage');
  const mods = snapshot(file('Mods')), receipts = snapshot(file('.indiedeck/receipts'));
  const directory = path.join(home, 'mod-removals') + path.sep;
  const open = fsp.open;
  let writes = 0, injected = false;
  t.mock.method(fsp, 'open', async (...args: Parameters<typeof open>) => {
    const handle = await open(...args);
    const target = String(args[0]);
    if (target.startsWith(directory) && target.endsWith('.log') && args[1] === 'r+' && ++writes === 2) {
      t.mock.method(handle, 'write', async () => {
        injected = true;
        throw Object.assign(Error('fixture-private ' + home), { code: 'ENOSPC' });
      });
    }
    return handle;
  });
  await assert.rejects(remove(home), pending);
  assert.ok(injected);
  assert.deepEqual(snapshot(file('Mods')), mods);
  assert.deepEqual(snapshot(file('.indiedeck/receipts')), receipts);
  assert.deepEqual(fs.readdirSync(directory), []);
  assert.equal(fs.existsSync(file(marker)), false);
  assert.equal(await reviewModRemovalProgress(root, home), undefined);
});

// No test contacts a real process. Only ESRCH establishes absence, and
// the mocked PID can become live again between preview and confirmation.
const foreign = { pid: process.pid === 12345 ? 12346 : 12345, session: '11111111-1111-4111-8111-111111111111' };
function mockOwner(t: TestContext) {
  const probes: unknown[] = [];
  const owner: { response: 'alive' | 'ESRCH' | 'EPERM' | 'EACCES' } = { response: 'ESRCH' };
  t.mock.method(process, 'kill', (pid: number, signal?: number | string) => {
    probes.push([pid, signal]);
    if (owner.response === 'alive') return true;
    throw Object.assign(Error('fixture-private'), { code: owner.response });
  });
  return { owner, probes };
}

test('a lost final log write cannot undo the committed removal or discard its copies', async t => {
  const { probes } = mockOwner(t);
  const { scope, root, home, file, remove } = await setup('full-after-commit');
  const receipt = file('.indiedeck/receipts/mod-First.json');
  const open = fsp.open;
  let injected = false;
  t.mock.method(fsp, 'open', async (...args: Parameters<typeof open>) => {
    const handle = await open(...args);
    if (String(args[0]).endsWith('.log') && args[1] === 'r+' && !fs.existsSync(receipt)) {
      t.mock.method(handle, 'write', async () => {
        injected = true;
        throw Object.assign(Error('fixture-private ' + home), { code: 'ENOSPC' });
      });
    }
    return handle;
  });
  assert.deepEqual((await remove(home)).removed, [first]);
  assert.ok(injected && !fs.existsSync(receipt) && !fs.existsSync(file(first)));
  const before = snapshot(scope);
  assert.equal((await reviewModRemovalProgress(root, home))?.phase, 'cleanup');
  assert.deepEqual((await reviewModRemovalState(root, home)).preview, cleanup);
  assert.deepEqual(probes, []);
  const folder = fs.readdirSync(file('.indiedeck')).find(name => name.startsWith('mod-recovery-'))!;
  assert.equal(fs.readFileSync(file('.indiedeck/' + folder + '/0.bin'), 'utf8'), 'owned');
  assert.deepEqual(snapshot(scope), before);
});

async function pendingCleanup(t: TestContext, name: string) {
  const probe = mockOwner(t);
  const game = await setup(name);
  const { home, file, remove } = game;
  const unlink = fsp.unlink;
  let busy = '';
  const lock = t.mock.method(fsp, 'unlink', async (target: fs.PathLike) => {
    if (typeof target === 'string' && target.startsWith(file('.indiedeck/mod-recovery-')) &&
        target.endsWith(path.sep + '0.bin')) {
      busy = target;
      throw Object.assign(Error('copy busy'), { code: 'EBUSY' });
    }
    return unlink(target);
  });
  assert.deepEqual(await remove(home), { removed: [first], restored: [], missing: [], keptModified: [] });
  lock.mock.restore();
  assert.ok(busy);
  assert.equal(fs.readFileSync(busy, 'utf8'), 'owned');
  assert.equal(fs.existsSync(file(first)), false);
  assert.equal(fs.existsSync(file('.indiedeck/receipts/mod-First.json')), false);

  const directory = path.join(home, 'mod-removals');
  const planName = fs.readdirSync(directory).find(f => f.endsWith('.json'))!;
  const plan = path.join(directory, planName);
  const logName = planName.slice(0, -5) + '.log';
  const { body } = JSON.parse(fs.readFileSync(plan, 'utf8'));
  assert.equal(body.version, 2);
  assert.equal(body.owner.pid, process.pid);
  assert.match(body.owner.session, /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/);

  // Give the modified fixture a valid binding. Otherwise a rejected owner
  // might merely be a failed checksum check on the launcher record.
  async function bind(owner: unknown, version = 2) {
    const updated = { ...body, version, owner };
    if (version === 1) updated.items = body.items.map((item: Record<string, unknown>) => {
      const legacy = { ...item };
      delete legacy.parent;
      return legacy;
    });
    const checksum = digest(updated);
    fs.writeFileSync(plan, JSON.stringify({ checksum, body: updated }));
    const manifest = await inspectModPath(directory, planName, false);
    const log = await inspectModPath(directory, logName, false);
    assert.ok(manifest && log);
    const binding = digest([checksum, manifest, log.slice(0, log.lastIndexOf(':'))]);
    fs.writeFileSync(file(marker), body.token + '\n' + binding);
    const logPath = path.join(directory, logName);
    const lines = fs.readFileSync(logPath, 'utf8').split('\n');
    const staged = JSON.parse(lines[0]!);
    staged[3] = digest(await inspectModPath(game.root, marker, false));
    lines[0] = JSON.stringify(staged);
    fs.writeFileSync(logPath, lines.join('\n'));
  }
  return { ...game, ...probe, bind, plan, log: path.join(directory, logName), copy: busy };
}

test('a busy recovery copy after receipt commit leaves only cleanup pending', async t => {
  const { scope, root, home, sibling, remove, probes } = await pendingCleanup(t, 'busy-after-commit');
  const before = snapshot(scope);
  assert.equal((await reviewModRemovalProgress(root, home))?.phase, 'cleanup');
  assert.deepEqual((await reviewModRemovalState(root, home)).preview, cleanup);
  assert.deepEqual(probes, []);
  await assert.rejects(remove(home), pending);
  await assert.rejects(uninstallReceipt(sibling, { root, recoveryHome: home, force: true }), pending);
  assert.deepEqual(snapshot(scope), before);
});

test('logs without a marker and folder identity allow progress review only', async t => {
  const { scope, root, home, log } = await pendingCleanup(t, 'legacy-stage');
  const lines = fs.readFileSync(log, 'utf8').split('\n');
  lines[0] = JSON.stringify(JSON.parse(lines[0]!).slice(0, 2));
  fs.writeFileSync(log, lines.join('\n'));
  const before = snapshot(scope);
  const result = await prepareModRemovalPreview(root, home);
  assert.equal(result.review.progress?.phase, 'cleanup');
  assert.deepEqual(result.review.preview, { action: 'hold', reason: 'legacy' });
  assert.equal(result.cleanup, undefined);
  assert.equal(result.recheck, undefined);
  assert.deepEqual(snapshot(scope), before);
});

test('old or invalid owners cannot authorize cleanup or trigger a PID probe', async t => {
  const { scope, root, home, bind, probes } = await pendingCleanup(t, 'bad-owner');
  for (const [version, owner] of [
    [1, undefined], [2, undefined], [2, null], [2, { ...foreign, session: 'invalid' }],
    [2, { ...foreign, pid: process.pid }], // PID reused by this process, but another session
    ...[0, -1, 1.5, 0x80000000, '12345'].map(pid => [2, { ...foreign, pid }] as const),
  ] as const) {
    await bind(owner, version);
    const before = snapshot(scope);
    const { review, recheck } = await prepareModRemovalPreview(root, home);
    assert.deepEqual(review.preview, { action: 'hold', reason: version === 1 ? 'legacy' : 'unknown' });
    assert.equal(recheck, undefined);
    assert.deepEqual(probes, []);
    assert.deepEqual(snapshot(scope), before);
  }
});

test('a live or inaccessible PID blocks cleanup, including PID reuse after a successful preview', async t => {
  const { scope, root, home, bind, owner, probes } = await pendingCleanup(t, 'reused-pid');
  await bind(foreign);
  const before = snapshot(scope);
  for (const response of ['EPERM', 'EACCES', 'alive'] as const) {
    owner.response = response;
    const { review, recheck } = await prepareModRemovalPreview(root, home);
    assert.deepEqual(review.preview, { action: 'hold', reason: response === 'alive' ? 'busy' : 'unknown' });
    assert.equal(recheck, undefined);
  }
  owner.response = 'ESRCH';
  const { review, recheck } = await prepareModRemovalPreview(root, home);
  assert.deepEqual(review.preview, cleanup);
  assert.ok(recheck);
  owner.response = 'alive';
  await assert.rejects(recheck(), stale);
  assert.ok(probes.length >= 5);
  for (const probe of probes) assert.deepEqual(probe, [foreign.pid, 0]);
  assert.deepEqual(snapshot(scope), before);
});

test('cleanup approval is single-use even when two callers recheck together', async t => {
  const { scope, root, home } = await pendingCleanup(t, 'single-use');
  const before = snapshot(scope);
  const { review, recheck } = await prepareModRemovalPreview(root, home);
  assert.deepEqual(review.preview, cleanup);
  assert.ok(recheck);
  const results = await Promise.allSettled([recheck(), recheck()]);
  assert.equal(results.filter(r => r.status === 'fulfilled').length, 1);
  const failed = results.find(r => r.status === 'rejected');
  assert.equal(failed?.reason.message, stale.message);
  await assert.rejects(recheck(), stale);
  assert.deepEqual(snapshot(scope), before);
});

for (const clock of ['wall', 'monotonic']) {
  test('cleanup approval expires after sixty seconds on the ' + clock + ' clock alone', async t => {
    const { scope, root, home } = await pendingCleanup(t, 'expired-' + clock);
    const before = snapshot(scope);
    let wall = Date.now(), monotonic = performance.now();
    t.mock.method(Date, 'now', () => wall);
    t.mock.method(performance, 'now', () => monotonic);
    const { recheck } = await prepareModRemovalPreview(root, home);
    assert.ok(recheck);
    if (clock === 'wall') wall += 60_001;
    else monotonic += 60_001;
    await assert.rejects(recheck(), stale);
    assert.deepEqual(snapshot(scope), before);
  });
}

for (const change of ['marker', 'plan', 'log', 'copy', 'receipt', 'active', 'parked', 'switch', 'parent', 'owner']) {
  test('cleanup recheck rejects changed evidence without writing: ' + change, async t => {
    const { scope, root, home, file, plan, log, copy, bind } = await pendingCleanup(t, 'recheck-' + change);
    const { review, recheck } = await prepareModRemovalPreview(root, home);
    assert.deepEqual(review.preview, cleanup);
    assert.ok(recheck);
    if (change === 'owner') {
      await bind(foreign);
    } else if (change === 'parent') {
      const saved = path.join(scope, 'previous');
      fs.renameSync(file('Mods'), saved);
      fs.mkdirSync(file('Mods'));
      for (const name of fs.readdirSync(saved)) fs.copyFileSync(path.join(saved, name), file('Mods/' + name));
    } else if (change === 'active' || change === 'parked' || change === 'switch') {
      const target = change === 'switch' ? switchMarker : change === 'active' ? first : first + '.disabled';
      fs.writeFileSync(file(target), 'user', { flag: 'wx' });
    } else {
      const target = change === 'marker' ? file(marker) : change === 'plan' ? plan : change === 'log' ? log :
        change === 'copy' ? copy : file('.indiedeck/receipts/mod-Other.json');
      const saved = path.join(scope, 'previous');
      fs.renameSync(target, saved);
      fs.writeFileSync(target, fs.readFileSync(saved), { flag: 'wx' });
    }
    const before = snapshot(scope);
    await assert.rejects(recheck(), stale);
    const fresh = await prepareModRemovalPreview(root, home);
    if (change === 'owner') {
      // The new evidence independently supports the same cleanup. That
      // should never be enough to redeem the old approval.
      assert.deepEqual(fresh.review.preview, cleanup);
      assert.ok(fresh.recheck);
    } else {
      assert.equal(fresh.recheck, undefined);
      assert.equal(fresh.review.preview?.action, 'hold');
    }
    if (change === 'switch') assert.deepEqual(fresh.review.preview, { action: 'hold', reason: 'switch' });
    if (change === 'active' || change === 'parked') {
      assert.equal(fresh.review.progress?.phase, 'uncertain');
      assert.deepEqual(fresh.review.preview, { action: 'hold', reason: 'conflict' });
    }
    assert.deepEqual(snapshot(scope), before);
  });
}

for (const format of ['malformed', 'plausible']) {
  test('a marker without a trusted launcher record is never taken over: ' + format, async () => {
    const { scope, root, home, file, remove } = await setup('untrusted-' + format);
    const token = format === 'plausible' ? '11111111-1111-4111-8111-111111111111\n' : '';
    fs.writeFileSync(file(marker), token + 'a'.repeat(64), { flag: 'wx' });
    const before = snapshot(scope);
    assert.equal((await reviewModRemovalProgress(root, home))?.phase, 'uncertain');
    assert.deepEqual(snapshot(scope), before);
    await assert.rejects(remove(home), pending);
    assert.deepEqual(snapshot(scope), before);
  });
}

for (const shared of [true, false]) {
  test('a second launcher cannot remove files while the first owns the game, shared home=' + shared, async t => {
    const { probes } = mockOwner(t);
    const { scope, root, home, file, record, sibling, remove } = await setup('overlap-' + shared);
    const secondHome = shared ? home : path.join(scope, 'second-home');
    const previous = snapshot(file(other));
    const otherReceipt = snapshot(file('.indiedeck/receipts/mod-Other.json'));
    const unlink = fsp.unlink;
    let attempts = 0;
    t.mock.method(fsp, 'unlink', async (target: fs.PathLike) => {
      if (target === file(first) && ++attempts === 1) {
        assert.ok(fs.lstatSync(file(marker)).isFile());
        const during = snapshot(scope);
        const { review, recheck } = await prepareModRemovalPreview(root, home);
        assert.equal(review.progress?.phase, 'ready');
        assert.deepEqual(review.preview, { action: 'hold', reason: 'busy' });
        assert.equal(recheck, undefined);
        assert.deepEqual(probes, []);
        assert.deepEqual(snapshot(scope), during);
        if (!shared) {
          assert.equal((await reviewModRemovalProgress(root, secondHome))?.phase, 'uncertain');
          assert.deepEqual(snapshot(scope), during);
        }
        // For distinct launcher homes use a different receipt too. A lock
        // limited to the first component would let the second write succeed.
        await assert.rejects(uninstallReceipt(shared ? record : sibling,
          { root, recoveryHome: secondHome, force: true }), pending);
        assert.deepEqual(snapshot(scope), during);
      }
      return unlink(target);
    });
    assert.deepEqual(await remove(home), { removed: [first], restored: [], missing: [], keptModified: [] });
    assert.equal(attempts, 1);
    assert.equal(fs.existsSync(file(marker)), false);
    assert.equal(fs.existsSync(file(first)), false);
    assert.equal(fs.existsSync(file('.indiedeck/receipts/mod-First.json')), false);
    assert.deepEqual(snapshot(file(other)), previous);
    assert.deepEqual(snapshot(file('.indiedeck/receipts/mod-Other.json')), otherReceipt);
    assert.equal(await reviewModRemovalProgress(root, home), undefined);
  });
}
