// One disposable child creates a real interruption. Never start a game,
// an external loader or a network request in this fixture.
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { uninstallReceipt, writeReceipt } from '../../packages/core/dist/install/apply.js';

const root = process.cwd(), game = path.join(root, 'games', 'TwinPlugins');
const stage = process.argv[2];
assert.ok(['keep', 'restore', 'cleanup', 'addon-active', 'addon-parked'].includes(stage));
const addon = 'Mods/Addon.dll' + (stage === 'addon-parked' ? '.disabled' : '');
assert.equal(path.dirname(root), path.resolve(os.tmpdir()));
assert.match(path.basename(root), /^indiedeck-mod-target-[a-zA-Z0-9]+$/);
assert.equal(await fs.readFile(path.join(root, '.preview-owner'), 'utf8'), String(process.ppid));
assert.equal(process.env.INDIEDECK_HOME, path.join(root, 'home'));
for (const dir of [root, game, process.env.INDIEDECK_HOME]) assert.equal(await fs.realpath(dir), dir);
const hash = data => createHash('sha256').update(data).digest('hex');
const entries = [];
await fs.writeFile(path.join(game, 'Mods/user.ini'), 'fixture-private-options', { flag: 'wx' });
for (const name of ['Addon', 'Main', 'Legacy']) {
  const slot = 'Mods/' + name + '.dll';
  const body = 'fixture-private-' + name;
  const file = name === 'Addon' ? addon : slot + (name === 'Main' ? '.disabled' : '');
  await fs.writeFile(path.join(game, file), body, { flag: 'wx' });
  if (name === 'Addon') {
    entries.push({ operation: 'create', path: slot, sha256: hash(body) });
  } else {
    const backup = '.indiedeck/backups/preview/' + name + '.dll';
    await fs.mkdir(path.dirname(path.join(game, backup)), { recursive: true });
    await fs.writeFile(path.join(game, backup), 'original', { flag: 'wx' });
    entries.push({ operation: 'modify', path: slot, sha256: hash(body), backup, backupSha256: hash('original') });
  }
}
const receipt = await writeReceipt(game, { kind: 'mod', componentId: 'Preview', version: '1', entries });
if (stage.startsWith('addon-')) {
  // Leave the first unlink durably recorded, so a DLL written later at the
  // vacated slot is an actual conflict rather than an ambiguous open step.
  const open = fs.open;
  const logs = path.join(root, 'home', 'mod-removals');
  fs.open = async (file, flags, ...args) => {
    if (flags === 'r+' && typeof file === 'string' && path.dirname(file) === logs &&
        /^[a-f0-9]{64}\.log$/.test(path.basename(file))) {
      assert.equal(await fs.realpath(file), file);
      if ((await fs.readFile(file, 'utf8')).endsWith('["done",0,null]\n')) process.exit(86);
    }
    return open(file, flags, ...args);
  };
}
const unlink = fs.unlink;
fs.unlink = async target => {
  if (stage === 'keep' && target === path.join(game, 'Mods/Addon.dll')) process.exit(86);
  if (target === path.join(game, '.indiedeck/receipts/mod-Preview.json')) {
    if (stage === 'cleanup') await unlink(target);
    process.exit(86);
  }
  await unlink(target);
};
await uninstallReceipt(receipt, { root: game });
throw Error('Missed interrupt point');
