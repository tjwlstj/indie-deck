import fs from 'node:fs/promises';
import path from 'node:path';
import type { GameProfile, Registry } from '../types.ts';
import { PendingOperationError, requireNoCompetingOperation } from '../install/pending-operation.ts';
import { requireNewModOperation } from './mutation-guard.ts';
import { requireFreeModTargets } from './install-record.ts';
import { digest, GameRecordError } from '../util/game-record.ts';
import { selectModHost } from './index.ts';
import { modKey, observeMods, relativeFile } from './profile-inventory.ts';
import type { ModProfileError, ModRecoveryReview, ModTransitionReview } from './profile-types.ts';
import { assertJournal, checkCopies, closeJournal, prepareJournal, withTicket, type Journal } from './switch-journal.ts';
import { inspectModPath, modMove, requireVacant } from './target.ts';

type View = Awaited<ReturnType<typeof observeMods>>;
export interface SwitchHooks {
  beforeEnable?: (file: string) => Promise<void>;
  validateGame?: () => Promise<boolean>;
}
export class SwitchError extends Error {
  readonly reason: ModProfileError;
  constructor(reason: ModProfileError) { super(reason); this.reason = reason; }
}
const stale = () => new GameRecordError('stale');

type Guard = () => Promise<void>;
async function scan(root: string, view: View, indices: number[], hooks: SwitchHooks, guard?: Guard) {
  for (const index of indices) {
    const mod = view.rows[index]!;
    if (mod.enabled) continue;
    if (!hooks.beforeEnable) throw new SwitchError('scan');
    await view.checks[index]!().catch(() => { throw stale(); });
    await guard?.();
    try { await hooks.beforeEnable(path.join(root, mod.file)); }
    catch { throw new SwitchError('scan'); }
    await guard?.();
  }
}

async function validateGame(hooks: SwitchHooks) {
  if (hooks.validateGame && !await hooks.validateGame()) throw stale();
}

async function locate(reg: Registry, profile: GameProfile, j: Journal) {
  const view = await observeMods(reg, profile);
  const positions = new Map<string, number[]>();
  for (const [i, mod] of view.rows.entries()) {
    const key = digest(modKey(mod));
    const matches = positions.get(key) ?? [];
    matches.push(i);
    positions.set(key, matches);
  }
  const indices: number[] = [];
  const items: ModRecoveryReview['items'] = [];
  for (const intent of j.plan.items) {
    const [index, second] = positions.get(intent.key) ?? [];
    let state: ModRecoveryReview['items'][number]['state'] = 'unsafe';
    if (index === undefined) state = 'missing';
    else if (second !== undefined) state = 'both';
    else {
      const mod = view.rows[index]!;
      if (mod.owner !== 'verified' || mod.fingerprint !== intent.fingerprint ||
          mod.name !== intent.name || mod.loaderId !== intent.loaderId ||
          view.stableIds[index] !== intent.stable || view.receiptStamp !== j.plan.receipts ||
          digest(view.files[index]!.map(entry => entry.hash)) !== digest(intent.copies)) state = 'changed';
      else {
        try {
          const entry = view.entries[index]!;
          const host = selectModHost(reg, profile, mod.loaderId);
          const { to } = modMove(host, entry, !entry.enabled);
          await requireVacant(profile.path, to, entry.isDirectory);
          state = mod.enabled === intent.enabled ? 'original' : 'moved';
        } catch { state = 'unsafe'; }
      }
    }
    indices.push(index ?? -1);
    items.push({ name: intent.name, loaderId: intent.loaderId, state });
  }
  return { items, view, indices };
}

const intact = (items: ModRecoveryReview['items']) =>
  items.every(item => item.state === 'original' || item.state === 'moved');

export async function reviewRecovery(reg: Registry, profile: GameProfile, j: Journal): Promise<ModRecoveryReview> {
  let items: ModRecoveryReview['items'];
  let evidence = '';
  try {
    const located = await locate(reg, profile, j);
    await checkCopies(j);
    await located.view.recheck();
    items = located.items;
    evidence = located.view.identity;
  } catch {
    items = j.plan.items.map(({ name, loaderId }) => ({ name, loaderId, state: 'unsafe' }));
  }
  await assertJournal(j);
  const revision = digest(['recover', j.checksum, j.markerStamp, evidence, items]);
  return { revision, canRecover: intact(items), total: items.length,
    moved: items.filter(item => item.state === 'moved').length, items };
}

