import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { planConfigChanges, readGameConfig, writeGameConfig, type ConfigSchema } from '../src/config/index.ts';
import { pendingConfigFile } from '../src/config/xunity-paths.ts';
import { inspectXUnityRecovery, planXUnityRecovery, resolveXUnityRecovery } from '../src/config/xunity-recovery.ts';
import { t as translate } from '../src/i18n/index.ts';
import { applyPlan } from '../src/install/apply.ts';
import { setModEnabled } from '../src/mods/index.ts';
import { pendingRecoveryPriority } from '../src/install/pending-operation.ts';
import { removalMarker } from '../src/install/mod-removal-record.ts';
import { switchMarker } from '../src/mods/switch-guard.ts';
import { loadRegistry } from '../src/registry/index.ts';
import type { GameProfile, InstallReceipt } from '../src/types.ts';
import { parseIni } from '../src/util/ini.ts';

const runtime = 'AutoTranslator/Config.ini';
const plugin = 'Mods/XUnity.AutoTranslator.Plugin.MelonMod.dll';
const receipt = '.indiedeck/receipts/fixture.json';
const source = '[General]\r\nLanguage=en\r\n; keep\r\n[Migrations]\r\nTag=5.6.1\r\n' +
  '[DeepLLegitimate]\r\nApiKey=synthetic-private-value\r\n';
const synced = source.replace('Language=en', 'Language=ko');
const partial = synced.slice(0, 21);
const fixtureId = 'xunity-autotranslator';

// Use the actual guarded writer in a separate process. Stop after a short
// write or immediately before removal of the marker, bypassing JS rollback.
const modules = new URL('../src/', import.meta.url);
const writer = `
  import fs from 'node:fs/promises';
  import path from 'node:path';
  import { readGameConfig, planConfigChanges, writeGameConfig } from '${modules}config/index.ts';
  import { planXUnityRecovery, resolveXUnityRecovery } from '${modules}config/xunity-recovery.ts';
  import { loadRegistry } from '${modules}registry/index.ts';
  const [game, recoveryHome, phase, prefixLength, selectedHost] = process.argv.slice(1);
  const profile = JSON.parse(game), reg = loadRegistry(), schemas = reg.configSchemas;
  if (phase === 'recover' || phase === 'recreated') {
    const plan = await planXUnityRecovery(profile, recoveryHome);
    const copy = fs.cp, remove = fs.unlink;
    // The restore has claimed ownership but has not yet backed up the partial INI.
    fs.cp = async (file, ...args) => {
      if (phase === 'recover' && file === path.join(profile.path, plan.target)) process.exit(74);
      return copy(file, ...args);
    };
    // A missing INI was recreated and verified, but the marker still exists.
    fs.unlink = async file => {
      if (phase === 'recreated' && file.endsWith('config-write.pending.json')) process.exit(74);
      return remove(file);
    };
    await resolveXUnityRecovery(profile, recoveryHome, plan, 'restore');
    throw new Error('Expected to interrupt the restore');
  }
  const id = profile.installedTranslators[0].translatorId;
  const config = await readGameConfig(reg, schemas, profile, id, { selectedHost });
  const plan = planConfigChanges(schemas.get(id), config, [{ id: 'xunity.targetLanguage', value: 'ko' }]);
  const write = fs.writeFile, unlink = fs.unlink;
  fs.writeFile = async (file, bytes, ...rest) => {
    if (phase !== 'synced' && typeof file?.fd === 'number' && Buffer.isBuffer(bytes) && bytes.toString().startsWith('[General]')) {
      await write(file, bytes.subarray(0, Number(prefixLength)));
      await file.sync();
      if (phase === 'live') await new Promise(resolve => {
        process.once('message', resolve);
        process.send('pending');
      });
      process.exit(74);
    }
    return write(file, bytes, ...rest);
  };
  fs.unlink = async file => {
    if (file.endsWith('config-write.pending.json')) process.exit(74);
    return unlink(file);
  };
  await writeGameConfig(profile, config, plan, { recoveryHome });
`;

