import crypto from 'node:crypto';
import { constants, type Stats } from 'node:fs';
import type { FileHandle } from 'node:fs/promises';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import type { ReceiptEntry } from '../types.ts';
import { readModBytes } from '../mods/target.ts';
import type { ModPublication } from '../mods/receipt-publication.ts';
import { ensureDir, pathExists } from '../util/fsx.ts';
import type { Logger } from '../util/log.ts';
import { silentLogger } from '../util/log.ts';
import { extractZip, MAX_ZIP_SOURCE_BYTES, type ExtractOptions } from './unzip.ts';

/**
 * Every write into a game folder goes through here.
 *
 * The rule that makes uninstall safe is that a write is either a `create` (the
 * file did not exist, so removing it restores the folder) or a `modify` (it did
 * exist, so a copy is taken first and removing it means putting that copy back).
 * Deleting a file we merely overwrote - a game's own plugins.js, a file another
 * mod owns - destroys data that was never ours.
 *
 * If anything throws mid-install, `rollback()` walks the journal backwards and
 * puts the folder back exactly as it was.
 */

export interface TransactionOptions {
  /** Root that every relative path is resolved against - the game folder. */
  root: string;
  /** Where displaced originals are copied to, relative to root. */
  backupDir: string;
  /** Bind displaced installer files to their original bytes in v2 receipts. */
  verifyBackups?: boolean;
  /** Recheck competing operations for forward writes only, never for rollback. */
  beforeMutation?: () => Promise<void>;
  logger?: Logger;
  dryRun?: boolean;
}

export interface RollbackFailure {
  /** Game-root-relative path from the transaction journal. */
  path: string;
  operation: ReceiptEntry['operation'];
  error: string;
}

export interface RollbackResult {
  /** `complete` means every journal entry was reversed without an I/O error. */
  status: 'complete' | 'partial' | 'not-run';
  attempted: number;
  completed: number;
  failures: RollbackFailure[];
}

function hash(data: Buffer): string {
  return crypto.createHash('sha256').update(data).digest('hex');
}

async function hashFile(file: string): Promise<string> {
  return hash(await fsp.readFile(file));
}

interface VerifiedRemoval {
  current: Buffer;
  backup: string;
  receipt: string;
  beforePublish?: () => Promise<void>;
  bindReplacement?: (temporary: string) => Promise<void>;
}

async function restoreStamp(file: string) {
  await ordinaryParents(file);
  const stat = await fsp.lstat(file, { bigint: true });
  if (!stat.isFile() || stat.nlink !== 1n) throw new Error(changed);
  return { dev: stat.dev, ino: stat.ino, size: stat.size, mtime: stat.mtimeNs, ctime: stat.ctimeNs };
}

type RestoreStamp = Awaited<ReturnType<typeof restoreStamp>>;
async function confirmRestoreFile(file: string, stamp: RestoreStamp, bytes?: Buffer) {
  if (bytes) {
    const id = { dev: Number(stamp.dev), ino: Number(stamp.ino) };
    await withRegularFile(file, id, 'r', handle => checkedContent(file, handle, id, [bytes]));
  }
  const next = await restoreStamp(file);
  if (next.dev !== stamp.dev || next.ino !== stamp.ino || next.size !== stamp.size ||
      next.mtime !== stamp.mtime || next.ctime !== stamp.ctime) throw new Error(changed);
}

/** Publish verified bytes as a new directory entry. Retry sharing conflicts
 * only during a reviewed removal of a still-present, verified file. */
export async function restoreVerifiedPreimage(target: string, bytes: Buffer, removal?: VerifiedRemoval) {
  const reviewed = removal && {
    ...removal, targetStamp: await restoreStamp(target), backupStamp: await restoreStamp(removal.backup),
    receiptStamp: await restoreStamp(removal.receipt).catch(error => {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      return undefined;
    }),
  };
  return publishVerifiedBytes(target, bytes, reviewed && (async (temporary, written) => {
    await reviewed.bindReplacement?.(temporary);
    await reviewed.beforePublish?.();
    await confirmRestoreFile(reviewed.backup, reviewed.backupStamp, bytes);
    await confirmRestoreFile(temporary, written, bytes);
    if (reviewed.receiptStamp) await confirmRestoreFile(reviewed.receipt, reviewed.receiptStamp);
    await confirmRestoreFile(target, reviewed.targetStamp, reviewed.current);
  }), !!reviewed?.receiptStamp);
}

