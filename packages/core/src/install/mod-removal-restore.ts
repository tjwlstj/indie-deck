import fs from 'node:fs/promises';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { requireNoModSwitch } from '../mods/switch-guard.ts';
import { inspectModPath, readModBytes } from '../mods/target.ts';
import { digest } from '../util/game-record.ts';
import { registerRemovalWriter, removalOwner } from './mod-removal-record.ts';
import { checkpoint, folderHash, maxAttempts, requireValid, startTicket } from './mod-removal-ticket.ts';
import { withTransaction } from './transaction.ts';

import { checkAttempts, encode, nameOf, type RestoreEvent, type RestoreHistory } from './mod-restore-history.ts';
import type { TemporaryDirectory } from './mod-restore-folders.ts';

export type RestoreStep = {
  temporary?: string;
  restored?: string;
  proof?: string;
  directories: TemporaryDirectory[];
};
export type RestoreWork = {
  root: string;
  history: RestoreHistory;
  count: number;
  folder: string;
  copies: string[];
  steps: RestoreStep[];
  checkSource: (index: number, creating: boolean, withdrawn: boolean) => Promise<void>;
};
export type BeforeRestore = (file: string, sha256: string) => Promise<void>;

// Each original requires another full proof immediately before withdrawal.
// Bound that extra work at preview time, including the largest intermediate
// state (a disabled file and its temporary original can coexist).
export function withinWithdrawalBudget(withdrawals: number, entries: number, bytes: number) {
  return withdrawals * entries <= 4096 && withdrawals * bytes <= 512 * 1024 * 1024;
}

export async function inspectRestoreSources(work: RestoreWork, before: BeforeRestore) {
  for (let i = work.count - 1; i >= 0; i--) {
    const file = work.folder + '/' + i + '.bin';
    const stamp = await inspectModPath(work.root, file, false);
    requireValid(stamp && digest(stamp) === work.copies[i]);
    await before(path.join(work.root, file), work.history.original.plan.items[i]!.sha256);
  }
}

export async function restoreRemoval(work: RestoreWork, fresh: () => boolean,
  verify: (stamp: string, stage: 'initial' | 'complete' | number) => Promise<void>) {
  const { history, folder, copies, count, root } = work;
  const { original, attempts } = history;
  const { dir, plan } = original;
  const name = nameOf(original, attempts.length);
  const writer = registerRemovalWriter();
  try {
    await history.record.recheck();
    requireValid(attempts.length < maxAttempts && count > 0);
    if (!fresh()) throw new Error('ui.mods.stale');
    const started = await startTicket(dir, name, file => encode({
      file, previous: history.record.revision, count, owner: writer.owner, token: writer.token,
      ...(work.steps.some(step => step.proof) && { originals: true }),
      ...(work.steps[count - 1]!.restored && { resume: true }),
    }));
    let stamp = started.stamp, offset = started.bytes.length;
    const note = async (event: RestoreEvent) => {
      const row = Buffer.from(JSON.stringify(event) + '\n');
      stamp = await checkpoint(original, name, stamp, offset, row);
      offset += row.length;
    };
    const guard = async (index: number, creating: boolean, withdrawn: boolean) => {
      requireValid(removalOwner(plan) === 'ended');
      await requireNoModSwitch(root);
      await checkAttempts(original, attempts, stamp);
      requireValid(!await inspectModPath(dir, plan.game + '.cleanup-0', false));
      await work.checkSource(index, creating, withdrawn);
    };
    await verify(stamp, 'initial');
    if (!fresh()) throw new Error('ui.mods.stale');
    for (let i = count - 1; i >= 0; i--) {
      const item = plan.items[i]!;
      const step = work.steps[i]!;
      const copy = folder + '/' + i + '.bin';
      const source = await inspectModPath(root, copy, false);
      requireValid(source && digest(source) === copies[i]);
      const bytes = await readModBytes(root, copy, 128 * 1024 * 1024);
      requireValid(createHash('sha256').update(bytes).digest('hex') === item.sha256);
      const parked = item.file !== item.active;
      let withdrawn = !!item.original && !step.temporary;
      let published = step.restored;
      const checkPublished = async () => {
        requireValid(published && published === await inspectModPath(root, item.file, false));
      };
      const withdraw = async () => {
        const backup = item.original;
        requireValid(backup && step.temporary && step.proof && !withdrawn);
        await guard(i, parked, false);
        if (parked) await checkPublished();
        if (!history.withdrawn.has(i)) {
          await note(['withdraw', i, step.proof, step.directories.map(d => d.id), parked ? digest(published) : null]);
        }
        // The removal itself published this exact temporary original. Never
        // truncate it, assume an arbitrary backup suffices, or unlink the
        // only remaining copy. Re-open both sides after recording intent.
        await verify(stamp, i);
        const preserved = await readModBytes(root, backup.source, 128 * 1024 * 1024);
        requireValid(createHash('sha256').update(preserved).digest('hex') === backup.sha256);
        const active = await readModBytes(root, item.active, preserved.length);
        requireValid(active.equals(preserved));
        await guard(i, parked, false);
        if (parked) await checkPublished();
        requireValid(await inspectModPath(root, item.active, false) === step.temporary);
        await fs.unlink(path.join(root, item.active));
        withdrawn = true;
      };
      await guard(i, false, withdrawn);
      if (step.temporary && !parked) await withdraw();
      if (!published) {
        await guard(i, false, withdrawn);
        let creation: string | undefined;
        const { result } = await withTransaction({ root, backupDir: '.indiedeck/backups' }, async tx => {
          await tx.create(item.file, bytes, 0o600, async id => {
            const created = await inspectModPath(root, item.file, false);
            requireValid(created && created.slice(0, created.lastIndexOf(':')).endsWith(':' + id.dev + '/' + id.ino));
            await note(['created', i, folderHash(created)]);
            creation = folderHash(created);
            await guard(i, true, withdrawn);
          });
          const current = await inspectModPath(root, item.file, false);
          await tx.verifyWrittenFile(item.file);
          requireValid(current && current === await inspectModPath(root, item.file, false));
          return current;
        }).catch(async error => {
          // A known failed write must not be mistaken for a successful
          // publication followed by a lost confirmation.
          if (creation) await note(['aborted', i, creation]);
          throw error;
        });
        published = result;
      }
      if (step.temporary && parked) await withdraw();
      for (const dir of step.directories) {
        await guard(i, true, withdrawn);
        await checkPublished();
        const current = await inspectModPath(root, dir.path, true);
        requireValid(withdrawn && current && folderHash(current) === dir.id);
        await fs.rmdir(path.join(root, dir.path));
      }
      await guard(i, true, withdrawn);
      await checkPublished();
      await note(['done', i, digest(published)]);
      await guard(i, true, withdrawn);
      await checkPublished();
    }
    await verify(stamp, 'complete');
    return { restored: count };
  } finally { writer.release(); }
}
