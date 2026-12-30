import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { readSafeRemovalReceipts } from '../src/install/receipt-guard.ts';
import { installModFromFile } from '../src/mods/index.ts';
import { reviewModInstallations, resolveModInstallation } from '../src/mods/installations.ts';
import { loadRegistry } from '../src/registry/index.ts';
import { layout, receiptStageName, type Host, type Job } from './fixtures/mod-concurrency.ts';
import { backups, digest, inventory, original, payload, read, setup, snapshot, write } from './fixtures/mod-concurrency-runner.ts';

const refused = /^Error: ui\.mods\.(unsafe|stale|busy|installPending)$/;
const registry = loadRegistry();

async function stamp(file: string) {
  const info = await fs.lstat(file, { bigint: true });
  assert.ok(info.isFile() && info.ino);
  return { dev: info.dev, ino: info.ino, birth: info.birthtimeNs, modified: info.mtimeNs,
    size: info.size, links: info.nlink, bytes: digest(await read(file)) };
}

async function unchanged<T>(root: string, run: () => Promise<T>) {
  const before = await snapshot(root);
  const result = await run();
  assert.deepEqual(await snapshot(root), before);
  return result;
}

async function fixture(t: TestContext, loader: Host = 'bepinex5') {
  const job: Job = { loader, actor: 'right', game: 'one', name: 'Paper', action: 'install' };
  const { actor, root, check } = await setup(t, [job]);
  const files = layout(root, job);
  const { game, home, receipt, source, profile } = files;
  const dir = path.dirname(receipt);
  const previous = process.env.INDIEDECK_HOME;
  process.env.INDIEDECK_HOME = home;
  t.after(() => {
    if (previous === undefined) delete process.env.INDIEDECK_HOME;
    else process.env.INDIEDECK_HOME = previous;
  });
  const install = () => installModFromFile(registry, profile, source, {
    loaderId: loader, confirmOverwrites: async paths => { assert.deepEqual(paths, [files.output]); return true; },
  });
  const review = () => reviewModInstallations(game, home);
  const item = async () => {
    const result = await review();
    assert.equal(result.status, 'found');
    assert.equal(result.items.length, 1);
    return result.items[0]!;
  };
  const interrupt = async (pause: NonNullable<Job['pause']>, action: Job['action'] = 'install') => {
    const child = actor({ ...job, action, pause });
    await child.pause('approved');
    await child.pause(pause);
    const live = await unchanged(root, item);
    assert.equal(live.state, 'busy');
    assert.deepEqual(live.actions, []);
    await child.interrupt();
    return unchanged(root, item);
  };
  const stages = async () => (await fs.readdir(dir)).filter(name => receiptStageName.test(name));
  return { ...files, job, root, dir, check, install, review, item, interrupt, stages };
}

async function pair(t: TestContext, loader: Host = 'bepinex5') {
  const f = await fixture(t, loader);
  const row = await f.interrupt('receiptLinked');
  assert.equal(row.state, 'linked');
  assert.equal(row.receipt, 'linked');
  assert.equal(row.backupVerified, true);
  assert.deepEqual(row.actions, ['finalize']);
  assert.ok(row.temporary);
  const temp = path.join(f.game, row.temporary);
  assert.equal(path.dirname(temp), f.dir);
  assert.deepEqual(await f.stages(), [path.basename(temp)]);
  const before = await stamp(f.receipt);
  assert.equal(before.links, 2n);
  assert.deepEqual(await stamp(temp), before);
  assert.equal(JSON.parse(await read(f.receipt)).entries[0].path, f.output);
  // No exception to the ordinary receipt guard while two names exist.
  await assert.rejects(readSafeRemovalReceipts(f.game, []));
  return { ...f, row, temp, before };
}

// Exercise the two Windows rename outcomes independently of the local
// volume's filename reuse policy. Only change the observed birth time.
function inheritTime(t: TestContext, target: string, prior: Awaited<ReturnType<typeof stamp>>) {
  const mode = { unrelated: false, reads: 0 };
  const { lstat } = fs;
  t.mock.method(fs, 'lstat', async (...args: Parameters<typeof lstat>) => {
    const info = await lstat(...args);
    if (args[0] === target && info && typeof info.ino === 'bigint' && info.ino !== prior.ino) {
      mode.reads++;
      Object.defineProperty(info, 'birthtimeNs', { value: mode.unrelated ? 1n : prior.birth });
    }
    return info;
  });
  return mode;
}

