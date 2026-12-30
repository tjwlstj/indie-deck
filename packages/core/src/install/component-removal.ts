import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import type { InstallReceipt, ReceiptEntry } from '../types.ts';
import { xunityLayouts } from '../config/xunity-paths.ts';
import { inspectModPath, readModBytes } from '../mods/target.ts';
import { BACKUP_DIR, RECEIPT_DIR, pruneEmptyDirs, receiptStoragePath, type UninstallResult } from './apply.ts';
import { reservedModPaths } from './mod-removal.ts';
import { recordedHere } from './receipt-guard.ts';
import { Blocked, checkSlot, observeFiles, type Slot } from './removal-review.ts';
import { restoreVerifiedPreimage } from './transaction.ts';
import { MAX_ZIP_SOURCE_BYTES } from './unzip.ts';

const key = (file: string) => file.normalize('NFC').toUpperCase().toLowerCase();
const hash = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
const restoreLimit = (file: string) => /\.ini$/i.test(file) ? 32 * 1024 * 1024 : MAX_ZIP_SOURCE_BYTES;
type Claim = { record: InstallReceipt; entry: ReceiptEntry };
interface Step {
  file: Slot;
  action: 'missing' | 'remove' | 'restore' | 'already-original';
  original?: { backup: Slot; digest: string; current: string };
}

export interface ComponentPlan {
  steps: Step[];
  slots: Slot[];
  backups: string[];
}

// The only allowed pair on a shared path is the exact XUnity configuration
// that a standalone font changed after the translator created it. A name or
// a matching hash alone cannot establish either the order or the ownership.
function overlayClaims(records: InstallReceipt[], selected: Set<InstallReceipt>, claims: Claim[]) {
  const font = claims.find(c => c.record.kind === 'font');
  const translator = claims.find(c => c.record.kind === 'translator');
  if (claims.length !== 2 || !font || !translator || !selected.has(font.record) ||
      !recordedHere(font.record) || !recordedHere(translator.record) ||
      font.record.id === translator.record.id ||
      records.filter(r => r.kind === 'font').length !== 1 ||
      records.filter(r => r.kind === 'translator').length !== 1 ||
      translator.record.componentId !== 'xunity-autotranslator' ||
      !font.record.variantId || font.record.variantId !== translator.record.variantId ||
      !(Date.parse(translator.record.installedAt) <= Date.parse(font.record.installedAt)) ||
      font.record.entries.filter(e => e.operation !== 'create').length !== 1 ||
      font.entry.operation !== 'modify' || translator.entry.operation !== 'create' ||
      translator.entry.path !== font.entry.path ||
      !xunityLayouts.some(layout => layout.variants.includes(font.record.variantId!) &&
        layout.config === font.entry.path)) return;
  return { font, translator };
}

function ownership(records: InstallReceipt[], selected: Set<InstallReceipt>) {
  const modOwns = reservedModPaths(records);
  const claims = new Map<string, Claim[]>();
  const parents = new Set<string>();
  function add(file: string, claim: Claim) {
    const name = key(file);
    const group = claims.get(name) ?? [];
    group.push(claim);
    claims.set(name, group);
    for (let i = name.indexOf('/'); i >= 0; i = name.indexOf('/', i + 1)) parents.add(name.slice(0, i));
  }
  for (const record of records) {
    for (const entry of record.entries) {
      add(entry.path, { record, entry });
      if (entry.backup) add(entry.backup, { record, entry });
    }
  }
  return (record: InstallReceipt, entry: ReceiptEntry) => {
    if (modOwns(entry.path)) throw new Blocked(record, 'ownership');
    for (const file of [entry.path, entry.backup]) {
      if (!file) continue;
      const name = key(file);
      if (parents.has(name)) throw new Blocked(record, 'ownership');
      for (let i = name.indexOf('/'); i >= 0; i = name.indexOf('/', i + 1)) {
        if (claims.has(name.slice(0, i))) throw new Blocked(record, 'ownership');
      }
      if (file === entry.backup && claims.get(name)!.length !== 1) throw new Blocked(record, 'ownership');
    }
    const group = claims.get(key(entry.path))!;
    if (group.length === 1) return;
    const pair = overlayClaims(records, selected, group);
    if (!pair) throw new Blocked(record, 'ownership');
    return pair;
  };
}