async function interrupt(game: GameProfile, dataDir: string, phase: 'partial' | 'synced' | 'live' | 'recover' | 'recreated',
  whileAlive?: () => Promise<void>, selectedHost?: string) {
  const child = spawn(process.execPath, ['--experimental-strip-types', '--input-type=module', '-e', writer,
    JSON.stringify(game), dataDir, phase, String(partial.length), ...(selectedHost ? [selectedHost] : [])], {
    windowsHide: true, timeout: 20000, stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
  });
  let error = '';
  child.stderr!.on('data', bytes => { error += bytes; });
  const closed = once(child, 'close');
  try {
    if (whileAlive) {
      const [signal] = await Promise.race([once(child, 'message'), closed]);
      assert.equal(signal, 'pending', error);
      await whileAlive();
    }
  } finally {
    if (whileAlive && child.connected) child.send('exit');
    const [code] = await closed;
    assert.equal(code, 74, error);
  }
}

async function fixture(t: TestContext, exists = true) {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), 'indiedeck-recovery-approval-'));
  t.after(() => fs.rm(base, { recursive: true, force: true }));
  const root = path.join(base, 'Game'), dataDir = path.join(base, 'Profile');
  await fs.mkdir(dataDir);
  const game: GameProfile = {
    path: root, name: 'Fixture', engineId: 'unity', engineName: 'Unity', confidence: 1,
    alternatives: [], arch: 'x64', captures: {}, installedLoaders: [], installedFontBundles: [],
    installedTranslators: [{ translatorId: fixtureId, variantId: 'melonmod', markers: [plugin] }],
    notes: [], scannedAt: new Date().toISOString(),
  };
  const record: InstallReceipt = {
    id: 'fixture', schemaVersion: 2, gamePath: root, kind: 'translator', componentId: fixtureId, variantId: 'melonmod',
    version: '5.6.1', installedAt: game.scannedAt, entries: [{ path: plugin, operation: 'create' }],
  };
  const file = (name: string) => path.join(root, name);
  const put = async (name: string, text: string) => {
    await fs.mkdir(path.dirname(file(name)), { recursive: true });
    await fs.writeFile(file(name), text);
  };
  await put(plugin, 'fixture plugin');
  if (exists) await put(runtime, source);
  await put(receipt, JSON.stringify(record));
  const read = (name: string) => fs.readFile(file(name), 'utf8');
  const plan = () => planXUnityRecovery(game, dataDir);
  const save = async () => {
    const reg = loadRegistry(), schemas = reg.configSchemas as Map<string, ConfigSchema>;
    const config = await readGameConfig(reg, schemas, game, fixtureId);
    const edits = planConfigChanges(schemas.get(fixtureId)!, config, [{ id: 'xunity.targetLanguage', value: 'ko' }]);
    return writeGameConfig(game, config, edits, { recoveryHome: dataDir });
  };
  const profileFiles = async () => (await fs.readdir(dataDir, { recursive: true, withFileTypes: true }))
    .filter(entry => entry.isFile()).map(entry => entry.name);
  return { base, game, dataDir, file, read, put, plan, record, save, profileFiles };
}

async function snapshot(root: string) {
  const names = await fs.readdir(root, { recursive: true });
  return Promise.all(names.sort().map(async name => {
    const file = path.join(root, name);
    const info = await fs.lstat(file, { bigint: true });
    return [name, info.ino, info.mtimeNs, info.isFile() ? await fs.readFile(file) : null];
  }));
}

for (const [phase, choice] of [['partial', 'restore'], ['synced', 'restore'], ['synced', 'keep']] as const) {
  test('recovery after writer exit: ' + phase + ' / ' + choice, async t => {
    const f = await fixture(t);
    await interrupt(f.game, f.dataDir, phase);
    const previous = phase === 'partial' ? partial : synced;
    assert.equal(await f.read(runtime), previous);
    const before = await snapshot(f.game.path);
    const plan = await f.plan();
    assert.deepEqual(await snapshot(f.game.path), before);
    assert.equal(plan.availability, 'ready');
    assert.equal(plan.state, 'different');
    assert.equal(plan.target, runtime);
    assert.ok(plan.backup && await f.read(plan.backup) === source);
    assert.deepEqual([...plan.choices].sort(), phase === 'partial' ? ['restore'] : ['keep', 'restore']);
    const marker = await f.read(pendingConfigFile);
    const evidence = await snapshot(f.dataDir);
    assert.ok(evidence.some(entry => Buffer.isBuffer(entry[3])));
    for (const entry of evidence) {
      if (Buffer.isBuffer(entry[3])) assert.doesNotMatch(entry[3].toString(), /synthetic-private|ApiKey|Language=/);
    }
    assert.doesNotMatch(marker + JSON.stringify(plan), /synthetic-private|ApiKey|Language=/);
    assert.ok(!JSON.stringify(plan).includes(JSON.parse(marker).id));
    const result = await resolveXUnityRecovery(f.game, f.dataDir, plan, choice);
    assert.equal(result.choice, choice);
    assert.equal(result.target, runtime);
    assert.equal(await f.read(runtime), choice === 'keep' ? synced : source);
    if (choice === 'restore') {
      assert.ok(result.retained && !path.isAbsolute(result.retained) && !result.retained.includes('..'));
      assert.notEqual(result.retained, plan.backup);
      assert.equal(await f.read(result.retained), previous);
    }
    assert.equal(await f.read(plan.backup), source);
    assert.equal(await f.read(receipt), JSON.stringify(f.record));
    await assert.rejects(fs.lstat(f.file(pendingConfigFile)), { code: 'ENOENT' });
    const clear = await f.plan();
    assert.equal(clear.availability, 'clear');
    assert.deepEqual(clear.choices, []);
    const after = await snapshot(f.game.path);
    await assert.rejects(resolveXUnityRecovery(f.game, f.dataDir, plan, choice));
    assert.deepEqual(await snapshot(f.game.path), after);
  });
}

