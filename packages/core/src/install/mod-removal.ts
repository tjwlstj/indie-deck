import { createHash } from 'node:crypto';
import path from 'node:path';
import type { InstallReceipt, ReceiptEntry } from '../types.ts';
import { inspectModPath, readModBytes } from '../mods/target.ts';
import { requireFreeModTargets } from '../mods/install-record.ts';
import type { UninstallResult } from './apply.ts';
import { readSafeRemovalReceipts } from './receipt-guard.ts';
import { removeModFiles, type RemovalTarget } from './mod-removal-journal.ts';
import { requireNoModRemoval } from './mod-removal-record.ts';
import { defaultDataDir } from './download.ts';
import { MAX_ZIP_SOURCE_BYTES, MAX_ZIP_TOTAL_BYTES } from './unzip.ts';

const key = (p: string) => p.replace(/\\/g, '/').normalize('NFC').toUpperCase().toLowerCase();
const supported = (p: string) => /^(?:bepinex\/plugins|gdweave\/mods|mods)(?:\.disabled)?(?:\/|$)/.test(key(p));
const hash = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
const changed = () => new Error('ui.mods.stale');
export const isManagedModPath = supported;

/** Bind a displaced original to the exact bytes reviewed before installation.
 * Hash just the supported mod payloads, never a shared registry or its data. */
export async function originalModHashes(root: string, files: readonly string[]) {
  const originals = new Map<string, string>();
  for (const file of files) {
    if (supported(file)) originals.set(file, hash(await readModBytes(root, file, MAX_ZIP_SOURCE_BYTES)));
  }
  return originals;
}

export async function bindModBackups(root: string, entries: ReceiptEntry[], originals: Map<string, string>) {
  for (const entry of entries) {
    if (!supported(entry.path)) continue;
    const expected = originals.get(entry.path);
    if (!expected && entry.operation === 'create') continue;
    if (!expected || entry.operation !== 'modify' || !entry.backup) throw changed();
    // This is also the transaction's journal entry. Bind it before checking
    // the backup so that rollback cannot use a substituted preimage.
    entry.backupSha256 = expected;
    if (hash(await readModBytes(root, entry.backup, MAX_ZIP_SOURCE_BYTES)) !== expected) throw changed();
  }
}

interface Location {
  active: string;
  parked?: string;
  activeDir?: string;
  parkedDir?: string;
}

/** Receipts retain canonical paths. Limit alternate lookups to explicit
 * loader locations. Never search by basename or infer a move from a hash. */
export function modRemovalLocation(file: string): Location {
  const match = /^(BepInEx\/plugins|GDWeave\/mods|Mods)\/([^/]+)(\/.+)?$/i.exec(file);
  if (!match) throw changed();
  const [, host, name, tail] = match;
  if (!tail) {
    if (/\.disabled$/i.test(name!)) throw changed();
    return /\.dll$/i.test(name!) && key(host!) !== 'gdweave/mods'
      ? { active: file, parked: file + '.disabled' } : { active: file };
  }
  if (key(host!) === 'mods') return { active: file };
  const activeDir = host + '/' + name, parkedDir = host + '.disabled/' + name;
  return { active: file, parked: parkedDir + tail, activeDir, parkedDir };
}

