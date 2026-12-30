import { createHash } from 'node:crypto';
import path from 'node:path';
import { requireNoModSwitch } from '../mods/switch-guard.ts';
import { inspectModPath, readModBytes } from '../mods/target.ts';
import { digest } from '../util/game-record.ts';
import { defaultDataDir } from './download.ts';
import { isSafeReceiptComponentId } from './apply.ts';
import { reviewModRemovalCopies, type ModRemovalReview } from './mod-recovery-review.ts';
import { modRemovalLocation } from './mod-removal.ts';
import { openRemovalRecord, removalOwner, type RemovalPlan } from './mod-removal-record.ts';
import {
  cleanupOwner, cleanupRemoval, readCleanupHistory, verifyCleanupPrefix,
  type CleanupHistory, type CleanupWork,
} from './mod-removal-cleanup.ts';
import { inspectTemporaryFolders, Occupied } from './mod-restore-folders.ts';
import { readRestoreHistory, type RestoreHistory } from './mod-restore-history.ts';
import { folderHash, maxAttempts } from './mod-removal-ticket.ts';
import {
  inspectRestoreSources, restoreRemoval, withinWithdrawalBudget,
  type BeforeRestore, type RestoreStep, type RestoreWork,
} from './mod-removal-restore.ts';
import { readSafeRemovalReceipts } from './receipt-guard.ts';

export interface ModRemovalProgress {
  phase: 'ready' | 'removing' | 'receipt' | 'cleanup' | 'uncertain';
}

type Hold = 'busy' | 'unknown' | 'legacy' | 'uncertain' | 'switch' | 'conflict' | 'limit';
type Restore = {
  path: string; replace: boolean; remove?: string; alreadyRestored?: true; directories?: string[];
};
export type ModRemovalPreview = { action: 'hold'; reason: Hold } | {
  action: 'keep' | 'cleanup' | 'restore'; copies: number; retained: number; files: Restore[]; canRestore?: true; includesOriginals?: true;
};
export type ModRemovalState = ModRemovalReview & { progress?: ModRemovalProgress; preview?: ModRemovalPreview };
type Examination = {
  review: ModRemovalState; revision?: string; evidence?: string; work?: CleanupWork;
  restore?: RestoreWork; restoration?: RestoreHistory;
};

function vacant(value: unknown) {
  if (value) throw new Occupied();
}
function displayPath(file: string) {
  // The same relative path must be safe to render in plain terminal output.
  return !/[\\\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/.test(file);
}

function requireMatch(ok: unknown): asserts ok {
  if (!ok) throw new Error('ui.mods.removalPending');
}
const hash = (value: unknown): value is string => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);

// Only one prefix of the writer's sequence is admissible. A rollback or a
// torn last line cannot prove either the installed or the restored state.
function cursor(plan: RemovalPlan, events: string) {
  const { items } = plan;
  if (Array.isArray(items) && items.length > 2048) throw new Error('ui.mods.limit');
  requireMatch(Array.isArray(items) && items.length > 0 &&
    typeof plan.receipt === 'string' && plan.receipt.startsWith('mod-') &&
    plan.receipt.endsWith('.json') && isSafeReceiptComponentId(plan.receipt.slice(4, -5)) &&
    hash(plan.ownership) && hash(plan.after) && events.endsWith('\n'));
  const lines = events.slice(0, -1).split('\n');
  requireMatch(lines.length <= 3 + items.length * 2);
  const staged = JSON.parse(lines[0]!);
  requireMatch(Array.isArray(staged) && (staged.length === 2 ||
    (staged.length === 4 && hash(staged[2]) && hash(staged[3]))) && staged[0] === 'staged' &&
    Array.isArray(staged[1]) && staged[1].length === items.length && staged[1].every(hash));
  const copies: string[] = staged[1];
  const done: (string | null)[] = [];
  let pos = 1, started = false;
  for (const [i, item] of items.entries()) {
    if (pos === lines.length) break;
    requireMatch(lines[pos++] === JSON.stringify(['start', i]));
    started = true;
    if (pos === lines.length) break;
    const entry = JSON.parse(lines[pos++]!);
    requireMatch(Array.isArray(entry) && entry.length === 3 && entry[0] === 'done' && entry[1] === i &&
      (item.original ? hash(entry[2]) : entry[2] === null));
    done.push(entry[2]);
    started = false;
  }
  const receipt = pos < lines.length;
  if (receipt) requireMatch(lines[pos++] === '["receipt"]');
  const committed = pos < lines.length;
  if (committed) requireMatch(lines[pos++] === '["committed"]');
  requireMatch(pos === lines.length);
  return { copies, done, started, receipt, committed, folderId: staged[2] as string | undefined,
    markerHash: staged[3] as string | undefined };
}