async function publishVerifiedBytes(target: string, bytes: Buffer,
  check?: (temporary: string, written: RestoreStamp) => Promise<void>, retryBusy = false) {
  const temporary = path.join(path.dirname(target), `.indiedeck-restore-${crypto.randomUUID()}.tmp`);
  const handle = await fsp.open(temporary, 'wx', 0o600);
  let created: { dev: bigint; ino: bigint } | undefined, ready: RestoreStamp | undefined;
  try {
    try {
      created = await handle.stat({ bigint: true });
      await handle.writeFile(bytes);
      await handle.sync();
    } finally { await handle.close(); }
    const written = await restoreStamp(temporary);
    if (written.dev !== created.dev || written.ino !== created.ino || written.size !== BigInt(bytes.length)) {
      throw new Error(changed);
    }
    ready = written;
    const waits = [25, 75, 150];
    for (let attempt = 0; ; attempt++) {
      await check?.(temporary, written);
      try {
        await fsp.rename(temporary, target);
        return created;
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        const busy = code === 'EBUSY' || (process.platform === 'win32' && code === 'EPERM');
        const wait = waits[attempt];
        if (!retryBusy || !busy || wait === undefined) throw error;
        await delay(wait);
      }
    }
  } catch (error) {
    // A replacement, including a byte-identical one, is not ours to clean.
    if (created) {
      try {
        const own = ready ?? await restoreStamp(temporary);
        if (own.dev !== created.dev || own.ino !== created.ino || own.size > BigInt(bytes.length)) throw new Error(changed);
        await confirmRestoreFile(temporary, own, bytes.subarray(0, Number(own.size)));
        await fsp.unlink(temporary);
      } catch { /* Preserve uncertain files and report the original failure. */ }
    }
    throw error;
  }
}

async function lstatIfExists(file: string): Promise<Stats | undefined> {
  try {
    return await fsp.lstat(file);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw err;
  }
}

async function ordinaryParents(file: string): Promise<void> {
  const parent = path.dirname(path.resolve(file)), root = path.parse(parent).root;
  let cursor = root;
  const parts = [root, ...parent.slice(root.length).split(path.sep).filter(Boolean).map((part) => { cursor = path.join(cursor, part); return cursor; })];
  for (const part of parts) {
    const stat = await lstatIfExists(part);
    if (!stat) return;
    if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error('Linked or non-directory copy ancestry is not supported.');
  }
}

interface FileIdentity { dev: number; ino: number }
interface ExclusiveWrite {
  target?: FileIdentity; planned: Buffer; complete: boolean;
  empty?: { dev: bigint; ino: bigint; ctimeNs: bigint };
  verifyPublication?: () => Promise<void>;
}
interface GuardedWrite {
  target: FileIdentity;
  backup: FileIdentity;
  // With multiple writes, the on-disk backup remains the first preimage.
  first?: Buffer;
  original: Buffer;
  planned: Buffer;
  emptied?: boolean;
  started: boolean;
  complete: boolean;
}

const changed = 'File or backup changed during the transaction. Recovery requires review.';

function regular(stat: Stats, id: FileIdentity): boolean {
  return stat.isFile() && !stat.isSymbolicLink() && stat.nlink === 1 && stat.dev === id.dev && stat.ino === id.ino;
}

/** Compare through the descriptor that will actually be modified. Explicit
 * read offsets leave its write position at zero. Never allocate based on
 * the size of a file that may have been replaced since the review. */
async function checkedContent(file: string, handle: FileHandle, id: FileIdentity,
  allowed: Buffer[], prefix?: Buffer, message = changed): Promise<Buffer> {
  const stat = await handle.stat();
  if (!regular(stat, id)) throw new Error(message);
  let candidates = allowed.filter(bytes => bytes.length === stat.size);
  if (prefix && stat.size <= prefix.length) candidates.push(prefix.subarray(0, stat.size));
  const chunk = Buffer.alloc(Math.min(64 * 1024, stat.size));
  for (let offset = 0; candidates.length && offset < stat.size;) {
    const { bytesRead } = await handle.read(chunk, 0, Math.min(chunk.length, stat.size - offset), offset);
    if (!bytesRead) throw new Error(message);
    candidates = candidates.filter(bytes => chunk.subarray(0, bytesRead).equals(bytes.subarray(offset, offset + bytesRead)));
    offset += bytesRead;
  }
  await ordinaryParents(file);
  const current = await fsp.lstat(file);
  if (!candidates[0] || !regular(current, id) || current.size !== stat.size ||
      current.mtimeMs !== stat.mtimeMs || current.ctimeMs !== stat.ctimeMs) throw new Error(message);
  return candidates[0];
}

async function withRegularFile<T>(file: string, id: FileIdentity, flags: 'r' | 'r+',
  action: (handle: FileHandle) => Promise<T>, message = changed): Promise<T> {
  await ordinaryParents(file);
  if (!regular(await fsp.lstat(file), id)) throw new Error(message);
  const handle = await fsp.open(file, flags);
  try {
    if (!regular(await handle.stat(), id)) throw new Error(message);
    return await action(handle);
  } finally { await handle.close(); }
}

type InPlaceEdit = Omit<GuardedWrite, 'backup' | 'first'>;

