import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { readReceipts, uninstallReceipt } from '../../src/install/apply.ts';
import { reviewModRemovalState } from '../../src/install/mod-removal-progress.ts';
import { sha256 } from '../fixtures.ts';

export const crashExit = 86;
export const crashStages = ['staged', 'first', 'middle', 'receipt', 'committed', 'cleanup'] as const;
export const privateData = /indiedeck-removal-crash-|fixture-private/i;

export async function snapshot(root: string) {
  const names = ['', ...await fs.readdir(root, { recursive: true })].sort();
  return Promise.all(names.map(async name => {
    const file = path.join(root, name);
    const st = await fs.lstat(file, { bigint: true });
    assert.ok(!st.isSymbolicLink());
    return [name, st.dev, st.ino, st.mtimeNs, st.ctimeNs, st.isDirectory() ? null : sha256(await fs.readFile(file))];
  }));
}

export function assertPublicReview(state: unknown, owner: number) {
  JSON.stringify(state, (key, value) => {
    assert.doesNotMatch(key, /(?:pid|processId)$/i);
    if (typeof value === 'string') assert.doesNotMatch(value, privateData);
    // 1 and 2 are valid copy counts.
    if (owner > 2) assert.ok(value !== owner && value !== String(owner), 'Owner PID in public review');
    return value;
  });
}

// Only the disposable child bypasses the uninstall journal's finally block.
if (process.argv[2] === '--crash-removal') {
  const stop = process.argv[3];
  assert.ok(stop === 'contender' || crashStages.some(stage => stage === stop));
  const root = process.cwd();
  assert.equal(path.dirname(root), path.resolve(os.tmpdir()));
  assert.match(path.basename(root), /^indiedeck-removal-crash-[a-zA-Z0-9]+$/);
  assert.equal(path.relative(root, await fs.realpath(root)), '');
  assert.equal(await fs.readFile(path.join(root, '.fixture'), 'utf8'), String(process.ppid));
  const game = path.join(root, 'game');
  const home = path.join(root, 'home');
  assert.equal(process.env.INDIEDECK_HOME, home);
  assert.equal(path.relative(home, await fs.realpath(home)), '');
  assert.equal(path.relative(game, await fs.realpath(game)), '');
  const records = await readReceipts(game);
  assert.equal(records.length, 1);
  const record = records[0]!;
  assert.equal(record.kind, 'mod');
  assert.equal(record.componentId, 'Probe');
  const mainSlot = record.entries[1]?.path;
  if (mainSlot !== 'Mods/Main.dll') {
    assert.equal(stop, 'receipt');
    assert.ok(mainSlot === 'BepInEx/plugins/Pack/lib/Main.dll' || mainSlot === 'GDWeave/mods/Pack/lib/Main.dll');
  }
  assert.deepEqual(record.entries.map(e => e.path), ['Mods/Addon.dll', mainSlot]);
  async function assertBusy(owner: number) {
    const before = await snapshot(root);
    const state = await reviewModRemovalState(game, home);
    assertPublicReview(state, owner);
    assert.deepEqual(state.preview, { action: 'hold', reason: 'busy' });
    assert.deepEqual(await snapshot(root), before);
  }
  if (stop === 'contender') {
    await assertBusy(process.ppid);
    await assert.rejects(uninstallReceipt(record, { root: game, recoveryHome: home, force: true }),
      { message: 'ui.mods.removalPending' });
    process.exit(0);
  }
  async function interrupt(): Promise<never> {
    await assertBusy(process.pid);
    process.exit(crashExit);
  }
  const receipt = path.join(game, '.indiedeck/receipts/mod-Probe.json');
  const addon = path.join(game, 'Mods/Addon.dll');
  const main = path.join(game, 'Mods/Main.dll');
  const parkedMain = (await fs.readdir(path.dirname(main))).includes('Main.dll.disabled');
  const write = fs.writeFile;
  fs.writeFile = async (...args: Parameters<typeof write>) => {
    // Guarded replacement of an active file goes through its open handle.
    // Stop after truncate but before the original is written, never on a copy.
    const handle = args[0];
    if (stop === 'middle' && !parkedMain && typeof handle === 'object' && 'fd' in handle &&
        Buffer.isBuffer(args[1]) && args[1].toString() === 'fixture-private-original') {
      const target = await handle.stat({ bigint: true });
      const current = await fs.lstat(main, { bigint: true });
      if (target.dev === current.dev && target.ino === current.ino && target.size === 0n) {
        await assert.rejects(fs.lstat(main + '.disabled'), { code: 'ENOENT' });
        return interrupt();
      }
    }
    return write(...args);
  };
  const unlink = fs.unlink;
  fs.unlink = async file => {
    if (stop === 'staged' && file === addon) return interrupt();
    // The parked file is about to be removed after publishing the active original.
    if (stop === 'middle' && file === main + '.disabled') return interrupt();
    if (stop === 'receipt' && file === receipt) return interrupt();
    await unlink(file);
    if (stop === 'first' && file === addon) return interrupt();
    if (stop === 'committed' && file === receipt) return interrupt();
    if (stop === 'cleanup' && typeof file === 'string' &&
        /^\.indiedeck\/mod-recovery-[0-9a-f-]{36}\/0\.bin$/.test(path.relative(game, file).split(path.sep).join('/'))) {
      return interrupt();
    }
  };
  await uninstallReceipt(record, { root: game, recoveryHome: home });
  throw Error('Did not reach removal crash point ' + stop);
}
