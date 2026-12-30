import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { uninstallReceipt } from '../src/install/apply.ts';
import { readSafeRemovalReceipts } from '../src/install/receipt-guard.ts';
import { FileTransaction } from '../src/install/transaction.ts';
import { installModFromFile, listMods } from '../src/mods/index.ts';
import { resolveModInstallation, reviewModInstallations, type ModInstallationItem } from '../src/mods/installations.ts';
import { inspectModPath } from '../src/mods/target.ts';
import { loadRegistry } from '../src/registry/index.ts';
import { interrupted, receiptStageName, type Host } from './fixtures/mod-concurrency.ts';
import { backups, digest, original, read, setup, snapshot, write } from './fixtures/mod-concurrency-runner.ts';
import { dllStageName, firstFiles, initialJob, payload, stops, type Stop } from './fixtures/mod-first-install.ts';

const registry = loadRegistry();
const worker = fileURLToPath(new URL('./fixtures/mod-first-install.ts', import.meta.url));
const registryPath = fileURLToPath(new URL('../../../registry', import.meta.url));
const refused = /^Error: ui\.mods\.(unsafe|stale|busy|installPending)$/;
const absent = (file: string) => assert.rejects(fs.lstat(file), { code: 'ENOENT' });
const fault = (code: string) => Object.assign(new Error(code), { code });
const key = async (file: string) => {
  const s = await fs.lstat(file, { bigint: true });
  assert.ok(s.isFile() && s.ino);
  return { dev: s.dev, ino: s.ino, links: s.nlink, bytes: digest(await read(file)), modified: s.mtimeNs };
};

async function fixture(t: TestContext, loader: Host = 'bepinex5', content = payload) {
  // Leave Paper.dll, the translator, INI, font, translations and save file
  // in place. Only the new incoming DLL is eligible for later removal.
  const { root, check } = await setup(t, [initialJob(loader)]);
  const files = firstFiles(root, loader);
  const { game, home, source, target, receipt, profile, name, neighbor, output } = files;
  const previous = process.env.INDIEDECK_HOME;
  process.env.INDIEDECK_HOME = home;
  t.after(() => {
    if (previous === undefined) delete process.env.INDIEDECK_HOME;
    else process.env.INDIEDECK_HOME = previous;
  });
  await write(source, content);
  const prior = await key(neighbor);
  const preserved = async () => {
    await check();
    assert.equal(await read(source), content);
    assert.equal(await read(neighbor), original);
    assert.deepEqual(await key(neighbor), prior);
  };
  const child = (stop: Stop, operation: 'install' | 'finish' | 'finalize' | 'contender' = 'install') => {
    const result = spawnSync(process.execPath, ['--experimental-strip-types', worker, '--first-install', loader, stop, operation], {
      cwd: root, encoding: 'utf8', windowsHide: true, timeout: 25_000,
      env: {
        SystemRoot: process.env.SystemRoot, TMPDIR: os.tmpdir(), TEMP: os.tmpdir(), TMP: os.tmpdir(),
        HOME: home, USERPROFILE: home, INDIEDECK_HOME: home, INDIEDECK_DISABLE_UPDATES: '1',
        INDIEDECK_REGISTRY: registryPath,
      },
    });
    if (result.error) throw result.error;
    assert.equal(result.status, operation === 'contender' ? 0 : interrupted, stop + ' ' + result.stderr);
  };
  const unchanged = async <T>(run: () => Promise<T>) => {
    const before = await snapshot(root);
    const result = await run();
    assert.deepEqual(await snapshot(root), before);
    return result;
  };
  const review = () => reviewModInstallations(game, home);
  const item = async () => {
    const { status, items } = await review();
    assert.equal(status, 'found');
    assert.equal(items.length, 1);
    const row = items[0]!;
    assert.deepEqual([row.firstInstall, row.file, row.name, row.loaderId], [true, output, name, loader]);
    assert.equal(row.backup, undefined);
    assert.equal(row.backupVerified, false);
    assert.ok(!row.actions.includes('restore'));
    return row;
  };
  const act = (row: ModInstallationItem, action: ModInstallationItem['actions'][number]) =>
    resolveModInstallation(game, row.revision, action, { home, scanSource: async () => assert.fail('no original') });
  const install = (dryRun = false) => installModFromFile(registry, profile, source, {
    loaderId: loader, name, dryRun, confirmOverwrites: async () => assert.fail('unexpected overwrite'),
  });
  const remove = async () => {
    assert.deepEqual(await review(), { status: 'clear', items: [] });
    assert.deepEqual(await backups(game), []);
    assert.equal(await read(target), content);
    const entries = await readSafeRemovalReceipts(game, []);
    assert.equal(entries.length, 1);
    const [record] = entries;
    assert.ok(record && record.kind === 'mod' && record.componentId === name);
    assert.deepEqual(record.entries, [{ path: output, operation: 'create', sha256: digest(content) }]);
    const opts = { root: game, recoveryHome: home };
    const plan = await unchanged(() => uninstallReceipt(record, { ...opts, dryRun: true }));
    assert.deepEqual(plan.removed, [output]);
    assert.deepEqual(plan.restored, []);
    assert.deepEqual(await uninstallReceipt(record, opts), plan);
    await absent(target);
    await absent(receipt);
    assert.deepEqual(await readSafeRemovalReceipts(game, []), []);
    await preserved();
  };
  return { ...files, child, unchanged, review, item, act, preserved, install, remove };
}

