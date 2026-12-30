import fs from 'node:fs/promises';
import path from 'node:path';
import { requireNoModSwitch } from '../mods/switch-guard.ts';
import { checkpoint, folderHash, maxAttempts, requireValid, startTicket } from './mod-removal-ticket.ts';
import { inspectModPath, readModBytes } from '../mods/target.ts';
import { digest } from '../util/game-record.ts';
import { registerRemovalWriter, removalOwner, type RemovalRecord } from './mod-removal-record.ts';

export type CleanupScope = {
  action: 'keep' | 'cleanup';
  fixed: string;
  folder: string | null;
  indices: number[];
};
type Ticket = CleanupScope & {
  file: string;
  previous: string;
  token: string;
  owner: { session: string; pid: number };
};
type Attempt = { name: string; stamp: string; ticket: Ticket; steps: number };
export type CleanupHistory = { attempts: Attempt[]; revision: string };
export type CleanupWork = {
  root: string;
  record: RemovalRecord;
  history: CleanupHistory;
  scope: CleanupScope;
  checkSource: (index: number) => Promise<void>;
  copies: string[];
};

const hash = (s: unknown) => typeof s === 'string' && /^[a-f0-9]{64}$/.test(s);
const filename = (record: RemovalRecord, index: number) => record.plan.game + '.cleanup-' + index;

// A single synced byte precedes each unlink, then the empty-directory rmdir.
// After process termination, only the most recent attempted step can be
// ambiguous. Neither a gap nor a different folder counts as progress.
export function verifyCleanupPrefix(history: CleanupHistory, scope: CleanupScope) {
  const prior = history.attempts.at(-1);
  if (!prior) return;
  const { ticket, steps } = prior;
  const completed = ticket.indices.length - scope.indices.length + Number(!!ticket.folder && !scope.folder);
  requireValid(scope.action === ticket.action && scope.fixed === ticket.fixed &&
    (!scope.folder || ticket.folder === scope.folder) && (!scope.indices.length || scope.folder) &&
    (completed === steps || (steps > 0 && completed === steps - 1)) &&
    scope.indices.every((value, i) => value === ticket.indices[ticket.indices.length - scope.indices.length + i]));
}

function encode(ticket: Ticket) {
  return JSON.stringify([ticket, digest(ticket)]) + '\n';
}

// Each retry uses a new exclusive file. Replacing an "expired lock" would
// let two launchers race to become the owner. Bind each retry to the exact
// prior file and its last checkpoint. No ticket supplies a filesystem path.
export async function readCleanupHistory(record: RemovalRecord): Promise<CleanupHistory> {
  const history: CleanupHistory = { attempts: [], revision: record.revision };
  for (let index = 0; index <= maxAttempts; index++) {
    const name = filename(record, index);
    const stamp = await inspectModPath(record.dir, name, false);
    if (!stamp) return history;
    if (index === maxAttempts) throw new Error('ui.mods.limit');
    const raw = (await readModBytes(record.dir, name, 32768)).toString('utf8');
    const end = raw.indexOf('\n');
    requireValid(end > 0 && await inspectModPath(record.dir, name, false) === stamp);
    const [ticket] = JSON.parse(raw.slice(0, end)) as [Ticket];
    const steps = raw.length - end - 1;
    requireValid(ticket.file === folderHash(stamp) && ticket.previous === history.revision &&
      (ticket.action === 'keep' || ticket.action === 'cleanup') &&
      hash(ticket.fixed) && (ticket.folder === null || hash(ticket.folder)) &&
      typeof ticket.token === 'string' && /^[0-9a-f-]{36}$/.test(ticket.token) &&
      Array.isArray(ticket.indices) && (ticket.folder || !ticket.indices.length) &&
      ticket.indices.every((n, i, list) => Number.isInteger(n) && n >= 0 && n < record.plan.items.length &&
        (i === 0 || n > list[i - 1]!)) &&
      steps <= ticket.indices.length + Number(!!ticket.folder) && raw === encode(ticket) + '+'.repeat(steps));
    verifyCleanupPrefix(history, ticket);
    history.attempts.push({ name, stamp, ticket, steps });
    history.revision = digest([stamp, raw]);
  }
  throw new Error('ui.mods.limit');
}