if (process.platform === 'win32') {
  test('Windows replacement accepts the inherited birth time but refuses an unrelated time at restart', async t => {
    const f = await fixture(t, 'melonloader');
    const time = inheritTime(t, f.target, await stamp(f.target));
    const { link } = fs;
    t.mock.method(fs, 'link', async (...args: Parameters<typeof link>) => {
      await link(...args);
      if (args[1] === f.receipt) throw fault('EIO');
    });
    await assert.rejects(f.install(), { message: 'ui.mods.installPending' });
    assert.ok(time.reads > 0);
    const item = await f.item();
    assert.deepEqual(item.actions, ['finalize']);
    time.unrelated = true;
    await unchanged(f.root, async () => {
      assert.deepEqual((await f.item()).actions, []);
      await assert.rejects(resolveModInstallation(f.game, item.revision, 'finalize'), refused);
    });
    time.unrelated = false;
    await resolveModInstallation(f.game, item.revision, 'finalize');
    await resolveModInstallation(f.game, (await f.item()).revision, 'close');
    assert.equal((await f.review()).status, 'clear');
    await f.check();
  });

  test('Windows recovery accepts the approved DLL birth time inherited by the restored file', async t => {
    const f = await fixture(t);
    const item = await f.interrupt('renamed');
    const time = inheritTime(t, f.target, await stamp(f.target));
    let scans = 0;
    await resolveModInstallation(f.game, item.revision, 'restore', { scanSource: async (file, sha) => {
      assert.equal(file, path.join(f.game, item.backup));
      assert.equal(sha, digest(original));
      scans++;
    } });
    assert.equal(scans, 1);
    assert.ok(time.reads > 0);
    assert.equal(await read(f.target), original);
    assert.equal((await f.review()).status, 'clear');
    await f.check();
  });
}

test('a trailing separator and native or forward slashes review the same completed bytes', async t => {
  const f = await pair(t);
  const other = f.game.split(path.sep).join('/') + '/';
  await unchanged(f.root, async () => {
    assert.deepEqual(await reviewModInstallations(other), await f.review());
    assert.equal((await reviewModInstallations(other + '../one')).status, 'unsafe');
  });
  await resolveModInstallation(other, f.row.revision, 'finalize');
  const current = await f.item();
  assert.equal(current.state, 'recorded');
  assert.deepEqual(await reviewModInstallations(other), await f.review());
  await resolveModInstallation(other, current.revision, 'close');
  assert.equal((await f.review()).status, 'clear');
  await f.check();
});

