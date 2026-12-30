// Stop a real compiled installer in a new game before or after publishing
// either file. The other loader keeps an unrelated DLL with the same name.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { installFixtureEnv, offlineInstallGuard } from './mod-installations.mjs';

const script = fileURLToPath(import.meta.url);
const title = '첫 설치', filename = '새 모드.dll', payload = 'inert new payload';
const fileHash = createHash('sha256').update(payload).digest('hex');
const prefix = /^indiedeck-first-[a-zA-Z0-9]+$/;
const hosts = { bepinex5: 'BepInEx/plugins', melonloader: 'Mods' };
const stops = ['vacant', 'dll-linked', 'added', 'linked'];
const expected = {
  vacant: ['missing', 'close', 'vacantClose'],
  'dll-linked': ['missing', 'finalize', 'dllFinalize'],
  added: ['missing', 'finish', 'finish'],
  linked: ['linked', 'finalize', 'finalize'],
  recorded: ['verified', 'close', 'close'],
};

export function firstInstalls(locale) {
  // Exercise every pause on both hosts over the two language runs.
  const ids = Object.keys(hosts);
  return stops.map((stop, i) => {
    const loaderId = ids[(i + Number(locale === 'en')) % ids.length];
    const name = '신규 ' + (i + 1);
    return { loaderId, name, file: hosts[loaderId] + '/' + filename, stop,
      record: '.indiedeck/receipts/mod-' + name + '.json' };
  });
}

async function write(file, bytes) {
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, bytes, { flag: 'wx' });
}

export async function checkFirstRoot(root, parent, game, owner) {
  assert.equal(path.dirname(root), parent);
  assert.match(path.basename(root), prefix);
  assert.equal(game, path.join(root, title));
  assert.equal(await fs.realpath(game), game);
  assert.equal(await fs.readFile(path.join(root, '.owner'), 'utf8'), String(owner));
}

async function stopWorker(locale, stop) {
  const root = process.cwd(), game = path.join(root, title);
  await checkFirstRoot(root, path.resolve(os.tmpdir()), game, process.ppid);
  assert.equal(process.env.INDIEDECK_HOME, path.join(root, 'home'));
  const { detectGame, loadRegistry, installModFromFile } = await import('../../packages/core/dist/index.js');
  const { loaderId, name, file, record } = firstInstalls(locale).find(row => row.stop === stop);
  const registry = loadRegistry(), profile = detectGame(registry, game);
  assert.deepEqual(profile.installedLoaders.map(item => item.loaderId).sort(), Object.keys(hosts));
  const target = path.join(game, file), receipt = path.join(game, record);
  await assert.rejects(fs.lstat(target), { code: 'ENOENT' });
  const { link, unlink } = fs;
  let alias;
  fs.link = async (from, to) => {
    if (to === target) {
      assert.equal(path.dirname(from), path.dirname(target));
      assert.equal(await fs.readFile(from, 'utf8'), payload);
      alias = from;
      if (stop === 'vacant') process.exit(81);
    }
    await link(from, to);
    if (to === target && stop === 'dll-linked') process.exit(82);
    if (to === receipt && stop === 'linked') process.exit(84);
  };
  fs.unlink = async file => {
    await unlink(file);
    if (alias && file === alias && stop === 'added') process.exit(83);
  };
  await installModFromFile(registry, profile, path.join(root, filename), {
    name, loaderId, confirmOverwrites: async () => assert.fail('First install asked to overwrite a file'),
  });
  assert.fail('Missing publication boundary ' + stop);
}