// Review ordinary components once in removal order. In a preview the
// translator consumes the verified predecessor of the font INI. On disk it
// can consume only the exact file we published, identified by the shared slot.
export async function reviewComponents(root: string, records: InstallReceipt[], selected: InstallReceipt[],
  reviewed: Map<InstallReceipt, Slot[]>, plans: Map<InstallReceipt, ComponentPlan>) {
  const components = selected.filter(record => record.kind !== 'mod');
  if (!components.length) return;
  const owner = ownership(records, new Set(selected));
  const overlays = new Map<ReceiptEntry, Slot>();
  for (const record of components) {
    const plan: ComponentPlan = { steps: [], slots: [], backups: [] };
    plans.set(record, plan);
    reviewed.set(record, plan.slots);
    const observe = observeFiles(root, record, plan.slots);
    for (const entry of record.entries) {
      const pair = owner(record, entry);
      const prior = overlays.get(entry);
      if (prior) {
        plan.slots.push(prior);
        plan.steps.push({ file: prior, action: 'remove' });
        continue;
      }
      const snapshot = entry.operation === 'snapshot';
      const limit = restoreLimit(entry.path);
      const start = plan.slots.length;
      let state: string;
      try {
        state = await observe(entry.path, false, snapshot, limit);
      } catch (error) {
        // A previous interrupted attempt may already have deleted a created
        // file. A missing original, snapshot or backup is a different case.
        if (error instanceof Error && error.message === 'ui.mods.limit') throw new Blocked(record, 'limit');
        if (!(error instanceof Blocked)) throw new Blocked(record, 'changed', undefined, entry.path);
        if (error.reason !== 'missing' || entry.operation !== 'create') throw error;
        const file: Slot = [entry.path, false, undefined];
        plan.slots.push(file);
        plan.steps.push({ file, action: 'missing' });
        continue;
      }
      const file = plan.slots[start]!;
      if (entry.operation === 'create') {
        if (state !== entry.sha256) throw new Blocked(record, 'changed', undefined, entry.path);
        plan.steps.push({ file, action: 'remove' });
        continue;
      }

      const backup = entry.backup!;
      const at = plan.slots.length;
      let digest: string;
      try { digest = await observe(backup, true, snapshot, limit); }
      catch (error) {
        if (error instanceof Error && error.message === 'ui.mods.limit') throw new Blocked(record, 'limit');
        if (error instanceof Blocked) throw error;
        throw new Blocked(record, 'backup');
      }
      plan.backups.push(backup);
      if (entry.backupSha256 && entry.backupSha256 !== digest) throw new Blocked(record, 'backup', undefined, backup);
      if (pair) {
        if (pair.font.entry !== entry) throw new Blocked(record, 'ownership');
        if (digest !== pair.translator.entry.sha256) throw new Blocked(record, 'backup', undefined, backup);
        overlays.set(pair.translator.entry, file);
      } else if (!snapshot && !entry.backupSha256) {
        // An unverified legacy copy is not evidence of the displaced
        // original. Only the exact cross-receipt match above can prove it.
        throw new Blocked(record, 'backup');
      }
      // A retry can encounter an INI already restored before a later write
      // failed. This is a no-op only if an independent hash confirms it.
      if (state === digest) {
        plan.steps.push({ file, action: 'already-original' });
      } else {
        if (snapshot || state !== entry.sha256) throw new Blocked(record, 'changed', undefined, entry.path);
        plan.steps.push({ file, action: 'restore', original: { backup: plan.slots[at]!, digest, current: state } });
      }
    }
    plan.steps.reverse();
  }
}

export function componentResult(): UninstallResult {
  return { removed: [], restored: [], missing: [], keptModified: [] };
}

// Never rewrite a partly processed receipt. Keep all of its original evidence
// on failure so that a fresh review can distinguish removed files from edits.
export async function removeComponent(root: string, record: InstallReceipt, plan: ComponentPlan,
  result: UninstallResult, dryRun: boolean, beforeWrite: (receipt: boolean) => Promise<void>) {
  const receipt = receiptStoragePath(root, record);
  for (const step of plan.steps) {
    const { file, action, original } = step;
    const relative = file[0], target = path.join(root, relative);
    if (action === 'missing') {
      result.missing.push(relative);
      continue;
    }
    if (action === 'already-original') {
      result.restored.push(relative);
      continue;
    }
    if (dryRun) {
      (original ? result.restored : result.removed).push(relative);
      continue;
    }
    const verify = async () => {
      await beforeWrite(false);
      if (original) await checkSlot(root, record, original.backup);
      await checkSlot(root, record, file);
    };
    if (!original) {
      await verify();
      await fs.rm(target);
      result.removed.push(relative);
      file[2] = undefined;
      continue;
    }

    const current = await readModBytes(root, relative, restoreLimit(relative));
    const prior = await readModBytes(root, original.backup[0], restoreLimit(relative));
    if (hash(current) !== original.current || hash(prior) !== original.digest) throw new Blocked(record, 'stale');
    await verify();
    const published = await restoreVerifiedPreimage(target, prior, {
      current, receipt, backup: path.join(root, original.backup[0]), beforePublish: verify,
    });
    result.restored.push(relative);
    const stamp = await inspectModPath(root, relative, false);
    const actual = await fs.lstat(target, { bigint: true });
    if (!stamp || actual.dev !== published.dev || actual.ino !== published.ino ||
        hash(await readModBytes(root, relative, restoreLimit(relative))) !== original.digest) throw new Blocked(record, 'stale');
    file[2] = stamp;
  }
  if (!dryRun) {
    await beforeWrite(true);
    await fs.rm(receipt);
    await pruneEmptyDirs(root, [...result.removed, RECEIPT_DIR + '/x', BACKUP_DIR + '/x']);
  }
}
