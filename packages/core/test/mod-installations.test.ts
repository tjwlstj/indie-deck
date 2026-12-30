import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { reviewModRemovalState } from '../src/install/mod-removal-progress.ts';
import { readReceipts, uninstallReceipt } from '../src/install/apply.ts';
import { installModFromFile, listMods, setModEnabled } from '../src/mods/index.ts';
import { resolveModInstallation, reviewModInstallations } from '../src/mods/installations.ts';
import { loadRegistry } from '../src/registry/index.ts';
import { layout, type Host, type Job } from './fixtures/mod-concurrency.ts';
import { backups, digest, inventory, original, payload, read, setup, snapshot, staged, write } from './fixtures/mod-concurrency-runner.ts';

const registry = loadRegistry();
const phases = ['opened', 'write', 'renamed', 'publish', 'emptyReceipt', 'published'] as const;
type Phase = typeof phases[number];
const refused = /^Error: ui\.mods\.(unsafe|stale|busy|installPending)$/;
const pending = { message: 'ui.mods.installPending' };

async function unchanged<T>(root: string, run: () => Promise<T>) {
  const before = await snapshot(root);
  const result = await run();
  assert.deepEqual(await snapshot(root), before);
  return result;
}

/** Stop a separate writer with its actual handles open. The parent runs
 * with the same isolated launcher home and no in-process installation. */
async function fixture(t: TestContext, pause: Phase, loader: Host = 'bepinex5') {
  const job: Job = { loader, pause, name: 'Paper', actor: 'right', game: 'one', action: 'install' };
  const { root, actor, check } = await setup(t, [job]);
  const files = layout(root, job);
  const { home, game } = files;
  const previous = process.env.INDIEDECK_HOME;
  process.env.INDIEDECK_HOME = home;
  t.after(() => {
    if (previous === undefined) delete process.env.INDIEDECK_HOME;
    else process.env.INDIEDECK_HOME = previous;
  });
  const child = actor(job);
  await child.pause('approved');
  await child.pause(pause);
  const review = () => reviewModInstallations(game, home);
  const item = async () => {
    const result = await review();
    assert.equal(result.status, 'found');
    assert.equal(result.items.length, 1);
    return result.items[0]!;
  };
  return { ...files, root, job, actor, check, review, item, interrupt: child.interrupt };
}

async function stopped(t: TestContext, pause: Phase = 'renamed') {
  const f = await fixture(t, pause);
  await f.interrupt();
  const item = await f.item();
  const backup = path.join(f.game, item.backup);
  assert.equal(await read(backup), original);
  return { ...f, revision: item.revision, backup };
}