type Fixture = Awaited<ReturnType<typeof fixture>>;

async function validateAlias(f: Fixture, row: ModInstallationItem, dll: boolean) {
  const pathToKeep = dll ? f.target : f.receipt;
  assert.equal(row.state, dll ? 'dll-linked' : 'linked');
  assert.equal(row.receipt, dll ? 'missing' : 'linked');
  assert.deepEqual(row.actions, ['finalize']);
  assert.ok(row.temporary);
  const alias = path.join(f.game, row.temporary);
  assert.equal(path.dirname(alias), path.dirname(pathToKeep));
  assert.match(path.basename(alias), dll ? dllStageName : receiptStageName);
  assert.equal((await key(alias)).links, 2n);
  assert.deepEqual(await key(alias), await key(pathToKeep));
  if (dll) {
    await assert.rejects(inspectModPath(f.game, f.output, false), { message: 'ui.mods.unsafe' });
    await absent(f.receipt);
  } else await assert.rejects(readSafeRemovalReceipts(f.game, []));
  return alias;
}

for (const loader of ['bepinex5', 'melonloader'] as const) {
  for (const stop of stops) {
    test(loader + ' first install exits at ' + stop, async t => {
      const f = await fixture(t, loader);
      const dll = stop.startsWith('dll-');
      const paired = stop.endsWith('-linked'), published = stop.endsWith('-published');
      const vacant = dll && !paired && !published;
      const final = dll ? f.target : f.receipt;
      f.child(stop);
      const row = await f.unchanged(f.item);
      const listed = await listMods(registry, f.profile);
      assert.ok(!listed.some(m => m.file.endsWith('.tmp')));
      if (vacant) {
        assert.ok(!listed.some(m => m.file === f.output));
        await absent(f.target);
      } else assert.equal(await read(f.target), payload);
      if (dll || (!published && !paired)) await absent(f.receipt);
      assert.deepEqual(await backups(f.game), []);
      await f.unchanged(async () => {
        for (const action of ['restore', 'finish', 'close', 'finalize'] as const) {
          if (!row.actions.includes(action)) await assert.rejects(f.act(row, action), refused);
        }
        for (const dryRun of [true, false]) {
          await assert.rejects(f.install(dryRun), { message: 'ui.mods.installPending' });
        }
      });
      let current = row;
      let leftover: string | undefined;
      let retained: Awaited<ReturnType<typeof key>> | undefined;
      if (paired) {
        const alias = await validateAlias(f, row, dll);
        const keep = await key(final);
        await f.act(row, 'finalize');
        await absent(alias);
        assert.deepEqual(await key(final), { ...keep, links: 1n });
        current = await f.item();
        assert.notEqual(current.revision, row.revision);
        await f.unchanged(() => assert.rejects(f.act(row, 'finalize'), refused));
      } else if (!published) {
        const dir = path.dirname(final);
        const names = (await fs.readdir(dir)).filter(n => (dll ? dllStageName : receiptStageName).test(n));
        assert.equal(names.length, 1);
        leftover = path.join(dir, names[0]!);
        retained = await key(leftover);
        assert.equal(retained.links, 1n);
        if (stop.endsWith('-open')) assert.equal(await read(leftover), '');
        else if (stop.endsWith('-part')) assert.equal((await fs.stat(leftover)).size, 4);
        else if (dll) assert.equal(await read(leftover), payload);
        else assert.equal(JSON.parse(await read(leftover)).componentId, f.name);
      }
      const recorded = !dll && (published || paired);
      const action = recorded || vacant ? 'close' : 'finish';
      assert.equal(current.state, vacant ? 'vacant' : recorded ? 'recorded' : 'added');
      assert.equal(current.receipt, recorded ? 'verified' : 'missing');
      assert.deepEqual(current.actions, [action]);
      if (recorded) {
        const [record] = await readSafeRemovalReceipts(f.game, []);
        assert.ok(record);
        await f.unchanged(() => assert.rejects(uninstallReceipt(record, { root: f.game, force: true }),
          { message: 'ui.mods.installPending' }));
      }
      await f.act(current, action);
      assert.deepEqual(await f.review(), { status: 'clear', items: [] });
      await f.unchanged(() => assert.rejects(f.act(current, action), refused));
      if (vacant) {
        await absent(f.target);
        await absent(f.receipt);
        const plan = await f.unchanged(() => f.install(true));
        assert.deepEqual(plan.files, [f.output]);
        await f.install();
      }
      await f.remove();
      if (leftover) assert.deepEqual(await key(leftover), retained);
    });
  }


  test(loader + ' two additional process exits do not reuse an alias approval', async t => {
    const f = await fixture(t, loader);
    f.child('dll-linked');
    const dll = await f.item();
    const dllAlias = await validateAlias(f, dll, true);
    f.child('dll-published', 'finalize');
    await absent(dllAlias);
    const added = await f.item();
    assert.deepEqual(added.actions, ['finish']);
    f.child('receipt-linked', 'finish');
    const receipt = await f.item();
    const receiptAlias = await validateAlias(f, receipt, false);
    await f.unchanged(async () => {
      await assert.rejects(f.act(dll, 'finalize'), refused);
      await assert.rejects(f.act(added, 'finish'), refused);
    });
    f.child('receipt-published', 'finalize');
    await absent(receiptAlias);
    const done = await f.item();
    assert.deepEqual(done.actions, ['close']);
    assert.equal(new Set([dll, added, receipt, done].map(i => i.revision)).size, 4);
    await f.unchanged(() => assert.rejects(f.act(receipt, 'finalize'), refused));
    await f.act(done, 'close');
    await f.remove();
  });

  for (const damage of ['third link', 'edited', 'copied', 'replaced pair', 'parent', 'lost home', 'late disabled']) {
    test(loader + ' first install refuses altered DLL pair / ' + damage, async t => {
      const f = await fixture(t, loader);
      const { root, game, target, home } = f;
      f.child('dll-linked');
      const row = await f.item();
      const alias = await validateAlias(f, row, true);
      const kept = path.join(root, 'untouched.bin');
      if (damage === 'third link') await fs.link(target, kept);
      if (damage === 'edited') await fs.appendFile(target, ' ');
      if (damage === 'copied' || damage === 'replaced pair') {
        await fs.rename(alias, kept);
        if (damage === 'copied') await fs.copyFile(target, alias, fs.constants.COPYFILE_EXCL);
        else {
          await fs.rename(target, kept + '.second');
          await fs.copyFile(kept, alias, fs.constants.COPYFILE_EXCL);
          await fs.link(alias, target);
        }
      }
      if (damage === 'parent') {
        const dir = path.dirname(target), replaced = path.join(root, 'old-folder');
        assert.equal(await fs.realpath(dir), dir);
        assert.ok(dir.startsWith(game + path.sep));
        await fs.rename(dir, replaced);
        await fs.mkdir(dir);
        for (const file of await fs.readdir(replaced)) {
          await fs.rename(path.join(replaced, file), path.join(dir, file));
        }
      }
      if (damage === 'lost home') {
        assert.equal(home, path.join(root, 'right', 'home'));
        assert.equal(await fs.realpath(home), home);
        await fs.rename(home, path.join(root, 'original-home'));
        await fs.mkdir(home);
      }
      if (damage === 'late disabled') await write(target + '.disabled', 'unmanaged');
      await f.unchanged(async () => {
        const held = await f.item();
        assert.equal(held.state, 'unverified');
        assert.deepEqual(held.actions, []);
        await assert.rejects(f.act(row, 'finalize'), refused);
        await assert.rejects(f.act(held, 'finish'), refused);
        await absent(f.receipt);
      });
      await f.preserved();
    });
  }

  for (const race of ['occupied', 'disabled'] as const) {
    test(loader + ' leaves a competing ' + race + ' file alone during first publication', async t => {
      const f = await fixture(t, loader);
      const occupied = race === 'occupied';
      const other = occupied ? f.target : f.target + '.disabled';
      const { open, link } = fs;
      let kept: Awaited<ReturnType<typeof key>> | undefined;
      const compete = async () => {
        await write(other, payload);
        kept = await key(other);
      };
      t.mock.method(fs, 'open', async (...args: Parameters<typeof open>) => {
        const h = await open(...args);
        if (!occupied && args[1] === 'wx' && dllStageName.test(path.basename(String(args[0])))) {
          const sync = h.sync.bind(h);
          h.sync = async () => { await sync(); await compete(); };
        }
        return h;
      });
      t.mock.method(fs, 'link', async (...args: Parameters<typeof link>) => {
        if (args[1] === f.target) {
          assert.ok(occupied, 'an already disabled sibling must block DLL publication');
          await compete();
        }
        await link(...args);
      });
      await assert.rejects(f.install(), { message: 'ui.mods.conflict' });
      assert.ok(kept);
      assert.deepEqual(await key(other), kept);
      if (!occupied) await absent(f.target);
      await absent(f.receipt);
      assert.deepEqual(await backups(f.game), []);
      assert.ok((await f.review()).items.every(row => !row.actions.length));
      await f.preserved();
    });
  }
}


