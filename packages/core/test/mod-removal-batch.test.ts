import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { after, test } from 'node:test';
import { pendingConfigFile } from '../src/config/xunity-paths.ts';
import { readReceipts, receiptStoragePath, writeReceipt } from '../src/install/apply.ts';
import { removalMarker } from '../src/install/mod-removal-record.ts';
import { prepareRemovalBatch } from '../src/install/removal-batch.ts';
import { switchMarker } from '../src/mods/switch-guard.ts';
import type { InstallReceipt, ReceiptEntry } from '../src/types.ts';
import { cleanupFixtures, fixtureRoot, makeGame, sha256 } from './fixtures.ts';

const previousHome = process.env.INDIEDECK_HOME;
const fallback = path.join(fixtureRoot(), 'fallback');
process.env.INDIEDECK_HOME = fallback;
after(() => {
  if (previousHome === undefined) delete process.env.INDIEDECK_HOME;
  else process.env.INDIEDECK_HOME = previousHome;
  cleanupFixtures();
});

// Include both directory stamps and file identity to catch temporary writes,
// same-byte replacements, or a remove-then-rollback during a blocked review.
function snapshot(file: string): unknown {
  const st = fs.lstatSync(file, { bigint: true });
  const body = st.isSymbolicLink() ? fs.readlinkSync(file) : st.isDirectory()
    ? fs.readdirSync(file).sort().map(name => [name, snapshot(path.join(file, name))])
    : fs.readFileSync(file);
  return [st.dev, st.ino, st.nlink, st.mtimeNs, st.ctimeNs, body];
}

const a = 'Mods/A.dll', b = 'Mods/B.dll', c = 'Mods/C.dll';
const parked = b + '.disabled', plain = 'Data/B.dat', backup = '.indiedeck/backups/original/B';
const item = (componentId: string, kind: InstallReceipt['kind'] = 'mod') => ({ kind, componentId });
const mods = [item('A'), item('B'), item('C')];
const create = (file: string, bytes: string): ReceiptEntry => ({ operation: 'create', path: file, sha256: sha256(bytes) });
const markers = [['pending', removalMarker], ['switch', switchMarker], ['saving', pendingConfigFile]] as const;
const again = { message: 'ui.mods.stale' };

type Layout = 'active' | 'parked' | 'plain' | 'created' | 'mixed';
async function setup(name: string, layout: Layout = 'active') {
  const current = layout === 'parked' ? parked : layout === 'plain' ? plain : b;
  const scope = makeGame('batch-' + name, {
    ['game/' + a]: 'first', ['game/' + current]: 'second', ['game/' + c]: 'third',
    ['game/' + backup]: 'original', 'game/Game.exe': 'protected', 'game/Mods/User.ini': 'settings',
    'game/Saves/slot': 'save', 'home/user.json': 'private',
  });
  const root = path.join(scope, 'game'), recoveryHome = path.join(scope, 'home');
  const file = (relative: string) => path.join(root, relative);
  const record = (id: string, entries: ReceiptEntry[], kind: InstallReceipt['kind'] = 'mod') =>
    writeReceipt(root, { ...item(id, kind), version: 'local', entries });
  // Intentionally write in reverse order so enumeration cannot determine removal order.
  await record('C', [create(c, 'third')]);
  const entries: ReceiptEntry[] = layout === 'created' ? [create(b, 'second')] : [{
    operation: 'modify', path: layout === 'plain' ? plain : b, sha256: sha256('second'),
    backup, backupSha256: sha256('original'),
  }];
  if (layout === 'mixed') {
    fs.mkdirSync(file('Data'));
    fs.writeFileSync(file(plain), 'extra');
    entries.push(create(plain, 'extra'));
  }
  const second = await record('B', entries);
  await record('A', [create(a, 'first')]);
  const receipt = (id: string) => receiptStoragePath(root, item(id));
  const prepare = (component?: string) => prepareRemovalBatch(root, ['Game.exe'], { component, recoveryHome });
  function checkKept() {
    for (const [name, value] of [['Game.exe', 'protected'], ['Mods/User.ini', 'settings'], ['Saves/slot', 'save']] as const) {
      assert.equal(fs.readFileSync(file(name), 'utf8'), value);
    }
    assert.equal(fs.readFileSync(path.join(recoveryHome, 'user.json'), 'utf8'), 'private');
    assert.equal(fs.existsSync(fallback), false);
  }
  return { root, scope, file, receipt, second, prepare, record, checkKept, current };
}

