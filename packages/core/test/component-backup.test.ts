import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { after, test, type TestContext } from 'node:test';
import { crc32 } from 'node:zlib';
import { applyPlan, BACKUP_DIR, readReceipts, receiptStoragePath } from '../src/install/apply.ts';
import { prepareRemovalBatch } from '../src/install/removal-batch.ts';
import { pendingConfigFile } from '../src/config/xunity-paths.ts';
import { switchMarker } from '../src/mods/switch-guard.ts';
import { removalMarker } from '../src/install/mod-removal-record.ts';
import { FileTransaction } from '../src/install/transaction.ts';
import type { ReceiptEntry, TranslatorPlan } from '../src/types.ts';
import { cleanupFixtures, fixtureRoot, makeGame, sha256 } from './fixtures.ts';

const previousHome = process.env.INDIEDECK_HOME;
const home = path.join(fixtureRoot(), 'home');
process.env.INDIEDECK_HOME = home;
after(() => {
  if (previousHome === undefined) delete process.env.INDIEDECK_HOME;
  else process.env.INDIEDECK_HOME = previousHome;
  cleanupFixtures();
});

const loader = { kind: 'loader', componentId: 'bepinex5' } as const;
const translator = { kind: 'translator', componentId: 'fixture-translator' } as const;
const host = 'winhttp.dll', plugin = 'Plugins/Fixture.dll';
const ini = 'Settings/provider.ini', fresh = 'Settings/defaults.ini';
const originals = {
  [host]: Buffer.from([0x00, 0x81, 0x10, 0xff]),
  [plugin]: Buffer.from('original plugin'),
  [ini]: Buffer.from('; private-test-comment\r\n[Service]\r\nEndpoint=Original\r\n'),
};
const installed = {
  [host]: Buffer.from('installed loader'),
  [plugin]: Buffer.from('installed plugin'),
  [ini]: Buffer.from('; private-test-comment\r\n[Service]\r\nEndpoint=Local\r\n'),
};

// One stored, inert ZIP entry. Exercise the real archive preview, extraction,
// receipt writer and removal without running a loader or contacting a host.
function archive(name: string, payload: Buffer): Buffer {
  const filename = Buffer.from(name);
  const local = Buffer.alloc(30), central = Buffer.alloc(46), end = Buffer.alloc(22);
  local.writeUInt32LE(0x04034b50);
  local.writeUInt16LE(20, 4);
  local.writeUInt32LE(crc32(payload), 14);
  local.writeUInt32LE(payload.length, 18);
  local.writeUInt32LE(payload.length, 22);
  local.writeUInt16LE(filename.length, 26);
  central.writeUInt32LE(0x02014b50);
  central.writeUInt16LE(20, 4);
  local.copy(central, 6, 4, 30);
  end.writeUInt32LE(0x06054b50);
  end.writeUInt16LE(1, 8);
  end.writeUInt16LE(1, 10);
  end.writeUInt32LE(central.length + filename.length, 12);
  end.writeUInt32LE(local.length + filename.length + payload.length, 16);
  return Buffer.concat([local, filename, payload, central, filename, end]);
}

function snapshot(file: string): unknown {
  const stat = fs.lstatSync(file, { bigint: true });
  assert.equal(stat.isSymbolicLink(), false);
  const content = stat.isDirectory() ? fs.readdirSync(file).sort().map(name => [name, snapshot(path.join(file, name))])
    : sha256(fs.readFileSync(file));
  return [stat.dev, stat.ino, stat.nlink, stat.ctimeNs, stat.mtimeNs, content];
}

function setup(t: TestContext, name: string) {
  const root = makeGame(name + '/game', { ...originals, 'Game.exe': 'inert', 'Saves/player.sav': 'private save' });
  const file = (relative: string) => path.join(root, relative);
  const plan: TranslatorPlan = {
    gamePath: root, translatorId: translator.componentId, translatorName: 'Fixture',
    variantId: 'fixture', variantName: 'Fixture', version: '1.0.0', tag: 'v1.0.0',
    loader: { loaderId: loader.componentId, name: 'Fixture loader', version: '1', channel: 'stable', alreadyInstalled: false },
    score: 1, viable: true, findings: [], steps: [], config: { Service: { Endpoint: 'Local' } },
  };
  const payloads = new Map<string, Buffer>();
  for (const entry of [host, plugin] as const) {
    const url = 'https://builds.bepinex.dev/indiedeck-fixture/' + path.basename(entry) + '.zip';
    const bytes = archive(entry, installed[entry]);
    payloads.set(url, bytes);
    plan.steps.push(
      { action: 'download', description: entry, source: { type: 'url', url, sha256: sha256(bytes) } },
      { action: 'extract', description: entry, dest: '.', ...(entry === host ? { details: { loaderId: loader.componentId } } : {}) },
    );
  }
  for (const dest of [ini, fresh]) plan.steps.push({ action: 'config', description: dest, dest });
  t.mock.method(globalThis, 'fetch', async (input: unknown) => {
    const bytes = payloads.get(String(input));
    assert.ok(bytes, 'only local fixture payloads are available');
    return new Response(new Uint8Array(bytes));
  });
  const install = () => applyPlan(plan, {
    cacheDir: path.join(home, name, 'cache'), toolsDir: path.join(home, name, 'tools'), allowRun: false,
  });
  const prepare = () => prepareRemovalBatch(root, ['Game.exe'], { recoveryHome: home });
  const preserved = [file('Game.exe'), file('Saves/player.sav')];
  const initial = preserved.map(snapshot);
  t.after(() => assert.deepEqual(preserved.map(snapshot), initial));
  return { root, file, plan, payloads, install, prepare };
}