for (const phase of ['dll', 'receipt'] as const) {
  test('a competing link to the same ' + phase + ' stage retains the verified pair for review', async t => {
    const f = await fixture(t);
    const { link } = fs;
    let intercepted = false;
    t.mock.method(fs, 'link', async (...args: Parameters<typeof link>) => {
      if (!intercepted && args[1] === (phase === 'dll' ? f.target : f.receipt)) {
        intercepted = true;
        await link(...args);
      }
      return link(...args);
    });
    const work = f.install();
    await assert.rejects(work, { message: 'ui.mods.installPending' });
    assert.ok(intercepted);
    assert.equal((await work.catch(e => e)).rollbackResult.status, 'partial');
    const item = await f.item();
    await validateAlias(f, item, phase === 'dll');
    await f.act(item, 'finalize');
    await f.act(await f.item(), phase === 'dll' ? 'finish' : 'close');
    await f.remove();
  });

  for (const code of ['EACCES', 'EPERM', 'EXDEV', 'EOPNOTSUPP'] as const) {
    test('first install refuses a failed ' + phase + ' link / ' + code, async t => {
      const f = await fixture(t);
      const { link } = fs;
      let stage: string | undefined;
      t.mock.method(fs, 'link', async (...args: Parameters<typeof link>) => {
        if (args[1] !== (phase === 'dll' ? f.target : f.receipt)) return link(...args);
        assert.equal(stage, undefined);
        stage = String(args[0]);
        throw fault(code);
      });
      const work = f.install();
      await assert.rejects(work, { message: 'ui.mods.receiptUnsupported' });
      assert.ok(stage);
      await absent(stage);
      await absent(f.target);
      await absent(f.receipt);
      assert.equal((await work.catch(error => error)).rollbackResult.status, 'complete');
      assert.deepEqual(await f.review(), { status: 'clear', items: [] });
      await f.preserved();
    });
  }

  test('first install leaves an uncertain ' + phase + ' link for fresh approval', async t => {
    const f = await fixture(t);
    const { link } = fs;
    let once = false;
    t.mock.method(fs, 'link', async (...args: Parameters<typeof link>) => {
      await link(...args);
      if (!once && args[1] === (phase === 'dll' ? f.target : f.receipt)) {
        once = true;
        throw fault('EIO');
      }
    });
    const work = f.install();
    await assert.rejects(work, { message: 'ui.mods.installPending' });
    assert.ok(once);
    assert.equal((await work.catch(error => error)).rollbackResult.status, 'partial');
    const row = await f.item();
    await validateAlias(f, row, phase === 'dll');
    await f.act(row, 'finalize');
    const current = await f.item();
    await f.act(current, phase === 'dll' ? 'finish' : 'close');
    await f.remove();
  });
}

