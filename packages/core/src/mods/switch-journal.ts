import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { digest, directory, GameRecordError, readGameRecord, saveGameRecord } from '../util/game-record.ts';
import { inspectModPath, readModBytes } from './target.ts';
import { switchMarker } from './switch-guard.ts';
import { requireNoCompetingOperation } from '../install/pending-operation.ts';
import { requireNewModOperation } from './mutation-guard.ts';
import { maxMods, modKey, relativeFile, type observeMods } from './profile-inventory.ts';
import type { ModTransitionReview } from './profile-types.ts';

const space = 'mod-switches';
type View = Awaited<ReturnType<typeof observeMods>>;
export type Intent = {
  key: string; name: string; loaderId: string; enabled: boolean;
  fingerprint: string; stable: string; copies: string[];
};
export type Plan = {
  version: 1; game: string; owner: string; receipts: string; items: Intent[];
};
export type Journal = {
  root: string; home: string; plan: Plan; checksum: string; folder: string;
  /** Absent only before the initial claim. Never inferred from the plan ID. */
  markerStamp?: string;
};
const hex = (v: unknown) => typeof v === 'string' && /^[a-f0-9]{64}$/.test(v);
const damage = () => new GameRecordError('damaged');
const stale = () => new GameRecordError('stale');
const bytesHash = (data: Uint8Array) => createHash('sha256').update(data).digest('hex');
const maxFile = 32 * 1024 ** 2;

async function writeOnce(file: string, bytes: string | Uint8Array, captureIdentity = false) {
  const handle = await fs.open(file, 'wx', 0o600);
  try {
    await handle.writeFile(bytes);
    await handle.sync();
    if (captureIdentity) return await handle.stat({ bigint: true });
  }
  finally { await handle.close(); }
}

async function checkFolder(home: string, id: string) {
  const base = await directory(space, home, false);
  if (!base || !hex(id) || !await inspectModPath(base, id, true)) throw damage();
  return path.join(base, id);
}

function validate(plan: Plan, id: string, owner: string) {
  if (plan?.version !== 1 || plan.game !== id || plan.owner !== owner || !hex(plan.receipts) ||
      !Array.isArray(plan.items) || !plan.items.length || plan.items.length > maxMods) throw damage();
  const seen = new Set<string>();
  let count = 0;
  for (const item of plan.items) {
    if (!hex(item?.key) || seen.has(item.key) || !hex(item.fingerprint) || !hex(item.stable) ||
        !relativeFile(item.name) || item.name.includes('/') || typeof item.enabled !== 'boolean' ||
        !['bepinex5', 'gdweave'].includes(item.loaderId) || !Array.isArray(item.copies) ||
        !item.copies.length || !item.copies.every(hex) || (count += item.copies.length) > 8192) throw damage();
    seen.add(item.key);
  }
}

export async function readJournal(root: string, home: string, owner: string): Promise<Journal | undefined> {
  const markerStamp = await inspectModPath(root, switchMarker, false);
  if (!markerStamp) return;
  const id = (await readModBytes(root, switchMarker, 64)).toString('utf8');
  if (!hex(id)) throw damage();
  const stored = await readGameRecord(space, home, id, true);
  const plan = stored.body as Plan;
  validate(plan, id, owner);
  const folder = await checkFolder(home, id);
  if (await inspectModPath(folder, 'closed', false)) throw damage();
  if (await inspectModPath(root, switchMarker, false) !== markerStamp) throw stale();
  return { root, home, plan, folder, checksum: stored.checksum, markerStamp };
}

export async function assertJournal(j: Journal) {
  const current = await readJournal(j.root, j.home, j.plan.owner);
  if (!current || current.checksum !== j.checksum || current.folder !== j.folder ||
      current.markerStamp !== j.markerStamp) throw stale();
}