// For loose DLLs, link() atomically refuses an occupied target. If the
// process dies between link and unlink both copies remain for manual review.
// Folder moves keep the loader's tree together on the same volume.
async function move(reg: Registry, profile: GameProfile, j: Journal, view: View, index: number, guard?: Guard) {
  const entry = view.entries[index]!;
  const host = selectModHost(reg, profile, entry.loaderId);
  const { to } = modMove(host, entry, !entry.enabled);
  const root = profile.path;
  const target = to.replace(/\\/g, '/');
  if (!relativeFile(target)) throw stale();
  const parent = path.posix.dirname(target);
  await assertJournal(j);
  if (!await inspectModPath(root, parent, true)) {
    await guard?.();
    await fs.mkdir(path.join(root, parent));
    if (!await inspectModPath(root, parent, true)) throw stale();
  }
  await view.checks[index]!();
  await requireVacant(root, target, entry.isDirectory);
  const from = path.join(root, entry.file), dest = path.join(root, target);
  if (entry.isDirectory) {
    await guard?.();
    await fs.rename(from, dest);
  } else {
    const before = await fs.lstat(from, { bigint: true });
    if (!before.isFile() || before.nlink !== 1n) throw stale();
    await guard?.();
    await fs.link(from, dest);
    const checkPair = async (unlinkSource: boolean) => {
      // Check the name to be unlinked last. A competing-operation probe
      // may have yielded long enough for either endpoint to be replaced.
      for (const file of unlinkSource ? [dest, from] : [from, dest]) {
        if (path.relative(file, await fs.realpath(file))) throw stale();
        const stat = await fs.lstat(file, { bigint: true });
        if (!stat.isFile() || stat.dev !== before.dev || stat.ino !== before.ino || stat.nlink !== 2n ||
            stat.size !== before.size || stat.mtimeNs !== before.mtimeNs) throw stale();
      }
    };
    try { await guard?.(); }
    catch (error) {
      // Undo only our still-identical link. Never remove an ambiguous pair.
      await checkPair(false);
      await fs.unlink(dest);
      throw error;
    }
    await checkPair(true);
    await fs.unlink(from);
  }
}

async function reverse(reg: Registry, profile: GameProfile, j: Journal, hooks: SwitchHooks,
  progress: (i: number) => Promise<void>, revision?: string) {
  await assertJournal(j);
  const { view, indices, items } = await locate(reg, profile, j);
  if (!intact(items)) throw new SwitchError('manual');
  if (revision && revision !== digest(['recover', j.checksum, j.markerStamp, view.identity, items])) throw stale();
  const moved = indices.filter((_, i) => items[i]!.state === 'moved').reverse();
  await checkCopies(j);
  await scan(j.root, view, moved, hooks);
  await validateGame(hooks);
  await view.recheck().catch(() => { throw stale(); });
  for (const [i, index] of moved.entries()) {
    await move(reg, profile, j, view, index);
    await progress(-i - 1);
  }
  const final = await locate(reg, profile, j);
  if (final.items.some(item => item.state !== 'original')) throw new SwitchError('manual');
  await final.view.recheck();
  await closeJournal(j, 'recovered');
  return moved.length;
}

export async function recoverSwitch(reg: Registry, profile: GameProfile, j: Journal,
  revision: string, hooks: SwitchHooks) {
  return withTicket(j, false, note => reverse(reg, profile, j, hooks, note, revision));
}

export async function applySwitch(reg: Registry, profile: GameProfile, home: string, game: string,
  view: View, review: ModTransitionReview, hooks: SwitchHooks, revalidate: () => Promise<void>) {
  if (!review.canApply || !review.steps.length) throw new SwitchError('blocked');
  const beforeClaim = async () => {
    await requireNewModOperation(profile.path);
    await requireFreeModTargets(profile.path, review.steps.map(s => view.entries[s.row]!.file));
  };
  const duringSwitch = () => requireNoCompetingOperation(profile.path, 'switch');
  await beforeClaim();
  await scan(profile.path, view, review.steps.map(step => step.row), hooks, beforeClaim);
  await validateGame(hooks);
  await revalidate();
  await beforeClaim();
  const journal = await prepareJournal(profile.path, home, game, view, review);
  return withTicket(journal, true, async note => {
    let started = false;
    try {
      await duringSwitch();
      await validateGame(hooks);
      await revalidate();
      await duringSwitch();
      const observed = await locate(reg, profile, journal);
      if (observed.items.some(item => item.state !== 'original') || observed.view.identity !== view.identity) throw stale();
      const switching = new Set(observed.indices);
      const expected = observed.view.rows.map((row, i) => digest([modKey(row), row.fingerprint, row.owner,
        observed.view.stableIds[i], switching.has(i) ? !row.enabled : row.enabled])).sort();
      for (const [i, index] of observed.indices.entries()) {
        started = true;
        await move(reg, profile, journal, observed.view, index, duringSwitch);
        await duringSwitch();
        await note(i);
      }
      const final = await locate(reg, profile, journal);
      const found = final.view.rows.map((row, i) => digest([modKey(row), row.fingerprint, row.owner,
        final.view.stableIds[i], row.enabled])).sort();
      if (final.items.some(item => item.state !== 'moved') || digest(found) !== digest(expected) ||
          digest(final.view.hosts) !== digest(view.hosts)) throw stale();
      await validateGame(hooks);
      await final.view.recheck();
      await closeJournal(journal, 'applied');
      return observed.indices.length;
    } catch (error) {
      if (!started) {
        await closeJournal(journal, 'recovered');
        throw error;
      }
      try { await reverse(reg, profile, journal, hooks, note); }
      catch { throw new SwitchError('pending'); }
      if (error instanceof PendingOperationError) throw error;
      throw new SwitchError('reverted');
    }
  });
}
