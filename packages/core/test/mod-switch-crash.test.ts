import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import type { ModProfileReply } from '../src/mods/profile-types.ts';
import { exitCode, name, participant } from './fixtures/mod-switch-crash.ts';
import { loadRegistry } from '../src/registry/index.ts';
import { runModProfiles } from '../src/mods/profiles.ts';
import { setModEnabled } from '../src/mods/index.ts';

const worker = fileURLToPath(new URL('./fixtures/mod-switch-crash.ts', import.meta.url));
const ok = (reply: ModProfileReply) => {
  assert.ok(reply.ok, !reply.ok ? reply.reason : '');
  return reply;
};
const sha = (bytes: string | Uint8Array) => createHash('sha256').update(bytes).digest('hex');
async function write(file: string, data: string) {
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, data);
}

// Check every file, including manual mods, translations, saves and receipts.
// A parent directory's timestamps legitimately change when moving a folder.
async function snapshot(dir: string) {
  return Promise.all((await fs.readdir(dir, { recursive: true })).sort().map(async relative => {
    const file = path.join(dir, relative);
    const st = await fs.lstat(file, { bigint: true });
    assert.ok(!st.isSymbolicLink());
    return [relative, st.ino, st.isDirectory() ? null : [st.mtimeNs, sha(await fs.readFile(file))]];
  }));
}

async function setup(t: TestContext) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'indiedeck-switch-crash-'));
  const original = await fs.lstat(root);
  t.after(async () => {
    const st = await fs.lstat(root);
    assert.equal(path.dirname(root), path.resolve(os.tmpdir()));
    assert.equal(path.relative(root, await fs.realpath(root)), '');
    assert.ok(st.isDirectory() && !st.isSymbolicLink() && st.dev === original.dev && st.ino === original.ino);
    await fs.rm(root, { recursive: true, force: true, maxRetries: 3 });
  });
  await write(path.join(root, '.fixture'), String(process.pid));
  const { game, home, marker, slot, run, scans } = participant(root);
  for (const id of ['A', 'B']) {
    const manifest = JSON.stringify({ Id: id, Dependencies: [] });
    await write(path.join(slot(id, id === 'B'), 'manifest.json'), manifest);
    await write(path.join(game, '.indiedeck/receipts/mod-' + id + '.json'), JSON.stringify({
      kind: 'mod', componentId: id, id, schemaVersion: 2, version: '1.0', installedAt: new Date(0).toISOString(),
      gamePath: game, entries: [{ path: 'GDWeave/mods/' + id + '/manifest.json', operation: 'create', sha256: sha(manifest) }],
    }));
  }
  await write(path.join(slot('Personal', true), 'manifest.json'), '{"Id":"Personal","Dependencies":[]}');
  for (const item of ['GDWeave/mods/Personal/notes.ini', 'saves/slot', 'translations/manual.txt', 'config/User.ini']) {
    await write(path.join(game, item), 'fixture-private-' + item);
  }
  const preview = ok(await run({ action: 'preview' }));
  const saved = ok(await run({ action: 'save', name, revision: preview.revision }));
  // Saved state A off, B on. The pre-switch state is A on, B off.
  await fs.rename(slot('A', false), slot('A', true));
  await fs.rename(slot('B', true), slot('B', false));
  const plan = ok(await run({ action: 'compare', name })).transition!;
  assert.ok(plan.canApply);
  assert.equal(plan.steps.length, 2);
  const baseline = await snapshot(game);
  const catalog = await snapshot(path.join(home, 'mod-profiles'));
  const crash = (stop: string, recovery?: string) => {
    const child = spawnSync(process.execPath, ['--experimental-strip-types', worker, '--crash-switch',
      recovery ? 'recover' : 'apply', stop, recovery ?? plan.revision], {
      cwd: root, windowsHide: true, timeout: 25_000, encoding: 'utf8',
      env: {
        SystemRoot: process.env.SystemRoot, TMPDIR: os.tmpdir(), TEMP: os.tmpdir(), TMP: os.tmpdir(),
        HOME: home, USERPROFILE: home, INDIEDECK_HOME: home, INDIEDECK_DISABLE_UPDATES: '1',
      },
    });
    if (child.error) throw child.error;
    assert.equal(child.status, exitCode, child.stderr + child.stdout);
  };
  const review = async () => {
    const result = ok(await run({ action: 'list' }));
    assert.ok(result.recovery);
    assert.doesNotMatch(JSON.stringify(result), /fixture-private|indiedeck-switch-crash-/);
    assert.deepEqual(await snapshot(path.join(home, 'mod-profiles')), catalog);
    return result.recovery;
  };
  const recover = async (moved: number) => {
    const { revision, canRecover, items, total } = await review();
    assert.ok(canRecover);
    assert.equal(total, 2);
    assert.deepEqual(items.map(row => [row.name, row.state]),
      [['A', moved >= 1 ? 'moved' : 'original'], ['B', moved >= 2 ? 'moved' : 'original']]);
    const before = await snapshot(game);
    assert.deepEqual(await run({ action: 'apply', name, revision: plan.revision }), { ok: false, reason: 'pending' });
    assert.deepEqual(await run({ action: 'delete', name, revision: saved.catalogRevision }), { ok: false, reason: 'pending' });
    const denied = await run({ action: 'recover', revision: plan.revision });
    assert.deepEqual(denied, { ok: false, reason: 'stale' });
    assert.deepEqual(await snapshot(game), before);
    assert.deepEqual(scans, []);
    const restored = ok(await run({ action: 'recover', revision }));
    assert.equal(restored.affected, moved);
    assert.deepEqual(await run({ action: 'recover', revision }), { ok: false, reason: 'stale' });
    assert.deepEqual(scans, moved ? [slot('A', false)] : []);
    assert.equal(ok(await run({ action: 'list' })).recovery, undefined);
    assert.deepEqual(await snapshot(game), baseline);
    assert.deepEqual(await snapshot(path.join(home, 'mod-profiles')), catalog);
  };
  return { root, game, slot, marker, home, run, scans, crash, review, recover };
}