for (const loader of ['bepinex5', 'melonloader'] as const) {
  for (const pause of ['receiptOpened', 'receiptPartial', 'receiptReady'] as const) {
    test(loader + ' receipt stays unpublished on exit at ' + pause, async t => {
      const f = await fixture(t, loader);
      const row = await f.interrupt(pause);
      assert.equal(row.state, 'replaced');
      assert.equal(row.receipt, 'missing');
      assert.deepEqual([...row.actions].sort(), ['finish', 'restore']);
      assert.equal(row.temporary, undefined);
      assert.equal(await read(f.target), payload.right);
      await assert.rejects(fs.lstat(f.receipt), { code: 'ENOENT' });
      assert.deepEqual(await readSafeRemovalReceipts(f.game, []), []);
      const names = await f.stages();
      assert.equal(names.length, 1);
      const temp = path.join(f.dir, names[0]!);
      const retained = await stamp(temp);
      assert.equal(retained.links, 1n);
      if (pause === 'receiptReady') assert.equal(JSON.parse(await read(temp)).entries[0].path, f.output);
      else assert.equal(retained.size, pause === 'receiptOpened' ? 0n : 25n);
      // A new approved attempt uses a different file. Even the complete
      // unpublished copy from a former process must stay untouched.
      await resolveModInstallation(f.game, row.revision, 'finish');
      assert.deepEqual(await stamp(temp), retained);
      assert.deepEqual(await f.stages(), names);
      const canonical = await stamp(f.receipt);
      assert.notEqual(canonical.ino, retained.ino);
      assert.equal(canonical.links, 1n);
      assert.equal((await readSafeRemovalReceipts(f.game, []))[0]?.componentId, f.job.name);
      assert.deepEqual(await f.review(), { status: 'clear', items: [] });
      await f.check();
    });
  }

  test(loader + ' only a fresh finalization can retire the verified extra receipt name', async t => {
    const f = await pair(t, loader);
    const { game, root, receipt, temp, before, row } = f;
    const backup = path.join(game, row.backup);
    const files = async () => [await stamp(f.target), await stamp(backup)];
    const retained = await files();
    await unchanged(root, async () => {
      for (const action of ['finish', 'close', 'restore'] as const) {
        await assert.rejects(resolveModInstallation(game, row.revision, action, {
          scanSource: async () => assert.fail('DLL restore cannot be approved with a linked receipt'),
        }), refused);
      }
      assert.deepEqual(await f.item(), row);
    });
    await resolveModInstallation(game, row.revision, 'finalize');
    await assert.rejects(fs.lstat(temp), { code: 'ENOENT' });
    assert.deepEqual(await stamp(receipt), { ...before, links: 1n });
    assert.deepEqual(await files(), retained);
    const next = await f.item();
    assert.equal(next.state, 'recorded');
    assert.deepEqual(next.actions, ['close']);
    assert.notEqual(next.revision, row.revision);
    await unchanged(root, () => assert.rejects(resolveModInstallation(game, row.revision, 'finalize'), refused));
    assert.equal((await readSafeRemovalReceipts(game, []))[0]?.componentId, f.job.name);
    await resolveModInstallation(game, next.revision, 'close');
    assert.deepEqual(await stamp(receipt), { ...before, links: 1n });
    await inventory(root, f.job, [f.job]);
    assert.deepEqual(await f.review(), { status: 'clear', items: [] });
    await f.check();
  });

  test(loader + ' two more process exits during finish and finalization never replay an old approval', async t => {
    const f = await fixture(t, loader);
    const start = await f.interrupt('renamed');
    assert.equal(start.state, 'replaced');
    const linked = await f.interrupt('receiptLinked', 'finish');
    assert.deepEqual(linked.actions, ['finalize']);
    const pairStamp = await stamp(f.receipt);
    assert.equal(pairStamp.links, 2n);
    const done = await f.interrupt('receiptRetired', 'finalize');
    assert.equal(done.state, 'recorded');
    assert.deepEqual(done.actions, ['close']);
    assert.equal(new Set([start.revision, linked.revision, done.revision]).size, 3);
    await unchanged(f.root, async () => {
      await assert.rejects(resolveModInstallation(f.game, start.revision, 'finish'), refused);
      await assert.rejects(resolveModInstallation(f.game, linked.revision, 'finalize'), refused);
    });
    await resolveModInstallation(f.game, done.revision, 'close');
    assert.deepEqual(await stamp(f.receipt), { ...pairStamp, links: 1n });
    await inventory(f.root, f.job, [f.job]);
    await f.check();
  });
}

for (const damage of ['third link', 'edited', 'swapped', 'replaced pair', 'parent', 'backup', 'target'] as const) {
  test('receipt finalization preserves changed evidence / ' + damage, async t => {
    const f = await pair(t);
    const { game, root, temp, receipt, row, dir } = f;
    const moved = path.join(root, 'moved.tmp');
    if (damage === 'third link') await fs.link(receipt, moved);
    if (damage === 'edited') await fs.appendFile(receipt, ' ');
    if (damage === 'swapped' || damage === 'replaced pair') {
      await fs.rename(temp, moved);
      if (damage === 'swapped') await fs.copyFile(receipt, temp);
      else {
        await fs.rename(receipt, moved + '.second');
        await fs.copyFile(moved, temp);
        await fs.link(temp, receipt);
      }
    }
    if (damage === 'parent') {
      // Preserve the exact files and hashes under an entirely new parent.
      await fs.rename(dir, moved);
      await fs.mkdir(dir);
      for (const file of [temp, receipt]) await fs.rename(path.join(moved, path.basename(file)), file);
    }
    if (damage === 'target' || damage === 'backup') {
      const file = damage === 'target' ? f.target : path.join(game, row.backup);
      await fs.rename(file, moved);
      await fs.copyFile(moved, file);
    }
    await unchanged(root, async () => {
      const next = await f.review();
      assert.notEqual(next.status, 'clear');
      assert.ok(!next.items.flatMap(item => item.actions).length);
      await assert.rejects(resolveModInstallation(game, row.revision, 'finalize'), refused);
      await assert.rejects(readSafeRemovalReceipts(game, []));
    });
    await f.check();
  });
}

