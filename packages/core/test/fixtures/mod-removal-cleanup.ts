import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { prepareModRemovalPreview } from '../../src/install/mod-removal-progress.ts';
import { assertPublicReview, snapshot } from './mod-recovery-crash.ts';

export const cleanupExit = 87;
export const cleanupStops = ['before-first', 'after-first', 'before-last', 'after-last', 'before-marker', 'after-marker'] as const;

// Exit the disposable child without running finally blocks. Never accept a
// game path or cleanup list from an argument.
if (process.argv[2] === '--crash-cleanup') {
  const stop = process.argv[3];
  assert.ok(stop === 'contender' || cleanupStops.some(name => name === stop));
  const root = process.cwd(), game = path.join(root, 'game'), home = path.join(root, 'home');
  assert.equal(path.dirname(root), path.resolve(os.tmpdir()));
  assert.match(path.basename(root), /^indiedeck-removal-crash-[a-zA-Z0-9]+$/);
  assert.equal(process.env.INDIEDECK_HOME, home);
  for (const dir of [root, home, game]) assert.equal(path.relative(dir, await fs.realpath(dir)), '');
  assert.equal(await fs.readFile(path.join(root, '.fixture'), 'utf8'), String(process.ppid));

  const before = await snapshot(root);
  const { review, cleanup } = await prepareModRemovalPreview(game, home);
  assert.deepEqual(await snapshot(root), before);
  if (stop === 'contender') {
    assertPublicReview(review, process.ppid);
    assert.deepEqual(review.preview, { action: 'hold', reason: 'busy' });
    assert.equal(cleanup, undefined);
    process.exit(0);
  }
  assert.ok(cleanup && (review.preview?.action === 'keep' || review.preview?.action === 'cleanup'));
  assert.equal(review.preview.copies, 2);
  const marker = path.join(game, '.indiedeck', 'mod-removal.pending');
  const token = (await fs.readFile(marker, 'utf8')).slice(0, 36);
  assert.match(token, /^[0-9a-f-]{36}$/);
  const folder = path.join(game, '.indiedeck', 'mod-recovery-' + token);
  const unlink = fs.unlink;
  let copies = 0;
  fs.unlink = async target => {
    const copy = typeof target === 'string' && path.dirname(target) === folder && /^[01]\.bin$/.test(path.basename(target));
    const step = target === marker ? 'marker' : copy ? (++copies === 1 ? 'first' : 'last') : undefined;
    if (step && stop === 'before-' + step) process.exit(cleanupExit);
    await unlink(target);
    if (step && stop === 'after-' + step) process.exit(cleanupExit);
  };
  await cleanup();
  throw Error('Missed cleanup interruption ' + stop);
}