// Preserve only files which the live inventory fully matched to a mod
// receipt. Never copy adjacent settings, config directories or save data.
export async function prepareJournal(root: string, home: string, owner: string, view: View, review: ModTransitionReview) {
  const game = digest([owner, randomUUID()]);
  const base = await directory(space, home, true);
  if (!base) throw new GameRecordError('storage');
  const folder = path.join(base, game);
  await requireNewModOperation(root);
  await fs.mkdir(folder, { mode: 0o700 });
  const items: Intent[] = [];
  // Disable first. Intermediate states are never a successful commit.
  const steps = [...review.steps].sort((a, b) => Number(view.rows[b.row]!.enabled) - Number(view.rows[a.row]!.enabled));
  for (const { row } of steps) {
    const current = view.rows[row]!;
    if (current.owner !== 'verified' || await checkFolder(home, game) !== folder) throw stale();
    const copies: string[] = [];
    for (const item of view.files[row]!) {
      if (!item.hash) throw stale();
      const bytes = await readModBytes(root, current.file + item.relative, maxFile);
      if (bytesHash(bytes) !== item.hash) throw stale();
      await requireNewModOperation(root);
      await writeOnce(path.join(folder, items.length + '-' + copies.length + '.bak'), bytes);
      copies.push(item.hash);
    }
    items.push({ key: digest(modKey(current)), name: current.name, loaderId: current.loaderId,
      enabled: current.enabled, fingerprint: current.fingerprint, stable: view.stableIds[row]!, copies });
  }
  const plan: Plan = { version: 1, game, owner, receipts: view.receiptStamp, items };
  validate(plan, game, owner);
  await requireNewModOperation(root);
  const checksum = await saveGameRecord(space, home, plan, '', async () => {
    await view.recheck();
    await requireNewModOperation(root);
  });
  const journal = { root, home, plan, folder, checksum };
  await checkCopies(journal);
  return journal;
}

export async function checkCopies(j: Journal) {
  await checkFolder(j.home, j.plan.game);
  let remaining = 128 * 1024 ** 2;
  for (const [i, item] of j.plan.items.entries()) {
    for (const [part, hash] of item.copies.entries()) {
      const bytes = await readModBytes(j.folder, i + '-' + part + '.bak', Math.min(remaining, maxFile));
      if (bytesHash(bytes) !== hash) throw damage();
      remaining -= bytes.length;
    }
  }
}

// Each recovery attempt claims a new ticket exclusively. An interrupted
// attempt is eligible for recovery only after its process is gone. No claim
// is stolen on timeout, and a reused PID can only delay recovery.
async function nextTicket(j: Journal) {
  await checkFolder(j.home, j.plan.game);
  for (let i = 0; i < 128; ++i) {
    const ticket = 'attempt-' + i;
    if (!await inspectModPath(j.folder, ticket, false)) return ticket;
    if (await inspectModPath(j.folder, ticket + '.done', false)) continue;
    const pid = Number((await readModBytes(j.folder, ticket, 12)).toString());
    if (!Number.isSafeInteger(pid) || pid < 1) throw damage();
    try { process.kill(pid, 0); }
    catch (err) { if ((err as NodeJS.ErrnoException).code === 'ESRCH') continue; }
    throw new GameRecordError('busy');
  }
  throw new GameRecordError('limit');
}

export async function withTicket<T>(j: Journal, start: boolean, run: (note: (i: number) => Promise<void>) => Promise<T>) {
  const ticket = await nextTicket(j);
  const file = path.join(j.folder, ticket);
  await writeOnce(file, String(process.pid)).catch(() => { throw new GameRecordError('busy'); });
  try {
    if (start) {
      // Verified receipts imply this directory exists. Never create a new
      // metadata tree from a game path that disappeared during approval.
      if (!await inspectModPath(j.root, '.indiedeck', true)) throw stale();
      await requireNewModOperation(j.root);
      const target = path.join(j.root, switchMarker);
      const created = await writeOnce(target, j.plan.game, true).catch(err => {
        if (err.code === 'EEXIST') throw new GameRecordError('busy');
        throw err;
      });
      // Windows may finalize timestamps on close. Bind the post-close stamp
      // only if the pathname still denotes the file we exclusively opened.
      const stamp = await inspectModPath(j.root, switchMarker, false);
      const current = await fs.lstat(target, { bigint: true });
      if (!stamp || !created || !current.isFile() || current.nlink !== 1n ||
          current.dev !== created.dev || current.ino !== created.ino || current.size !== created.size) throw stale();
      j.markerStamp = stamp;
    }
    await assertJournal(j);
    return await run(async i => {
      await checkFolder(j.home, j.plan.game);
      await writeOnce(file + '-' + i + '.moved', '1');
    });
  } finally {
    // Never replace a committed outcome or the original exception with a
    // ticket-release error. An orphaned ticket stays locked until exit.
    await checkFolder(j.home, j.plan.game).then(folder =>
      folder === j.folder ? writeOnce(file + '.done', '1') : undefined).catch(() => {});
  }
}

export async function closeJournal(j: Journal, result: 'applied' | 'recovered') {
  await assertJournal(j);
  if (result === 'applied') await requireNoCompetingOperation(j.root, 'switch');
  if (!j.markerStamp || await inspectModPath(j.root, switchMarker, false) !== j.markerStamp) throw stale();
  await fs.unlink(path.join(j.root, switchMarker));
  // The marker removal is the commit point. A later bookkeeping failure
  // must never cause a second switch or reverse an already committed one.
  await writeOnce(path.join(j.folder, 'closed'), result).catch(() => {});
}
