import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Interface } from 'node:readline';
import { crc32 } from 'node:zlib';

export function removalKey(game, token) {
  return createHash('sha256').update(JSON.stringify([
    process.platform === 'win32' ? game.toLowerCase() : game, token,
  ])).digest('hex');
}

// This module runs inside the disposable CLI child. Fail only its selected
// game's first exclusive ticket open, or expire just the live prompt.
export async function failCleanup(game, fault, prompt) {
  const root = path.dirname(game);
  assert.equal(path.dirname(root), path.resolve(os.tmpdir()));
  assert.match(path.basename(root), /^indiedeck-mod-target-[a-zA-Z0-9]+$/);
  assert.match(path.basename(game), /^mixed-(ko|en)-(ready-active|cleanup-parked)$/);
  assert.equal(process.cwd(), root);
  const home = path.join(root, 'profile');
  assert.equal(process.env.INDIEDECK_HOME, home);
  const dir = path.join(home, 'mod-removals');
  const marker = path.join(game, '.indiedeck', 'mod-removal.pending');
  for (const file of [game, dir, marker]) assert.equal(await fs.realpath(file), file);
  const [token] = (await fs.readFile(marker, 'utf8')).split('\n');
  assert.match(token, /^[a-f0-9-]{36}$/);
  const ticket = path.join(dir, removalKey(game, token) + '.cleanup-0');
  assert.ok(['EACCES', 'ENOSPC', 'expired'].includes(fault));
  let opens = 0, questions = 0;
  const open = fs.open;
  fs.open = async (file, flags, ...args) => {
    if (file === ticket && flags === 'wx') {
      opens++;
      throw Object.assign(Error('fixture-private'), { code: fault });
    }
    return open(file, flags, ...args);
  };
  if (fault === 'expired') {
    const question = Interface.prototype.question;
    const now = Date.now;
    Interface.prototype.question = function (query, ...args) {
      if (query === prompt) {
        questions++;
        Date.now = () => now() + 60_000;
      }
      return question.call(this, query, ...args);
    };
  }
  process.on('exit', () => {
    if (questions !== Number(fault === 'expired') || opens !== Number(fault !== 'expired')) process.exitCode = 82;
  });
}

// CLI and Electron both keep other pending removals in the same temporary
// launcher home. Check the exact transaction, including the two bound logs.
export function assertOnlyCleanup(game, folder, copies, before, after, restored = false) {
  assert.match(folder, /^\.indiedeck\/mod-recovery-[a-f0-9-]{36}$/);
  const token = folder.slice('.indiedeck/mod-recovery-'.length);
  const key = removalKey(game, token);
  function verify(original, current, parent, deleted) {
    // Deleting children changes their parent's timestamps, never its identity.
    const comparable = rows => rows.map(row => row[0] === parent ? row.slice(0, 2) : row);
    const keep = original.filter(([name]) => !deleted.includes(name));
    assert.equal(original.length - keep.length, deleted.length);
    assert.deepEqual(comparable(current), comparable(keep));
  }
  verify(before[0], after[0], '.indiedeck', [
    path.normalize(folder), path.join('.indiedeck', 'mod-removal.pending'),
    ...Array.from({ length: copies }, (_, i) => path.join(folder, i + '.bin')),
  ]);
  const records = restored ? ['.json', '.log', '.restore-0'] : ['.json', '.log'];
  verify(before[1], after[1], 'mod-removals', records.map(ext => path.join('mod-removals', key + ext)));
}

// Both the original receipt and every recovery copy must remain unchanged.
// Only the two parents of the new files may gain different timestamps.
export function assertOnlyRestore(game, folder, slot, before, after, originals = []) {
  const key = removalKey(game, folder.slice('.indiedeck/mod-recovery-'.length));
  function added(original, current, file) {
    const parent = path.dirname(file);
    const stable = rows => rows.map(row => row[0] === parent ? row.slice(0, 2) : row);
    assert.equal(current.length, original.length + 1);
    assert.deepEqual(stable(current.filter(([name]) => name !== file)), stable(original));
  }
  function withoutOriginals(rows, phase) {
    const changed = originals.map(pair => path.normalize(pair[phase]));
    const stable = rows.filter(([file]) => !changed.includes(file));
    assert.equal(rows.length - stable.length, changed.length);
    return stable;
  }
  added(withoutOriginals(before[0], 0), withoutOriginals(after[0], 1), path.normalize(slot));
  added(before[1], after[1], path.join('mod-removals', key + '.restore-0'));
}