async function writeInPlace(target: string, state: InPlaceEdit, message: string,
  beforeMutation?: () => Promise<void>, verifyBackup?: () => Promise<void>) {
  const { target: before, original, planned } = state;
  await withRegularFile(target, before, 'r+', async handle => {
    await beforeMutation?.();
    await checkedContent(target, handle, before, [original], undefined, message);
    await handle.truncate(0);
    state.emptied = true;
    if (beforeMutation) {
      // Never claim a prefix another editor wrote after the truncation.
      await beforeMutation();
      await checkedContent(target, handle, before, [Buffer.alloc(0)], undefined, message);
    }
    state.started = true;
    await fsp.writeFile(handle, planned);
    state.complete = true;
    await handle.sync();
    await verifyBackup?.();
    await checkedContent(target, handle, before, [planned], undefined, message);
  }, message);
}

async function undoInPlace(target: string, state: InPlaceEdit) {
  const { original, planned } = state;
  await withRegularFile(target, state.target, 'r+', async handle => {
    const allowed = state.started ? [original, planned] : state.emptied ? [original, Buffer.alloc(0)] : [original];
    const current = await checkedContent(target, handle, state.target,
      allowed, state.started && !state.complete ? planned : undefined);
    if (current === original) return;
    await handle.truncate(0);
    await fsp.writeFile(handle, original);
    await handle.sync();
    await checkedContent(target, handle, state.target, [original]);
  });
}

/** A registry flip keeps the first persistent .bak. Roll a failed attempt
 * back to the immediately preceding settings, not to that older snapshot. */
export async function updateModRegistry(target: string, original: Buffer, planned: Buffer,
  checkReview: () => Promise<void>, guard: () => Promise<void>) {
  const state: InPlaceEdit = { target: await fsp.lstat(target), original, planned, started: false, complete: false };
  await checkReview();
  try {
    await writeInPlace(target, state, 'ui.mods.stale', guard);
    await guard();
    await withRegularFile(target, state.target, 'r', handle => checkedContent(target, handle, state.target, [planned]));
  } catch (error) {
    if (state.emptied) {
      try { await undoInPlace(target, state); }
      catch { throw new Error('ui.mods.registryReview'); }
    }
    throw error;
  }
}

async function checkedCopyBytes(file: string, expectedSha256: string): Promise<Buffer> {
  if (!/^[0-9a-f]{64}$/i.test(expectedSha256)) throw new Error('Invalid expected copy checksum.');
  const limit = 256 * 1024 * 1024;
  const handle = await fsp.open(file, 'r');
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > limit) throw new Error('Checked copy source is not a bounded regular file.');
    const chunks: Buffer[] = [], buffer = Buffer.alloc(64 * 1024); let total = 0;
    for (;;) {
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, total);
      if (!bytesRead) break;
      total += bytesRead;
      if (total > limit) throw new Error('Checked copy size limit exceeded.');
      chunks.push(Buffer.from(buffer.subarray(0, bytesRead)));
    }
    const bytes = Buffer.concat(chunks, total);
    if (hash(bytes) !== expectedSha256.toLowerCase()) throw new Error('Copy source changed after verification.');
    return bytes;
  } finally { await handle.close(); }
}

export class FileTransaction {
  readonly root: string;
  private readonly backupDir: string;
  private readonly log: Logger;
  private readonly dryRun: boolean;
  private readonly journal: ReceiptEntry[] = [];
  private readonly exclusiveWrites = new Map<ReceiptEntry, ExclusiveWrite>();
  private linkedModFile?: string;
  // These bytes and identities are transaction-local, never part of a receipt.
  private readonly guardedWrites = new Map<ReceiptEntry, GuardedWrite>();
  private readonly publishedFiles = new Map<ReceiptEntry, FileIdentity>();
  /**
   * One backup per path per transaction. A second write to the same file must
   * not overwrite the pristine copy with the installer's own intermediate
   * content - the backup has to stay the state the folder was in before we
   * touched it.
   */
  private readonly backups = new Map<string, string>();
  private readonly verifyBackups: boolean;
  private readonly beforeMutation: TransactionOptions['beforeMutation'];
  private readonly verified = new Map<string, string>();
  private readonly stamp: string;
  private committed = false;

  constructor(options: TransactionOptions) {
    this.root = path.resolve(options.root);
    this.backupDir = options.backupDir;
    this.verifyBackups = options.verifyBackups === true;
    this.beforeMutation = options.beforeMutation;
    this.log = options.logger ?? silentLogger;
    this.dryRun = options.dryRun ?? false;
    this.stamp = new Date().toISOString().replace(/[:.]/g, '-');
  }

  get entries(): ReceiptEntry[] {
    return [...this.journal];
  }

  private abs(rel: string): string {
    const target = path.resolve(this.root, rel);
    if (target !== this.root && !target.startsWith(this.root + path.sep)) {
      throw new Error(`Refusing to touch a path outside the game folder: ${rel}`);
    }
    return target;
  }

