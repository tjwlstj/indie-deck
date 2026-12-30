import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { digest, directory, encodeGameRecord, readGameRecord } from '../util/game-record.ts';
import { inspectModPath, readModBytes } from '../mods/target.ts';
import type { RemovalTarget } from './mod-removal-journal.ts';
import { withTransaction } from './transaction.ts';

const space = 'mod-removals';
const session = randomUUID();
const active = new Set<string>();
export const removalMarker = '.indiedeck/mod-removal.pending';
const maxLog = 4 * 1024 * 1024;
const pending = () => new Error('ui.mods.removalPending');
const identity = (stamp: string) => stamp.slice(0, stamp.lastIndexOf(':'));
export type RemovalStorage = { home: string; ownership: string; after: string };
export type RecordedFile = {
  active: string; file: string; stamp: string; sha256: string; parent?: string;
  original?: { source: string; sha256: string; stamp: string };
};
export type RemovalPlan = {
  version: 1 | 2; game: string; token: string; receipt: string;
  owner?: { pid: number; session: string };
  ownership: string; after: string; items: RecordedFile[];
};
export type RemovalEvent = ['staged', string[], string] | ['start', number] | ['done', number, string | null] |
  ['receipt'] | ['committed'] | ['rollback'];

// A stale marker, unchanged timestamps and elapsed time never prove exit.
// Only probe a validated positive PID from the bound launcher record.
export function removalOwner(plan: Pick<RemovalPlan, 'version' | 'token' | 'owner'>): 'busy' | 'unknown' | 'legacy' | 'ended' {
  if (plan.version === 1) return 'legacy';
  const owner = plan.owner;
  if (!owner || !Number.isSafeInteger(owner.pid) || owner.pid < 1 || owner.pid > 0x7fffffff ||
      typeof owner.session !== 'string' ||
      !/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(owner.session)) return 'unknown';
  if (owner.pid === process.pid) {
    if (owner.session !== session) return 'unknown';
    return active.has(plan.token) ? 'busy' : 'ended';
  }
  try {
    process.kill(owner.pid, 0);
    return 'busy'; // A reused PID must also block recovery.
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ESRCH' ? 'ended' : 'unknown';
  }
}

export function registerRemovalWriter() {
  const token = randomUUID();
  active.add(token);
  return { token, owner: { pid: process.pid, session }, release: () => { active.delete(token); } };
}

function key(root: string, token: string) {
  const game = path.resolve(root);
  return digest([process.platform === 'win32' ? game.toLowerCase() : game, token]);
}

function separate(root: string, home: string) {
  if (!path.isAbsolute(home) || /^[\\/]{2}/.test(home)) throw pending();
  const inside = (a: string, b: string) => {
    const rel = path.relative(a, b);
    return !path.isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + path.sep);
  };
  if (inside(root, home) || inside(path.join(home, space), root)) throw pending();
}

async function stamp(dir: string, name: string) {
  const value = await inspectModPath(dir, name, false);
  if (!value) throw pending();
  return value;
}
async function same(dir: string, name: string, expected: string) {
  if (await stamp(dir, name) !== expected) throw pending();
}

// Capture the stamp while the transaction still owns the identity obtained
// from the exclusive handle. A fresh lstat after commit could instead give
// cleanup permission over someone else's replacement at the same path.
export async function createRemovalFile(root: string, name: string, bytes: Buffer) {
  const { result } = await withTransaction({ root, backupDir: '.indiedeck/backups' }, async tx => {
    await tx.create(name, bytes, 0o600);
    const created = await stamp(root, name);
    await tx.verifyWrittenFile(name);
    await same(root, name, created);
    return created;
  });
  return result;
}

export async function requireNoModRemoval(root: string) {
  try { if (!await inspectModPath(root, removalMarker, false)) return; } catch { /* unsafe marker */ }
  throw pending();
}

