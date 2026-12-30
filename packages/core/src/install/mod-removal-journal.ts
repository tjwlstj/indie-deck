import { createHash } from 'node:crypto';
import { digest as fingerprint } from '../util/game-record.ts';
import { beginRemoval, createRemovalFile, type RemovalStorage } from './mod-removal-record.ts';
import fs from 'node:fs/promises';
import path from 'node:path';
import { inspectModPath, readModBytes } from '../mods/target.ts';
import { requireNoModSwitch } from '../mods/switch-guard.ts';
import { requireNoPendingSave } from './pending-operation.ts';
import type { UninstallResult } from './apply.ts';
import { withTransaction } from './transaction.ts';
import { MAX_ZIP_SOURCE_BYTES, MAX_ZIP_TOTAL_BYTES } from './unzip.ts';

type Recovery = NonNullable<UninstallResult['recoveryFiles']>;
type Original = { active: string; source: string; sha256: string; stamp: string };
export type RemovalTarget = {
  active: string;
  file: string; stamp: string; sha256: string; sibling?: string; directories: string[]; original?: Original;
};
type Copy = {
  target: RemovalTarget; backup: string; stamp: string;
  changed?: boolean; published?: string; uncertain?: boolean; retain?: boolean;
};

const digest = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
class Conflict extends Error {}
const stale = () => new Conflict('ui.mods.stale');

// The last stamp field describes mutable size and timestamps. Compare only
// the directory identities since removing a child changes its parent.
const identity = (stamp: string) => stamp.slice(0, stamp.lastIndexOf(':'));
async function directoryId(root: string, relative: string) {
  const value = await inspectModPath(root, relative, true);
  if (!value) throw stale();
  return identity(value);
}

// A parked folder can contain several overwritten files. Its active folder
// must stay absent until this operation creates it. Only those directories
// may be shared by subsequent restores or removed if the operation fails.
function restoredFolders(root: string) {
  const created = new Map<string, string>();
  const check = async (dir: string) => {
    const stamp = await inspectModPath(root, dir, true);
    if ((stamp && identity(stamp)) !== created.get(dir)) throw stale();
  };
  async function prepare(file: string) {
    const parts = file.split('/').slice(0, -1);
    let dir = '';
    for (const name of parts) {
      dir = dir ? dir + '/' + name : name;
      if (created.has(dir)) {
        await check(dir);
      } else if (!await inspectModPath(root, dir, true)) {
        await fs.mkdir(path.join(root, dir));
        created.set(dir, await directoryId(root, dir));
      }
    }
  }
  async function cleanup() {
    const remaining = new Set<string>();
    for (const dir of [...created.keys()].reverse()) {
      try {
        await check(dir);
        await fs.rmdir(path.join(root, dir));
      } catch {
        // A new file may prevent removal. Never empty the directory to
        // force a retry. Distinguish an absent path from an unreadable one.
        try { if (!await inspectModPath(root, dir, true)) continue; } catch { /* unresolved */ }
        remaining.add(dir);
      }
    }
    return remaining;
  }
  return { check, prepare, cleanup };
}

/** Stage verified installed files before any deletion. A short-lived guarded
 * transaction protects each write. The outer journal retains only stamps and
 * paths until the receipt is unlinked, never the sum of all payload buffers. */