test('a competing launcher cannot reuse a reserved first-install DLL or receipt', async t => {
  const f = await fixture(t);
  const { link } = fs;
  let checked = false;
  const other = path.join(f.root, 'Another.dll');
  await write(other, 'other source');
  t.mock.method(fs, 'link', async (...args: Parameters<typeof link>) => {
    if (args[1] === f.target) {
      await f.unchanged(async () => {
        f.child('dll-bound', 'contender');
        await assert.rejects(installModFromFile(registry, f.profile, other, { loaderId: f.loader, name: f.name }),
          { message: 'ui.mods.installPending' });
      });
      checked = true;
    }
    await link(...args);
  });
  await f.install();
  assert.ok(checked);
  await f.remove();
});

test('first install fails closed if a different file takes the stage name after preflight', async t => {
  const f = await fixture(t);
  const { link } = fs;
  let replacement: string | undefined;
  const retained = path.join(f.root, 'saved');
  t.mock.method(fs, 'link', async (...args: Parameters<typeof link>) => {
    if (args[1] === f.target) {
      replacement = String(args[0]);
      assert.match(path.basename(replacement), dllStageName);
      await fs.rename(replacement, retained);
      await fs.copyFile(retained, replacement, fs.constants.COPYFILE_EXCL);
    }
    await link(...args);
  });
  await assert.rejects(f.install(), { message: 'ui.mods.installPending' });
  assert.ok(replacement);
  const alias = await key(replacement);
  assert.notEqual(alias.ino, (await key(retained)).ino);
  assert.deepEqual(await key(f.target), alias);
  await absent(f.receipt);
  await f.unchanged(async () => {
    const row = await f.item();
    assert.equal(row.state, 'unverified');
    assert.deepEqual(row.actions, []);
    await assert.rejects(f.act(row, 'finalize'), refused);
  });
  await f.preserved();
});