type Game = Awaited<ReturnType<typeof setup>>;
type Batch = Awaited<ReturnType<Game['prepare']>>;
type Stop = NonNullable<Awaited<ReturnType<Batch['run']>>['stop']>;

async function blocked(g: Game, id: string, reason: Stop['reason'], component?: string) {
  const before = snapshot(g.scope);
  for (const dryRun of [true, false]) {
    const batch = await g.prepare(component);
    const steps: string[] = [];
    const result = await batch.run({ dryRun, onStep: row => { steps.push(row.componentId); } });
    assert.deepEqual(result.stop, { phase: 'preflight', item: item(id), completed: 0, reason,
      untouched: batch.selected.filter(row => row.componentId !== id) });
    assert.deepEqual(steps, []);
    if (markers.some(([key]) => key === reason)) {
      assert.deepEqual(result.results, []);
    } else {
      assert.equal(result.results.length, 1);
      const retained = result.results[0]!;
      assert.equal(retained.receipt, id);
      assert.equal(retained.receiptRetained, true);
      assert.deepEqual([retained.removed, retained.restored], [[], []]);
      assert.ok(retained.keptModified.length + retained.missing.length);
    }
    assert.deepEqual(snapshot(g.scope), before);
    await assert.rejects(batch.run(), again);
    assert.deepEqual(snapshot(g.scope), before);
  }
  g.checkKept();
}

for (const layout of ['active', 'parked', 'plain', 'created'] as const) {
  test('batch preview is read-only and matches successful execution with B ' + layout, async () => {
    const g = await setup('success-' + layout, layout);
    const before = snapshot(g.scope);
    const preview = await g.prepare();
    assert.deepEqual(preview.available, mods);
    assert.deepEqual(preview.selected, mods);
    const dry = await preview.run({ dryRun: true });
    assert.equal(dry.stop, undefined);
    assert.deepEqual(dry.results.map(row => row.receipt), ['A', 'B', 'C']);
    assert.deepEqual(dry.results[1]!.removed, layout === 'parked' || layout === 'created' ? [g.current] : []);
    assert.deepEqual(dry.results[1]!.restored, layout === 'created' ? [] : [layout === 'plain' ? plain : b]);
    await assert.rejects(preview.run(), again);
    assert.deepEqual(snapshot(g.scope), before);
    const steps: unknown[] = [];
    const approved = await g.prepare();
    const run = await approved.run({ onStep: (row, index) => { steps.push([row, index]); } });
    assert.deepEqual(steps, mods.map((row, index) => [row, index]));
    assert.deepEqual(run, dry);
    await assert.rejects(approved.run(), again);
    assert.deepEqual(await readReceipts(g.root), []);
    for (const removed of [a, parked, c, removalMarker]) assert.equal(fs.existsSync(g.file(removed)), false);
    if (layout === 'created') assert.equal(fs.existsSync(g.file(b)), false);
    else assert.equal(fs.readFileSync(g.file(layout === 'plain' ? plain : b), 'utf8'), 'original');
    assert.equal(fs.readFileSync(g.file(backup), 'utf8'), 'original');
    g.checkKept();
  });
}

test('a kind filter selects all mods before font overlays and remaining receipts', async () => {
  const g = await setup('order');
  const extra = [item('Font', 'font'), item('Loader', 'loader'), item('Translator', 'translator')];
  for (const row of extra) {
    const name = row.componentId + '.dat';
    fs.writeFileSync(g.file(name), 'payload');
    await g.record(row.componentId, [create(name, 'payload')], row.kind);
  }
  const before = snapshot(g.scope);
  const filtered = await g.prepare('mod');
  assert.deepEqual(filtered.selected, mods);
  assert.equal(filtered.available.length, 6);
  const preview = await filtered.run({ dryRun: true });
  assert.deepEqual(preview.results.map(row => row.receipt), ['A', 'B', 'C']);
  assert.deepEqual(snapshot(g.scope), before);
  const all = await g.prepare();
  const order = [...mods, ...extra];
  assert.deepEqual(all.selected, order);
  const run = await all.run();
  assert.equal(run.stop, undefined);
  assert.deepEqual(run.results.map(row => row.receipt), order.map(row => row.componentId));
  assert.deepEqual(await readReceipts(g.root), []);
  g.checkKept();
});