function fault(code: string) {
  return Object.assign(new Error('fixture error: ' + code), { code });
}

for (const code of ['EPERM', 'EACCES', 'EXDEV', 'EOPNOTSUPP', 'EEXIST']) {
  test('publication failure before linking rolls back only the approved DLL / ' + code, async t => {
    const f = await fixture(t);
    const { receipt, target, game } = f;
    const link = fs.link;
    let conflict: Awaited<ReturnType<typeof stamp>> | undefined;
    let attempted = 0;
    t.mock.method(fs, 'link', async (...args: Parameters<typeof link>) => {
      if (args[1] === receipt) {
        attempted++;
        assert.ok(receiptStageName.test(path.basename(String(args[0]))));
        await assert.rejects(fs.lstat(receipt), { code: 'ENOENT' });
        assert.equal(await read(target), payload.right);
        if (code !== 'EEXIST') throw fault(code);
        await write(receipt, 'pre-existing file from another writer');
        conflict = await stamp(receipt);
      }
      return link(...args);
    });
    const run = f.install();
    await assert.rejects(run, { message: code === 'EEXIST' ? 'ui.mods.record' : 'ui.mods.receiptUnsupported' });
    const failed = await run.catch(e => e);
    assert.equal(failed.rollbackResult.status, 'complete');
    assert.equal(attempted, 1);
    assert.deepEqual(await f.stages(), [], 'the failed caller must retire its own unpublished stage');
    if (code === 'EEXIST') assert.deepEqual(await stamp(receipt), conflict);
    else await assert.rejects(fs.lstat(receipt), { code: 'ENOENT' });
    assert.equal(await read(target), original);
    assert.deepEqual(await f.review(), { status: 'clear', items: [] });
    const saved = await backups(game);
    assert.equal(saved.length, 1);
    assert.equal(await read(path.join(game, saved[0]!)), original);
    await f.check();
  });
}

for (const when of ['after link', 'before unlink', 'after unlink'] as const) {
  test('uncertain publication retains the DLL and backup / ' + when, async t => {
    const f = await fixture(t, 'melonloader');
    const { game, receipt } = f;
    const { link, unlink } = fs;
    let failures = 0;
    t.mock.method(fs, 'link', async (...args: Parameters<typeof link>) => {
      await link(...args);
      if (args[1] === receipt && when === 'after link') {
        failures++;
        throw fault('EIO');
      }
    });
    t.mock.method(fs, 'unlink', async (file: Parameters<typeof unlink>[0]) => {
      const injected = !failures && typeof file === 'string' && path.dirname(file) === f.dir &&
        receiptStageName.test(path.basename(file));
      if (injected && when === 'before unlink') {
        failures++;
        throw fault('EPERM');
      }
      await unlink(file);
      if (injected && when === 'after unlink') {
        failures++;
        throw fault('EIO');
      }
    });
    const run = f.install();
    await assert.rejects(run, { message: 'ui.mods.installPending' });
    const failure = await run.catch(e => e);
    assert.equal(failure.rollbackResult.status, 'partial');
    assert.equal(failure.rollbackResult.completed, 0);
    assert.equal(failures, 1);
    const item = await unchanged(f.root, f.item);
    assert.equal(item.state, when === 'after unlink' ? 'recorded' : 'linked');
    assert.equal(await read(f.target), payload.right);
    assert.equal(await read(path.join(game, item.backup)), original);
    const before = await stamp(receipt);
    if (when !== 'after unlink') {
      assert.equal(before.links, 2n);
      await resolveModInstallation(game, item.revision, 'finalize');
    }
    const complete = await f.item();
    assert.equal(complete.state, 'recorded');
    await resolveModInstallation(game, complete.revision, 'close');
    assert.deepEqual(await stamp(receipt), { ...before, links: 1n });
    await inventory(f.root, f.job, [f.job]);
    await f.check();
  });
}

