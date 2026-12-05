import crypto from 'node:crypto';
import fsp from 'node:fs/promises';
import path from 'node:path';
import type { ReceiptEntry } from '../types.ts';
import { ensureDir, pathExists } from '../util/fsx.ts';
import type { Logger } from '../util/log.ts';
import { silentLogger } from '../util/log.ts';
import { extractZip, type ExtractOptions } from './unzip.ts';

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

/** Publish verified bytes as a new directory entry, never through an existing
 * file's hard link or a changed symlink. */
export async function restoreVerifiedPreimage(target: string, bytes: Buffer): Promise<void> {
  const temporary = path.join(path.dirname(target), `.indiedeck-restore-${crypto.randomUUID()}.tmp`);
  const handle = await fsp.open(temporary, 'wx', 0o600);
  try {
    try { await handle.writeFile(bytes); } finally { await handle.close(); }
    await fsp.rename(temporary, target);
  } catch (error) {
    await fsp.rm(temporary, { force: true });
    throw error;
  }
}

async function lstatIfExists(file: string): Promise<Awaited<ReturnType<typeof fsp.lstat>> | undefined> {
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
  private readonly exclusiveWrites = new Map<ReceiptEntry, { dev: number; ino: number; complete: boolean }>();
  /**
   * One backup per path per transaction. A second write to the same file must
   * not overwrite the pristine copy with the installer's own intermediate
   * content - the backup has to stay the state the folder was in before we
   * touched it.
   */
  private readonly backups = new Map<string, string>();
  private readonly stamp: string;
  private committed = false;

  constructor(options: TransactionOptions) {
    this.root = path.resolve(options.root);
    this.backupDir = options.backupDir;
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
  private async backup(rel: string): Promise<string> {
    const key = rel.replace(/\\/g, '/').toLowerCase();
    const existing = this.backups.get(key);
    if (existing) return existing;

    const source = this.abs(rel);
    const backupRel = path.join(this.backupDir, this.stamp, rel);
    const dest = this.abs(backupRel);
    await ensureDir(path.dirname(dest));
    await fsp.cp(source, dest, { recursive: true });

    const normalised = backupRel.replace(/\\/g, '/');
    this.backups.set(key, normalised);
    return normalised;
  }

  /** Writes a file, recording whether it displaced an existing one. */
  async write(rel: string, data: Buffer | string, guard?: { expectedOriginal: Buffer; conflictMessage: string }): Promise<ReceiptEntry> {
    const normalised = rel.replace(/\\/g, '/');
    const target = this.abs(normalised);
    const buffer = Buffer.isBuffer(data) ? data : Buffer.from(data, 'utf8');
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

    if (guard) {
      const backupTarget = this.abs(path.join(this.backupDir, this.stamp, normalised));
      await ordinaryParents(target);
      await ordinaryParents(backupTarget);
      const before = await lstatIfExists(target);
      if (!existed || !before?.isFile() || before.nlink !== 1 || await lstatIfExists(backupTarget)) throw new Error(guard.conflictMessage);
    }
    if (existed) entry.backup = await this.backup(normalised);
    if (guard && entry.backup) {
      const backup = this.abs(entry.backup);
      await ordinaryParents(target);
      const currentStat = await lstatIfExists(target);
      const backupStat = await lstatIfExists(backup);
      if (!currentStat?.isFile() || currentStat.nlink !== 1 || !backupStat?.isFile() || backupStat.nlink !== 1
        || !(await fsp.readFile(backup)).equals(guard.expectedOriginal)
        || !(await fsp.readFile(target)).equals(guard.expectedOriginal)) throw new Error(guard.conflictMessage);
    }
    // Journal before the first target mutation. A short/failed write must still
    // be removable (or restorable from the backup) by rollback().
    this.journal.push(entry);
    if (!guard) await ensureDir(path.dirname(target));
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
    const current = await fsp.readFile(target, encoding);
    const updated = transform(current);
    if (updated === current) return undefined;
    return this.write(rel, Buffer.from(updated, encoding));
  }

  /**
   * Extracts an archive into `destRel`. The file list is resolved first so that
   * anything already on disk is backed up before a single byte is written.
   */
  async extract(archivePath: string, destRel: string, options: ExtractOptions = {}): Promise<ReceiptEntry[]> {
    const destAbs = this.abs(destRel === '.' ? '' : destRel);
    const preview = await extractZip(archivePath, destAbs, { ...options, dryRun: true });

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

    // Back up and journal every previewed target before extraction. If the
    // extractor stops halfway through, rollback still knows every path that
    // may have been created or displaced.
    for (const file of preview.files) {
      const rel = path.relative(this.root, path.join(destAbs, file)).replace(/\\/g, '/');
      const existed = await pathExists(this.abs(rel));
      const entry: ReceiptEntry = { path: rel, operation: existed ? 'modify' : 'create' };
      if (existed) entry.backup = await this.backup(rel);
      this.journal.push(entry);
      written.push(entry);
    }

    await extractZip(archivePath, destAbs, options);
    for (const entry of written) {
      // A v2 create/modify receipt without a post-write hash cannot safely
      // distinguish our payload from a later user edit. Hash failure therefore
      // fails the transaction instead of emitting unusable removal evidence.
      entry.sha256 = await hashFile(this.abs(entry.path));
    }
    return written;
  }

  /** Journal only after the exclusive open succeeds, so a conflict is never
   * mistaken for a file this operation should remove on rollback. */
  async create(rel: string, bytes: Buffer): Promise<ReceiptEntry> {
    const normalised = rel.replace(/\\/g, '/');
    const entry: ReceiptEntry = { path: normalised, operation: 'create', sha256: hash(bytes) };
    if (this.dryRun) return entry;
    const target = this.abs(normalised);
    await ordinaryParents(target);
    await ensureDir(path.dirname(target));
    await ordinaryParents(target);
    const handle = await fsp.open(target, 'wx');
    try {
      const { dev, ino } = await handle.stat();
      const identity = { dev, ino, complete: false };
      this.exclusiveWrites.set(entry, identity);
      this.journal.push(entry);
      await handle.writeFile(bytes);
      identity.complete = true;
    } finally { await handle.close(); }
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
    if (targetStat) entry.backup = await this.backup(normalised);
    // Record the target before copyFile so a partial copy or post-copy hash
    // failure remains rollback-visible.
    this.journal.push(entry);
    await ensureDir(path.dirname(target));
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

  commit(): ReceiptEntry[] {
    this.committed = true;
    return this.entries;
  }

  /** Undoes everything this transaction did, newest first, and reports gaps. */
  async rollback(): Promise<RollbackResult> {
    if (this.dryRun || this.committed) {
      return { status: 'not-run', attempted: 0, completed: 0, failures: [] };
    }
    const failures: RollbackFailure[] = [];
    let completed = 0;
    const attempted = this.journal.length;
    for (const entry of [...this.journal].reverse()) {
      try {
        const exclusive = this.exclusiveWrites.get(entry);
        if (exclusive) {
          const dest = this.abs(entry.path);
          await ordinaryParents(dest);
          const stat = await lstatIfExists(dest);
          if (stat) {
            if (!stat.isFile() || stat.nlink !== 1 || stat.dev !== exclusive.dev || stat.ino !== exclusive.ino ||
                (exclusive.complete && await hashFile(dest) !== entry.sha256)) throw new Error('Installed file has changed.');
            await fsp.unlink(dest);
          }
        } else if (entry.backupSha256 && entry.backup) {
          const target = this.abs(entry.path), backup = this.abs(entry.backup);
          await ordinaryParents(target);
          await ordinaryParents(backup);
          const source = await checkedCopyBytes(backup, entry.backupSha256);
          const current = await lstatIfExists(target);
          if (!current?.isFile() || current.nlink !== 1 || await hashFile(target) !== entry.sha256) {
            throw new Error('Configuration changed after the font was applied; backup retained.');
          }
          await restoreVerifiedPreimage(target, source);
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
    this.exclusiveWrites.clear();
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