test('a change to the last mod while staging the first leaves all installed files in place', async t => {
  const g = await setup('after-stage');
  const batch = await g.prepare();
  const open = fsp.open;
  const kept = [g.file(a), g.file(b), g.file(backup), ...mods.map(r => g.receipt(r.componentId))];
  const before = kept.map(snapshot);
  let edited = false;
  t.mock.method(fsp, 'open', async (...args: Parameters<typeof open>) => {
    const handle = await open(...args);
    if (!edited && path.basename(String(args[0])) === '0.bin' && args[1] === 'wx') {
      fs.writeFileSync(g.file(c), 'new setting');
      edited = true;
    }
    return handle;
  });
  const result = await batch.run();
  assert.ok(edited);
  assert.deepEqual(result.stop, { phase: 'execution', reason: 'stale', item: item('C'),
    completed: 0, untouched: mods.slice(0, 2) });
  assert.deepEqual(result.results, []);
  assert.deepEqual(kept.map(snapshot), before);
  assert.equal(fs.readFileSync(g.file(c), 'utf8'), 'new setting');
  assert.ok(!fs.existsSync(g.file(removalMarker)));
  assert.deepEqual(fs.readdirSync(g.file('.indiedeck')).filter(n => n.startsWith('mod-recovery-')), []);
  g.checkKept();
});

for (const shared of ['target', 'backup'] as const) {
  test('a directory snapshot reserves the ' + shared + ' of a selected child', async () => {
    const g = await setup('ancestor-' + shared, 'plain');
    await g.record('Other', [{
      operation: 'snapshot',
      path: shared === 'target' ? path.posix.dirname(plain) : 'Other',
      backup: shared === 'backup' ? path.posix.dirname(backup) : '.indiedeck/backups/other',
    }], 'translator');
    await blocked(g, 'B', 'ownership', 'B');
  });
}

test('a single selected mod does not inspect unrelated edited payloads or remove their receipts', async () => {
  const g = await setup('single');
  fs.writeFileSync(g.file(b), 'user edit');
  const preserved = [g.file(b), g.file(backup), g.file(c), g.receipt('B'), g.receipt('C')];
  const before = preserved.map(snapshot);
  const batch = await g.prepare('A');
  assert.deepEqual(batch.available, mods);
  assert.deepEqual(batch.selected, [item('A')]);
  const result = await batch.run();
  assert.equal(result.stop, undefined);
  assert.deepEqual(result.results.map(row => row.receipt), ['A']);
  assert.equal(fs.existsSync(g.file(a)), false);
  assert.deepEqual(preserved.map(snapshot), before);
  g.checkKept();
});

test('editing public selection and progress objects cannot redirect a single approved removal', async () => {
  const g = await setup('labels');
  const preserved = [g.file(b), g.file(c), g.receipt('B'), g.receipt('C')];
  const before = preserved.map(snapshot);
  const batch = await g.prepare('A');
  Object.assign(batch.available[0]!, item('B'));
  Object.assign(batch.selected[0]!, item('C', 'translator'));
  batch.selected.push(item('B'));
  batch.available.length = 0;
  const steps: unknown[] = [];
  const run = await batch.run({ onStep: (row, index) => {
    steps.push([{ ...row }, index]);
    Object.assign(row, item('B'));
  } });
  assert.deepEqual(steps, [[item('A'), 0]]);
  assert.equal(run.stop, undefined);
  assert.deepEqual(run.results.map(row => row.receipt), ['A']);
  assert.equal(fs.existsSync(g.file(a)), false);
  assert.equal(fs.existsSync(g.receipt('A')), false);
  assert.deepEqual(preserved.map(snapshot), before);
  g.checkKept();
});