for (const [point, moved] of [['before-1', 0], ['after-1', 1], ['before-2', 1],
  ['after-2', 2], ['before-commit', 2]] as const) {
  test('real child exit at ' + point + ' restores only completed moves after fresh approval', async t => {
    const f = await setup(t);
    f.crash(point);
    assert.equal((await f.review()).moved, moved);
    await f.recover(moved);
  });
}

const competitors = [
  ['config-write.pending.json', 'saving'], ['mod-removal.pending', 'removing'],
] as const;

for (const [marker, reason] of competitors) {
  test('pending mod profile ' + reason + ' allows review, blocks before scanning and after approval, then permits retry', async t => {
    const f = await setup(t);
    const other = path.join(f.game, '.indiedeck', marker);
    await write(other, 'another operation');
    const baseline = await snapshot(f.root);
    const plan = ok(await f.run({ action: 'compare', name })).transition!;
    assert.ok(plan.canApply);
    const approval = { action: 'apply', name, revision: plan.revision };
    assert.deepEqual(await f.run(approval), { ok: false, reason });
    assert.deepEqual(f.scans, []);
    assert.deepEqual(await snapshot(f.root), baseline);
    await fs.unlink(other);
    const { profile } = participant(f.root);
    let calls = 0;
    const reply = await runModProfiles(loadRegistry(), profile, approval, f.home, {
      beforeEnable: async () => { ++calls; await write(other, 'late'); },
    });
    assert.equal(calls, 1);
    assert.deepEqual(reply, { ok: false, reason });
    assert.equal(await fs.readFile(other, 'utf8'), 'late');
    await fs.unlink(other);
    await assert.rejects(fs.stat(path.join(f.home, 'mod-switches')), { code: 'ENOENT' });
    assert.equal(ok(await f.run(approval)).affected, 2);
    assert.deepEqual(f.scans, [f.slot('B', false)]);
  });
}