function checkBackup(root: string, entry: ReceiptEntry, original: Buffer) {
  assert.equal(entry.operation, 'modify');
  assert.ok(entry.backup?.startsWith(BACKUP_DIR + '/'));
  assert.equal(entry.backupSha256, sha256(original));
  const backup = path.join(root, entry.backup!);
  assert.deepEqual(fs.readFileSync(backup), original);
  assert.equal(fs.lstatSync(backup).nlink, 1);
  return backup;
}

async function installedGame(t: TestContext, name: string) {
  const g = setup(t, name);
  const result = await g.install();
  assert.equal(result.mutationStatus, 'committed');
  assert.equal(result.receiptStatus, 'complete');
  assert.deepEqual(result.pendingUserActions, []);
  const records = await readReceipts(g.root);
  assert.deepEqual(records.map(r => [r.kind, r.componentId, r.entries.map(e => e.path)]), [
    [loader.kind, loader.componentId, [host]], [translator.kind, translator.componentId, [plugin, ini, fresh]],
  ]);
  const entries = new Map(records.flatMap(r => r.entries).map(entry => [entry.path, entry]));
  const backups = new Map<string, string>();
  for (const rel of [host, plugin, ini] as const) {
    const entry = entries.get(rel)!;
    assert.equal(entry.sha256, sha256(installed[rel]));
    assert.deepEqual(fs.readFileSync(g.file(rel)), installed[rel]);
    backups.set(rel, checkBackup(g.root, entry, originals[rel]));
  }
  const created = entries.get(fresh)!;
  assert.equal(created.operation, 'create');
  assert.equal(created.sha256, sha256(fs.readFileSync(g.file(fresh))));
  assert.equal(created.backup, undefined);
  assert.equal(created.backupSha256, undefined);
  const saved = [...backups.values()].map(snapshot);
  async function checkRestored() {
    for (const rel of [host, plugin, ini] as const) assert.deepEqual(fs.readFileSync(g.file(rel)), originals[rel]);
    assert.equal(fs.existsSync(g.file(fresh)), false);
    assert.deepEqual(await readReceipts(g.root), []);
    assert.deepEqual([...backups.values()].map(snapshot), saved);
  }
  return { ...g, backups, checkRestored };
}

test('ordinary applyPlan binds loader and translator originals, then removes exactly the previewed changes', async t => {
  const g = await installedGame(t, 'ordinary');
  const before = snapshot(g.root);
  const preview = await (await g.prepare()).run({ dryRun: true });
  assert.equal(preview.stop, undefined);
  assert.deepEqual(preview.results.map(row => [row.receipt, row.restored, row.removed]), [
    [loader.componentId, [host], []], [translator.componentId, [ini, plugin], [fresh]],
  ]);
  assert.deepEqual(snapshot(g.root), before);
  assert.deepEqual(await (await g.prepare()).run(), preview);
  await g.checkRestored();
});