for (const tree of [false, true]) {
  for (const fault of ['matching', 'different', 'replaced'] as const) {
    const kind = tree ? 'directory' : 'file';
    test('ordinary ' + kind + ' snapshot / ' + fault, async () => {
      const g = await setup('snapshot-' + kind + '-' + fault, 'plain');
      const target = tree ? 'Data' : plain;
      const saved = tree ? '.indiedeck/backups/original' : backup;
      fs.writeFileSync(g.file(backup), 'second');
      if (tree) {
        fs.renameSync(g.file(backup), g.file(saved + '/B.dat'));
        for (const dir of [target, saved]) {
          fs.mkdirSync(g.file(dir + '/sub'));
          fs.writeFileSync(g.file(dir + '/sub/sample.ini'), 'nested');
        }
      }
      await g.record('B', [{ operation: 'snapshot', path: target, backup: saved }]);
      const member = g.file(tree ? target + '/sub/sample.ini' : target);
      if (fault === 'different') {
        fs.writeFileSync(member, 'edited');
        return blocked(g, 'B', 'changed');
      }
      const batch = await g.prepare();
      if (fault === 'replaced') {
        // Save the old file outside the tree. Both snapshots still have the same contents.
        const old = g.file('saved-copy');
        fs.renameSync(member, old);
        fs.copyFileSync(old, member);
        const before = snapshot(g.scope);
        const { stop } = await batch.run();
        assert.deepEqual(stop, { phase: 'preflight', completed: 0, reason: 'stale',
          item: item('B'), untouched: [item('A'), item('C')] });
        assert.deepEqual(snapshot(g.scope), before);
        return;
      }
      const before = snapshot(g.scope);
      const preview = await batch.run({ dryRun: true });
      assert.equal(preview.stop, undefined);
      assert.deepEqual(preview.results[1]!.restored, [target]);
      assert.deepEqual(snapshot(g.scope), before);
      const expected = [g.file(target), g.file(saved)].map(snapshot);
      assert.deepEqual(await (await g.prepare()).run(), preview);
      assert.deepEqual([g.file(target), g.file(saved)].map(snapshot), expected);
      assert.deepEqual(await readReceipts(g.root), []);
      g.checkKept();
    });
  }
}

for (const id of ['A', 'B', 'C']) {
  test('a modified ' + id + ' blocks the whole selection before the first write', async () => {
    const g = await setup('edit-' + id);
    fs.writeFileSync(g.file('Mods/' + id + '.dll'), 'user edit');
    await blocked(g, id, 'changed');
    await blocked(g, id, 'changed', id);
  });
}

for (const layout of ['active', 'parked', 'plain'] as const) {
  for (const fault of ['changed', 'missing', 'backup', 'deleted backup', 'no digest'] as const) {
    test('preflight leaves all files and home intact for ' + layout + ' B / ' + fault, async () => {
      const g = await setup('blocked-' + layout + '-' + fault, layout);
      switch (fault) {
        case 'changed': fs.writeFileSync(g.file(g.current), 'external'); break;
        case 'missing': fs.unlinkSync(g.file(g.current)); break;
        case 'backup': fs.writeFileSync(g.file(backup), 'external'); break;
        case 'deleted backup': fs.unlinkSync(g.file(backup)); break;
        case 'no digest':
          delete g.second.entries[0]!.backupSha256;
          fs.writeFileSync(g.receipt('B'), JSON.stringify(g.second));
          break;
      }
      await blocked(g, 'B', fault === 'changed' || fault === 'missing' ? fault : 'backup');
    });
  }
}

test('both parked and active locations block removal even with identical content', async () => {
  const g = await setup('conflict', 'parked');
  fs.writeFileSync(g.file(b), 'second');
  await blocked(g, 'B', 'conflict');
});

test('one receipt mixing managed plugin slots and unrelated paths blocks the entire batch', async () => {
  await blocked(await setup('mixed', 'mixed'), 'B', 'unsupported');
});

for (const claim of ['active', 'parked', 'backup', 'plain'] as const) {
  test('an unselected owner of the same ' + claim + ' blocks even a single selected receipt', async () => {
    const g = await setup('owner-' + claim, claim === 'plain' ? 'plain' : 'active');
    const entry = claim === 'backup' ? { ...g.second.entries[0]!, path: 'Mods/Foreign.dll' }
      : create(claim === 'parked' ? parked : g.current, 'second');
    await g.record('Foreign', [entry], 'translator');
    await blocked(g, 'B', 'ownership', 'B');
  });
}

for (const [reason, marker] of markers) {
  test('a ' + reason + ' marker prevents preview and real removal before any game write', async () => {
    const g = await setup(reason);
    fs.writeFileSync(g.file(marker), 'unrelated operation');
    await blocked(g, 'A', reason);
  });

  test('a new ' + reason + ' marker invalidates approval before the first removal', async () => {
    const g = await setup('new-' + reason);
    const batch = await g.prepare();
    fs.writeFileSync(g.file(marker), 'another operation');
    const before = snapshot(g.scope);
    const result = await batch.run();
    assert.deepEqual(result.stop, { phase: 'preflight', reason, item: item('A'), completed: 0, untouched: mods.slice(1) });
    assert.deepEqual(result.results, []);
    assert.deepEqual(snapshot(g.scope), before);
    g.checkKept();
  });
}