// Only the random transaction identifier and the binding to the launcher
// record live in the game. Never accept a path supplied by the marker.
export async function openRemovalRecord(root: string, home: string) {
  const claim = await inspectModPath(root, removalMarker, false);
  if (!claim) return;
  separate(root, home);
  const raw = (await readModBytes(root, removalMarker, 101)).toString('utf8');
  if (!/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}\n[a-f0-9]{64}$/.test(raw)) throw pending();
  const token = raw.slice(0, 36), game = key(root, token);
  const dir = await directory(space, home, false);
  if (!dir) throw pending();
  const planFile = game + '.json', logFile = game + '.log';
  const manifest = await stamp(dir, planFile), log = await stamp(dir, logFile);
  const { checksum, body } = await readGameRecord(space, home, game, true);
  const plan = body as RemovalPlan;
  if (!plan || plan.game !== game || plan.token !== token || (plan.version !== 1 && plan.version !== 2) ||
      raw.slice(37) !== digest([checksum, manifest, identity(log)])) throw pending();
  const events = (await readModBytes(dir, logFile, maxLog)).toString('utf8');
  const recheck = async () => {
    await same(dir, planFile, manifest);
    await same(dir, logFile, log);
    if (await inspectModPath(dir, planFile + '.pending', false)) throw pending();
    await same(root, removalMarker, claim);
  };
  const retire = async (attempts: { name: string; stamp: string }[]) => {
    await recheck();
    await fs.unlink(path.join(root, removalMarker));
    // From this point the game is unlocked. Leftover external evidence is
    // inert. Do not retry the operation or unlink a replacement on failure.
    for (const entry of [...attempts, { name: logFile, stamp: log }, { name: planFile, stamp: manifest }]) {
      try {
        await same(dir, entry.name, entry.stamp);
        await fs.unlink(path.join(dir, entry.name));
      } catch { break; }
    }
  };
  await recheck();
  return { plan, events, recheck, retire, dir, markerHash: digest(claim),
    revision: digest([claim, manifest, checksum, log, events]) };
}
export type RemovalRecord = NonNullable<Awaited<ReturnType<typeof openRemovalRecord>>>;

/** One immutable launch plan plus an append-only cursor. Every operation
 * has its own random name. Different launchers contend on the game marker,
 * even if they have entirely separate data directories. */
export async function beginRemoval(root: string, receiptFile: string, targets: RemovalTarget[], storage: RemovalStorage) {
  const { home, ownership, after } = storage;
  const token = randomUUID(), game = key(root, token);
  const planFile = game + '.json', logFile = game + '.log';
  const folder = '.indiedeck/mod-recovery-' + token;
  const plan: RemovalPlan = {
    version: 2, owner: { pid: process.pid, session }, game, token, receipt: path.basename(receiptFile), ownership, after,
    items: targets.map(({ active, file, sha256, stamp, original }) => ({
      active, file, sha256, stamp: digest(stamp), parent: digest(identity(identity(stamp))),
      ...(original && { original: { source: original.source, sha256: original.sha256, stamp: digest(original.stamp) } }),
    })),
  };
  let dir: string | undefined, manifest: string | undefined, log: string | undefined, claim: string | undefined;
  let length = 0;
  const check = async () => {
    try {
      if (!dir || !manifest || !log || !claim) throw pending();
      await same(root, removalMarker, claim);
      await same(dir, planFile, manifest);
      await same(dir, logFile, log);
    } catch { throw pending(); }
  };
  const note = async (event: RemovalEvent) => {
    try {
      // The marker already binds the plan and the log identity. Bind the
      // other direction too before the first mod write.
      const row = event[0] === 'staged' ? [...event, digest(claim)] : event;
      const bytes = Buffer.from(JSON.stringify(row) + '\n');
      if (length + bytes.length > maxLog) throw pending();
      await check();
      const file = path.join(dir!, logFile);
      const handle = await fs.open(file, 'r+');
      try {
        const info = await handle.stat({ bigint: true });
        if (!info.isFile() || info.nlink !== 1n || info.size !== BigInt(length) ||
            !identity(log!).endsWith(':' + info.dev + '/' + info.ino)) throw pending();
        await check();
        if ((await handle.write(bytes, 0, bytes.length, length)).bytesWritten !== bytes.length) throw pending();
        await handle.sync();
      } finally { await handle.close(); }
      const updated = await stamp(dir!, logFile);
      if (identity(log!) !== identity(updated)) throw pending();
      log = updated;
      length += bytes.length;
      await check();
    } catch { throw pending(); }
  };
  const close = async () => {
    // Drop the claim first. If it cannot be safely released, keep all
    // external evidence for the next review. Never unlink a replacement.
    if (claim) {
      await check();
      await fs.unlink(path.join(root, removalMarker));
    }
    if (!dir) return;
    for (const [name, expected] of [[logFile, log], [planFile, manifest]] as const) {
      if (!expected) continue;
      await same(dir, name, expected);
      await fs.unlink(path.join(dir, name));
    }
  };
  const release = () => { active.delete(token); };
  active.add(token);
  try {
    separate(root, home);
    await requireNoModRemoval(root);
    dir = await directory(space, home, true);
    if (!dir) throw pending();
    // These records are unique and immutable until the marker is visible.
    // Exclusive creation prevents overwriting a pre-existing destination.
    const { checksum, raw } = encodeGameRecord(plan);
    manifest = await createRemovalFile(dir, planFile, Buffer.from(raw));
    if ((await readGameRecord(space, home, game, true)).checksum !== checksum) throw pending();
    log = await createRemovalFile(dir, logFile, Buffer.alloc(0));
    const marker = Buffer.from(token + '\n' + digest([checksum, manifest, identity(log)]));
    claim = await createRemovalFile(root, removalMarker, marker);
    await check();
  } catch {
    await close().catch(() => {});
    release();
    throw pending();
  }
  return { folder, check, note, close, release };
}