for (const [rel, owner] of [[host, loader], [plugin, translator], [ini, translator]] as const) {
  test('an altered original blocks the entire selection before removal / ' + rel, async t => {
    const g = await installedGame(t, 'altered-' + path.basename(rel));
    const backup = g.backups.get(rel)!;
    fs.writeFileSync(backup, Buffer.alloc(originals[rel].length, 0xaa));
    const before = snapshot(g.root);
    for (const dryRun of [true, false]) {
      const outcome = await (await g.prepare()).run({ dryRun });
      assert.deepEqual(outcome.stop, {
        phase: 'preflight', reason: 'backup', completed: 0, item: owner, untouched: [owner === loader ? translator : loader],
      });
      assert.equal(outcome.results.length, 1);
      const [held] = outcome.results;
      assert.equal(held!.receiptRetained, true);
      assert.deepEqual([held!.removed, held!.restored], [[], []]);
      assert.deepEqual(snapshot(g.root), before);
    }
  });

  test('installation rejects a corrupted backup before replacing the original / ' + rel, async t => {
    const g = setup(t, 'during-' + path.basename(rel));
    const before = snapshot(g.file(rel));
    const cp = fsp.cp;
    let injected = 0;
    t.mock.method(fsp, 'cp', async (...args: Parameters<typeof cp>) => {
      await cp(...args);
      if (args[0] !== g.file(rel)) return;
      const target = String(args[1]);
      assert.ok(target.startsWith(g.file(BACKUP_DIR) + path.sep));
      assert.deepEqual(fs.readFileSync(target), originals[rel]);
      fs.writeFileSync(target, Buffer.alloc(originals[rel].length, 0xee));
      injected++;
    });
    await assert.rejects(g.install());
    assert.equal(injected, 1);
    assert.deepEqual(snapshot(g.file(rel)), before);
    for (const file of [host, plugin, ini] as const) assert.deepEqual(fs.readFileSync(g.file(file)), originals[file]);
    assert.equal(fs.existsSync(g.file(fresh)), false);
    assert.deepEqual(await readReceipts(g.root), []);
  });
}

function xunityFixture(t: TestContext, name: string) {
  const g = setup(t, name);
  const config = 'BepInEx/config/AutoTranslatorConfig.ini';
  g.plan.translatorId = 'xunity-autotranslator';
  g.plan.variantId = 'bepinex';
  g.plan.steps.splice(4, 2, { action: 'config', description: config, dest: config });
  const put = (rel: string) => {
    fs.mkdirSync(path.dirname(g.file(rel)), { recursive: true });
    fs.writeFileSync(g.file(rel), 'competing operation', { flag: 'wx' });
  };
  const baseline = () => {
    for (const rel of [host, plugin, ini] as const) assert.deepEqual(fs.readFileSync(g.file(rel)), originals[rel]);
    assert.equal(fs.existsSync(g.file(config)), false);
  };
  return { ...g, put, baseline };
}

for (const [code, marker] of [['switch', switchMarker], ['pending', removalMarker], ['saving', pendingConfigFile]] as const) {
  for (const when of ['preflight', 'extract', 'configure', 'receipt', 'loader-written', 'translator-written']) {
    test('XUnity install and both receipts roll back together / ' + code + ' / ' + when, async t => {
      const name = 'combined-' + code + '-' + when;
      const g = xunityFixture(t, name);
      const trigger = g.file('.indiedeck/receipts/' + (when === 'loader-written'
        ? 'loader-bepinex5' : 'translator-xunity-autotranslator') + '.json');
      const open = fsp.open;
      let injected = false, fetches = 0;
      if (when.endsWith('-written')) t.mock.method(fsp, 'open', async (...args: Parameters<typeof open>) => {
        const handle = await open(...args);
        if (!injected && args[0] === trigger && args[1] === 'wx') {
          const close = handle.close.bind(handle);
          t.mock.method(handle, 'close', async () => {
            await close();
            g.put(marker);
            injected = true;
          });
        }
        return handle;
      });
      const phases: string[] = [];
      await assert.rejects(applyPlan(g.plan, {
        force: true, cacheDir: path.join(home, name, 'cache'),
        onEvent(e) {
          phases.push(e.phase + ':' + e.status);
          if (e.phase === 'download') fetches++;
          if (injected || e.phase !== when || e.status !== (when === 'receipt' ? 'started' : 'completed')) return;
          g.put(marker);
          injected = true;
        },
      }), (error: any) => {
        assert.equal(error.code, code);
        assert.equal(error.applyResult.mutationStatus, 'rolled-back');
        assert.deepEqual(error.applyResult.receipts, []);
        assert.deepEqual(error.applyResult.filesWritten, []);
        return true;
      });
      assert.equal(injected, true);
      if (when === 'preflight') assert.equal(fetches, 0);
      assert.ok(!phases.includes('receipt:completed'));
      assert.deepEqual(await readReceipts(g.root), []);
      assert.equal(fs.readFileSync(g.file(marker), 'utf8'), 'competing operation');
      g.baseline();
    });
  }
}