for (const loader of ['bepinex5', 'melonloader'] as const) for (const phase of phases) {
  test(loader + ' installation review across process exit at ' + phase, async t => {
    const f = await fixture(t, phase, loader);
    const { game, home, root, output, profile, target, job } = f;
    const live = await unchanged(root, f.item);
    assert.equal(live.state, 'busy');
    assert.deepEqual(live.actions, []);
    await f.interrupt();

    const beforeRename = phase === 'opened' || phase === 'write';
    const empty = phase === 'emptyReceipt', published = phase === 'published';
    const [backup] = await backups(game);
    const temp = await staged(target);
    const entry = await unchanged(root, async () => {
      // A visible file is neither a receipt nor a pending removal.
      assert.ok((await listMods(registry, profile)).some(m => m.file === output));
      assert.equal((await reviewModRemovalState(game, home)).status, 'clear');
      const entry = await f.item();
      assert.deepEqual(await f.item(), entry);
      return entry;
    });
    assert.equal(entry.loaderId, loader);
    assert.equal(entry.file, output);
    assert.equal(entry.name, job.name);
    assert.equal(entry.backup, backup);
    assert.equal(entry.backupVerified, true);
    assert.match(entry.revision, /^[a-f0-9]{64}$/);
    assert.equal(entry.state, beforeRename ? 'original' : empty ? 'unverified' : published ? 'recorded' : 'replaced');
    assert.equal(entry.receipt, empty ? 'empty' : published ? 'verified' : 'missing');
    assert.deepEqual([...entry.actions].sort(), empty ? [] : beforeRename || published ? ['close'] : ['finish', 'restore']);
    assert.equal(await read(target), beforeRename ? original : payload.right);
    const stamp = async (file: string) => {
      const info = await fs.lstat(file, { bigint: true });
      return [info.dev, info.ino, info.mtimeNs, info.ctimeNs, info.size];
    };
    const targetStamp = await stamp(target);
    const backupStamp = await stamp(path.join(game, entry.backup));
    const receiptStamp = published && await stamp(f.receipt);
    const scans: string[] = [];
    const opts = { home, scanSource: async (source: string, hash: string) => {
      scans.push(source);
      assert.equal(source, path.join(game, entry.backup));
      assert.equal(hash, digest(original));
    } };
    await unchanged(root, async () => {
      for (const action of ['close', 'finish', 'restore'] as const) {
        if (!entry.actions.includes(action)) await assert.rejects(resolveModInstallation(game, entry.revision, action, opts), refused);
      }
    });
    assert.deepEqual(scans, []);
    if (empty) {
      assert.equal(await read(f.receipt), '');
      assert.deepEqual(await f.item(), entry);
    } else {
      const action = beforeRename || published ? 'close' : phase === 'renamed' ? 'finish' : 'restore';
      await resolveModInstallation(game, entry.revision, action, opts);
      assert.deepEqual(await f.review(), { status: 'clear', items: [] });
      await unchanged(root, () => assert.rejects(resolveModInstallation(game, entry.revision, action, opts), refused));
      const recorded = action === 'finish' || published;
      assert.deepEqual(scans, action === 'restore' ? [path.join(game, entry.backup)] : []);
      assert.equal(await read(target), recorded ? payload.right : original);
      if (action !== 'restore') assert.deepEqual(await stamp(target), targetStamp);
      if (published) assert.deepEqual(await stamp(f.receipt), receiptStamp);
      await inventory(root, job, recorded ? [job] : [], recorded ? [] : [entry.backup]);
    }
    assert.equal(await read(path.join(game, entry.backup)), original);
    assert.deepEqual(await stamp(path.join(game, entry.backup)), backupStamp);
    assert.deepEqual(await staged(target), temp);
    await f.check();
  });
}

// Stop the first recovery as well. A second launch must reconstruct the
// phase from disk and reject the first launcher's stale approval.
for (const pause of ['write', 'renamed', 'emptyReceipt', 'published'] as const) {
  test('second interruption during installation recovery at ' + pause, async t => {
    const f = await stopped(t);
    const { game, home, target, job } = f;
    const action = pause === 'write' || pause === 'renamed' ? 'restore' : 'finish';
    const child = f.actor({ ...job, action, pause });
    await child.pause('approved');
    await child.pause(pause);
    await child.interrupt();
    const current = await unchanged(f.root, f.item);
    assert.notEqual(current.revision, f.revision);
    assert.equal(current.state, pause === 'write' ? 'replaced' : pause === 'renamed' ? 'original' :
      pause === 'emptyReceipt' ? 'unverified' : 'recorded');
    const opts = { home, scanSource: async () => {} };
    await unchanged(f.root, () => assert.rejects(resolveModInstallation(game, f.revision, action, opts), refused));
    const temp = await staged(target);
    if (pause === 'emptyReceipt') {
      assert.deepEqual(current.actions, []);
      assert.equal(await read(f.receipt), '');
    } else {
      const choice = pause === 'write' ? 'restore' : 'close';
      assert.ok(current.actions.includes(choice));
      await resolveModInstallation(game, current.revision, choice, opts);
      assert.equal((await f.review()).status, 'clear');
      assert.deepEqual(await staged(target), temp);
      const recorded = pause === 'published';
      await inventory(f.root, job, recorded ? [job] : [], recorded ? [] : [current.backup]);
    }
    assert.equal(await read(target), action === 'restore' ? original : payload.right);
    assert.equal(await read(f.backup), original);
    await f.check();
  });
}