  /** Copies an existing file aside once and returns the backup's relative path. */
  private async backup(rel: string, exclusive = false): Promise<string> {
    const key = rel.replace(/\\/g, '/').toLowerCase();
    const existing = this.backups.get(key);
    if (existing) {
      if (exclusive) throw new Error('A guarded backup already exists in this transaction.');
      return existing;
    }

    const source = this.abs(rel);
    const backupRel = path.join(this.backupDir, this.stamp, rel);
    const dest = this.abs(backupRel);
    await this.beforeMutation?.();
    await ensureDir(path.dirname(dest));
    if (exclusive) {
      await this.beforeMutation?.();
      await ordinaryParents(dest);
      await fsp.cp(source, dest, { force: false, errorOnExist: true, mode: constants.COPYFILE_EXCL });
    } else await fsp.cp(source, dest, { recursive: true });

    const normalised = backupRel.replace(/\\/g, '/');
    this.backups.set(key, normalised);
    return normalised;
  }

  private async backupModified(entry: ReceiptEntry) {
    if (!this.verifyBackups) {
      entry.backup = await this.backup(entry.path);
      return;
    }
    const target = this.abs(entry.path);
    const stamp = await restoreStamp(target);
    const key = entry.path.replace(/\\/g, '/').toLowerCase();
    const known = this.backups.get(key);
    // Hash the original before copying. A hash of just the backup would
    // bless a substituted file. A repeated write keeps the first preimage.
    const digest = known ? this.verified.get(known) : hash(await readModBytes(this.root, entry.path, MAX_ZIP_SOURCE_BYTES));
    if (!digest) throw new Error(changed);
    const backup = known ?? await this.backup(entry.path, true);
    if (hash(await readModBytes(this.root, backup, MAX_ZIP_SOURCE_BYTES)) !== digest) throw new Error(changed);
    await confirmRestoreFile(target, stamp);
    this.verified.set(backup, digest);
    entry.backup = backup;
    entry.backupSha256 = digest;
  }

  /** Writes a file, recording whether it displaced an existing one. */
  async write(rel: string, data: Buffer | string, guard?: {
    expectedOriginal: Buffer; conflictMessage: string; beforeWrite?: (backup: string) => Promise<void>;
  }): Promise<ReceiptEntry> {
    const normalised = rel.replace(/\\/g, '/');
    const target = this.abs(normalised);
    const buffer = Buffer.isBuffer(data) ? (guard || this.verifyBackups ? Buffer.from(data) : data) : Buffer.from(data, 'utf8');
    const existed = await pathExists(target);

    const entry: ReceiptEntry = {
      path: normalised,
      operation: existed ? 'modify' : 'create',
      sha256: hash(buffer),
    };
    if (this.dryRun) {
      this.journal.push(entry);
      return entry;
    }

    // Verified loose files and registry patches need the same identity
    // protection as settings. Matching bytes alone cannot authorize rollback.
    if (!guard && this.verifyBackups && !existed) return this.create(normalised, buffer);
    if (guard || this.verifyBackups) {
      const message = guard?.conflictMessage ?? changed;
      const key = normalised.toLowerCase();
      const known = this.verifyBackups && !guard?.beforeWrite ? this.backups.get(key) : undefined;
      const backupTarget = this.abs(known ?? path.join(this.backupDir, this.stamp, normalised));
      await ordinaryParents(target);
      await ordinaryParents(backupTarget);
      if (!existed || (!known && await lstatIfExists(backupTarget))) throw new Error(message);
      const before = await fsp.lstat(target);
      const original = guard ? Buffer.from(guard.expectedOriginal)
        : await readModBytes(this.root, normalised, MAX_ZIP_SOURCE_BYTES);
      const first = known ? await checkedCopyBytes(backupTarget, this.verified.get(known) ?? '') : undefined;
      const verifySource = (handle: FileHandle) => checkedContent(target, handle, before, [original], undefined, message);
      await withRegularFile(target, before, 'r', verifySource, message);
      entry.backup = known ?? await this.backup(normalised, true);
      const backup = await fsp.lstat(backupTarget);
      const verifyBackup = (handle: FileHandle) => checkedContent(backupTarget, handle, backup, [first ?? original], undefined, message);
      await withRegularFile(backupTarget, backup, 'r+', async handle => {
        await handle.sync();
        await verifyBackup(handle);
      }, message);
      await withRegularFile(target, before, 'r', verifySource, message);
      if (this.verifyBackups) {
        entry.backupSha256 = hash(first ?? original);
        this.verified.set(entry.backup, entry.backupSha256);
      }
      await guard?.beforeWrite?.(entry.backup);

      // Once the caller has recorded a pending save, retain evidence even on
      // a failed write. Never fall back to an unconditional path-based copy.
      const state: GuardedWrite = { target: before, backup, first, original, planned: buffer, started: false, complete: false };
      this.guardedWrites.set(entry, state);
      this.journal.push(entry);
      await withRegularFile(backupTarget, backup, 'r', verifyBackup, message);
      await writeInPlace(target, state, message, this.beforeMutation,
        async () => { await withRegularFile(backupTarget, backup, 'r', verifyBackup, message); });
      return entry;
    }
    if (existed) await this.backupModified(entry);
    await ensureDir(path.dirname(target));
    await this.beforeMutation?.();
    // Journal only after admission, before the first target mutation.
    this.journal.push(entry);
    await fsp.writeFile(target, buffer);
    return entry;
  }