// Reserve the top-level plugin too, including claims on currently absent
// files. Use the same conservative case/Unicode comparison as install review.
function slot(file: string) {
  return key(file).replace(/^((?:bepinex\/plugins|gdweave\/mods))\.disabled\//, '$1/')
    .replace(/^(bepinex\/plugins|gdweave\/mods|mods)\/([^/]+).*/, '$1/$2')
    .replace(/\.dll\.disabled$/, '.dll');
}

function identity(receipt: InstallReceipt) {
  return JSON.stringify([receipt.id, receipt.kind, receipt.componentId, receipt.installedAt, receipt.version,
    receipt.entries.map(e => [e.operation, e.path.replace(/\\/g, '/'), e.sha256?.toLowerCase(),
      e.backup?.replace(/\\/g, '/'), e.backupSha256?.toLowerCase()])]);
}

async function readOwnership(root: string, expected: InstallReceipt) {
  const evidence = createHash('sha256'), remaining = createHash('sha256');
  const records = await readSafeRemovalReceipts(root, [], evidence,
    { omit: 'mod-' + expected.componentId + '.json', hash: remaining });
  const record = records.find(r => r.kind === 'mod' && r.componentId === expected.componentId);
  if (!record || identity(record) !== identity(expected)) throw changed();
  assertModOwnership(record, records);
  return { record, stamp: evidence.digest('hex'), after: remaining.digest('hex'), otherReceipts: records.filter(r => r !== record)
    .map(r => '.indiedeck/receipts/' + r.kind + '-' + r.componentId + '.json') };
}

// A snapshot can claim a directory containing another owner's files. Compare
// whole path segments and also reserve disabled aliases at the plugin level.
function claims() {
  const paths = new Set<string>(), parents = new Set<string>();
  function add(file: string) {
    paths.add(file);
    for (let i = file.indexOf('/'); i >= 0; i = file.indexOf('/', i + 1)) parents.add(file.slice(0, i));
  }
  function overlaps(file: string) {
    if (paths.has(file) || parents.has(file)) return true;
    for (let i = file.indexOf('/'); i >= 0; i = file.indexOf('/', i + 1)) {
      if (paths.has(file.slice(0, i))) return true;
    }
    return false;
  }
  return { add, overlaps };
}

// A selected non-mod must also respect a parked mod's alternate locations.
export function reservedModPaths(records: InstallReceipt[]) {
  const claimed = claims();
  for (const record of records) {
    if (record.kind === 'mod') for (const entry of record.entries) claimed.add(slot(entry.path));
  }
  return (file: string) => claimed.overlaps(slot(file));
}

export function assertModOwnership(record: InstallReceipt, records: InstallReceipt[]) {
  const other = claims(), backups = claims();
  for (const r of records) {
    if (r !== record) for (const e of r.entries) {
      other.add(slot(e.path));
      if (e.backup) backups.add(key(e.backup));
    }
  }
  const seen = claims();
  for (const entry of record.entries) {
    if (other.overlaps(slot(entry.path)) || seen.overlaps(key(entry.path))) throw changed();
    if (entry.backup) {
      if (backups.overlaps(key(entry.backup))) throw changed();
      backups.add(key(entry.backup));
    }
    seen.add(key(entry.path));
  }
}

// A directory stamp catches new claims but not edits to existing receipts.
// Compare all admitted files between unlinks without reparsing every entry
// in a large archive. Full receipt content is checked at both boundaries.
async function otherOwnership(root: string, others: string[]) {
  const dir = await inspectModPath(root, '.indiedeck/receipts', true);
  if (!dir) throw changed();
  const stamps = await Promise.all(others.map(file => inspectModPath(root, file, false)));
  if (stamps.some(stamp => !stamp)) throw changed();
  return JSON.stringify([dir, stamps]);
}

export class MissingFile extends Error {}
export class ModRemovalConflict extends Error {}
export class ModBackupMismatch extends Error {}

export async function planRemoval(root: string, record: InstallReceipt) {
  const steps: RemovalTarget[] = [];
  let total = 0;
  for (const entry of record.entries) {
    const { active, parked, activeDir, parkedDir } = modRemovalLocation(entry.path);
    if (!entry.sha256 || entry.operation === 'snapshot') throw changed();
    if (activeDir && parkedDir && await inspectModPath(root, activeDir, true) &&
        await inspectModPath(root, parkedDir, true)) throw new ModRemovalConflict();
    const current = await inspectModPath(root, active, false);
    const inactive = parked && await inspectModPath(root, parked, false);
    if (!current && !inactive) throw new MissingFile(active);
    if (current && inactive) throw new ModRemovalConflict();
    // A second version of BepInEx can also use a suffixed directory. Its
    // presence prevents attribution of an otherwise plausible parked copy.
    if (inactive && activeDir && key(activeDir).startsWith('bepinex/plugins/') &&
        await inspectModPath(root, activeDir + '.disabled', true)) throw new ModRemovalConflict();
    const file = current ? active : parked!;
    const sibling = current ? parked : active;
    const payload = await readModBytes(root, file, MAX_ZIP_SOURCE_BYTES);
    total += payload.length;
    if (total > MAX_ZIP_TOTAL_BYTES) throw new Error('ui.mods.limit');
    if (hash(payload) !== entry.sha256) throw changed();
    const step: RemovalTarget = { active, file, stamp: (current || inactive)!, sha256: entry.sha256, sibling, directories: [] };
    if (activeDir && parkedDir) {
      step.directories.push(current ? parkedDir : activeDir);
      if (inactive && key(activeDir).startsWith('bepinex/plugins/')) step.directories.push(activeDir + '.disabled');
    }
    if (entry.operation === 'modify') {
      if (!entry.backup || !entry.backupSha256) throw new ModBackupMismatch();
      const stamp = await inspectModPath(root, entry.backup, false);
      if (!stamp || hash(await readModBytes(root, entry.backup, MAX_ZIP_SOURCE_BYTES)) !== entry.backupSha256) {
        throw new ModBackupMismatch();
      }
      step.original = { active, source: entry.backup, stamp, sha256: entry.backupSha256 };
    }
    steps.push(step);
  }
  return steps;
}

/** A changed, ambiguous or absent plugin is a reason to keep its receipt,
 * even for force. Do not partially clean an archive on a failed preflight. */
export async function removeRecordedMods(root: string, receipt: InstallReceipt, receiptFile: string,
  dryRun: boolean, home = defaultDataDir(), beforeWrite?: (staged: boolean) => Promise<void>): Promise<UninstallResult | undefined> {
  if (receipt.kind !== 'mod' || !receipt.entries.some(e => supported(path.posix.normalize(e.path.replace(/\\/g, '/'))))) return;
  if (!dryRun) await requireNoModRemoval(root);
  const result: UninstallResult = { removed: [], restored: [], missing: [], keptModified: [] };
  const retained = () => ({ ...result, receiptRetained: true, keptModified: receipt.entries.map(e => e.path) });
  const receiptRel = path.relative(root, receiptFile);
  await requireFreeModTargets(root, [receiptRel, ...receipt.entries.map(e => e.path)]);
  let steps: RemovalTarget[], receiptStamp: string | undefined, ownership: string, after: string;
  let otherReceipts: string[], otherStamp: string;
  try {
    receiptStamp = await inspectModPath(root, receiptRel, false);
    if (!receiptStamp) return retained();
    const admitted = await readOwnership(root, receipt);
    const { stamp, record } = admitted;
    ownership = stamp;
    after = admitted.after;
    otherReceipts = admitted.otherReceipts;
    otherStamp = await otherOwnership(root, otherReceipts);
    steps = await planRemoval(root, record);
    if ((await readOwnership(root, receipt)).stamp !== stamp) return retained();
  } catch (error) {
    if (error instanceof MissingFile) {
      return { ...retained(), missing: [error.message],
        keptModified: receipt.entries.map(e => e.path).filter(file => file !== error.message) };
    }
    return retained();
  }

  const unchanged = async () => await inspectModPath(root, receiptRel, false) === receiptStamp &&
    await otherOwnership(root, otherReceipts) === otherStamp;
  if (dryRun) {
    for (const step of steps) {
      if (await inspectModPath(root, step.file, false) !== step.stamp ||
          (step.sibling && await inspectModPath(root, step.sibling, false)) ||
          (step.original && await inspectModPath(root, step.original.source, false) !== step.original.stamp)) return retained();
      for (const dir of step.directories) if (await inspectModPath(root, dir, true)) return retained();
    }
    if (!await unchanged()) return retained();
  } else {
    await beforeWrite?.(false);
    const pending = await removeModFiles(root, steps, receiptFile, { home, ownership, after }, unchanged,
      async () => (await readOwnership(root, receipt)).stamp === ownership, beforeWrite && (() => beforeWrite(true)));
    if (pending) {
      if (!pending.length) return retained();
      const unresolved = new Set(pending.map(item => item.path));
      return { ...result, receiptRetained: true, recoveryFiles: pending,
        keptModified: steps.filter(step => !unresolved.has(step.file)).map(step => step.file) };
    }
  }
  for (const { file, original } of steps) {
    if (original) result.restored.push(original.active);
    if (file !== original?.active) result.removed.push(file);
  }
  return result;
}