test('interrupted replace blocks the original DLL or receipt, while an unrelated mod remains usable', async t => {
  const f = await stopped(t);
  const { root, game, source, profile, output } = f;
  const loaderId = f.job.loader;
  const otherHost = { ...profile, installedLoaders: [{ loaderId: 'melonloader', markers: ['Mods'] }] };
  const other = path.join(root, 'Cloth.dll');
  await write(other, 'neighbor');
  await unchanged(root, async () => {
    for (const dryRun of [true, false]) {
      await assert.rejects(setModEnabled(registry, profile, 'Paper', false, { loaderId, expectedFile: output, dryRun }), pending);
      await assert.rejects(installModFromFile(registry, profile, source, { loaderId, name: 'Renamed', dryRun }), pending);
      await assert.rejects(installModFromFile(registry, otherHost, other, {
        loaderId: 'melonloader', name: 'Paper', dryRun,
      }), pending);
    }
  });
  const { receipt } = await installModFromFile(registry, profile, other, { loaderId });
  assert.equal(receipt?.componentId, 'Cloth');
  await setModEnabled(registry, profile, 'Cloth', false, { loaderId });
  assert.equal(await read(path.join(game, 'BepInEx/plugins/Cloth.dll.disabled')), 'neighbor');
  const updated = await f.item();
  assert.equal(updated.state, 'replaced');
  assert.notEqual(updated.revision, f.revision, 'a changed receipt inventory invalidates a prior approval');
  await unchanged(root, () => assert.rejects(resolveModInstallation(game, f.revision, 'finish', { home: f.home }), refused));
  await resolveModInstallation(game, updated.revision, 'finish', { home: f.home });
  assert.equal(await read(path.join(game, 'BepInEx/plugins/Cloth.dll.disabled')), 'neighbor');
  assert.equal(await read(f.target), payload.right);
  await f.check();
});

test('a missing game or ambiguous game path cannot report a clean review', async t => {
  const f = await stopped(t);
  await unchanged(f.root, async () => {
    for (const root of [path.join(f.root, 'missing'), f.target, f.game + '/./../one', path.parse(f.game).root, 'one']) {
      assert.deepEqual(await reviewModInstallations(root), { status: 'unsafe', items: [] });
    }
    await assert.rejects(installModFromFile(registry, f.profile, f.source, {
      loaderId: f.job.loader, name: 'NewName', confirmOverwrites: async () => assert.fail('already on hold'),
    }), pending);
  });
});

for (const pause of ['published', 'publish'] as const) {
  test('only a resolved replacement can be removed, restoring the exact original / ' + pause, async t => {
    const f = await stopped(t, pause);
    if (pause === 'published') {
      const [receipt] = await readReceipts(f.game);
      assert.ok(receipt);
      await unchanged(f.root, async () => {
        for (const dryRun of [true, false]) {
          await assert.rejects(uninstallReceipt(receipt, { force: true, dryRun, root: f.game }), pending);
        }
      });
    }
    await resolveModInstallation(f.game, f.revision, pause === 'published' ? 'close' : 'finish');
    const [record] = await readReceipts(f.game);
    assert.ok(record);
    const preview = await unchanged(f.root, () => uninstallReceipt(record, { root: f.game, dryRun: true }));
    assert.deepEqual(preview.restored, [f.output]);
    const removed = await uninstallReceipt(record, { root: f.game });
    assert.deepEqual(removed, preview);
    assert.equal(await read(f.target), original);
    assert.deepEqual(await readReceipts(f.game), []);
    assert.deepEqual(await f.review(), { status: 'clear', items: [] });
    await f.check();
  });
}

test('a marker alone cannot authorize an installation for another home or copied game', async t => {
  const { root, game, home, revision, item } = await stopped(t);
  const copied = path.join(root, 'two'), foreign = path.join(root, 'left', 'home');
  await fs.cp(game, copied, { recursive: true });
  await fs.mkdir(foreign, { recursive: true });
  await unchanged(root, async () => {
    for (const [folder, store] of [[copied, home], [game, foreign]] as const) {
      const review = await reviewModInstallations(folder, store);
      assert.notEqual(review.status, 'clear');
      assert.deepEqual(review.items.flatMap(i => i.actions), []);
      await assert.rejects(resolveModInstallation(folder, revision, 'finish', { home: store }), refused);
    }
    assert.equal((await item()).revision, revision);
  });
});