test('a second launcher can preview but cannot park a mod while the independent INI writer is alive', async t => {
  const f = await fixture(t);
  const registry = loadRegistry(), addon = 'Mods/Addon.dll';
  f.game.installedLoaders.push({ loaderId: 'melonloader', markers: ['Mods'] });
  await f.put(addon, 'fixture addon');
  const park = (dryRun: boolean) => setModEnabled(registry, f.game, 'Addon', false,
    { loaderId: 'melonloader', expectedFile: addon, dryRun });
  await interrupt(f.game, f.dataDir, 'live', async () => {
    const before = await snapshot(f.base);
    assert.equal((await f.plan()).availability, 'busy');
    await park(true);
    await assert.rejects(park(false), { code: 'saving' });
    assert.deepEqual(await snapshot(f.base), before);
  });
  await resolveXUnityRecovery(f.game, f.dataDir, await f.plan(), 'restore');
  assert.equal(await f.read(runtime), source);
  await park(false);
  assert.equal(await f.read(addon + '.disabled'), 'fixture addon');
});

for (const [file, code] of [[removalMarker, 'pending'], [switchMarker, 'switch']] as const) {
  test('a late competitor rolls back a configuration restore and keeps both claims / ' + code, async t => {
    const f = await fixture(t);
    await interrupt(f.game, f.dataDir, 'synced');
    const plan = await f.plan(), pending = await f.read(pendingConfigFile);
    const open = fs.open;
    let fired = false;
    const spy = t.mock.method(fs, 'open', async (...args: Parameters<typeof open>) => {
      const handle = await open(...args);
      if (String(args[0]) === f.file(runtime) && args[1] === 'r+' && !fired) {
        const close = handle.close.bind(handle);
        handle.close = async () => {
          await close();
          fired = true;
          await f.put(file, 'other work');
        };
      }
      return handle;
    });
    await assert.rejects(resolveXUnityRecovery(f.game, f.dataDir, plan, 'restore'), { code });
    spy.mock.restore();
    assert.equal(fired, true);
    assert.equal(await f.read(runtime), synced);
    assert.equal(await f.read(file), 'other work');
    assert.equal(await f.read(pendingConfigFile), pending);
    assert.equal(await f.read(plan.backup!), source);
    await fs.unlink(f.file(file));
    await resolveXUnityRecovery(f.game, f.dataDir, await f.plan(), 'restore');
    assert.equal(await f.read(runtime), source);
  });
}