test('a byte-identical unmanaged DLL arriving after approval cannot be claimed by finish', async t => {
  const f = await fixture(t, 'melonloader');
  f.child('dll-published');
  const approved = await f.item();
  assert.deepEqual(approved.actions, ['finish']);
  const retained = path.join(f.root, 'retained');
  await fs.rename(f.target, retained);
  await fs.copyFile(retained, f.target, fs.constants.COPYFILE_EXCL);
  await f.unchanged(async () => {
    assert.deepEqual((await f.item()).actions, []);
    await assert.rejects(f.act(approved, 'finish'), refused);
    await absent(f.receipt);
  });
  await f.preserved();
});

test('a new installation cannot claim a vacant path after another writer has begun using it', async t => {
  const f = await fixture(t);
  f.child('dll-bound');
  const vacant = await f.item();
  assert.equal(vacant.state, 'vacant');
  await write(f.target, payload);
  await f.unchanged(async () => {
    assert.deepEqual((await f.item()).actions, []);
    await assert.rejects(f.act(vacant, 'close'), refused);
    await absent(f.receipt);
  });
  await f.preserved();
});

test('a disabled sibling arriving after the receipt alias retires rolls back both new files', async t => {
  const f = await fixture(t, 'melonloader');
  const { unlink } = fs;
  const competitor = f.target + '.disabled';
  let held: Awaited<ReturnType<typeof key>> | undefined;
  t.mock.method(fs, 'unlink', async (file: Parameters<typeof unlink>[0]) => {
    await unlink(file);
    if (!receiptStageName.test(path.basename(String(file)))) return;
    assert.equal(await read(f.target), payload);
    assert.equal(JSON.parse(await read(f.receipt)).componentId, f.name);
    await write(competitor, 'user file');
    held = await key(competitor);
  });
  const work = f.install();
  await assert.rejects(work, /^Error: ui\.mods\.(conflict|stale)$/);
  assert.ok(held);
  const { rollbackResult } = await work.catch(error => error);
  assert.deepEqual(rollbackResult, { status: 'complete', attempted: 2, completed: 2, failures: [] });
  assert.deepEqual(await key(competitor), held);
  await absent(f.receipt);
  await absent(f.target);
  assert.deepEqual(await f.review(), { status: 'clear', items: [] });
  await f.preserved();
});