for (const damage of ['marker', 'record', 'receipt', 'disabled sibling', 'second owner'] as const) {
  test('changed evidence keeps the installation on hold / ' + damage, async t => {
    const f = await stopped(t);
    const { game, home, root, revision } = f;
    const notices = path.join(game, '.indiedeck/mod-installs');
    const privateDir = path.join(home, 'mod-installs');
    for (const folder of [notices, privateDir]) {
      const names = await fs.readdir(folder);
      assert.equal(names.length, 1);
      const raw = await read(path.join(folder, names[0]!));
      assert.ok(!raw.includes(path.basename(root)));
      assert.doesNotMatch(raw, /original fixture|right fixture|kept translation|Language=en/);
    }
    if (damage === 'marker' || damage === 'record') {
      const folder = damage === 'marker' ? notices : privateDir;
      const [name] = await fs.readdir(folder);
      await fs.appendFile(path.join(folder, name!), 'foreign');
    } else if (damage === 'receipt') await write(f.receipt, 'foreign receipt');
    else if (damage === 'disabled sibling') await write(f.target + '.disabled', 'other mod');
    else {
      // A subsequent install record claims this file under another mod.
      await write(path.join(path.dirname(f.receipt), 'mod-Other.json'), JSON.stringify({
        schemaVersion: 2, id: '11111111-2222-4333-b444-555555555555', gamePath: game, installedAt: new Date().toISOString(),
        kind: 'mod', componentId: 'Other', version: 'local',
        entries: [{ path: f.output, operation: 'create', sha256: digest(payload.right) }],
      }));
    }
    await unchanged(root, async () => {
      const review = await f.review();
      assert.notEqual(review.status, 'clear');
      assert.deepEqual(review.items.flatMap(i => i.actions), []);
      await assert.rejects(resolveModInstallation(game, revision, 'finish', { home }), refused);
    });
  });
}

for (const target of ['target', 'backup'] as const) for (const damage of ['link', 'same bytes', 'changed'] as const) {
  test('installation review rejects ' + target + ' with ' + damage, async t => {
    const f = await stopped(t);
    const file = f[target];
    const alt = path.join(f.root, 'external.dll');
    if (damage === 'link') await fs.link(file, alt);
    else if (damage === 'same bytes') {
      await fs.rename(file, alt);
      await write(file, await read(alt));
    } else await fs.writeFile(file, 'external bytes');
    await unchanged(f.root, async () => {
      const review = await f.review();
      assert.notEqual(review.status, 'clear');
      assert.deepEqual(review.items.flatMap(i => i.actions), []);
      await assert.rejects(resolveModInstallation(f.game, f.revision, 'finish', { home: f.home }), refused);
      await assert.rejects(resolveModInstallation(f.game, f.revision, 'restore', {
        home: f.home, scanSource: async () => assert.fail('unsafe restore was offered to the scanner'),
      }), refused);
    });
  });
}

test('restore always requires a fresh scan and rejects a replacement made during the scan', async t => {
  const f = await stopped(t);
  const { root, game, revision, home } = f;
  await unchanged(root, async () => {
    await assert.rejects(resolveModInstallation(game, revision, 'restore', { home }), refused);
    let called = false;
    await assert.rejects(resolveModInstallation(game, revision, 'restore', { home, scanSource: async () => {
      called = true;
      throw new Error('scan refused');
    }}));
    assert.equal(called, true);
  });
  let changed;
  await assert.rejects(resolveModInstallation(game, revision, 'restore', { home, scanSource: async () => {
    await fs.writeFile(f.target, 'external swap');
    changed = await snapshot(root);
  }}), refused);
  assert.ok(changed);
  assert.deepEqual(await snapshot(root), changed);
  assert.equal(await read(f.target), 'external swap');
  assert.equal(await read(f.backup), original);
});

test('two resolutions of one interrupted install cannot both claim success', async t => {
  const f = await stopped(t);
  const { game, revision, home } = f;
  const outcomes = await Promise.allSettled([
    resolveModInstallation(game, revision, 'restore', { home, scanSource: async () => {} }),
    resolveModInstallation(game, revision, 'finish', { home }),
  ]);
  const failed = outcomes.filter(r => r.status === 'rejected');
  assert.equal(failed.length, 1, JSON.stringify(outcomes));
  assert.match(String(failed[0]!.reason), refused);
  assert.deepEqual(await f.review(), { status: 'clear', items: [] });
  const restored = outcomes[0]!.status === 'fulfilled';
  assert.equal(await read(f.target), restored ? original : payload.right);
  assert.equal(await read(f.backup), original);
  await inventory(f.root, f.job, restored ? [] : [f.job], restored ? [(await backups(game))[0]!] : []);
  await f.check();
});
