import path from 'node:path';
import type { InstallReceipt } from '../types.ts';
import { pendingGameOperation, pendingOutsideRemoval } from './pending-operation.ts';
import { uninstallReceipt, type UninstallResult } from './apply.ts';
import { componentResult, removeComponent, reviewComponents, type ComponentPlan } from './component-removal.ts';
import {
  assertModOwnership, isManagedModPath, MissingFile, ModBackupMismatch, ModRemovalConflict, planRemoval,
} from './mod-removal.ts';
import { currentRemovalFingerprints, readSafeRemovalReceipts, removalReceiptFingerprint } from './receipt-guard.ts';
import { Blocked, checkSlot, observeFiles, type Reason, type RemovalBatchResult, type RemovalItem, type Slot } from './removal-review.ts';
import { MAX_ZIP_SOURCE_BYTES } from './unzip.ts';

export type { RemovalItem, RemovalStop, RemovalBatchResult } from './removal-review.ts';
type RunOptions = { dryRun?: boolean; onStep?: (item: RemovalItem, index: number) => void | Promise<void> };
const label = ({ kind, componentId }: RemovalItem): RemovalItem => ({ kind, componentId });
const nameOf = (r: RemovalItem) => r.kind + '-' + r.componentId + '.json';
const rank = (r: RemovalItem) => r.kind === 'mod' ? 0 : r.kind === 'font' ? 1 : 2;
const markers = new Set<Reason>(['pending', 'switch', 'saving']);

async function checkMarkers(root: string, item: InstallReceipt, insideJournal = false) {
  const reason = insideJournal ? await pendingOutsideRemoval(root) : await pendingGameOperation(root);
  if (reason) throw new Blocked(item, reason);
}

// Older mods outside loader directories use the ordinary receipt writer.
// Its dry run can report keptModified without receiptRetained. Verify both
// sides here and bind even a matching snapshot to the observed file IDs.
async function ordinarySlots(root: string, record: InstallReceipt): Promise<Slot[]> {
  const slots: Slot[] = [];
  const observe = observeFiles(root, record, slots);
  for (const entry of record.entries) {
    const snapshot = entry.operation === 'snapshot';
    // The verified original writer has a smaller bound than the mod journal.
    const limit = entry.operation === 'modify' ? 32 * 1024 * 1024 : MAX_ZIP_SOURCE_BYTES;
    const current = await observe(entry.path, false, snapshot, limit);
    if (!snapshot && current !== entry.sha256) throw new Blocked(record, 'changed');
    if (entry.operation !== 'create') {
      if (!entry.backup || (!snapshot && !entry.backupSha256)) throw new Blocked(record, 'backup');
      const original = await observe(entry.backup, true, snapshot, limit);
      if (snapshot && current !== original) throw new Blocked(record, 'changed');
      if (!snapshot && original !== entry.backupSha256) throw new Blocked(record, 'backup');
    }
  }
  return slots;
}

async function reviewMod(root: string, record: InstallReceipt, all: InstallReceipt[]) {
  try { assertModOwnership(record, all); } catch { throw new Blocked(record, 'ownership'); }
  const managed = record.entries.filter(e => isManagedModPath(e.path)).length;
  if (!record.entries.length || (managed && managed !== record.entries.length)) throw new Blocked(record, 'unsupported');
  try {
    if (!managed) return await ordinarySlots(root, record);
    const slots: Slot[] = [];
    for (const step of await planRemoval(root, record)) {
      slots.push([step.file, false, step.stamp]);
      if (step.original) slots.push([step.original.source, false, step.original.stamp]);
      if (step.sibling) slots.push([step.sibling, false, undefined]);
      for (const dir of step.directories) slots.push([dir, true, undefined]);
    }
    return slots;
  } catch (error) {
    if (error instanceof Blocked) throw error;
    if (error instanceof MissingFile) throw new Blocked(record, 'missing', error.message);
    if (error instanceof ModBackupMismatch) throw new Blocked(record, 'backup');
    if (error instanceof ModRemovalConflict) throw new Blocked(record, 'conflict');
    if (error instanceof Error && error.message === 'ui.mods.limit') throw new Blocked(record, 'limit');
    throw new Blocked(record, 'changed');
  }
}

function stopped(selected: InstallReceipt[], results: RemovalBatchResult['results'], error: Blocked,
  index: number, executing: boolean, plans: Map<InstallReceipt, ComponentPlan>, partial?: UninstallResult): RemovalBatchResult {
  const { reason, record, missing, modified } = error;
  const completed = index;
  if (record.kind !== 'mod' && (partial || !markers.has(reason))) {
    const row = partial ?? componentResult();
    if (missing && !row.missing.includes(missing)) row.missing.push(missing);
    if (modified) row.keptModified.push(modified);
    const backups = plans.get(record)?.backups;
    results.push({ receipt: record.componentId, ...row, receiptRetained: true,
      ...(backups?.length && { preservedBackups: backups }) });
  } else if (!executing && !markers.has(reason)) {
    results.push({ receipt: record.componentId, receiptRetained: true, removed: [], restored: [],
      missing: missing ? [missing] : [], keptModified: record.entries.map(e => e.path).filter(p => p !== missing) });
  }
  return { results, stop: {
    phase: executing || index ? 'execution' : 'preflight', reason, item: label(record), completed,
    untouched: selected.slice(index).filter(item => item !== record).map(label),
  } };
}

