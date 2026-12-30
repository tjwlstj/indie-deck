import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { readReceipts, uninstallReceipt } from '../../src/install/apply.ts';
import { prepareModRemovalPreview } from '../../src/install/mod-removal-progress.ts';
import { assertPublicReview, snapshot } from './mod-recovery-crash.ts';

export const restoreExit = 88;
export const restoreStops = ['before-open', 'after-open', 'before-write', 'after-write', 'before-done', 'after-done'] as const;

if (process.argv[2] === '--crash-restore') {
  const stop = process.argv[3];
  assert.ok(stop === 'contender' || stop === 'first-parked' || restoreStops.some(s => s === stop));
  const root = process.cwd(), game = path.join(root, 'game'), home = path.join(root, 'home');
  assert.equal(path.dirname(root), path.resolve(os.tmpdir()));
  assert.match(path.basename(root), /^indiedeck-removal-crash-[a-zA-Z0-9]+$/);
  assert.equal(process.env.INDIEDECK_HOME, home);
  for (const dir of [root, home, game]) assert.equal(path.relative(dir, await fs.realpath(dir)), '');
  assert.equal(await fs.readFile(path.join(root, '.fixture'), 'utf8'), String(process.ppid));
  const records = await readReceipts(game);
  assert.equal(records.length, 1);
  const record = records[0]!;
  assert.equal(record.kind, 'mod');
  assert.equal(record.componentId, 'Probe');
  assert.deepEqual(record.entries.map(entry => entry.path), ['Mods/Addon.dll', 'Mods/Main.dll']);
  const mods = path.join(game, 'Mods');
  if (stop === 'first-parked') {
    const unlink = fs.unlink;
    fs.unlink = async file => {
      await unlink(file);
      if (file === path.join(mods, 'Addon.dll.disabled')) process.exit(restoreExit);
    };
    await uninstallReceipt(record, { root: game, recoveryHome: home });
    throw Error('Missed parked removal interruption');
  }
  const before = await snapshot(root);
  const { review, restore, cleanup } = await prepareModRemovalPreview(game, home);
  assert.deepEqual(await snapshot(root), before);
  if (stop === 'contender') {
    assertPublicReview(review, process.ppid);
    assert.deepEqual(review.preview, { action: 'hold', reason: 'busy' });
    assert.equal(restore, undefined);
    assert.equal(cleanup, undefined);
    process.exit(0);
  }
  assert.ok(review.preview?.action === 'restore' && review.preview.canRestore && restore);
  // Crash only inside the first restore step. A second file, if present,
  // is left for the next explicit approval in the parent process.
  const open = fs.open;
  let steps = 0;
  fs.open = async (...args: Parameters<typeof open>) => {
    const file = String(args[0]);
    const target = args[1] === 'wx' && path.dirname(file) === mods;
    if (target && stop === 'before-open') process.exit(restoreExit);
    const handle = await open(...args);
    if (target && stop === 'after-open') process.exit(restoreExit);
    if (target && stop === 'before-write') handle.writeFile = async () => process.exit(restoreExit);
    const step = args[1] === 'r+' && file.endsWith('.restore-0') ? ++steps : 0;
    if (step === 2 && stop === 'before-done') process.exit(restoreExit);
    if ((target && stop === 'after-write') || (step === 2 && stop === 'after-done')) {
      const close = handle.close.bind(handle);
      handle.close = async () => {
        await close();
        process.exit(restoreExit);
      };
    }
    return handle;
  };
  await restore();
  throw Error('Missed restore interruption ' + stop);
}