for (const choice of ['keep', 'restore'] as const) {
  test('competing recovery approvals are read-only until switch and removal finish / ' + choice, async t => {
    const f = await fixture(t);
    await interrupt(f.game, f.dataDir, 'synced');
    const earlier = await f.plan();
    assert.ok(earlier.choices.includes(choice));
    await f.put(removalMarker, 'other removal');
    await f.put(switchMarker, 'other switch');
    for (const [name, code] of [[switchMarker, 'switch'], [removalMarker, 'pending']] as const) {
      const before = await snapshot(f.base);
      assert.equal(await pendingRecoveryPriority(f.game.path), code);
      const blocked = await f.plan();
      assert.equal(blocked.availability, 'busy');
      assert.equal(blocked.blockedBy, code);
      assert.deepEqual(blocked.choices, []);
      if (code === 'switch') await assert.rejects(resolveXUnityRecovery(f.game, f.dataDir, earlier, choice), { code });
      await assert.rejects(resolveXUnityRecovery(f.game, f.dataDir, blocked, choice));
      assert.deepEqual(await snapshot(f.base), before);
      // Only the fixture owner retires its own stand-in. The resolver never does.
      await fs.unlink(f.file(name));
    }
    assert.equal(await pendingRecoveryPriority(f.game.path), 'saving');
    await assert.rejects(resolveXUnityRecovery(f.game, f.dataDir, earlier, choice));
    const ready = await f.plan();
    assert.equal(ready.availability, 'ready');
    await resolveXUnityRecovery(f.game, f.dataDir, ready, choice);
    assert.equal(await pendingRecoveryPriority(f.game.path), undefined);
    assert.equal(await f.read(runtime), choice === 'restore' ? source : synced);
    assert.equal(await f.read(earlier.backup!), source);
  });
}

test('an independent live writer prevents recovery until its process exits', async t => {
  const f = await fixture(t);
  await interrupt(f.game, f.dataDir, 'live', async () => {
    assert.equal(await f.read(runtime), partial);
    const before = await snapshot(f.game.path);
    const plan = await f.plan();
    assert.equal(plan.availability, 'busy');
    assert.deepEqual(plan.choices, []);
    await assert.rejects(resolveXUnityRecovery(f.game, f.dataDir, plan, 'restore'));
    assert.deepEqual(await snapshot(f.game.path), before);
  });
  assert.equal((await f.plan()).availability, 'ready');
});

test('the same process sees a busy writer immediately after syncing its ownership record', async t => {
  const f = await fixture(t);
  const reg = loadRegistry(), schemas = reg.configSchemas as Map<string, ConfigSchema>;
  const open = fs.open;
  const observations: Awaited<ReturnType<typeof f.plan>>[] = [];
  t.mock.method(fs, 'open', async (...args: Parameters<typeof open>) => {
    const handle = await open(...args);
    const file = String(args[0]);
    if (args[1] !== 'wx' || path.dirname(file) !== path.join(f.dataDir, 'config-recovery') ||
        !file.endsWith('.json')) return handle;
    const sync = handle.sync.bind(handle);
    handle.sync = async () => {
      await sync();
      observations.push(await f.plan());
      await assert.rejects(readGameConfig(reg, schemas, f.game, fixtureId), { code: 'CONFIG_UNSAFE' });
      // No download, run or archive steps. Even a settings-only install must stop at preflight.
      await assert.rejects(applyPlan({
        gamePath: f.game.path, translatorId: fixtureId, translatorName: 'Fixture', variantId: 'melonmod',
        variantName: 'Fixture', version: '5.6.1', tag: 'fixture', score: 1, viable: true, findings: [],
        config: { General: { Language: 'ja' } }, steps: [{ action: 'config', dest: runtime, description: 'Fixture' }],
      }, { toolsDir: f.base }), { message: translate('core.paths.interrupted') });
      assert.equal(await f.read(runtime), source);
    };
    return handle;
  });
  await f.save();
  assert.equal(observations.length, 1);
  assert.equal(observations[0]!.availability, 'busy');
  assert.deepEqual(observations[0]!.choices, []);
  assert.equal(await f.read(runtime), synced);
  assert.equal(await f.read(receipt), JSON.stringify(f.record));
  assert.deepEqual(await f.profileFiles(), []);
});

for (const [kind, bytes] of [
  ['UTF-8', Buffer.from('[General]\r\nLanguage=ko\r\n; 한글').subarray(0, -1)],
  ['CRLF', Buffer.from('[General]\r\nLanguage=ko\r')],
] as const) {
  test('an incomplete ' + kind + ' sequence allows only verified restore and preserves the raw bytes', async t => {
    const f = await fixture(t);
    await interrupt(f.game, f.dataDir, 'partial');
    const target = f.file(runtime);
    const before = await fs.lstat(target, { bigint: true });
    await fs.writeFile(target, bytes);
    assert.equal((await fs.lstat(target, { bigint: true })).ino, before.ino);
    assert.deepEqual(await inspectXUnityRecovery(f.game), { state: 'unverified' });
    const plan = await f.plan();
    assert.equal(plan.availability, 'ready');
    assert.deepEqual(plan.choices, ['restore']);
    assert.ok(plan.backup);
    assert.deepEqual(await fs.readFile(target), bytes);
    const result = await resolveXUnityRecovery(f.game, f.dataDir, plan, 'restore');
    assert.ok(result.retained && result.retained !== plan.backup);
    assert.deepEqual(await fs.readFile(f.file(result.retained)), bytes);
    assert.equal(await f.read(runtime), source);
    assert.equal(await f.read(plan.backup), source);
    assert.equal((await f.plan()).availability, 'clear');
  });
}