export async function createFirstInstall(parent, locale, first) {
  const root = await fs.mkdtemp(path.join(parent, 'indiedeck-first-'));
  const game = path.join(root, title), home = path.join(root, 'home');
  const source = path.join(root, filename);
  await fs.mkdir(home);
  await write(path.join(root, '.owner'), String(process.pid));
  await write(source, payload);
  const exe = Buffer.alloc(512);
  exe.writeUInt16LE(0x5a4d); exe.writeUInt32LE(0x80, 0x3c);
  exe.writeUInt32LE(0x4550, 0x80); exe.writeUInt16LE(0x8664, 0x84);
  const peer = Object.keys(hosts).find(id => id !== first.loaderId);
  for (const [rel, bytes] of Object.entries({
    'Game.exe': exe, 'UnityPlayer.dll': 'stub', 'Game_Data/globalgamemanagers': '2021.3.16f1',
    'Game_Data/Managed/Assembly-CSharp.dll': 'inert', 'BepInEx/core/BepInEx.dll': 'stub',
    'MelonLoader/net35/MelonLoader.dll': 'stub', [hosts[peer] + '/' + filename]: 'manual peer',
    [hosts[first.loaderId] + '/기존.dll']: 'existing mod', 'Saves/game.sav': 'save', 'arialuni_sdf_u2021': 'atlas',
    'AutoTranslator/Translation/ko/Text/User.txt': 'manual',
    'AutoTranslator/Config.ini': '[General]\r\nLanguage=en\r\n; fixture-private\r\n',
  })) await write(path.join(game, rel), bytes);
  const child = spawnSync(process.execPath, ['--import', offlineInstallGuard, script, '--worker', locale, first.stop], {
    cwd: root, env: installFixtureEnv(parent, home), encoding: 'utf8', timeout: 18000, windowsHide: true,
  });
  if (child.error) throw child.error;
  assert.equal(child.status, 81 + stops.indexOf(first.stop), child.stderr);
  return { root, game, home, source, first };
}

// Public IPC and CLI differ in their approval credentials, but must agree
// on the exact object, state and action. Never offer a fictitious backup.
export function checkFirstRow(row, first, state) {
  const [receipt, action, key] = expected[state];
  assert.deepEqual([row.firstInstall, row.loaderId, row.file, row.name, row.state, row.receipt, row.actions,
    Object.hasOwn(row, 'backup'), row.backupVerified],
  [true, first.loaderId, first.file, first.name, state, receipt, [action], false, false]);
  const paths = [first.file];
  if (action === 'finalize') {
    const dll = state === 'dll-linked';
    const canonical = dll ? first.file : first.record;
    assert.equal(path.posix.dirname(row.temporary), path.posix.dirname(canonical));
    assert.match(path.posix.basename(row.temporary), dll
      ? /^\.indiedeck-dll-[a-f0-9-]{36}\.tmp$/ : /^\.indiedeck-receipt-[a-f0-9-]{36}\.tmp$/);
    paths.push(row.temporary);
  } else assert.equal(row.temporary, undefined);
  return { action, key, paths };
}

export function checkFirstFiles(first, before, after, temporary) {
  const wanted = { ...before };
  const markers = Object.keys(wanted).filter(file => file.startsWith('.indiedeck/mod-installs/'));
  assert.equal(markers.length, 1);
  delete wanted[markers[0]];
  if (temporary) {
    const canonical = first.stop === 'dll-linked' ? first.file : first.record;
    assert.deepEqual(before[canonical], before[temporary]);
    assert.ok(after[canonical]);
    // Retiring one verified name can update ctime, but not the bytes,
    // inode or last modification time of the surviving file.
    wanted[canonical] = [...before[canonical]];
    wanted[canonical][2] = after[canonical][2];
    delete wanted[temporary];
  }
  if (first.stop === 'vacant') {
    assert.equal(wanted[first.file], undefined);
    assert.equal(wanted[first.record], undefined);
  } else {
    assert.equal(after[first.file].at(-1), fileHash);
    assert.ok(after[first.record]);
    if (first.stop !== 'linked') {
      assert.equal(before[first.record], undefined);
      wanted[first.record] = after[first.record];
    }
  }
  assert.deepEqual(after, wanted);
}

export async function checkFirstReceipt(game, first) {
  const record = path.join(game, first.record);
  const receipt = JSON.parse(await fs.readFile(record, 'utf8'));
  assert.deepEqual([receipt.kind, receipt.componentId, receipt.gamePath], ['mod', first.name, game]);
  assert.deepEqual(receipt.entries, [{ path: first.file, operation: 'create', sha256: fileHash }]);
  for (const file of [record, path.join(game, first.file)]) assert.equal((await fs.lstat(file)).nlink, 1);
}

export function checkFirstRemoval(first, result, before, after) {
  assert.equal(result.length, 1);
  const [row] = result;
  assert.deepEqual([row.receipt, row.removed, row.restored, row.keptModified, row.missing],
    [first.name, [first.file], [], [], []]);
  const wanted = { ...before };
  delete wanted[first.file];
  delete wanted[first.record];
  assert.deepEqual(after, wanted);
}

if (process.argv[2] === '--worker' && process.argv[1] === script) {
  await stopWorker(process.argv[3], process.argv[4]);
}