test('a byte-identical stage substitution is never linked or retired on rollback', async t => {
  const f = await fixture(t);
  const { open, link } = fs;
  const moved = path.join(f.root, 'original-stage.tmp');
  let stage = '', swapped: Awaited<ReturnType<typeof stamp>> | undefined;
  let links = 0;
  t.mock.method(fs, 'open', async (...args: Parameters<typeof open>) => {
    const candidate = args[0];
    if (typeof candidate === 'string' && args[1] === 'wx' && path.dirname(candidate) === f.dir &&
        receiptStageName.test(path.basename(candidate))) stage = candidate;
    // The new DLL and displaced backup are read again after the complete
    // stage has been prepared. Substitute another inode with the same bytes.
    if (stage && !swapped && candidate === f.target && args[1] === 'r') {
      await fs.rename(stage, moved);
      await fs.copyFile(moved, stage);
      swapped = await stamp(stage);
    }
    return open(...args);
  });
  t.mock.method(fs, 'link', async (...args: Parameters<typeof link>) => {
    if (args[1] === f.receipt) links++;
    return link(...args);
  });
  const run = f.install();
  await assert.rejects(run, { message: 'ui.mods.stale' });
  assert.equal((await run.catch(error => error)).rollbackResult.status, 'complete');
  assert.equal(links, 0);
  assert.ok(swapped);
  const owned = await stamp(moved);
  assert.notEqual(owned.ino, swapped.ino);
  assert.equal(owned.bytes, swapped.bytes);
  assert.deepEqual(await stamp(stage), swapped);
  assert.deepEqual(await f.stages(), [path.basename(stage)]);
  assert.equal(await read(f.target), original);
  await assert.rejects(fs.lstat(f.receipt), { code: 'ENOENT' });
  await f.check();
});

for (const failure of ['unsupported', 'occupied', 'interrupted after link'] as const) {
  test('failed finish preserves a previous interrupted receipt stage / ' + failure, async t => {
    const f = await fixture(t, 'melonloader');
    const row = await f.interrupt('receiptReady');
    const stages = await f.stages();
    assert.equal(stages.length, 1);
    const earlier = path.join(f.dir, stages[0]!);
    const retained = async () => [await stamp(f.target), await stamp(path.join(f.game, row.backup)), await stamp(earlier)];
    const before = await retained();
    const { link } = fs;
    let attempted = '', conflict: Awaited<ReturnType<typeof stamp>> | undefined;
    t.mock.method(fs, 'link', async (...args: Parameters<typeof link>) => {
      if (args[1] !== f.receipt) return link(...args);
      assert.equal(attempted, '');
      attempted = String(args[0]);
      assert.notEqual(attempted, earlier);
      if (failure === 'unsupported') throw fault('EPERM');
      if (failure === 'occupied') {
        await write(f.receipt, 'another writer');
        conflict = await stamp(f.receipt);
        return link(...args);
      }
      await link(...args);
      await new Promise<void>(done => setImmediate(done));
      throw fault('EIO');
    });
    const run = resolveModInstallation(f.game, row.revision, 'finish');
    await assert.rejects(run);
    const error = await run.catch(e => e);
    assert.ok(receiptStageName.test(path.basename(attempted)));
    assert.deepEqual(await retained(), before);
    if (failure === 'interrupted after link') {
      assert.equal(error.message, 'ui.mods.installPending');
      assert.equal(error.rollbackResult.status, 'partial');
      const current = await f.item();
      assert.equal(current.state, 'linked');
      assert.equal(path.join(f.game, current.temporary!), attempted);
      assert.deepEqual(await stamp(f.receipt), await stamp(attempted));
      await resolveModInstallation(f.game, current.revision, 'finalize');
      await resolveModInstallation(f.game, (await f.item()).revision, 'close');
      assert.equal((await stamp(f.receipt)).links, 1n);
    } else {
      assert.equal(error.rollbackResult.status, 'complete');
      if (failure === 'unsupported') {
        assert.equal(error.message, 'ui.mods.receiptUnsupported');
        await assert.rejects(fs.lstat(f.receipt), { code: 'ENOENT' });
        const next = await f.item();
        assert.equal(next.state, 'replaced');
        assert.notEqual(next.revision, row.revision);
      } else {
        assert.ok(conflict);
        assert.deepEqual(await stamp(f.receipt), conflict);
      }
    }
    await unchanged(f.root, () => assert.rejects(resolveModInstallation(f.game, row.revision, 'finish'), refused));
    assert.deepEqual(await f.stages(), stages);
    assert.deepEqual(await retained(), before);
    await f.check();
  });
}