/** Prepare an immutable selection, keeping receipt data and file evidence in
 * this closure. A later CLI invocation always obtains its own review. */
export async function prepareRemovalBatch(gameRoot: string, protectedPaths: string[],
  options: { component?: string; recoveryHome?: string } = {}) {
  const root = path.resolve(gameRoot), protectedFiles = [...protectedPaths];
  const { component, recoveryHome } = options;
  const fingerprints = new Map<string, string>();
  const all = await readSafeRemovalReceipts(root, protectedFiles, undefined, undefined, fingerprints);
  const selected = all.filter(r => component === undefined || r.componentId === component || r.kind === component)
    .sort((a, b) => rank(a) - rank(b));
  const reviewed = new Map<InstallReceipt, Slot[]>();
  const plans = new Map<InstallReceipt, ComponentPlan>();
  const first = selected[0];
  let blocked: Blocked | undefined;
  if (first) {
    try {
      await checkMarkers(root, first);
      for (const record of selected) {
        if (record.kind !== 'mod') break;
        reviewed.set(record, await reviewMod(root, record, all));
      }
      await reviewComponents(root, all, selected, reviewed, plans);
    } catch (error) {
      if (!(error instanceof Blocked)) throw error;
      blocked = error;
    }
  }

  async function checkSlots() {
    for (const [record, slots] of reviewed) {
      for (const slot of slots) await checkSlot(root, record, slot);
    }
  }
  async function checkReceipts(item: InstallReceipt) {
    let now: Map<string, string>;
    try { now = await currentRemovalFingerprints(root); }
    catch { throw new Blocked(item, 'stale'); }
    for (const [name, digest] of fingerprints) {
      if (now.get(name) !== digest) {
        throw new Blocked(selected.find(r => nameOf(r) === name) ?? item, 'stale');
      }
    }
    if (now.size !== fingerprints.size) throw new Blocked(item, 'stale');
  }
  async function recheck(item: InstallReceipt) {
    await checkMarkers(root, item);
    await checkSlots();
    await checkReceipts(item);
    await checkMarkers(root, item);
  }

  let used = false;
  return {
    available: all.map(label), selected: selected.map(label),
    async run({ dryRun = false, onStep }: RunOptions = {}): Promise<RemovalBatchResult> {
      if (used) throw new Error('ui.mods.stale');
      used = true;
      const results: RemovalBatchResult['results'] = [];
      if (blocked) return stopped(selected, results, blocked, 0, false, plans);
      const halt = (error: Blocked, index: number, executing = false, partial?: UninstallResult) => dryRun
        ? stopped(selected, [], error, 0, false, plans)
        : stopped(selected, results, error, index, executing, plans, partial);
      if (first) {
        try { await recheck(first); }
        catch (error) {
          if (error instanceof Blocked) return halt(error, 0);
          throw error;
        }
      }
      for (const [index, record] of selected.entries()) {
        let staged = false;
        let partial: UninstallResult | undefined;
        const stop = (reason: Reason) => halt(new Blocked(record, reason), index, true, partial);
        try {
          await onStep?.(label(record), index);
          if (onStep || index > 0) await recheck(record);
          if (record.kind === 'mod') {
            const row = await uninstallReceipt(record, {
              root, recoveryHome, dryRun,
              beforeModWrite: async inJournal => {
                if (!inJournal) return recheck(record);
                staged = true;
                await checkSlots();
                await checkMarkers(root, record, true);
              },
            });
            results.push({ receipt: record.componentId, ...row });
            if (row.receiptRetained) return stop(row.recoveryFiles?.length ? 'recovery' : 'stale');
          } else {
            partial = componentResult();
            await removeComponent(root, record, plans.get(record)!, partial, dryRun, async receipt => {
              if (receipt) await checkSlots();
              await checkMarkers(root, record);
              await checkReceipts(record);
              await checkMarkers(root, record);
              if (receipt) {
                // Another owner is read after this receipt in the set check.
                // Rebind the name immediately before removing the receipt.
                const name = nameOf(record);
                const latest = await removalReceiptFingerprint(root, name).catch(() => undefined);
                if (!latest || latest !== fingerprints.get(name)) throw new Blocked(record, 'stale');
              }
              staged = true;
            });
            results.push({ receipt: record.componentId, ...partial });
          }
          if (!dryRun) {
            fingerprints.delete(nameOf(record));
            reviewed.delete(record);
          }
        } catch (error) {
          if (error instanceof Blocked) {
            // A later owner's change can interrupt a partially written record.
            // Attribute that partial work only to its own receipt.
            if (partial && staged && error.record !== record) return stop(error.reason);
            return halt(error, index, staged, error.record === record && staged ? partial : undefined);
          }
          if (error instanceof Error && error.message === 'ui.mods.removalPending') return stop('pending');
          if (error instanceof Error && 'modRemovalRolledBack' in error && error.modRemovalRolledBack) return stop('rolled-back');
          return stop('failed');
        }
      }
      // Never return an earlier successful prediction if a later dry run
      // observed a different selection or changed file.
      if (dryRun && first) {
        try { await recheck(first); }
        catch (error) {
          if (error instanceof Blocked) return halt(error, 0);
          throw error;
        }
      }
      return { results };
    },
  };
}