test('after a missing INI was recreated, the next worker only acknowledges the restored file', async t => {
  const f = await fixture(t);
  await interrupt(f.game, f.dataDir, 'partial');
  await fs.unlink(f.file(runtime));
  const plan = await f.plan();
  assert.equal(plan.state, 'targetMissing');
  assert.deepEqual(plan.choices, ['restore']);
  assert.ok(plan.backup);
  await interrupt(f.game, f.dataDir, 'recreated');
  assert.equal(await f.read(runtime), source);
  const file = f.file(runtime);
  const before = await fs.lstat(file, { bigint: true });
  const next = await f.plan();
  assert.equal(next.availability, 'ready');
  assert.deepEqual(next.choices, ['keep']);
  const result = await resolveXUnityRecovery(f.game, f.dataDir, next, 'keep');
  assert.equal(result.retained, undefined);
  const after = await fs.lstat(file, { bigint: true });
  assert.equal(after.ino, before.ino);
  assert.equal(after.mtimeNs, before.mtimeNs);
  assert.equal(await f.read(runtime), source);
  assert.equal(await f.read(plan.backup), source);
  assert.equal((await f.plan()).availability, 'clear');
  assert.deepEqual(await f.profileFiles(), []);
});

test('a completed local write releases ownership after marker cleanup fails', async t => {
  const f = await fixture(t);
  const unlink = fs.unlink;
  const blocked = t.mock.method(fs, 'unlink', async (file: Parameters<typeof unlink>[0]) => {
    if (file === f.file(pendingConfigFile)) throw new Error('fixture interrupted cleanup');
    return unlink(file);
  });
  const saved = await f.save();
  blocked.mock.restore();
  assert.ok(saved.recoveryPending && saved.backup);
  const plan = await f.plan();
  assert.equal(plan.availability, 'ready');
  await resolveXUnityRecovery(f.game, f.dataDir, plan, 'keep');
  assert.equal(await f.read(runtime), synced);
  assert.equal(await f.read(saved.backup), source);
  assert.equal((await f.plan()).availability, 'clear');
});

test('a successful save cleans up its game marker and private ownership files', async t => {
  const f = await fixture(t);
  const saved = await f.save();
  assert.ok(saved.backup && !saved.recoveryPending);
  assert.equal(await f.read(runtime), synced);
  assert.equal(await f.read(saved.backup), source);
  await assert.rejects(fs.lstat(f.file(pendingConfigFile)), { code: 'ENOENT' });
  assert.deepEqual(await f.profileFiles(), []);
  assert.equal((await f.plan()).availability, 'clear');
});

test('a newly created and synced INI can only be kept after writer exit', async t => {
  const f = await fixture(t, false);
  await interrupt(f.game, f.dataDir, 'synced');
  const created = await f.read(runtime);
  assert.equal(parseIni(created).General?.Language, 'ko');
  const plan = await f.plan();
  assert.equal(plan.availability, 'ready');
  assert.equal(plan.state, 'noBackup');
  assert.equal(plan.backup, undefined);
  assert.deepEqual(plan.choices, ['keep']);
  await assert.rejects(resolveXUnityRecovery(f.game, f.dataDir, plan, 'restore'));
  const result = await resolveXUnityRecovery(f.game, f.dataDir, await f.plan(), 'keep');
  assert.equal(result.retained, undefined);
  assert.equal(await f.read(runtime), created);
  await assert.rejects(fs.lstat(f.file('.indiedeck/backups')), { code: 'ENOENT' });
  assert.equal((await f.plan()).availability, 'clear');
  assert.deepEqual(await f.profileFiles(), []);
});