export async function removeModFiles(root: string, targets: RemovalTarget[], receiptFile: string,
  storage: RemovalStorage,
  receiptUnchanged: () => Promise<boolean>, ownershipUnchanged: () => Promise<boolean>,
  afterStaging?: () => Promise<void>): Promise<Recovery | undefined> {
  await requireNoPendingSave(root);
  const progress = await beginRemoval(root, receiptFile, targets, storage);
  const { folder } = progress;
  let committed = false, recorded = false;
  const txOptions = { root, backupDir: '.indiedeck/backups' };
  const copies: Copy[] = [];
  const folders = restoredFolders(root);
  let innerRestored = false;
  let folderId: string | undefined;
  const checkFolder = async () => {
    if (!folderId || await directoryId(root, folder) !== folderId) throw stale();
  };
  const checkFile = async (file: string, stamp?: string) => {
    if (await inspectModPath(root, file, false) !== stamp) throw stale();
  };
  const verified = async (file: string, stamp: string, sha256: string) => {
    await checkFile(file, stamp);
    const bytes = await readModBytes(root, file, MAX_ZIP_SOURCE_BYTES);
    if (digest(bytes) !== sha256) throw stale();
    await checkFile(file, stamp);
    return bytes;
  };
  const readCopy = async (copy: Copy) => {
    await checkFolder();
    return verified(copy.backup, copy.stamp, copy.target.sha256);
  };
  const requireCurrent = async (all = false) => {
    await progress.check();
    await requireNoModSwitch(root);
    if (!await receiptUnchanged() || (all && !await ownershipUnchanged())) throw stale();
  };
  // A new removal must yield to a save. Recovery and rollback have their
  // own evidence checks and must not wait on that same save in return.
  const checkSave = () => requireNoPendingSave(root);

  async function checkSlot(target: RemovalTarget, fileStamp?: string, siblingStamp?: string) {
    const parent = await directoryId(root, path.posix.dirname(target.file));
    if (!target.stamp.startsWith(parent + ':')) throw stale();
    for (const dir of target.directories) await folders.check(dir);
    if (target.sibling) await checkFile(target.sibling, siblingStamp);
    await checkFile(target.file, fileStamp);
  }

  async function checkCompleted(copy: Copy) {
    const { target, published } = copy;
    const original = target.original;
    if (original && !published) throw stale();
    const active = original?.active === target.file;
    await checkSlot(target, active ? published : undefined, active ? undefined : published);
  }

  async function apply(copy: Copy) {
    const { target } = copy;
    const { original, file, stamp } = target;
    const installed = await readCopy(copy);
    await requireCurrent();
    await checkSlot(target, stamp);
    if (!original) {
      await checkSave();
      await checkFile(file, stamp);
      await fs.unlink(path.join(root, file));
    } else {
      const { active, source, stamp: backupStamp, sha256 } = original;
      const bytes = await verified(source, backupStamp, sha256);
      const parked = file !== active;
      const beforeWrite = async () => {
        await requireCurrent();
        await checkFile(source, backupStamp);
        await checkSlot(target, stamp);
      };
      await withTransaction({ ...txOptions, beforeMutation: checkSave }, async tx => {
        if (parked) {
          await folders.prepare(active);
          await beforeWrite();
          await tx.create(active, bytes);
        } else {
          await tx.write(file, bytes, { expectedOriginal: installed, conflictMessage: 'ui.mods.stale', beforeWrite });
        }
        const published = await inspectModPath(root, active, false);
        if (!published || (!parked && identity(published) !== identity(stamp))) throw stale();
        await tx.verifyWrittenFile(active);
        await requireCurrent();
        await checkFile(source, backupStamp);
        await checkSave();
        if (parked) {
          await checkSlot(target, stamp, published);
          await fs.unlink(path.join(root, file));
        } else await checkSlot(target, published);
        copy.published = published;
      });
    }
    copy.changed = true;
  }

  async function undo(copy: Copy) {
    const { target, published } = copy;
    const { file, original } = target;
    const installed = await readCopy(copy);
    await requireCurrent();
    await checkCompleted(copy);
    if (!original) {
      await withTransaction(txOptions, tx => tx.create(file, installed));
      return;
    }
    // Read the postimage from the file that we published. Never follow a
    // newly substituted backup when undoing an earlier successful restore.
    const current = await verified(original.active, published!, original.sha256);
    if (file === original.active) {
      await withTransaction(txOptions, tx => tx.write(file, installed, {
        expectedOriginal: current, conflictMessage: 'ui.mods.stale',
        beforeWrite: async () => { await requireCurrent(); await checkCompleted(copy); },
      }));
    } else {
      // Only remove our temporary active copy once the parked DLL is back.
      await withTransaction(txOptions, async tx => {
        await tx.create(file, installed);
        await requireCurrent();
        await tx.verifyWrittenFile(file);
        await checkFile(original.active, published);
        await fs.unlink(path.join(root, original.active));
      });
    }
  }

  async function rollback(): Promise<Recovery> {
    const pending: Recovery = [];
    let owner = false;
    try { await requireCurrent(true); owner = true; } catch { /* keep copies for review */ }
    const reversed = [...copies].reverse();
    for (const copy of reversed) {
      if (!copy.changed && !copy.uncertain) continue;
      try {
        if (!owner || copy.uncertain) throw stale();
        await undo(copy);
      } catch {
        copy.retain = true;
      }
    }
    const remaining = await folders.cleanup();
    for (const copy of reversed) {
      const { file, original, directories } = copy.target;
      const active = original && original.active !== file ? original.active : undefined;
      // Even a fully restored parked DLL cannot be retried if both plugin
      // folders remain. Identify the blocking slot, not the entire loader.
      const blocked = active && directories.find(dir => remaining.has(dir));
      if (!copy.retain && !blocked) continue;
      const item: Recovery[number] = { path: file };
      if (active) item.reviewPath = copy.retain ? active : blocked;
      copy.retain = true;
      try { await readCopy(copy); item.backup = copy.backup; } catch { /* no verified source */ }
      pending.push(item);
    }
    return pending;
  }

  try {
    await requireCurrent(true);
    await checkSave();
    await fs.mkdir(path.join(root, folder), { mode: 0o700 });
    folderId = await directoryId(root, folder);
    let total = 0;
    for (const target of targets) {
      const bytes = await verified(target.file, target.stamp, target.sha256);
      total += bytes.length;
      if (total > MAX_ZIP_TOTAL_BYTES) throw new Error('ui.mods.limit');
      await checkSave();
      const backup = folder + '/' + copies.length + '.bin';
      await checkFolder();
      const stamp = await createRemovalFile(root, backup, bytes);
      copies.push({ target, backup, stamp });
    }
    await requireCurrent(true);
    await progress.note(['staged', copies.map(copy => fingerprint(copy.stamp)), fingerprint(folderId)]);
    // Copying large archives can take long enough for a later mod to
    // change. Confirm the remaining selection before the first unlink.
    await afterStaging?.();
    for (const [index, copy] of copies.entries()) {
      await progress.note(['start', index]);
      try {
        await apply(copy);
        await progress.note(['done', index, copy.published ? fingerprint(copy.published) : null]);
      }
      catch (error) {
        const result = (error as { rollbackResult?: { status: string; attempted: number } })?.rollbackResult;
        if (result?.status === 'partial') copy.uncertain = true;
        if (result?.status === 'complete' && result.attempted > 0) innerRestored = true;
        throw error;
      }
    }
    for (const copy of copies) {
      const original = copy.target.original;
      if (original) await checkFile(original.source, original.stamp);
      await checkCompleted(copy);
    }
    await progress.note(['receipt']);
    await checkSave();
    await requireCurrent(true);
    await checkSave();
    if (!await receiptUnchanged()) throw stale();
    await fs.unlink(receiptFile);
    committed = true;
    await progress.note(['committed']);
    recorded = true;
    return;
  } catch (error) {
    // Once the receipt is gone the file changes are final. Losing the
    // last progress write must not reinstall an unowned plugin.
    if (committed) return;
    await progress.note(['rollback']).catch(() => {});
    const pending = await rollback();
    if (pending.length || error instanceof Conflict) return pending;
    if (error instanceof Error && (innerRestored || copies.some(copy => copy.changed))) {
      Object.assign(error, { modRemovalRolledBack: true });
    }
    throw error;
  } finally {
    // Never recursively remove a directory or discard unexpected contents.
    // Cleanup after the receipt commit must not trigger another rollback.
    try {
      if (!committed || recorded) {
        for (const copy of copies) {
          if (copy.retain) continue;
          try {
            await progress.check();
            await checkFolder();
            await checkFile(copy.backup, copy.stamp);
            await fs.unlink(path.join(root, copy.backup));
          } catch { /* leave unverified or busy files alone */ }
        }
        let cleared = false;
        try {
          await progress.check();
          await checkFolder();
          await fs.rmdir(path.join(root, folder));
          cleared = true;
        } catch { /* keep non-empty folders */ }
        if (!committed || cleared) await progress.close().catch(() => {});
      }
    } finally {
      progress.release();
    }
  }
}