function replaceIdentical(file: string) {
  // Keep the first object alive so the filesystem cannot recycle its ID.
  fs.renameSync(file, file + '.saved');
  fs.copyFileSync(file + '.saved', file);
}

for (const change of ['active', 'parked', 'plain', 'backup', 'receipt', 'new owner', 'sibling', 'edit'] as const) {
  test('prepared batch rejects a subsequent change to ' + change + ' before the first write', async () => {
    const g = await setup('late-' + change, change === 'plain' || change === 'parked' ? change : 'active');
    const batch = await g.prepare();
    switch (change) {
      case 'active': case 'parked': case 'plain': replaceIdentical(g.file(g.current)); break;
      case 'receipt': replaceIdentical(g.receipt('B')); break;
      case 'backup': replaceIdentical(g.file(backup)); break;
      case 'new owner': await g.record('New', [create(c, 'third')], 'translator'); break;
      case 'sibling': fs.writeFileSync(g.file(parked), 'other'); break;
      case 'edit': fs.writeFileSync(g.file(c), 'edited'); break;
    }
    const before = snapshot(g.scope);
    const { stop } = await batch.run();
    assert.ok(stop);
    assert.equal(stop.phase, 'preflight');
    assert.equal(stop.completed, 0);
    assert.deepEqual(stop.untouched, mods.filter(row => row.componentId !== stop.item.componentId));
    assert.ok(['stale', 'conflict', 'ownership', 'changed'].includes(stop.reason), stop.reason);
    assert.deepEqual(snapshot(g.scope), before);
    g.checkKept();
  });
}

test('an unselected receipt replaced after approval invalidates ownership, even with identical bytes', async () => {
  const g = await setup('other-owner');
  const batch = await g.prepare('A');
  replaceIdentical(g.receipt('C'));
  const before = snapshot(g.scope);
  const { stop } = await batch.run();
  assert.equal(stop?.phase, 'preflight');
  assert.equal(stop?.completed, 0);
  assert.deepEqual(stop?.item, item('A'));
  assert.deepEqual(stop?.untouched, []);
  assert.deepEqual(snapshot(g.scope), before);
});

for (const index of [0, 1]) {
  test('a change to C during step notification ' + index + ' stops before the announced removal', async () => {
    const g = await setup('step-' + index);
    const batch = await g.prepare();
    const steps: number[] = [];
    let afterEdit: unknown;
    const result = await batch.run({ onStep: async (row, i) => {
      steps.push(i);
      assert.deepEqual(row, mods[i]);
      if (index !== i) return;
      await fsp.writeFile(g.file(c), 'new user file');
      afterEdit = snapshot(g.scope);
    } });
    assert.deepEqual(steps, index ? [0, 1] : [0]);
    assert.equal(result.stop?.phase, index ? 'execution' : 'preflight');
    assert.equal(result.stop?.completed, index);
    assert.deepEqual(result.stop?.item, item('C'));
    assert.deepEqual(result.stop?.untouched, mods.slice(index, 2));
    assert.equal(fs.existsSync(g.file(a)), !index);
    assert.equal(fs.existsSync(g.receipt('A')), !index);
    assert.deepEqual(snapshot(g.scope), afterEdit);
    g.checkKept();
  });
}

test('a change during the second dry-run step discards tentative successes and reports no completed removals', async () => {
  const g = await setup('dry-run-race');
  const batch = await g.prepare();
  const steps: number[] = [];
  let afterEdit: unknown;
  const result = await batch.run({ dryRun: true, onStep: (_, index) => {
    steps.push(index);
    if (index !== 1) return;
    fs.writeFileSync(g.file(c), 'external edit');
    afterEdit = snapshot(g.scope);
  } });
  assert.deepEqual(steps, [0, 1]);
  assert.deepEqual(result.stop, { phase: 'preflight', reason: 'stale', completed: 0, item: item('C'),
    untouched: [item('A'), item('B')] });
  assert.deepEqual(result.results, [{ receipt: 'C', receiptRetained: true, removed: [], restored: [],
    keptModified: [c], missing: [] }]);
  assert.deepEqual(snapshot(g.scope), afterEdit);
  g.checkKept();
});

test('concurrent use of the same approval rejects the second caller while the first is active', async () => {
  const g = await setup('reentrant');
  const batch = await g.prepare();
  let attempts = 0;
  const result = await batch.run({ onStep: async (_, index) => {
    if (index !== 0) return;
    const before = snapshot(g.scope);
    attempts++;
    await assert.rejects(batch.run(), again);
    assert.deepEqual(snapshot(g.scope), before);
  } });
  assert.equal(attempts, 1);
  assert.equal(result.stop, undefined);
  assert.deepEqual(await readReceipts(g.root), []);
});