test('a fresh owner resumes after a recovery worker exits with its claim still held', async t => {
  const f = await fixture(t);
  await interrupt(f.game, f.dataDir, 'partial');
  const stale = await f.plan();
  const prior = await f.profileFiles();
  assert.equal(prior.length, 1);
  const marker = await f.read(pendingConfigFile);
  await interrupt(f.game, f.dataDir, 'recover');
  const claimed = await f.profileFiles();
  assert.equal(claimed.length, 2);
  assert.ok(claimed.includes(prior[0]!));
  assert.equal(await f.read(pendingConfigFile), marker);
  assert.equal(await f.read(runtime), partial);
  await assert.rejects(resolveXUnityRecovery(f.game, f.dataDir, stale, 'restore'));
  const next = await f.plan();
  assert.equal(next.availability, 'ready');
  assert.deepEqual(next.choices, ['restore']);
  assert.ok(next.backup);
  const result = await resolveXUnityRecovery(f.game, f.dataDir, next, 'restore');
  assert.ok(result.retained);
  assert.equal(await f.read(result.retained), partial);
  assert.equal(await f.read(next.backup), source);
  assert.equal(await f.read(runtime), source);
  assert.equal((await f.plan()).availability, 'clear');
  assert.deepEqual(await f.profileFiles(), []);
});

test('a correctly shaped game marker alone cannot authorize recovery', async t => {
  const f = await fixture(t);
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const backup = '.indiedeck/backups/' + stamp + '/' + runtime;
  await f.put(backup, synced);
  await f.put(pendingConfigFile, JSON.stringify({ version: 1, id: randomUUID(), target: runtime, backup }));
  const before = await snapshot(f.base);
  const plan = await f.plan();
  assert.equal(plan.availability, 'untrusted');
  assert.deepEqual(plan.choices, []);
  await assert.rejects(resolveXUnityRecovery(f.game, f.dataDir, plan, 'restore'));
  assert.deepEqual(await snapshot(f.base), before);
});

test('approval is bound to the plan object, game, data directory and offered choices', async t => {
  const f = await fixture(t);
  await interrupt(f.game, f.dataDir, 'partial');
  const other = { ...f.game, path: path.join(f.base, 'Copy') };
  const home = path.join(f.base, 'OtherProfile');
  await fs.cp(f.game.path, other.path, { recursive: true });
  await fs.mkdir(home);
  const before = await snapshot(f.base);
  const genuine = await f.plan();
  assert.equal(genuine.availability, 'ready');
  const json = JSON.parse(JSON.stringify(genuine));
  await assert.rejects(resolveXUnityRecovery(f.game, f.dataDir, json, 'restore'));
  await assert.rejects(resolveXUnityRecovery(other, f.dataDir, await f.plan(), 'restore'));
  await assert.rejects(resolveXUnityRecovery(f.game, home, await f.plan(), 'restore'));
  const tampered = await f.plan();
  tampered.choices.push('keep');
  await assert.rejects(resolveXUnityRecovery(f.game, f.dataDir, tampered, 'keep'));
  await assert.rejects(resolveXUnityRecovery(f.game, f.dataDir, tampered, 'restore'));
  for (const refused of [await planXUnityRecovery(other, f.dataDir), await planXUnityRecovery(f.game, home)]) {
    assert.notEqual(refused.availability, 'ready');
    assert.deepEqual(refused.choices, []);
  }
  assert.deepEqual(await snapshot(f.base), before);
  await fs.cp(f.dataDir, home, { recursive: true });
  const copied = await planXUnityRecovery(f.game, home);
  assert.notEqual(copied.availability, 'ready', 'copied profile evidence must not transfer recovery authority');
  assert.deepEqual(copied.choices, []);
});

test('two independent approvals racing to restore retain exactly one extra copy', async t => {
  const f = await fixture(t);
  await interrupt(f.game, f.dataDir, 'partial');
  const plans = await Promise.all([f.plan(), f.plan()]);
  assert.notEqual(plans[0], plans[1]);
  assert.ok(plans.every(plan => plan.availability === 'ready' && plan.choices.includes('restore')));
  const backup = plans[0].backup;
  assert.ok(backup && plans[1].backup === backup);
  const outcomes = await Promise.allSettled(plans.map(plan =>
    resolveXUnityRecovery(f.game, f.dataDir, plan, 'restore')));
  const winners = outcomes.filter(outcome => outcome.status === 'fulfilled');
  assert.equal(winners.length, 1);
  assert.equal(outcomes.filter(outcome => outcome.status === 'rejected').length, 1);
  const retained = winners[0]!.value.retained;
  assert.ok(retained && retained !== backup);
  assert.equal(await f.read(retained), partial);
  assert.equal(await f.read(backup), source);
  assert.equal(await f.read(runtime), source);
  const backups = await fs.readdir(f.file('.indiedeck/backups'), { recursive: true, withFileTypes: true });
  assert.equal(backups.filter(entry => entry.isFile()).length, 2);
  assert.equal((await f.plan()).availability, 'clear');
});