export function cleanupOwner(history: CleanupHistory, permit?: string) {
  const last = history.attempts.at(-1);
  if (!last) return 'ended';
  const { token, owner } = last.ticket;
  if (permit === last.stamp) return 'ended';
  const result = removalOwner({ version: 2, token, owner });
  return result === 'ended' && history.attempts.length >= maxAttempts ? 'limit' : result;
}

async function checkRemaining(root: string, folder: string, expected: Set<string>, identity: string) {
  const before = await inspectModPath(root, folder, true);
  requireValid(before && folderHash(before) === identity);
  const handle = await fs.opendir(path.join(root, folder), { bufferSize: 128 });
  let count = 0;
  try {
    requireValid(await inspectModPath(root, folder, true) === before);
    for (;;) {
      const child = await handle.read();
      if (!child) break;
      requireValid(++count <= expected.size && child.isFile() && expected.has(child.name));
    }
  } finally { await handle.close(); }
  requireValid(count === expected.size && await inspectModPath(root, folder, true) === before);
}

export async function cleanupRemoval(work: CleanupWork, fresh: () => boolean,
  verify: (stamp: string, initial: boolean) => Promise<CleanupWork>) {
  const { record, scope, history, checkSource, copies } = work;
  const { dir, plan } = record;
  const index = history.attempts.length;
  const name = filename(record, index);
  const writer = registerRemovalWriter();
  try {
    const ticket = { ...scope, previous: history.revision, token: writer.token, owner: writer.owner };
    requireValid(index < maxAttempts);
    await record.recheck();
    if (!fresh()) throw new Error('ui.mods.stale');
    const started = await startTicket(dir, name, file => {
      const row = encode({ ...ticket, file });
      requireValid(Buffer.byteLength(row) + ticket.indices.length + 1 <= 32768);
      return row;
    });
    const { bytes } = started;
    let stamp = started.stamp;
    const locked = await verify(stamp, true);
    requireValid(locked.history.attempts.length === index + 1 && locked.history.revision === digest([stamp, bytes.toString()]));
    if (!fresh()) throw new Error('ui.mods.stale');
    const root = work.root;
    const folder = '.indiedeck/mod-recovery-' + plan.token;
    let removed = 0;
    async function guard() {
      requireValid(removalOwner(plan) === 'ended');
      await requireNoModSwitch(root);
      await record.recheck();
      for (const prior of history.attempts) {
        requireValid(await inspectModPath(dir, prior.name, false) === prior.stamp);
      }
      requireValid(await inspectModPath(dir, name, false) === stamp &&
        !await inspectModPath(dir, filename(record, index + 1), false));
    }
    const remaining = new Set(scope.indices.map(i => i + '.bin'));
    for (const i of scope.indices) {
      stamp = await checkpoint(record, name, stamp, bytes.length + removed, Buffer.from('+'));
      await checkSource(i);
      await guard();
      requireValid(scope.folder);
      await checkRemaining(root, folder, remaining, scope.folder);
      const file = folder + '/' + i + '.bin';
      const copy = await inspectModPath(root, file, false);
      requireValid(copy && digest(copy) === copies[i]);
      await fs.unlink(path.join(root, file));
      remaining.delete(i + '.bin');
      removed++;
    }
    if (scope.folder) {
      await verify(stamp, false);
      stamp = await checkpoint(record, name, stamp, bytes.length + removed, Buffer.from('+'));
      await guard();
      await checkRemaining(root, folder, remaining, scope.folder);
      await fs.rmdir(path.join(root, folder));
    }
    const final = await verify(stamp, false);
    requireValid(!final.scope.folder && !final.scope.indices.length);
    await guard();
    await record.retire(final.history.attempts);
    return { removed };
  } finally { writer.release(); }
}