for (const sameBytes of [true, false]) {
  test('late stop preserves a foreign ZIP-path replacement / identical bytes = ' + sameBytes, async t => {
    const g = xunityFixture(t, 'foreign-zip-' + sameBytes);
    fs.unlinkSync(g.file(plugin));
    await assert.rejects(applyPlan(g.plan, {
      cacheDir: path.join(home, 'foreign-zip-' + sameBytes, 'cache'),
      onEvent(e) {
        if (e.phase === 'receipt' && e.status === 'started') {
          fs.renameSync(g.file(plugin), g.file(plugin + '.moved'));
          if (sameBytes) fs.writeFileSync(g.file(plugin), installed[plugin], { flag: 'wx' });
          else g.put(plugin);
          g.put(removalMarker);
        }
      },
    }), (error: any) => {
      assert.equal(error.code, 'pending');
      assert.equal(error.applyResult.mutationStatus, 'partial');
      assert.deepEqual(error.applyResult.rollbackFailures.map((f: { path: string }) => f.path), [plugin]);
      return true;
    });
    assert.deepEqual(fs.readFileSync(g.file(plugin)), sameBytes ? installed[plugin] : Buffer.from('competing operation'));
    assert.deepEqual(fs.readFileSync(g.file(plugin + '.moved')), installed[plugin]);
    assert.deepEqual(fs.readFileSync(g.file(host)), originals[host]);
    assert.deepEqual(await readReceipts(g.root), []);
  });
}

test('an install archive cannot supply launcher state or an operation marker', async t => {
  const g = xunityFixture(t, 'reserved-zip');
  const step = g.plan.steps[0]!;
  const url = [...g.payloads.keys()][0]!;
  const bytes = archive('.IndieDeck/mod-removal.pending', Buffer.from('foreign state'));
  g.payloads.set(url, bytes);
  step.source = { type: 'url', url, sha256: sha256(bytes) };
  await assert.rejects(g.install(), (error: any) => error.applyResult.failedStep === host);
  g.baseline();
  assert.equal(fs.existsSync(g.file('.IndieDeck/mod-removal.pending')), false);
  assert.deepEqual(await readReceipts(g.root), []);
});

for (const owner of [loader, translator]) {
  test('denied receipt deletion after successful restore is retryable without rewriting originals / ' + owner.kind, async t => {
    const g = await installedGame(t, 'retry-' + owner.kind);
    const receipt = receiptStoragePath(g.root, owner);
    const before = snapshot(receipt);
    const rm = fsp.rm;
    let denied = 0;
    const mock = t.mock.method(fsp, 'rm', async (...args: Parameters<typeof rm>) => {
      if (args[0] !== receipt) return rm(...args);
      denied++;
      throw Object.assign(new Error('fixture denied'), { code: 'EACCES' });
    });
    const outcome = await (await g.prepare()).run();
    mock.mock.restore();
    assert.equal(denied, 1);
    const first = owner === loader;
    assert.deepEqual(outcome.stop, {
      phase: 'execution', reason: 'failed', completed: first ? 0 : 1, item: owner, untouched: first ? [translator] : [],
    });
    const held = outcome.results.at(-1)!;
    assert.equal(held.receiptRetained, true);
    assert.deepEqual(held.restored, first ? [host] : [ini, plugin]);
    assert.deepEqual(held.removed, first ? [] : [fresh]);
    assert.deepEqual(snapshot(receipt), before);
    const restored = first ? [host] as const : [host, plugin, ini] as const;
    for (const rel of restored) assert.deepEqual(fs.readFileSync(g.file(rel)), originals[rel]);
    const unchanged = () => restored.map(file => snapshot(g.file(file)));
    const alreadyRestored = unchanged();
    const preview = await (await g.prepare()).run({ dryRun: true });
    assert.equal(preview.stop, undefined);
    assert.deepEqual(preview.results.map(row => row.receipt), first ? [loader.componentId, translator.componentId] : [translator.componentId]);
    assert.deepEqual(await (await g.prepare()).run(), preview);
    assert.deepEqual(unchanged(), alreadyRestored);
    await g.checkRestored();
  });
}

for (const pinned of [false, true]) {
  test('copyIn records only independently verified displaced bytes / pinned source = ' + pinned, async () => {
    const scope = 'copy-' + pinned;
    const root = makeGame(scope + '/game', { [plugin]: originals[plugin] });
    const source = path.join(makeGame(scope + '/inbox', { 'fixture.dll': installed[plugin] }), 'fixture.dll');
    const tx = new FileTransaction({ root, backupDir: BACKUP_DIR, verifyBackups: true });
    const digest = pinned ? sha256(installed[plugin]) : undefined;
    const changed = await tx.copyIn(source, plugin, digest);
    checkBackup(root, changed, originals[plugin]);
    assert.equal(changed.sha256, sha256(installed[plugin]));
    const created = await tx.copyIn(source, 'Plugins/Additional.dll', digest);
    assert.equal(created.operation, 'create');
    assert.equal(created.backup, undefined);
    assert.equal(created.backupSha256, undefined);
    assert.equal((await tx.rollback()).status, 'complete');
    assert.deepEqual(fs.readFileSync(path.join(root, plugin)), originals[plugin]);
    assert.equal(fs.existsSync(path.join(root, created.path)), false);
  });
}