  /**
   * Read-modify-write of an existing text file. The original is backed up, so a
   * later uninstall restores it verbatim rather than deleting a file the game
   * shipped.
   */
  async patch(rel: string, transform: (current: string) => string, encoding: BufferEncoding = 'utf8'): Promise<ReceiptEntry | undefined> {
    const target = this.abs(rel);
    if (!(await pathExists(target))) return undefined;
    const bytes = this.verifyBackups ? await readModBytes(this.root, rel, MAX_ZIP_SOURCE_BYTES) : await fsp.readFile(target);
    const current = bytes.toString(encoding);
    const updated = transform(current);
    if (updated === current) return undefined;
    return this.write(rel, Buffer.from(updated, encoding),
      this.verifyBackups ? { expectedOriginal: bytes, conflictMessage: changed } : undefined);
  }

  /**
   * Extracts an archive into `destRel`. The file list is resolved first so that
   * anything already on disk is backed up before a single byte is written.
   */
  async extract(archivePath: string, destRel: string, options: ExtractOptions = {},
    review?: (paths: readonly string[]) => Promise<void>): Promise<ReceiptEntry[]> {
    const destAbs = this.abs(destRel === '.' ? '' : destRel);
    const preview = await extractZip(archivePath, destAbs, { ...options, dryRun: true });
    // Review the extractor's normalized game-relative outputs before any
    // backup or journal mutation. Bind an interactive review to one archive.
    if (review) {
      if (!options.expectedSha256) throw new Error('A reviewed archive requires a verified source.');
      await review(preview.files.map(file => path.relative(this.root, path.join(destAbs, file)).replace(/\\/g, '/')));
    }

    const written: ReceiptEntry[] = [];
    if (this.dryRun) {
      for (const file of preview.files) {
        const rel = path.relative(this.root, path.join(destAbs, file)).replace(/\\/g, '/');
        const entry: ReceiptEntry = { path: rel, operation: (await pathExists(this.abs(rel))) ? 'modify' : 'create' };
        this.journal.push(entry);
        written.push(entry);
      }
      return written;
    }

    // Back up every previewed target before extraction. For a verified
    // installer, journal only files the staged ZIP writer actually published.
    for (const file of preview.files) {
      const rel = path.relative(this.root, path.join(destAbs, file)).replace(/\\/g, '/');
      const existed = await pathExists(this.abs(rel));
      const entry: ReceiptEntry = { path: rel, operation: existed ? 'modify' : 'create' };
      if (existed) await this.backupModified(entry);
      if (!this.verifyBackups) this.journal.push(entry);
      written.push(entry);
    }

    const outputs = new Map(written.map(entry => [this.abs(entry.path), entry]));
    await extractZip(archivePath, destAbs, options, !this.verifyBackups ? undefined : {
      beforePublish: async (target, digest) => {
        await this.beforeMutation?.();
        const entry = outputs.get(target);
        if (!entry) throw new Error(changed);
        if (entry.operation === 'create') {
          if (await lstatIfExists(target)) throw new Error(changed);
        } else if (!entry.backup || !entry.backupSha256 ||
            hash(await readModBytes(this.root, entry.backup, MAX_ZIP_SOURCE_BYTES)) !== entry.backupSha256 ||
            hash(await readModBytes(this.root, entry.path, MAX_ZIP_SOURCE_BYTES)) !== entry.backupSha256) {
          throw new Error(changed);
        }
        entry.sha256 = digest;
      },
      published: (target, staged) => {
        const entry = outputs.get(target)!;
        this.publishedFiles.set(entry, { dev: staged.dev, ino: staged.ino });
        this.journal.push(entry);
      },
    });
    for (const entry of written) {
      // A v2 create/modify receipt without a post-write hash cannot safely
      // distinguish our payload from a later user edit. Hash failure therefore
      // fails the transaction instead of emitting unusable removal evidence.
      const digest = await hashFile(this.abs(entry.path));
      if (this.verifyBackups && digest !== entry.sha256) throw new Error(changed);
      entry.sha256 = digest;
    }
    return written;
  }