for (const phase of ['claim', 'first move', 'commit']) {
  test('pending mod profile during ' + phase + ' reverts only owned steps and leaves the other marker', async t => {
    const f = await setup(t);
    const { profile } = participant(f.root);
    const other = path.join(f.game, '.indiedeck', 'mod-removal.pending');
    const plan = ok(await f.run({ action: 'compare', name })).transition!;
    const before = await snapshot(f.game);
    const scans: string[] = [];
    let validations = 0;
    const rename = fs.rename;
    const moves: string[] = [];
    t.mock.method(fs, 'rename', async (...args: Parameters<typeof rename>) => {
      await rename(...args);
      const from = String(args[0]);
      if (from.startsWith(f.game + path.sep)) moves.push(from);
      if (phase === 'first move' && from === f.slot('A', true)) await write(other, 'late');
    });
    const reply = await runModProfiles(loadRegistry(), profile, { action: 'apply', name, revision: plan.revision }, f.home, {
      beforeEnable: async file => { scans.push(file); },
      validateGame: async () => {
        ++validations;
        if (phase === 'claim' && validations === 2 || phase === 'commit' && validations === 3) {
          await fs.access(f.marker);
          await write(other, 'late');
        }
        return true;
      },
    });
    assert.deepEqual(reply, { ok: false, reason: 'removing' });
    assert.deepEqual(moves, phase === 'claim' ? [] : phase === 'first move'
      ? [f.slot('A', true), f.slot('A', false)]
      : [f.slot('A', true), f.slot('B', false), f.slot('B', true), f.slot('A', false)]);
    assert.deepEqual(scans, [f.slot('B', false), ...(phase === 'claim' ? [] : [f.slot('A', false)])]);
    assert.equal(await fs.readFile(other, 'utf8'), 'late');
    await fs.unlink(other);
    assert.deepEqual(await snapshot(f.game), before);
    assert.equal(ok(await f.run({ action: 'list' })).recovery, undefined);
  });
}

test('pending mod profile replacement at initial marker close never starts a move', async t => {
  const f = await setup(t);
  const plan = ok(await f.run({ action: 'compare', name })).transition!;
  const original = path.join(f.root, 'original-marker');
  const open = fs.open;
  t.mock.method(fs, 'open', async (...args: Parameters<typeof open>) => {
    const handle = await open(...args);
    if (args[0] === f.marker && args[1] === 'wx') {
      const close = handle.close.bind(handle);
      handle.close = async () => {
        await close();
        await fs.rename(f.marker, original);
        await fs.copyFile(original, f.marker);
      };
    }
    return handle;
  });
  const reply = await f.run({ action: 'apply', name, revision: plan.revision });
  assert.deepEqual(reply, { ok: false, reason: 'stale' });
  assert.notEqual((await fs.lstat(f.marker)).ino, (await fs.lstat(original)).ino);
  assert.deepEqual(await fs.readFile(f.marker), await fs.readFile(original));
  await fs.access(f.slot('A', true));
  await fs.access(f.slot('B', false));
});

test('pending mod profile replacement of switch marker during final check preserves the new marker', async t => {
  const f = await setup(t);
  const { profile } = participant(f.root);
  const plan = ok(await f.run({ action: 'compare', name })).transition!;
  const original = path.join(f.root, 'original-marker');
  const stat = fs.lstat;
  let validations = 0;
  let replaced = false;
  t.mock.method(fs, 'lstat', async (...args: Parameters<typeof stat>) => {
    if (validations === 3 && !replaced && args[0] === path.join(f.game, '.indiedeck/config-write.pending.json')) {
      replaced = true;
      await fs.rename(f.marker, original);
      await fs.copyFile(original, f.marker);
    }
    return stat(...args);
  });
  const reply = await runModProfiles(loadRegistry(), profile, { action: 'apply', name, revision: plan.revision }, f.home, {
    beforeEnable: async () => {}, validateGame: async () => { ++validations; return true; },
  });
  assert.ok(replaced);
  assert.deepEqual(reply, { ok: false, reason: 'pending' });
  assert.notEqual((await stat(f.marker)).ino, (await stat(original)).ino);
  assert.deepEqual(await fs.readFile(f.marker), await fs.readFile(original));
  await fs.access(f.slot('B', true));
  await fs.access(f.slot('A', false));
});