test('neither an unused stale approval nor a replay can remove a newer pending save', async t => {
  const f = await fixture(t);
  await interrupt(f.game, f.dataDir, 'partial');
  const first = await f.plan(), stale = await f.plan();
  assert.equal(stale.availability, 'ready');
  const previous = await f.read(pendingConfigFile);
  await resolveXUnityRecovery(f.game, f.dataDir, first, 'restore');
  await interrupt(f.game, f.dataDir, 'partial');
  assert.notEqual(await f.read(pendingConfigFile), previous);
  const before = await snapshot(f.base);
  for (const invalid of [stale, first]) {
    await assert.rejects(resolveXUnityRecovery(f.game, f.dataDir, invalid, 'restore'));
    assert.deepEqual(await snapshot(f.base), before);
  }
  const fresh = await f.plan();
  assert.equal(fresh.availability, 'ready');
  await resolveXUnityRecovery(f.game, f.dataDir, fresh, 'restore');
  assert.equal(await f.read(runtime), source);
});

for (const scenario of ['partial', 'lost', 'completed', 'other-edited', 'new-shared-host']) {
  test('selected MelonMod recovery in a BepInEx conflict / ' + scenario, async t => {
    const f = await fixture(t);
    const other = 'BepInEx/config/AutoTranslatorConfig.ini';
    const bep = 'BepInEx/plugins/XUnity.AutoTranslator/XUnity.AutoTranslator.Plugin.Core.dll';
    const preserved = source.replace('synthetic-private-value', 'different-private-value');
    await f.put(bep, 'other plugin');
    await f.put(other, preserved);
    f.game.installedTranslators[0]!.variantId = 'bepinex';
    await interrupt(f.game, f.dataDir, scenario === 'completed' ? 'synced' : 'partial', undefined, 'melonmod');
    if (scenario === 'lost') await fs.unlink(f.file(runtime));
    const plan = await f.plan();
    assert.equal(plan.availability, 'ready');
    assert.equal(plan.target, runtime);
    assert.doesNotMatch(JSON.stringify(plan), /private-value/);
    if (scenario === 'other-edited' || scenario === 'new-shared-host') {
      if (scenario === 'other-edited') await f.put(other, preserved + '; edit');
      else await f.put('AutoTranslator/XUnity.AutoTranslator.Plugin.Core.dll', 'shared host');
      const before = await snapshot(f.base);
      await assert.rejects(resolveXUnityRecovery(f.game, f.dataDir, plan, 'restore'));
      assert.deepEqual((await f.plan()).choices, []);
      assert.deepEqual(await snapshot(f.base), before);
      return;
    }
    const choice = scenario === 'completed' ? 'keep' : 'restore';
    await resolveXUnityRecovery(f.game, f.dataDir, plan, choice);
    assert.equal(await f.read(other), preserved);
    assert.equal(await f.read(runtime), choice === 'keep' ? synced : source);
    assert.equal(await f.read(plan.backup!), source);
    assert.equal((await f.plan()).availability, 'clear');
  });
}

for (const item of ['target', 'backup', 'marker', 'receipt', 'plugin']) {
  test('recovery rejects an equal-byte replacement of the reviewed ' + item, async t => {
    const f = await fixture(t);
    await interrupt(f.game, f.dataDir, 'synced');
    const plan = await f.plan();
    assert.equal(plan.availability, 'ready');
    assert.ok(plan.backup);
    const file = f.file(item === 'backup' ? plan.backup : item === 'marker' ? pendingConfigFile :
      item === 'receipt' ? receipt : item === 'plugin' ? plugin : runtime);
    await fs.rename(file, file + '.previous');
    await fs.copyFile(file + '.previous', file);
    const before = await snapshot(f.game.path);
    await assert.rejects(resolveXUnityRecovery(f.game, f.dataDir, plan, 'restore'));
    assert.deepEqual(await snapshot(f.game.path), before);
  });
}