  /** Journal only after the exclusive open succeeds, so a conflict is never
   * mistaken for a file this operation should remove on rollback. */
  async create(rel: string, bytes: Buffer, mode = 0o666,
    beforePopulate?: (id: { dev: bigint; ino: bigint }) => Promise<void>): Promise<ReceiptEntry> {
    const normalised = rel.replace(/\\/g, '/');
    const entry: ReceiptEntry = { path: normalised, operation: 'create', sha256: hash(bytes) };
    if (this.dryRun) return entry;
    const target = this.abs(normalised);
    await this.beforeMutation?.();
    await ordinaryParents(target);
    // Recovery publishes only in an existing, previously verified parent.
    if (!beforePopulate) await ensureDir(path.dirname(target));
    await this.beforeMutation?.();
    await ordinaryParents(target);
    const handle = await fsp.open(target, 'wx', mode);
    // An exclusive open already created the file. If the first stat fails
    // we cannot prove which file to remove and must report a partial rollback.
    const state: ExclusiveWrite = { planned: bytes, complete: false };
    this.exclusiveWrites.set(entry, state);
    this.journal.push(entry);
    try {
      const identity = await handle.stat();
      const created = await fsp.lstat(target);
      if (!regular(created, identity) || created.size !== 0 || identity.size !== 0) throw new Error(changed);
      state.target = identity;
      if (beforePopulate || this.beforeMutation) {
        const id = await handle.stat({ bigint: true });
        state.empty = { dev: id.dev, ino: id.ino, ctimeNs: id.ctimeNs };
        await this.beforeMutation?.();
        await beforePopulate?.({ dev: id.dev, ino: id.ino });
        const now = await fsp.lstat(target, { bigint: true });
        if (!now.isFile() || now.nlink !== 1n || now.size !== 0n ||
            now.dev !== id.dev || now.ino !== id.ino || now.ctimeNs !== id.ctimeNs) throw new Error(changed);
        state.empty = undefined;
      }
      await handle.writeFile(bytes);
      state.complete = true;
      await handle.sync();
      await withRegularFile(target, identity, 'r', reader => checkedContent(target, reader, identity, [bytes]));
      if (hash(bytes) !== entry.sha256) throw new Error(changed);
    } finally { await handle.close(); }
    return entry;
  }

  /** Stage a new loose DLL only after the source and parent pass the same
   * checks as a checked copy. A competing destination is never overwritten. */
  async addModDll(source: string, rel: string, expected: string,
    prepare: (entry: ReceiptEntry, bytes: Buffer) => Promise<ModPublication>) {
    if (this.dryRun || !this.verifyBackups || !/\.dll$/i.test(rel)) throw new Error(changed);
    const target = this.abs(rel);
    await ordinaryParents(source);
    const bytes = await checkedCopyBytes(source, expected);
    if (!bytes.length) throw new Error('ui.mods.unsafe');
    await this.beforeMutation?.();
    await ordinaryParents(target);
    await ensureDir(path.dirname(target));
    await ordinaryParents(target);
    await this.beforeMutation?.();
    const publication = await prepare({ path: rel, operation: 'create', sha256: expected }, bytes);
    if (publication.file !== rel || publication.bytes !== bytes) throw new Error(changed);
    return this.publishModFile(publication);
  }

  /** While both names exist preserve the pair and prior journal entries.
   * After retiring the alias, rollback must still verify the exact object. */
  async publishModFile(publication: ModPublication) {
    const { file, bytes, id } = publication;
    if (this.dryRun || this.committed || this.linkedModFile) throw new Error(changed);
    try {
      await publication.link(() => { this.linkedModFile = file; });
    } catch (error) {
      if (this.linkedModFile) throw new Error('ui.mods.installPending', { cause: error });
      throw error;
    }
    this.linkedModFile = undefined;
    const entry: ReceiptEntry = { path: file, operation: 'create', sha256: hash(bytes) };
    this.journal.push(entry);
    this.exclusiveWrites.set(entry, { planned: bytes, target: id, complete: true, verifyPublication: publication.verify });
    await publication.verify().catch(() => { throw new Error('ui.mods.stale'); });
    return entry;
  }

  /** Replace an approved DLL without ever truncating the loaded path. Until
   * publication even an abrupt process exit leaves the old DLL in place. */
  async replaceModDll(source: string, rel: string, expected: string, preimage: string,
    prepare?: (entry: ReceiptEntry) => Promise<(temporary: string) => Promise<void>>): Promise<ReceiptEntry> {
    if (this.dryRun || !this.verifyBackups || !/\.dll$/i.test(rel)) throw new Error(changed);
    const target = this.abs(rel);
    await ordinaryParents(source);
    const bytes = await checkedCopyBytes(source, expected);
    const before = await restoreStamp(target);
    const original = await checkedCopyBytes(target, preimage);
    const entry: ReceiptEntry = { path: rel, operation: 'modify', sha256: expected };
    await this.backupModified(entry);
    if (!entry.backup || entry.backupSha256 !== preimage) throw new Error(changed);
    const backup = this.abs(entry.backup), saved = await restoreStamp(backup);
    await this.beforeMutation?.();
    const bind = await prepare?.(entry);
    const id = await publishVerifiedBytes(target, bytes, async (temporary, written) => {
      await bind?.(temporary);
      await confirmRestoreFile(backup, saved, original);
      await confirmRestoreFile(temporary, written, bytes);
      await this.beforeMutation?.();
      await confirmRestoreFile(target, before, original);
    });
    this.journal.push(entry);
    const published = { dev: Number(id.dev), ino: Number(id.ino) };
    this.publishedFiles.set(entry, published);
    await withRegularFile(target, published, 'r', handle => checkedContent(target, handle, published, [bytes]));
    return entry;
  }