for (const swap of ['stage', 'parent'] as const) {
  test('link denied while another writer swaps the receipt ' + swap, async t => {
    const f = await fixture(t);
    const moved = path.join(f.root, 'held-by-other-process');
    const link = fs.link;
    let destination = '', external: Awaited<ReturnType<typeof stamp>> | undefined;
    t.mock.method(fs, 'link', async (...args: Parameters<typeof link>) => {
      if (args[1] !== f.receipt) return link(...args);
      destination = String(args[0]);
      if (swap === 'stage') {
        await fs.rename(destination, moved);
        await fs.copyFile(moved, destination);
      } else {
        await fs.rename(f.dir, moved);
        await write(destination, 'different owner');
      }
      external = await stamp(destination);
      throw fault('EPERM');
    });
    const run = f.install();
    await assert.rejects(run, { message: swap === 'stage' ? 'ui.mods.receiptUnsupported' : 'ui.mods.installPending' });
    const failure = await run.catch(e => e);
    assert.ok(external);
    assert.deepEqual(await stamp(destination), external);
    const previous = await stamp(swap === 'stage' ? moved : path.join(moved, path.basename(destination)));
    assert.notEqual(previous.ino, external.ino);
    await assert.rejects(fs.lstat(f.receipt), { code: 'ENOENT' });
    if (swap === 'stage') {
      assert.equal(previous.bytes, external.bytes);
      assert.equal(failure.rollbackResult.status, 'complete');
      assert.equal(await read(f.target), original);
    } else {
      assert.equal(failure.rollbackResult.status, 'partial');
      assert.equal(await read(f.target), payload.right);
      const item = await f.item();
      assert.equal(item.state, 'unverified');
      assert.deepEqual(item.actions, []);
    }
    await f.check();
  });
}

test('finish refuses a receipt inventory change after approval even for a different mod', async t => {
  const f = await fixture(t);
  const row = await f.interrupt('renamed');
  const { rename, link } = fs;
  const competing = path.join(f.dir, 'mod-Peer.json');
  let links = 0, owner: Awaited<ReturnType<typeof stamp>> | undefined;
  t.mock.method(fs, 'rename', async (...args: Parameters<typeof rename>) => {
    await rename(...args);
    // The private journal has just bound the prepared stage. A second
    // valid receipt now appears before link() can publish the first one.
    if (path.dirname(String(args[1])) === path.join(f.home, 'mod-installs')) {
      await write(competing, JSON.stringify({
        schemaVersion: 2, id: '11111111-2222-4333-b444-555555555555', gamePath: f.game,
        installedAt: new Date().toISOString(), kind: 'mod', componentId: 'Peer', version: 'local',
        entries: [{ path: 'Mods/Peer.dll', operation: 'create', sha256: digest('peer') }],
      }));
      owner = await stamp(competing);
    }
  });
  t.mock.method(fs, 'link', async (...args: Parameters<typeof link>) => {
    if (args[1] === f.receipt) links++;
    return link(...args);
  });
  await assert.rejects(resolveModInstallation(f.game, row.revision, 'finish'), { message: 'ui.mods.stale' });
  assert.ok(owner);
  assert.deepEqual(await stamp(competing), owner);
  assert.equal(links, 0);
  assert.deepEqual(await f.stages(), []);
  await assert.rejects(fs.lstat(f.receipt), { code: 'ENOENT' });
  assert.equal(await read(f.target), payload.right);
  const next = await f.item();
  assert.equal(next.state, 'replaced');
  assert.notEqual(next.revision, row.revision);
  await f.check();
});