async function ownership(root: string, plan: RemovalPlan) {
  requireMatch(await inspectModPath(root, '.indiedeck/receipts', true));
  const evidence = createHash('sha256');
  const records = await readSafeRemovalReceipts(root, [], evidence);
  const receipt = records.find(r => r.kind === 'mod' && 'mod-' + r.componentId + '.json' === plan.receipt);
  const present = !!receipt;
  requireMatch(evidence.digest('hex') === (present ? plan.ownership : plan.after));
  if (receipt) {
    requireMatch(receipt.entries.length === plan.items.length);
    for (const [i, entry] of receipt.entries.entries()) {
      const item = plan.items[i]!;
      requireMatch(item.active === entry.path && item.sha256 === entry.sha256);
      if (item.original) {
        requireMatch(entry.operation === 'modify' && item.original.source === entry.backup &&
          item.original.sha256 === entry.backupSha256);
      } else requireMatch(entry.operation === 'create');
    }
  }
  return present;
}

async function inspectProgress(root: string, restoration: RestoreHistory, review: ModRemovalReview, history: CleanupHistory) {
  const { record, published, first } = restoration;
  const { plan, events } = record;
  const state = cursor(plan, events);
  requireMatch(!state.markerHash || state.markerHash === record.markerHash);
  const folder = '.indiedeck/mod-recovery-' + plan.token;
  const group = review.folders.find(row => row.path === folder);
  if (review.issues.includes('limit') || group?.issues.includes('limit')) throw new Error('ui.mods.limit');
  const retry = history.attempts.length > 0;
  requireMatch(!review.issues.length && (group ? !group.issues.length : state.committed || retry));
  const present = await ownership(root, plan);
  requireMatch(present ? !state.committed : state.receipt);
  if (first) requireMatch(present && state.markerHash && plan.version === 2 &&
    (first === state.done.length || (state.started && first === state.done.length + 1 && !plan.items[first - 1]!.original)));

  // Verify only an explicitly bound plan. Never open orphan .bin files.
  // Bound aggregate reads and repeat cheap identity checks after the pass.
  const readLimit = 128 * 1024 * 1024;
  let remaining = readLimit, toRestore = 0;
  const indices: number[] = [];
  const files: Restore[] = [];
  const steps: RestoreStep[] = [];
  const targets = new Set<string>();
  const seen: [string, boolean, string | undefined][] = [];
  const perItem: (typeof seen)[] = [];
  const restoredDirs = new Set<string>();
  for (const item of plan.items.slice(0, state.done.length)) {
    if (item.original && item.file !== item.active) {
      const { activeDir } = modRemovalLocation(item.active);
      if (activeDir) restoredDirs.add(activeDir);
    }
  }
  async function observe(file: string, directory = false) {
    const stamp = await inspectModPath(root, file, directory);
    seen.push([file, directory, stamp]);
    return stamp;
  }
  async function verify(file: string, stamp: string | undefined, expected: string, sha256: string) {
    requireMatch(stamp && hash(expected) && hash(sha256) && digest(stamp) === expected);
    const bytes = await readModBytes(root, file, remaining);
    remaining -= bytes.length;
    requireMatch(createHash('sha256').update(bytes).digest('hex') === sha256);
    return bytes.length;
  }
  const tree = await inspectTemporaryFolders(root, present ? plan.items.slice(0, state.done.length) : [], restoration, observe);
  const folderStamp = await observe(folder, true);
  const folderId = folderStamp ? folderHash(folderStamp) : null;
  requireMatch(!!folderStamp === !!group && (!folderStamp || !state.folderId || folderId === state.folderId));
  const receiptDir = await observe('.indiedeck/receipts', true);
  const receiptPath = '.indiedeck/receipts/' + plan.receipt;
  const receiptStamp = await observe(receiptPath);
  requireMatch(!!receiptStamp === present);
  for (const [i, item] of plan.items.entries()) {
    const start = seen.length;
    const { active, file, original } = item;
    const { parked, activeDir, parkedDir } = modRemovalLocation(active);
    requireMatch(typeof active === 'string' && typeof file === 'string' &&
      (file === active || file === parked) && hash(item.stamp) && hash(item.sha256));
    const key = active.normalize('NFC').toLowerCase();
    requireMatch(!targets.has(key) && displayPath(active) && displayPath(file));
    targets.add(key);
    // A missing DLL is not an empty slot if the plugin directory was
    // replaced while the launcher was closed.
    if (plan.version === 2) {
      const parent = await observe(path.posix.dirname(file), true);
      if (!parent || digest(parent.slice(0, parent.lastIndexOf(':'))) !== item.parent) throw new Occupied();
    }
    const copy = folder + '/' + i + '.bin';
    const stamp = await observe(copy);
    let copySize = 0;
    if (stamp) {
      copySize = await verify(copy, stamp, state.copies[i]!, item.sha256);
      indices.push(i);
    } else requireMatch(state.committed || retry);
    if (original) {
      requireMatch(typeof original.source === 'string' && original.source.startsWith('.indiedeck/backups/'));
      await verify(original.source, await observe(original.source), original.stamp, original.sha256);
    }
    if (activeDir && parkedDir) {
      requireMatch(await observe(file === active ? activeDir : parkedDir, true));
      if (file === active) vacant(await observe(parkedDir, true));
      else {
        const visible = !!await observe(activeDir, true);
        if (visible && !restoredDirs.has(activeDir)) throw new Occupied();
        if (!visible && restoredDirs.has(activeDir) && !tree.managed.has(activeDir)) throw new Occupied();
        if (/^BepInEx\//i.test(activeDir)) vacant(await observe(activeDir + '.disabled', true));
      }
    }
    const current = await observe(active);
    const inactive = parked ? await observe(parked) : undefined;
    perItem.push(seen.slice(start));
    const publication = published.get(i);
    const withdrawal = restoration.withdrawn.get(i);
    const proof = original ? digest([original, state.done[i]]) : undefined;
    const directories = tree.folders.get(i) ?? [];
    const isParked = file !== active;
    if (withdrawal) {
      requireMatch(original && i < state.done.length && proof === withdrawal.proof &&
        (tree.folders.has(i) || withdrawal.directories.length === 0));
    }
    let restored: string | undefined;
    if (publication) {
      restored = isParked ? inactive : current;
      if (restored) {
        requireMatch(folderHash(restored) === publication.id);
        await verify(file, restored, publication.stamp ?? withdrawal?.parked ?? digest(restored), item.sha256);
      } else {
        requireMatch(restoration.pending === i && !publication.stamp && !withdrawal?.parked);
      }
      if (!original || !isParked) {
        vacant(isParked ? current : inactive);
        if (restored) continue;
      }
    }
    const inFlight = state.started && i === state.done.length;
    requireMatch(!(inFlight && original && isParked && current && inactive));
    const unloggedDelete = inFlight && !original && !current && !inactive;
    if (i < state.done.length) {
      if (!restored) vacant(inactive);
      if (original) {
        if (current) {
          if (publication?.complete) throw new Occupied();
          await verify(active, current, state.done[i]!, original.sha256);
        } else {
          // The original may disappear only after a bound withdrawal.
          // A disabled mod must already be back before that can happen.
          requireMatch(withdrawal && (!isParked || restored));
          if (restored && !directories.length) continue;
        }
      } else vacant(current);
    } else if (!unloggedDelete) {
      vacant(isParked ? current : inactive);
      await verify(file, isParked ? inactive : current, item.stamp, item.sha256);
      continue;
    }
    if (present) {
      requireMatch(i === files.length && (!first || i < first) && !publication?.complete);
      const temporary = original ? current : undefined;
      const row: Restore = { path: file, replace: !!temporary && !isParked,
        ...(temporary && isParked && { remove: active }),
        ...(restored && { alreadyRestored: true as const }),
        ...(directories.length > 0 && { directories: directories.map(d => d.path) }) };
      files.push(row);
      steps.push({ temporary, restored, proof, directories });
      if (!restored) toRestore += copySize;
    }
  }
  requireMatch(indices.length === (group?.copies ?? 0));
  for (const [file, directory, stamp] of seen) requireMatch(await inspectModPath(root, file, directory) === stamp);
  requireMatch(await ownership(root, plan) === present);
  await record.recheck();
  const phase: ModRemovalProgress['phase'] = !present ? 'cleanup' : state.receipt && files.length === plan.items.length ? 'receipt' :
    files.length ? 'removing' : 'ready';
  const preview: ModRemovalPreview = {
    action: !present ? 'cleanup' : files.length ? 'restore' : 'keep', copies: indices.length,
    retained: present ? plan.items.length - files.length : 0, files,
  };
  let work: CleanupWork | undefined, restore: RestoreWork | undefined;
  if (preview.action === 'restore') {
    requireMatch(!retry);
    if (state.markerHash && plan.version === 2) {
      const withdrawals = steps.filter(step => step.temporary).length;
      if (toRestore > remaining ||
          !withinWithdrawalBudget(withdrawals, plan.items.length + tree.managed.size, readLimit - remaining + toRestore) ||
          (restoration.attempts.length >= maxAttempts && !restoration.ownWriter)) {
        throw new Error('ui.mods.limit');
      }
      preview.canRestore = true;
      if (steps.some(step => step.proof)) preview.includesOriginals = true;
      files.reverse();
      const checkSource = async (i: number, creating: boolean, withdrawn: boolean) => {
        requireMatch(await inspectModPath(root, '.indiedeck/receipts', true) === receiptDir &&
          await inspectModPath(root, receiptPath, false) === receiptStamp &&
          await inspectModPath(root, folder, true) === folderStamp);
        for (const [file, directory, stamp] of perItem[i]!) {
          if (creating && file === plan.items[i]!.file) continue;
          if (directory && tree.managed.has(file)) continue;
          if (withdrawn && file === plan.items[i]!.active) {
            vacant(await inspectModPath(root, file, false));
            continue;
          }
          const value = await inspectModPath(root, file, directory);
          // Earlier publications can change directory times, never identity.
          if (directory && stamp) requireMatch(value && folderHash(value) === folderHash(stamp));
          else requireMatch(value === stamp);
        }
      };
      restore = { root, history: restoration, count: files.length, folder, steps, copies: state.copies, checkSource };
    }
  } else {
    // Older logs bound individual children but cannot identify a replacement
    // marker or empty folder. Keep the progress display read-only.
    if (!state.markerHash) return { phase, preview };
    // A retry must bind the same parent directories. Creating and removing
    // an unrelated sibling can change their times between fresh approvals.
    // The current approval still checks the full snapshot below.
    const fixed = digest(seen.filter(([name]) => name !== folder && !name.startsWith(folder + '/'))
      .map(([name, directory, stamp]) => [name, directory, directory && stamp ? folderHash(stamp) : stamp]));
    const scope = { action: preview.action, fixed, folder: folderId, indices };
    verifyCleanupPrefix(history, scope);
    const checkSource = async (i: number) => {
      requireMatch(await inspectModPath(root, '.indiedeck/receipts', true) === receiptDir &&
        await inspectModPath(root, receiptPath, false) === receiptStamp);
      for (const [file, directory, stamp] of perItem[i]!) {
        requireMatch(await inspectModPath(root, file, directory) === stamp);
      }
    };
    work = { root, record, history, scope, checkSource, copies: state.copies };
  }
  const evidence = digest([restoration.original.revision, seen]);
  return { phase, preview, work, restore, evidence, revision: digest([evidence, history.revision]) };
}

function blocked(error: unknown): Hold {
  if (error instanceof Occupied) return 'conflict';
  if (error instanceof Error && (error.message === 'ui.mods.limit' ||
      ('reason' in error && error.reason === 'limit'))) return 'limit';
  return 'uncertain';
}

async function examine(root: string, home: string, permit?: string): Promise<Examination> {
  const review = await reviewModRemovalCopies(root);
  if (review.issues.some(issue => ['unsafe', 'link', 'unreadable', 'changed'].includes(issue))) return { review };
  const hold = (reason: Hold, phase: ModRemovalProgress['phase'] = 'uncertain'): { review: ModRemovalState } => ({
    review: { ...review, status: phase === 'uncertain' || review.status === 'incomplete' ? 'incomplete' : 'found',
      progress: { phase }, preview: { action: 'hold', reason } },
  });
  let record;
  try { record = await openRemovalRecord(root, home); }
  catch (error) { return hold(blocked(error)); }
  if (!record) return { review };
  const owner = removalOwner(record.plan);
  try {
    const restoration = await readRestoreHistory(record, permit);
    if (restoration.owner !== 'ended') return hold(restoration.owner);
    const history = await readCleanupHistory(restoration.record);
    const writer = cleanupOwner(history, permit);
    if (writer !== 'ended') return hold(writer);
    const { phase, preview, revision, work, evidence, restore } = await inspectProgress(root, restoration, review, history);
    if (owner !== 'ended') return hold(owner, phase);
    if (!revision) return hold('legacy', phase);
    if (review.status === 'incomplete') return hold('uncertain', phase);
    try { await requireNoModSwitch(root); }
    catch { return hold('switch', phase); }
    await restoration.record.recheck();
    const finalOwner = removalOwner(record.plan);
    if (finalOwner !== 'ended') return hold(finalOwner, phase);
    // No restore destination is inferred from a folder name. Only verified
    // rollback steps can leave the core, never raw owner or journal fields.
    return { review: { ...review, status: 'found', progress: { phase }, preview }, revision, work, evidence,
      restore, restoration };
  } catch (error) {
    return hold(owner === 'ended' ? blocked(error) : owner);
  }
}

export async function reviewModRemovalState(root: string, home = defaultDataDir()) {
  return (await examine(root, home)).review;
}

/** One read-only recheck or one approved action. A restore cannot authorize
 * disposal of its backups. Never accept filenames from a renderer. */
export async function prepareModRemovalPreview(root: string, home = defaultDataDir()):
  Promise<{ review: ModRemovalState; recheck?: () => Promise<void>; cleanup?: () => Promise<{ removed: number }>;
    restore?: (beforeRestore?: BeforeRestore, options?: { includeOriginals?: boolean }) => Promise<{ restored: number }> }> {
  const result = await examine(root, home);
  const { review, revision, evidence } = result;
  if (!revision) return { review };
  const snapshot = digest(review);
  const wall = Date.now(), monotonic = performance.now();
  let used = false;
  const fresh = () => {
    const elapsed = Date.now() - wall, duration = performance.now() - monotonic;
    return elapsed >= 0 && elapsed < 60_000 && duration >= 0 && duration < 60_000 && digest(review) === snapshot;
  };
  const stale = () => new Error('ui.mods.stale');
  const current = async () => {
    try {
      if (!fresh()) throw stale();
      const next = await examine(root, home);
      if (!fresh() || next.revision !== revision || digest(next.review) !== snapshot) throw stale();
      return next;
    } catch { throw stale(); }
  };
  const consume = async () => {
    if (used) throw stale();
    used = true;
    return current();
  };
  const recheck = async () => { await consume(); };
  if (result.restore) return { review, recheck, async restore(beforeRestore, options) {
    let work = (await consume()).restore;
    if (!work || work.steps.some(step => !!step.proof) !== (options?.includeOriginals === true)) throw stale();
    if (beforeRestore) {
      await inspectRestoreSources(work, async (file, hash) => {
        if (!fresh()) throw stale();
        await beforeRestore(file, hash);
        if (!fresh()) throw stale();
      });
      work = (await current()).restore;
      if (!work) throw stale();
    }
    const original = work.history.original.revision;
    try {
      return await restoreRemoval(work, fresh, async (stamp, stage) => {
        const next = await examine(root, home, stamp);
        if (next.restoration?.attempts.at(-1)?.stamp !== stamp ||
            next.restoration.original.revision !== original ||
            (stage === 'complete' && next.work?.scope.action !== 'keep') ||
            (stage === 'initial' && (!next.restore || next.evidence !== evidence || digest(next.review) !== snapshot)) ||
            (typeof stage === 'number' && next.restore?.count !== stage + 1)) throw stale();
      });
    } catch (error) {
      if (error instanceof Error && error.message === 'ui.mods.stale') throw stale();
      throw new Error('ui.mods.removalPending');
    }
  } };
  if (!result.work) return { review, recheck };
  return { review, recheck, async cleanup() {
    const work = (await consume()).work;
    if (!work) throw stale();
    try {
      return await cleanupRemoval(work, fresh, async (stamp, initial) => {
        const next = await examine(root, home, stamp);
        const current = next.work;
        if (!current || current.history.attempts.at(-1)?.stamp !== stamp ||
            current.record.revision !== work.record.revision || current.scope.fixed !== work.scope.fixed ||
            current.scope.action !== work.scope.action ||
            (initial && (next.evidence !== evidence || digest(next.review) !== snapshot))) throw stale();
        return current;
      });
    } catch (error) {
      if (error instanceof Error && error.message === 'ui.mods.stale') throw stale();
      throw new Error('ui.mods.removalPending');
    }
  } };
}

export async function reviewModRemovalProgress(root: string, home = defaultDataDir()) {
  return (await reviewModRemovalState(root, home)).progress;
}