  /** Copies one regular file from outside the game folder into it. */
  async copyIn(sourceAbs: string, destRel: string, expectedSha256?: string, createOnly = false): Promise<ReceiptEntry> {
    const normalised = destRel.replace(/\\/g, '/');
    const target = this.abs(normalised);
    const sourceStat = await fsp.lstat(sourceAbs);
    if (!sourceStat.isFile() || sourceStat.isSymbolicLink() || sourceStat.nlink !== 1) {
      throw new Error('copyIn only supports regular files; directory copies require per-file receipt entries.');
    }
    const targetStat = await lstatIfExists(target);
    if (targetStat && (!targetStat.isFile() || targetStat.isSymbolicLink() || targetStat.nlink !== 1)) {
      throw new Error(`copyIn destination is not a regular file: ${normalised}`);
    }
    if (createOnly && !expectedSha256) throw new Error('An exclusive copy requires a verified source.');
    if (this.verifyBackups && !expectedSha256) {
      await ordinaryParents(sourceAbs);
      expectedSha256 = hash(await readModBytes(path.dirname(sourceAbs), path.basename(sourceAbs), MAX_ZIP_SOURCE_BYTES));
    }
    if (expectedSha256) {
      await ordinaryParents(sourceAbs); await ordinaryParents(target);
      const bytes = await checkedCopyBytes(sourceAbs, expectedSha256);
      if (createOnly) return this.create(normalised, bytes);
      return this.write(normalised, bytes);
    }
    const entry: ReceiptEntry = {
      path: normalised,
      operation: targetStat ? 'modify' : 'create',
      sha256: await hashFile(sourceAbs),
    };

    if (this.dryRun) {
      this.journal.push(entry);
      return entry;
    }
    if (targetStat) await this.backupModified(entry);
    await ensureDir(path.dirname(target));
    await this.beforeMutation?.();
    this.journal.push(entry);
    await fsp.copyFile(sourceAbs, target);
    entry.sha256 = await hashFile(target);
    return entry;
  }

  /** Snapshots a path without changing it - used before running a patcher. */
  async snapshot(rel: string): Promise<ReceiptEntry | undefined> {
    const target = this.abs(rel);
    if (!(await pathExists(target))) return undefined;
    if (this.dryRun) return { path: rel, operation: 'modify' };
    const entry: ReceiptEntry = { path: rel.replace(/\\/g, '/'), operation: 'snapshot', backup: await this.backup(rel) };
    this.journal.push(entry);
    return entry;
  }

  /** Bind a caller's post-write snapshot to the actual file we wrote. A
   * same-content replacement must not become the subject of a later undo. */
  async verifyWrittenFile(rel: string): Promise<void> {
    const entry = this.journal.at(-1);
    if (!entry || entry.path !== rel.replace(/\\/g, '/')) throw new Error(changed);
    const state = this.guardedWrites.get(entry) ?? this.exclusiveWrites.get(entry);
    const id = state?.target;
    if (!state?.complete || !id) throw new Error(changed);
    const file = this.abs(entry.path);
    await withRegularFile(file, id, 'r', handle => checkedContent(file, handle, id, [state.planned]));
  }

  /** The new receipt is part of the same journal. Recheck its file, the
   * published payloads and the referenced preimages before committing. */
  async verifyModInstallation(): Promise<void> {
    for (const entry of this.journal) {
      const published = this.publishedFiles.get(entry);
      const state = this.guardedWrites.get(entry) ?? this.exclusiveWrites.get(entry);
      const id = published ?? state?.target;
      await this.exclusiveWrites.get(entry)?.verifyPublication?.();
      if (!id || (!published && !state?.complete) || !entry.sha256) throw new Error(changed);
      if (entry.operation === 'modify') {
        if (!entry.backupSha256 || !entry.backup ||
            hash(await readModBytes(this.root, entry.backup, MAX_ZIP_SOURCE_BYTES)) !== entry.backupSha256) {
          throw new Error(changed);
        }
      }
      const file = this.abs(entry.path);
      if (!regular(await fsp.lstat(file), id) ||
          hash(await readModBytes(this.root, entry.path, MAX_ZIP_SOURCE_BYTES)) !== entry.sha256 ||
          !regular(await fsp.lstat(file), id)) throw new Error(changed);
    }
  }

  commit(): ReceiptEntry[] {
    this.committed = true;
    this.publishedFiles.clear();
    this.guardedWrites.clear();
    this.exclusiveWrites.clear();
    return this.entries;
  }