test('pending mod profile replacement of an identical switch marker expires an approved recovery', async t => {
  const f = await setup(t);
  f.crash('after-1');
  const initial = await f.review();
  const original = path.join(f.root, 'original-marker');
  await fs.rename(f.marker, original);
  await fs.copyFile(original, f.marker);
  const before = await snapshot(f.game);
  assert.deepEqual(await f.run({ action: 'recover', revision: initial.revision }), { ok: false, reason: 'stale' });
  assert.deepEqual(await snapshot(f.game), before);
  assert.deepEqual(f.scans, []);
  assert.notEqual((await f.review()).revision, initial.revision);
});

test('pending mod profile recovery has priority over simultaneous config and removal markers', async t => {
  const f = await setup(t);
  const initial = await snapshot(f.game);
  f.crash('after-2');
  const others = competitors.map(([marker]) => path.join(f.game, '.indiedeck', marker));
  for (const file of others) await write(file, 'held by another writer');
  const review = await f.review();
  assert.ok(review.canRecover);
  assert.equal(ok(await f.run({ action: 'recover', revision: review.revision })).affected, 2);
  assert.deepEqual(f.scans, [f.slot('A', false)]);
  for (const file of others) {
    assert.equal(await fs.readFile(file, 'utf8'), 'held by another writer');
    await fs.unlink(file);
  }
  assert.deepEqual(await snapshot(f.game), initial);
});

test('switch and review tokens are distinct, and scan refusal or an unavailable game never starts a move', async t => {
  const f = await setup(t);
  const reviewed = ok(await f.run({ action: 'compare', name }));
  const approval = { action: 'apply', name, revision: reviewed.transition!.revision };
  const before = await snapshot(f.root);
  for (const revision of [reviewed.revision, reviewed.catalogRevision]) {
    assert.deepEqual(await f.run({ ...approval, revision }), { ok: false, reason: 'stale' });
  }
  assert.deepEqual(f.scans, []);
  const { profile } = participant(f.root);
  const run = (hooks: Parameters<typeof runModProfiles>[4]) =>
    runModProfiles(loadRegistry(), profile, approval, f.home, hooks);
  assert.deepEqual(await run({}), { ok: false, reason: 'scan' });
  assert.deepEqual(await run({ beforeEnable: async () => { throw Error('fixture-private'); } }), { ok: false, reason: 'scan' });
  assert.deepEqual(await run({ beforeEnable: async () => {}, validateGame: async () => false }), { ok: false, reason: 'stale' });
  assert.deepEqual(await snapshot(f.root), before);
});

test('a failed second move rolls the first one back and rechecks it before reactivation', async t => {
  const f = await setup(t);
  const reviewed = ok(await f.run({ action: 'compare', name }));
  const before = await snapshot(f.game);
  const rename = fs.rename;
  t.mock.method(fs, 'rename', async (...args: Parameters<typeof rename>) => {
    if (args[0] === f.slot('B', false)) throw Error('fixture-private');
    return rename(...args);
  });
  assert.deepEqual(await f.run({ action: 'apply', name, revision: reviewed.transition!.revision }),
    { ok: false, reason: 'reverted' });
  assert.deepEqual(f.scans, [f.slot('B', false), f.slot('A', false)]);
  assert.deepEqual(await snapshot(f.game), before);
  assert.equal(ok(await f.run({ action: 'list' })).recovery, undefined);
});

test('a scan-time edit invalidates the approved transaction before any backup or move', async t => {
  const f = await setup(t);
  const { profile } = participant(f.root);
  const reviewed = ok(await f.run({ action: 'compare', name }));
  const target = path.join(f.slot('A', true), 'manifest.json');
  const result = await runModProfiles(loadRegistry(), profile,
    { action: 'apply', name, revision: reviewed.transition!.revision }, f.home,
    { beforeEnable: async () => { await fs.writeFile(target, 'outside'); } });
  assert.deepEqual(result, { ok: false, reason: 'stale' });
  assert.equal(await fs.readFile(target, 'utf8'), 'outside');
  await assert.rejects(fs.stat(f.marker), { code: 'ENOENT' });
  await assert.rejects(fs.stat(path.join(f.home, 'mod-switches')), { code: 'ENOENT' });
});

