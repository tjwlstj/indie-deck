import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { prepareModRemovalPreview } from '../../src/install/mod-removal-progress.ts';
import { assertPublicReview, snapshot } from './mod-recovery-crash.ts';

export const mixedExit = 89;
export const mixedStops = ['before-unlink', 'after-unlink', 'before-open', 'after-open', 'after-write', 'after-done'] as const;

if (process.argv[2] === '--crash-mixed') {
  const stop = process.argv[3];
  assert.ok(stop === 'contender' || mixedStops.some(point => point === stop));
  const root = process.cwd(), game = path.join(root, 'game'), home = path.join(root, 'home');
  assert.equal(path.dirname(root), path.resolve(os.tmpdir()));
  assert.match(path.basename(root), /^indiedeck-removal-crash-[a-zA-Z0-9]+$/);
  assert.equal(process.env.INDIEDECK_HOME, home);
  for (const dir of [root, home, game]) assert.equal(path.relative(dir, await fs.realpath(dir)), '');
  assert.equal(await fs.readFile(path.join(root, '.fixture'), 'utf8'), String(process.ppid));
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
  const preview = review.preview;
  assert.ok(preview?.action === 'restore' && preview.includesOriginals && preview.canRestore && restore);
  const active = path.join(game, 'Mods', 'Main.dll');
  const first = preview.files[0]!;
  assert.ok(first.path === 'Mods/Main.dll' || first.path === 'Mods/Main.dll.disabled');
  const target = path.join(game, first.path);
  const directory = path.join(home, 'mod-removals');
  const lastEvent = async () => {
    const name = (await fs.readdir(directory)).find(f => f.endsWith('.restore-0'));
    assert.ok(name);
    const last = (await fs.readFile(path.join(directory, name), 'utf8')).trimEnd().split('\n').at(-1)!;
    return JSON.parse(last).slice(0, 2);
  };
  const unlink = fs.unlink;
  fs.unlink = async file => {
    if (file === active) {
      // Neither layout may withdraw the temporary original before
      // persisting the intent and, if parked, publishing the parked DLL.
      assert.deepEqual(await lastEvent(), ['withdraw', 1]);
      assert.equal(await fs.readFile(active, 'utf8'), 'fixture-private-original');
      if (target !== active) assert.equal(await fs.readFile(target, 'utf8'), 'fixture-private-installed');
      if (stop === 'before-unlink') process.exit(mixedExit);
    }
    await unlink(file);
    if (file === active && stop === 'after-unlink') process.exit(mixedExit);
  };
  const open = fs.open;
  fs.open = async (...args: Parameters<typeof open>) => {
    const creation = args[0] === target && args[1] === 'wx';
    if (creation && stop === 'before-open') process.exit(mixedExit);
    const handle = await open(...args);
    if (creation && stop === 'after-open') process.exit(mixedExit);
    const event = args[1] === 'r+' && String(args[0]).endsWith('.restore-0');
    if ((creation && stop === 'after-write') || (event && stop === 'after-done')) {
      const close = handle.close.bind(handle);
      handle.close = async () => {
        await close();
        if (creation || (await lastEvent())[0] === 'done') process.exit(mixedExit);
      };
    }
    return handle;
  };
  await restore(undefined, { includeOriginals: true });
  throw Error('Missed mixed restore interruption ' + stop);
}
