import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { pendingConfigFile } from '../src/config/xunity-paths.ts';
import { inspectXUnityRecovery } from '../src/config/xunity-recovery.ts';

const target = 'AutoTranslator/Config.ini';
const stamp = new Date().toISOString().replace(/[:.]/g, '-');
const prefix = '.indiedeck/backups/' + stamp + '/';
const backup = prefix + target;
const ini = '[DeepLLegitimate]\r\nApiKey=synthetic-private-value\r\n[General]\r\nLanguage=ko\r\n';
const unverified = { state: 'unverified' };

async function fixture(t: TestContext) {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), 'indiedeck-recovery-'));
  t.after(() => fs.rm(base, { recursive: true, force: true }));
  const root = path.join(base, 'Game');
  await fs.mkdir(root);
  const file = (name: string) => path.join(root, name);
  const put = async (name: string, data: string | Buffer) => {
    await fs.mkdir(path.dirname(file(name)), { recursive: true });
    await fs.writeFile(file(name), data);
  };
  const record = { version: 1, id: randomUUID(), target, backup };
  const mark = (changes: Record<string, unknown> = {}) =>
    put(pendingConfigFile, JSON.stringify({ ...record, ...changes }));
  const inspect = () => inspectXUnityRecovery({ path: root, engineId: 'unity' });
  return { base, root, file, put, mark, record, inspect };
}

// Include unrelated files, metadata and the directory list so even a new
// receipt, a renamed marker or an equal-byte overwrite would be visible.
async function snapshot(root: string) {
  const names = await fs.readdir(root, { recursive: true });
  return Promise.all(names.sort().map(async name => {
    const file = path.join(root, name);
    const stat = await fs.lstat(file, { bigint: true });
    return [name, stat.ino, stat.ctimeNs, stat.mtimeNs, stat.isFile() ? await fs.readFile(file) : null];
  }));
}

test('recovery returns clear without creating storage, and limits noBackup to standard targets', async t => {
  const f = await fixture(t);
  assert.deepEqual(await f.inspect(), { state: 'clear' });
  assert.deepEqual(await fs.readdir(f.root), []);
  for (const name of [target, 'BepInEx/config/AutoTranslatorConfig.ini', 'Plugins/AutoTranslatorConfig.ini',
    'UnityInjector/Config/AutoTranslatorPlugin.ini']) {
    await f.mark({ target: name, backup: null });
    assert.deepEqual(await f.inspect(), { state: 'noBackup', target: name });
    await f.put(name, ini);
    assert.deepEqual(await f.inspect(), { state: 'noBackup', target: name });
  }
});

test('recovery classifies missing files and compares bytes without exposing or changing game data', async t => {
  const f = await fixture(t);
  await f.mark();
  await f.put('AutoTranslator/Translation/ko/Text/translated.txt', 'private translation');
  await f.put('.indiedeck/receipts/fixture.json', '{"fixture":true}');
  await f.put('arialuni_sdf_u6000', 'font fixture');
  const check = async (state: string) => {
    const before = await snapshot(f.root);
    assert.deepEqual(await f.inspect(), { state, target, backup });
    assert.deepEqual(await snapshot(f.root), before);
  };
  await check('backupMissing');
  await f.put(target, ini);
  await check('backupMissing');
  await f.put(backup, ini);
  await check('identical');
  await f.put(backup, ini.replaceAll('\r\n', '\n'));
  await check('different');
  await f.put(backup, ini.replace('synthetic-private-value', 'synthetic-private-other'));
  await check('different');
  await fs.unlink(f.file(target));
  await check('targetMissing');
});

test('recovery rejects malformed or redirected records before opening any game-supplied destination', async t => {
  const f = await fixture(t);
  const sibling = path.join(f.base, 'outside.ini');
  await fs.writeFile(sibling, ini);
  await f.put(target, ini);
  await f.put(backup, ini);
  const open = fs.open;
  const read = fs.readFile;
  const opened: string[] = [];
  t.mock.method(fs, 'open', (...args: Parameters<typeof open>) => {
    opened.push(String(args[0]));
    return open(...args);
  });
  t.mock.method(fs, 'readFile', (...args: Parameters<typeof read>) => {
    opened.push(String(args[0]));
    return read(...args);
  });
  const duplicate = JSON.stringify(f.record).replace('{"version":1', '{"version":2,"version":1');
  for (const raw of ['{', 'null', '[]', '{}', duplicate, 'x'.repeat(65536), Buffer.from([0xff, 0xfe])]) {
    await f.put(pendingConfigFile, raw);
    assert.deepEqual(await f.inspect(), unverified);
  }
  for (const change of [
    { version: 2 }, { id: 'private-invalid-id' }, { backup: undefined }, { target: null }, { extra: 'private' },
    { target: '../outside.ini', backup: null }, { target: sibling, backup: null },
    { target: 'UserData/AutoTranslatorConfig.ini', backup: null },
    { target: 'AutoTranslator/../AutoTranslator/Config.ini', backup: null },
    { backup: sibling }, { backup: '../outside.ini' }, { backup: prefix + '../../../../outside.ini' },
    { backup: prefix + 'Plugins/AutoTranslatorConfig.ini' }, { backup: prefix + target + ':stream' },
    { backup: '.indiedeck/backups/not-a-stamp/' + target },
    { backup: '.indiedeck/backups/2026-02-31T12-34-56-000Z/' + target },
  ]) {
    await f.mark(change);
    assert.deepEqual(await f.inspect(), unverified);
  }
  assert.deepEqual([...new Set(opened)], [f.file(pendingConfigFile)]);
  assert.equal(await read(sibling, 'utf8'), ini);
});