  /** Undoes everything this transaction did, newest first, and reports gaps. */
  async rollback(): Promise<RollbackResult> {
    if (this.dryRun || this.committed) {
      return { status: 'not-run', attempted: 0, completed: 0, failures: [] };
    }
    if (this.linkedModFile) {
      return { status: 'partial', attempted: 0, completed: 0,
        failures: [{ path: this.linkedModFile, operation: 'create', error: 'ui.mods.installPending' }] };
    }
    const failures: RollbackFailure[] = [];
    let completed = 0;
    const attempted = this.journal.length;
    for (const entry of [...this.journal].reverse()) {
      try {
        const published = this.publishedFiles.get(entry);
        const guarded = this.guardedWrites.get(entry);
        const exclusive = this.exclusiveWrites.get(entry);
        if (guarded) {
          const target = this.abs(entry.path), backup = this.abs(entry.backup!);
          await withRegularFile(backup, guarded.backup, 'r', handle =>
            checkedContent(backup, handle, guarded.backup, [guarded.first ?? guarded.original]));
          await undoInPlace(target, guarded);
        } else if (exclusive) {
          const dest = this.abs(entry.path);
          const identity = exclusive.target;
          if (!identity) throw new Error(changed);
          await ordinaryParents(dest);
          const stat = await lstatIfExists(dest);
          if (stat) {
            if (hash(exclusive.planned) !== entry.sha256) throw new Error(changed);
            if (exclusive.empty) {
              // Before the first payload write, even a matching prefix is
              // someone else's data. Only the untouched empty slot is ours.
              const now = await fsp.lstat(dest, { bigint: true });
              const empty = exclusive.empty;
              if (!now.isFile() || now.nlink !== 1n || now.size !== 0n || now.dev !== empty.dev ||
                  now.ino !== empty.ino || now.ctimeNs !== empty.ctimeNs) throw new Error(changed);
            } else {
              await withRegularFile(dest, identity, 'r', handle =>
                checkedContent(dest, handle, identity, [exclusive.planned], exclusive.complete ? undefined : exclusive.planned));
            }
            await exclusive.verifyPublication?.();
            await fsp.unlink(dest);
          }
        } else if (entry.backupSha256 && entry.backup) {
          const target = this.abs(entry.path), backup = this.abs(entry.backup);
          await ordinaryParents(target);
          await ordinaryParents(backup);
          const source = await checkedCopyBytes(backup, entry.backupSha256);
          const current = await lstatIfExists(target);
          if (!current?.isFile() || current.nlink !== 1 || (published && !regular(current, published))) throw new Error(changed);
          const present = await hashFile(target);
          // Extraction may have stopped while preparing a different backup.
          if (present !== entry.backupSha256) {
            if (present !== entry.sha256) throw new Error(changed);
            const stamp = await restoreStamp(target);
            if (published && (Number(stamp.dev) !== published.dev || Number(stamp.ino) !== published.ino)) throw new Error(changed);
            await publishVerifiedBytes(target, source, async (temporary, written) => {
              await confirmRestoreFile(temporary, written, source);
              if (await hashFile(target) !== entry.sha256) throw new Error(changed);
              await confirmRestoreFile(target, stamp);
            });
          }
        } else if (entry.operation === 'create' && this.verifyBackups) {
          // A late stop may coincide with a replacement. Never recursively
          // remove an unrecognised path that reused a published ZIP name.
          const target = this.abs(entry.path);
          await ordinaryParents(target);
          const current = await lstatIfExists(target);
          if (current) {
            if (!entry.sha256 || (published && !regular(current, published))) throw new Error(changed);
            const before = await restoreStamp(target);
            await checkedCopyBytes(target, entry.sha256);
            await confirmRestoreFile(target, before);
            await fsp.unlink(target);
          }
        } else if (entry.operation === 'create') {
          await fsp.rm(this.abs(entry.path), { recursive: true, force: true });
        } else if (!entry.backup) {
          throw new Error('No backup was recorded for this journal entry.');
        } else {
          const from = this.abs(entry.backup);
          if (!(await pathExists(from))) throw new Error(`Backup is missing: ${entry.backup}`);
          await ensureDir(path.dirname(this.abs(entry.path)));
          await fsp.cp(from, this.abs(entry.path), { recursive: true });
        }
        completed += 1;
      } catch (err) {
        const error = (err as Error).message;
        failures.push({ path: entry.path, operation: entry.operation, error });
        this.log.warn(`rollback could not restore ${entry.path}: ${error}`);
      }
    }
    this.journal.length = 0;
    this.backups.clear();
    this.verified.clear();
    this.publishedFiles.clear();
    this.exclusiveWrites.clear();
    this.guardedWrites.clear();
    return {
      status: failures.length === 0 ? 'complete' : 'partial',
      attempted,
      completed,
      failures,
    };
  }
}

/** Runs `fn` inside a transaction, rolling back if it throws. */
export async function withTransaction<T>(
  options: TransactionOptions,
  fn: (tx: FileTransaction) => Promise<T>,
): Promise<{ result: T; entries: ReceiptEntry[] }> {
  const tx = new FileTransaction(options);
  try {
    const result = await fn(tx);
    return { result, entries: tx.commit() };
  } catch (err) {
    const rollbackResult = await tx.rollback();
    throw Object.assign(err as Error, { rollbackResult });
  }
}