test('a competing batch sees the first owner during unlink and cannot start another removal', async t => {
  const g = await setup('competing');
  const first = await g.prepare(), other = await g.prepare();
  const unlink = fsp.unlink;
  let blocked = false;
  t.mock.method(fsp, 'unlink', async (target: fs.PathLike) => {
    if (target === g.file(a) && !blocked) {
      blocked = true;
      const before = snapshot(g.scope);
      const result = await other.run();
      assert.deepEqual(result.stop, { phase: 'preflight', reason: 'pending', item: item('A'), completed: 0, untouched: mods.slice(1) });
      assert.deepEqual(snapshot(g.scope), before);
    }
    return unlink(target);
  });
  const result = await first.run();
  assert.ok(blocked);
  assert.equal(result.stop, undefined);
  assert.deepEqual(await readReceipts(g.root), []);
});

for (const fault of ['EACCES', 'ENOSPC', 'recovery'] as const) {
  test('failure on B reports A as completed and leaves C untouched / ' + fault, async t => {
    const g = await setup('failure-' + fault, 'created');
    const batch = await g.prepare();
    const preserved = [g.receipt('B'), g.file(c), g.receipt('C')];
    const before = preserved.map(snapshot);
    const unlink = fsp.unlink, open = fsp.open;
    let injected = false;
    if (fault === 'ENOSPC') {
      t.mock.method(fsp, 'open', async (...args: Parameters<typeof open>) => {
        if (!fs.existsSync(g.receipt('A')) && path.basename(String(args[0])) === '0.bin' && args[1] === 'wx') {
          injected = true;
          throw Object.assign(new Error('fixture full'), { code: 'ENOSPC' });
        }
        return open(...args);
      });
    } else {
      t.mock.method(fsp, 'unlink', async (target: fs.PathLike) => {
        if (target === g.receipt('B')) {
          assert.equal(fs.existsSync(g.file(b)), false);
          injected = true;
          if (fault === 'recovery') fs.writeFileSync(g.file(b), 'external', { flag: 'wx' });
          throw Object.assign(new Error('fixture denied'), { code: 'EACCES' });
        }
        return unlink(target);
      });
    }
    const steps: string[] = [];
    const result = await batch.run({ onStep: row => { steps.push(row.componentId); } });
    assert.ok(injected);
    assert.deepEqual(steps, ['A', 'B']);
    const reason = fault === 'recovery' ? 'recovery' : fault === 'EACCES' ? 'rolled-back' : 'failed';
    assert.deepEqual(result.stop, { phase: 'execution', reason, item: item('B'), completed: 1, untouched: [item('C')] });
    assert.deepEqual(result.results.map(row => row.receipt), fault === 'recovery' ? ['A', 'B'] : ['A']);
    assert.deepEqual(result.results[0]!.removed, [a]);
    assert.equal(fs.existsSync(g.file(a)), false);
    assert.equal(fs.existsSync(g.receipt('A')), false);
    assert.deepEqual(preserved.map(snapshot), before);
    if (fault === 'recovery') {
      const retained = result.results[1]!;
      assert.equal(retained.receiptRetained, true);
      assert.deepEqual(retained.recoveryFiles?.map(row => row.path), [b]);
      const copy = retained.recoveryFiles![0]!.backup;
      assert.ok(copy);
      assert.equal(fs.readFileSync(g.file(copy), 'utf8'), 'second');
      assert.equal(fs.readFileSync(g.file(b), 'utf8'), 'external');
    } else {
      assert.equal(fs.readFileSync(g.file(b), 'utf8'), 'second');
      assert.equal(fs.existsSync(g.file(removalMarker)), false);
      t.mock.restoreAll();
      const retry = await (await g.prepare()).run();
      assert.equal(retry.stop, undefined);
      assert.deepEqual(retry.results.map(row => row.receipt), ['B', 'C']);
      assert.deepEqual(await readReceipts(g.root), []);
    }
    g.checkKept();
  });
}

test('a protected game executable in the last receipt rejects admission before any write', async () => {
  const g = await setup('protected');
  await g.record('C', [create('Game.exe', 'protected')]);
  const before = snapshot(g.scope);
  await assert.rejects(g.prepare(), /protected game executable/);
  assert.deepEqual(snapshot(g.scope), before);
  g.checkKept();
});