test('recovery rejects invalid UTF-8 and embedded NULs on either side without leaking paths', async t => {
  const f = await fixture(t);
  await f.mark();
  for (const name of [target, backup]) {
    await f.put(name === target ? backup : target, ini);
    for (const invalid of [Buffer.from([0xc3, 0x28]), Buffer.from(ini + '\0')]) {
      await f.put(name, invalid);
      assert.deepEqual(await f.inspect(), unverified);
      assert.deepEqual(await fs.readFile(f.file(name)), invalid);
    }
  }
});

for (const name of [pendingConfigFile, target, backup]) {
  test('recovery rejects linked or inaccessible files at ' + name, async t => {
    const f = await fixture(t);
    await f.mark();
    await f.put(target, ini);
    await f.put(backup, ini);
    const link = path.join(f.base, 'second-link');
    await fs.link(f.file(name), link);
    assert.deepEqual(await f.inspect(), unverified);
    await fs.unlink(link);
    const stat = fs.lstat;
    let denied = false;
    t.mock.method(fs, 'lstat', async (...args: Parameters<typeof stat>) => {
      if (args[0] === f.file(name)) {
        denied = true;
        throw Object.assign(new Error('private location'), { code: 'EACCES' });
      }
      return stat(...args);
    });
    assert.deepEqual(await f.inspect(), unverified);
    assert.ok(denied);
  });
}

test('recovery refuses redirected backup ancestors even when the bytes would match', async t => {
  const f = await fixture(t);
  await f.mark();
  await f.put(target, ini);
  const outside = path.join(f.base, 'outside');
  const redirected = path.join(outside, stamp, target);
  await fs.mkdir(path.dirname(redirected), { recursive: true });
  await fs.writeFile(redirected, ini);
  await fs.symlink(outside, f.file('.indiedeck/backups'), process.platform === 'win32' ? 'junction' : 'dir');
  assert.deepEqual(await f.inspect(), unverified);
  assert.equal(await fs.readFile(redirected, 'utf8'), ini);
});

test('recovery drops stale evidence when the marker is replaced during INI inspection', async t => {
  const f = await fixture(t);
  await f.mark();
  await f.put(target, ini);
  await f.put(backup, ini);
  const stat = fs.lstat;
  const next = JSON.stringify({ ...f.record, id: randomUUID() });
  let replaced = false;
  t.mock.method(fs, 'lstat', async (...args: Parameters<typeof stat>) => {
    if (!replaced && args[0] === f.file(backup)) {
      replaced = true;
      await fs.rename(f.file(pendingConfigFile), f.file(pendingConfigFile + '.old'));
      await f.put(pendingConfigFile, next);
    }
    return stat(...args);
  });
  assert.deepEqual(await f.inspect(), unverified);
  assert.ok(replaced);
  assert.equal(await fs.readFile(f.file(pendingConfigFile), 'utf8'), next);
});

for (const name of [target, backup]) {
  test('recovery rejects an equal-byte replacement during the comparison at ' + name, async t => {
    const f = await fixture(t);
    await f.mark();
    await f.put(target, ini);
    await f.put(backup, ini);
    const open = fs.open;
    let replaced = false;
    t.mock.method(fs, 'open', async (...args: Parameters<typeof open>) => {
      if (!replaced && args[0] === f.file(name)) {
        replaced = true;
        await fs.rename(f.file(name), f.file(name + '.previous'));
        await fs.copyFile(f.file(name + '.previous'), f.file(name));
      }
      return open(...args);
    });
    assert.deepEqual(await f.inspect(), unverified);
    assert.ok(replaced);
    assert.equal(await fs.readFile(f.file(name), 'utf8'), ini);
  });
}

test('recovery drops stale evidence if a competing path becomes unreadable at the final check', async t => {
  const f = await fixture(t);
  await f.mark();
  await f.put(target, ini);
  await f.put(backup, ini);
  const stat = fs.lstat;
  let inspecting = false, denied = false;
  t.mock.method(fs, 'lstat', async (...args: Parameters<typeof stat>) => {
    if (args[0] === f.file(backup)) inspecting = true;
    if (inspecting && args[0] === f.file('UserData')) {
      denied = true;
      throw Object.assign(new Error('private location'), { code: 'EACCES' });
    }
    return stat(...args);
  });
  const result = await f.inspect();
  assert.ok(denied);
  assert.deepEqual(result, unverified);
});