test('a pending journal blocks a single toggle and simultaneous recovery attempts cannot both move files', async t => {
  const f = await setup(t);
  f.crash('after-1');
  const { profile } = participant(f.root);
  const review = await f.review();
  await assert.rejects(setModEnabled(loadRegistry(), profile, 'A', true), { message: 'ui.modProfiles.status.pending' });
  const request = { action: 'recover', revision: review.revision };
  const answers = await Promise.all([f.run(request), f.run(request)]);
  assert.equal(answers.filter(r => r.ok).length, 1);
  assert.ok(answers.some(r => !r.ok && ['busy', 'stale'].includes(r.reason)));
  assert.deepEqual(f.scans, [f.slot('A', false)]);
  assert.equal(ok(await f.run({ action: 'list' })).recovery, undefined);
});

test('an independent journal can recover after catalog damage without rewriting that catalog', async t => {
  const f = await setup(t);
  const before = await snapshot(f.game);
  f.crash('after-1');
  const store = path.join(f.home, 'mod-profiles');
  const file = path.join(store, (await fs.readdir(store))[0]!);
  await fs.writeFile(file, '{broken');
  const list = ok(await f.run({ action: 'list' }));
  assert.equal(list.catalogUnavailable, true);
  assert.equal(list.recovery?.canRecover, true);
  assert.equal(ok(await f.run({ action: 'recover', revision: list.recovery!.revision })).affected, 1);
  assert.deepEqual(await snapshot(f.game), before);
  assert.equal(await fs.readFile(file, 'utf8'), '{broken');
  assert.deepEqual(await f.run({ action: 'list' }), { ok: false, reason: 'damaged' });
});

test('a second process exit during recovery leaves only the outstanding folder for the next approval', async t => {
  const f = await setup(t);
  f.crash('before-commit');
  const original = await f.review();
  assert.equal(original.moved, 2);
  f.crash('after-1', original.revision);
  const next = await f.review();
  assert.equal(next.moved, 1);
  assert.notEqual(next.revision, original.revision);
  assert.deepEqual(await f.run({ action: 'recover', revision: original.revision }), { ok: false, reason: 'stale' });
  await f.recover(1);
});

test('a process exit after marker removal does not undo a committed switch', async t => {
  const f = await setup(t);
  f.crash('after-commit');
  await assert.rejects(fs.stat(f.marker), { code: 'ENOENT' });
  assert.equal(ok(await f.run({ action: 'list' })).recovery, undefined);
  const current = ok(await f.run({ action: 'compare', name }));
  assert.ok(current.rows?.every(row => row.status === 'same'));
  assert.deepEqual(current.transition?.steps, []);
});

for (const state of ['both', 'missing', 'changed', 'replaced', 'unsafe']) {
  test('after an actual process exit, ' + state + ' evidence remains untouched for manual review', async t => {
    const f = await setup(t);
    f.crash('after-2');
    const source = f.slot('A', true);
    const parked = f.slot('A', false);
    const initial = await f.review();
    assert.equal(initial.moved, 2);
    if (state === 'both') await fs.cp(parked, source, { recursive: true });
    if (state === 'missing') await fs.rename(parked, path.join(f.root, 'rescued'));
    if (state === 'changed') await fs.writeFile(path.join(parked, 'manifest.json'), '{"Id":"Z","Dependencies":[]}');
    if (state === 'replaced') {
      const outside = path.join(f.root, 'rescued');
      await fs.rename(parked, outside);
      await fs.cp(outside, parked, { recursive: true });
    }
    if (state === 'unsafe') {
      const id = await fs.readFile(f.marker, 'utf8');
      assert.match(id, /^[a-f0-9]{64}$/);
      await fs.writeFile(path.join(f.home, 'mod-switches', id, '0-0.bak'), 'damaged');
    }
    const before = await snapshot(f.game);
    const recovery = await f.review();
    assert.equal(recovery.canRecover, false);
    assert.notEqual(recovery.revision, initial.revision);
    assert.equal(recovery.items.find(item => item.name === 'A')?.state, state === 'replaced' ? 'changed' : state);
    assert.deepEqual(await f.run({ action: 'recover', revision: recovery.revision }), { ok: false, reason: 'manual' });
    assert.deepEqual(await snapshot(f.game), before);
    assert.deepEqual(f.scans, []);
  });
}