test('a competing receipt just before link survives first DLL rollback', async t => {
  const f = await fixture(t);
  const { link } = fs;
  let held: Awaited<ReturnType<typeof key>> | undefined;
  t.mock.method(fs, 'link', async (...args: Parameters<typeof link>) => {
    if (args[1] === f.receipt) {
      assert.equal(await read(f.target), payload);
      await write(f.receipt, 'foreign receipt');
      held = await key(f.receipt);
    }
    await link(...args);
  });
  const work = f.install();
  await assert.rejects(work, { message: 'ui.mods.record' });
  assert.ok(held);
  assert.deepEqual((await work.catch(error => error)).rollbackResult,
    { status: 'complete', attempted: 1, completed: 1, failures: [] });
  assert.deepEqual(await key(f.receipt), held);
  await absent(f.target);
  assert.deepEqual(await f.review(), { status: 'clear', items: [] });
  await f.preserved();
});

for (const operation of ['install', 'finish'] as const) {
  test('identical DLL swapped after transaction verification stays unclaimed / ' + operation, async t => {
    const f = await fixture(t);
    if (operation === 'finish') f.child('dll-published');
    const approved = operation === 'finish' ? await f.item() : undefined;
    const kept = path.join(f.root, 'previous-file.bin');
    const verify = FileTransaction.prototype.verifyModInstallation;
    let replacement: Awaited<ReturnType<typeof key>> | undefined;
    t.mock.method(FileTransaction.prototype, 'verifyModInstallation', async function (this: FileTransaction) {
      await verify.call(this);
      assert.equal(replacement, undefined);
      assert.equal(JSON.parse(await read(f.receipt)).componentId, f.name);
      await fs.rename(f.target, kept);
      await fs.copyFile(kept, f.target, fs.constants.COPYFILE_EXCL);
      replacement = await key(f.target);
      assert.notEqual(replacement.ino, (await key(kept)).ino);
      assert.equal(replacement.bytes, digest(payload));
    });
    const work = approved ? f.act(approved, 'finish') : f.install();
    await assert.rejects(work, { message: 'ui.mods.stale' });
    assert.ok(replacement);
    const { rollbackResult } = await work.catch(error => error);
    assert.equal(rollbackResult.completed, 1); // Only the receipt belongs to this attempt now.
    if (approved) {
      assert.equal(rollbackResult.status, 'complete');
      assert.equal(rollbackResult.attempted, 1);
    } else {
      assert.equal(rollbackResult.status, 'partial');
      assert.equal(rollbackResult.attempted, 2);
      assert.deepEqual(rollbackResult.failures.map((failure: { path: string }) => failure.path), [f.output]);
    }
    await absent(f.receipt);
    assert.deepEqual(await key(f.target), replacement);
    await f.unchanged(async () => {
      const held = await f.item();
      assert.equal(held.state, 'unverified');
      assert.deepEqual(held.actions, []);
      await assert.rejects(f.act(held, 'finish'), refused);
      if (approved) await assert.rejects(f.act(approved, 'finish'), refused);
    });
    await f.preserved();
  });
}

for (const size of [65_535, 65_536, 65_537, 131_079]) {
  test('first DLL stream verifies every byte across a 64 KiB boundary / ' + size, async t => {
    const bytes = 'a'.repeat(size - 1) + 'z';
    const f = await fixture(t, 'bepinex5', bytes);
    f.child('dll-linked');
    const item = await f.item();
    await validateAlias(f, item, true);
    await f.act(item, 'finalize');
    const next = await f.item();
    assert.deepEqual(next.actions, ['finish']);
    await f.act(next, 'finish');
    await f.remove();
  });
}
