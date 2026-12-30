import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { test } from 'node:test';
import { readReceipts } from '../src/install/apply.ts';
import { pendingGameOperation } from '../src/install/pending-operation.ts';
import { resolveModInstallation, reviewModInstallations } from '../src/mods/installations.ts';
import { ini, layout, type Job, type Reply } from './fixtures/mod-concurrency.ts';
import { backups, inventory, original, payload, read, setup, snapshot, staged } from './fixtures/mod-concurrency-runner.ts';

function refused(reply: Reply, ...issues: string[]) {
  assert.ok(reply.phase === 'done' && !reply.ok && issues.includes(reply.issue), JSON.stringify(reply));
  assert.notEqual(reply.rollback, 'partial');
}
const contention = ['ui.mods.busy', 'ui.mods.stale', 'ui.mods.claimed', 'ui.mods.record'];

for (const loader of ['bepinex5', 'melonloader'] as const) {
  const left: Job = { loader, actor: 'left', name: 'Paper', game: 'one', action: 'install' };
  const right: Job = { ...left, actor: 'right', pause: 'write' };
  for (const scenario of ['same', 'alias', 'shared receipt', 'other DLL', 'other game', 'stale', 'opened', 'publish', 'published'] as const) {
    test(loader + ' independent installs: ' + scenario, async t => {
      const first = { ...left }, second = { ...right };
      if (scenario === 'alias' || scenario === 'shared receipt') first.alias = 'Another';
      if (scenario === 'shared receipt') second.alias = 'Another';
      if (scenario === 'other DLL' || scenario === 'shared receipt') first.name = 'Cloth';
      if (scenario === 'other game') first.game = 'two';
      if (scenario === 'opened' || scenario === 'publish' || scenario === 'published') second.pause = scenario;
      const { root, check, actor } = await setup(t, [first, second]);
      // A fresh contender at 'publish' must see the notice before it can
      // even ask for approval. All other scenarios start with two approvals.
      const a = actor(first);
      if (scenario !== 'publish') await a.pause('approved');
      const b = actor(second);
      await b.pause('approved');
      await b.pause(second.pause!);
      const files = layout(root, second);
      const beforeRename = second.pause === 'write' || second.pause === 'opened';
      assert.equal(await read(files.target), beforeRename ? original : payload.right);
      const temp = await staged(files.target);
      assert.deepEqual(temp.map(t => t.contents), beforeRename ? [second.pause === 'opened' ? '' : payload.right] : []);
      assert.equal((await readReceipts(files.game)).length, scenario === 'published' ? 1 : 0);
      if (scenario === 'stale') assert.equal((await b.finish()).ok, true);
      const independent = scenario === 'other DLL' || scenario === 'other game';
      const before = independent ? undefined : await snapshot(root);
      const other = await a.finish();
      if (before) assert.deepEqual(await snapshot(root), before, 'the rejected writer must not change any files or identities');
      if (scenario !== 'stale') assert.equal((await b.finish()).ok, true);
      await check();
      assert.deepEqual(await staged(files.target), []);
      if (independent) {
        assert.equal(other.ok, true);
        if (scenario === 'other DLL') await inventory(root, first, [first, second]);
        else {
          await inventory(root, first, [first]);
          await inventory(root, second, [second]);
        }
      } else {
        if (scenario === 'stale') refused(other, 'ui.mods.stale', 'ui.mods.record', 'ui.mods.claimed');
        else if (scenario === 'publish') refused(other, 'ui.mods.installPending');
        else if (scenario === 'published') refused(other, ...contention);
        else refused(other, 'ui.mods.busy');
        if (scenario === 'shared receipt') assert.equal(await read(layout(root, first).target), original);
        await inventory(root, second, [second]);
      }
    });
  }

  for (const action of ['install', 'enable'] as const) for (const same of [true, false]) {
    test(loader + ' active config save versus ' + action + (same ? ' in same game' : ' in other game'), async t => {
      const mod: Job = { ...left, action };
      const writer: Job = { ...left, actor: 'right', action: 'save', game: same ? 'one' : 'two' };
      const { root, check, actor } = await setup(t, [mod, writer]);
      const files = layout(root, mod), settings = layout(root, writer);
      const a = actor(mod);
      await a.pause('approved');
      const b = actor(writer);
      await b.pause('saving');
      assert.equal(await pendingGameOperation(settings.game), 'saving');
      assert.equal(await pendingGameOperation(files.game), same ? 'saving' : undefined);
      const before = same ? await snapshot(root) : undefined;
      const result = await a.finish();
      if (same) {
        refused(result, 'saving');
        assert.deepEqual(await snapshot(root), before);
        assert.equal(await read(files.target + (action === 'enable' ? '.disabled' : '')), original);
        assert.deepEqual(await readReceipts(files.game), []);
      } else assert.equal(result.ok, true);
      const saved = await b.finish();
      assert.ok(saved.ok && saved.backup && saved.backup.startsWith('.indiedeck/backups/') && !saved.backup.includes('..'));
      assert.equal(await read(path.join(settings.game, saved.backup)), ini);
      if (same) {
        const retry = actor(mod);
        await retry.pause('approved');
        assert.equal((await retry.finish()).ok, true);
      } else await inventory(root, writer, [], [saved.backup]);
      await check();
      assert.equal(await read(files.target), action === 'enable' ? original : payload.left);
      await assert.rejects(fs.lstat(files.target + '.disabled'), { code: 'ENOENT' });
      await inventory(root, mod, action === 'install' ? [mod] : [], same ? [saved.backup] : []);
    });
  }

  for (const pause of ['opened', 'write', 'renamed', 'publish', 'emptyReceipt', 'published'] as const) {
    test(loader + ' interrupted process at ' + pause, async t => {
      const interruptedJob: Job = { ...right, pause };
      const { root, check, actor } = await setup(t, [left, interruptedJob]);
      const files = layout(root, interruptedJob);
      const a = actor(left);
      const beforeRename = pause === 'opened' || pause === 'write';
      if (!beforeRename) await a.pause('approved');
      const b = actor(interruptedJob);
      await b.pause('approved');
      await b.pause(pause);
      await b.interrupt();
      const held = await backups(files.game);
      assert.equal(held.length, 1);
      assert.equal(await read(path.join(files.game, held[0]!)), original);
      const expected = beforeRename ? original : payload.right;
      assert.equal(await read(files.target), expected);
      const temp = await staged(files.target);
      assert.deepEqual(temp.map(t => t.contents), beforeRename ? [pause === 'opened' ? '' : payload.right] : []);
      if (beforeRename) {
        // Only the unpublished temporary file may be empty. Explicitly
        // retire the interrupted review before asking for a new install.
        await inventory(root, interruptedJob, [], held);
        const { items } = await reviewModInstallations(files.game, files.home);
        assert.equal(items.length, 1);
        assert.equal(items[0]!.state, 'original');
        await resolveModInstallation(files.game, items[0]!.revision, 'close', { home: files.home });
        assert.deepEqual(await staged(files.target), temp);
        await inventory(root, interruptedJob, [], held);
        await a.pause('approved');
        assert.equal((await a.finish()).ok, true);
        await inventory(root, left, [left], held);
      } else {
        const before = await snapshot(root);
        const result = await a.finish();
        // The durable notice now takes priority over a stale preview,
        // an empty receipt and a completed but unretired receipt alike.
        refused(result, 'ui.mods.installPending');
        assert.deepEqual(await snapshot(root), before);
        if (pause === 'published') await inventory(root, interruptedJob, [interruptedJob]);
        else if (pause === 'emptyReceipt') {
          assert.equal(await read(files.receipt), '');
          assert.deepEqual(await readReceipts(files.game), []);
          assert.deepEqual(await backups(files.game), held);
        } else await inventory(root, interruptedJob, [], held);
        assert.equal(await read(files.target), expected);
      }
      assert.deepEqual(await staged(files.target), temp);
      await check();
      assert.equal(await read(path.join(files.game, held[0]!)), original);
    });
  }
}