// A local, uncompressed ZIP exercises the actual CLI installer and its
// original-file backup. Neither DLL contains executable code.
export function mixedArchive(modifyFirst) {
  const entries = [['Addon.dll', 'addon'], ['Main.dll', 'modified']];
  const local = [], central = [];
  let offset = 0;
  for (const [file, value] of modifyFirst ? entries.reverse() : entries) {
    const name = Buffer.from(file), bytes = Buffer.from(value);
    const header = Buffer.alloc(30), record = Buffer.alloc(46);
    header.writeUInt32LE(0x04034b50);
    header.writeUInt16LE(20, 4);
    header.writeUInt32LE(crc32(bytes), 14);
    header.writeUInt32LE(bytes.length, 18);
    header.writeUInt32LE(bytes.length, 22);
    header.writeUInt16LE(name.length, 26);
    record.writeUInt32LE(0x02014b50);
    record.writeUInt16LE(20, 4);
    header.copy(record, 6, 4);
    record.writeUInt32LE(offset, 42);
    local.push(header, name, bytes);
    central.push(record, name);
    offset += header.length + name.length + bytes.length;
  }
  const directory = Buffer.concat(central), end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...local, directory, end]);
}

export async function denyReceipt(game, conflict, stop) {
  const root = path.dirname(game);
  assert.equal(path.dirname(root), path.resolve(os.tmpdir()));
  assert.match(path.basename(root), /^indiedeck-mod-target-[a-zA-Z0-9]+$/);
  const match = /^mixed-(ko|en)(?:-(ready|removing|receipt|cleanup|addon|original))?-(active|parked)$/.exec(path.basename(game));
  assert.ok(match);
  assert.equal(match[2], stop);
  assert.equal(await fs.realpath(game), game);
  const receipt = path.join(game, '.indiedeck', 'receipts', 'mod-Mixed.json');
  const main = path.join(game, 'Mods', 'Main.dll');
  const addon = path.join(game, 'Mods', 'Addon.dll');
  const parked = game.endsWith('-parked');
  assert.equal(await fs.readFile(parked && stop !== 'addon' ? main + '.disabled' : main, 'utf8'), 'modified');
  assert.equal(await fs.readFile(parked && stop === 'addon' ? addon + '.disabled' : addon, 'utf8'), 'addon');
  const unlink = fs.unlink;
  let denied = false;
  const interrupt = () => {
    denied = true;
    process.exit(86);
  };
  if (stop === 'ready' || stop === 'removing' || stop === 'addon') {
    // Observe the previous durable event before the next append. Both ZIP
    // orders hit these boundaries without rewriting a receipt or journal.
    const open = fs.open;
    const home = path.join(root, 'profile');
    assert.equal(process.env.INDIEDECK_HOME, home);
    const logs = path.join(home, 'mod-removals');
    fs.open = async (target, flags, ...args) => {
      if (flags === 'r+' && typeof target === 'string' && path.dirname(target) === logs &&
          /^[a-f0-9]{64}\.log$/.test(path.basename(target))) {
        assert.equal(await fs.realpath(target), target);
        const events = (await fs.readFile(target, 'utf8')).trimEnd().split('\n');
        const last = events.at(-1);
        if (stop === 'ready' && last.startsWith('["staged",')) interrupt();
        if ((stop === 'removing' || stop === 'addon') && last.startsWith('["done",0,')) interrupt();
      }
      return open(target, flags, ...args);
    };
  }
  fs.unlink = async target => {
    if (denied || target !== receipt) return unlink(target);
    // Fail only after the CLI has removed Addon and restored the original.
    await assert.rejects(fs.lstat(addon), { code: 'ENOENT' });
    await assert.rejects(fs.lstat(main + '.disabled'), { code: 'ENOENT' });
    assert.equal(await fs.realpath(main), main);
    assert.equal(await fs.readFile(main, 'utf8'), 'original');
    if (stop) {
      assert.ok(stop === 'receipt' || stop === 'cleanup' || stop === 'original');
      if (stop === 'cleanup') await unlink(receipt);
      interrupt();
    }
    if (conflict) {
      await unlink(main);
      await fs.writeFile(main, 'fixture-private', { flag: 'wx' });
    }
    denied = true;
    throw Object.assign(Error('fixture-private'), { code: 'EACCES' });
  };
  process.on('exit', () => { if (!denied) process.exitCode = 81; });
}
