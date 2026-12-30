// Two independent installations in one synthetic Unity game. Stop the first
// after swapping its DLL and the second after creating the final receipt name.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { installFixtureEnv, offlineInstallGuard } from './mod-installations.mjs';

const script = fileURLToPath(import.meta.url);
const gameName = '두 로더';
const filename = '모드 하나.dll';

// Ordinary uninstall retains a new copy of each displaced installed DLL.
// Accept only those two additions, with the exact content it replaced.
export function verifyRemovalCopies(items, previous, current) {
  const added = Object.keys(current).filter(file => !Object.hasOwn(previous, file));
  assert.equal(added.length, 2);
  for (const mod of items) {
    const files = added.filter(file => file.endsWith('/' + mod.file));
    assert.equal(files.length, 1);
    const [file] = files;
    assert.match(file, /^\.indiedeck\/backups\/\d{4}-\d\d-\d\dT\d\d-\d\d-\d\d-\d{3}Z\//);
    assert.equal(current[file].at(-1), createHash('sha256').update(mod.after).digest('hex'));
  }
  return added;
}

export const variants = ['bepinex6-mono', 'bepinex6-il2cpp'];
const layouts = variant => {
  assert.ok(variants.includes(variant));
  const bepinex = {
    loaderId: variant, file: 'BepInEx/plugins/' + filename, name: '첫 번째 모드',
    before: 'same bytes', after: 'same bytes',
  };
  const melon = {
    loaderId: 'melonloader', file: 'Mods/' + filename, name: '두 번째 모드',
    before: 'original', after: 'installed',
  };
  return variant === variants[0] ? { linked: bepinex, other: melon } : { linked: melon, other: bepinex };
};

async function write(file, bytes) {
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, bytes, { flag: 'wx' });
}

async function stopWorker(variant, stage) {
  const root = process.cwd(), game = path.join(root, gameName);
  assert.equal(path.dirname(root), path.resolve(os.tmpdir()));
  assert.match(path.basename(root), /^indiedeck-dual-[a-zA-Z0-9]+$/);
  assert.equal(await fs.realpath(root), root);
  assert.equal(await fs.readFile(path.join(root, '.owner'), 'utf8'), String(process.ppid));
  assert.equal(process.env.INDIEDECK_HOME, path.join(root, 'home'));
  assert.ok(stage === 'other' || stage === 'linked');
  const { detectGame, loadRegistry, installModFromFile } = await import('../../packages/core/dist/index.js');
  const { file, name, loaderId } = layouts(variant)[stage];
  const registry = loadRegistry(), profile = detectGame(registry, game);
  assert.equal(profile?.engineId, 'unity');
  assert.deepEqual(profile.installedLoaders.map(item => item.loaderId).sort(), [variant, 'melonloader']);
  const target = path.join(game, file);
  const receipt = path.join(game, '.indiedeck/receipts/mod-' + name + '.json');
  const { rename, link } = fs;
  fs.rename = async (from, to) => {
    await rename(from, to);
    if (stage === 'other' && to === target) process.exit(82);
  };
  fs.link = async (from, to) => {
    await link(from, to);
    if (stage === 'linked' && to === receipt) process.exit(83);
  };
  await installModFromFile(registry, profile, path.join(root, loaderId, filename), {
    name, loaderId, confirmOverwrites: async files => {
      assert.deepEqual(files, [file]);
      return true;
    },
  });
  assert.fail('worker did not stop at the expected publication boundary');
}

export async function createMixedInstall(parent, variant) {
  const { linked, other } = layouts(variant);
  const root = await fs.mkdtemp(path.join(parent, 'indiedeck-dual-'));
  const game = path.join(root, gameName), home = path.join(root, 'home');
  await fs.mkdir(home);
  await write(path.join(root, '.owner'), String(process.pid));
  const exe = Buffer.alloc(512);
  exe.writeUInt16LE(0x5a4d); exe.writeUInt32LE(0x80, 0x3c);
  exe.writeUInt32LE(0x4550, 0x80); exe.writeUInt16LE(0x8664, 0x84);
  const runtime = variant === variants[0]
    ? { 'Game_Data/Managed/Assembly-CSharp.dll': 'inert', 'BepInEx/core/BepInEx.Unity.Mono.dll': 'stub' }
    : { 'GameAssembly.dll': 'inert', 'BepInEx/core/BepInEx.Unity.IL2CPP.dll': 'stub' };
  for (const [rel, bytes] of Object.entries({
    'Game.exe': exe, 'UnityPlayer.dll': 'stub', 'Game_Data/globalgamemanagers': '2021.3.16f1',
    'MelonLoader/net35/MelonLoader.dll': 'stub', ...runtime,
    'BepInEx/plugins/보존.dll': 'unmanaged BepInEx mod', 'Mods/보존.dll': 'unmanaged MelonLoader mod',
    'Saves/game.sav': 'save', 'arialuni_sdf_u2021': 'atlas', 'AutoTranslator/Translation/ko/Text/User.txt': 'manual',
    'AutoTranslator/Config.ini': '[General]\r\nLanguage=en\r\n; fixture-private\r\n',
  })) await write(path.join(game, rel), bytes);
  for (const item of [other, linked]) {
    await write(path.join(game, item.file), item.before);
    await write(path.join(root, item.loaderId, filename), item.after);
  }
  for (const [stage, code] of [['other', 82], ['linked', 83]]) {
    const child = spawnSync(process.execPath, ['--import', offlineInstallGuard, script, '--worker', variant, stage], {
      cwd: root, env: installFixtureEnv(parent, home), encoding: 'utf8', timeout: 18000, windowsHide: true,
    });
    if (child.error) throw child.error;
    assert.equal(child.status, code, child.stderr);
  }
  return { root, game, home, linked, other };
}

if (process.argv[2] === '--worker' && process.argv[1] === script) {
  await stopWorker(process.argv[3], process.argv[4]);
}
