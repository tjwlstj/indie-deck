import fs from 'node:fs/promises';
import path from 'node:path';
import { MAX_ZIP_ENTRIES, MAX_ZIP_SOURCE_BYTES, MAX_ZIP_TOTAL_BYTES } from './unzip.ts';

export type ModRecoveryIssue = 'unsafe' | 'link' | 'unexpected' | 'unreadable' | 'limit' | 'changed';
export interface ModRecoveryFolder {
  /** Only a canonical, game-relative directory can be returned to the UI. */
  path: string;
  /** Candidates by metadata only. No payload is opened or assumed authentic. */
  copies: number;
  issues: ModRecoveryIssue[];
}
export interface ModRemovalReview {
  status: 'clear' | 'found' | 'incomplete';
  folders: ModRecoveryFolder[];
  issues: ModRecoveryIssue[];
}

// A selection must never trigger an unbounded walk or a search by file hash.
// Both enumeration budgets count unexpected entries as well as valid ones.
const maxRootEntries = 512, maxFolders = 32, maxChildren = 2048;
const folderName = /^mod-recovery-[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const copyName = /^(0|[1-9]\d{0,3})\.bin$/;

class ReviewError extends Error {
  readonly issue: ModRecoveryIssue;
  constructor(issue: ModRecoveryIssue) { super(issue); this.issue = issue; }
}
function classify(error: unknown): ModRecoveryIssue {
  if (error instanceof ReviewError) return error.issue;
  const code = (error as NodeJS.ErrnoException)?.code;
  if (code === 'ELOOP') return 'link';
  if (code === 'ENOENT' || code === 'ENOTDIR') return 'changed';
  return 'unreadable';
}

async function directoryStamp(dir: string) {
  const st = await fs.lstat(dir, { bigint: true });
  if (st.isSymbolicLink()) throw new ReviewError('link');
  if (!st.isDirectory()) throw new ReviewError('unexpected');
  if (path.relative(dir, await fs.realpath(dir))) throw new ReviewError('unsafe');
  return [st.dev, st.ino, st.mtimeNs, st.ctimeNs].join('/');
}

async function unchanged(dir: string, stamp: string) {
  if (await directoryStamp(dir) !== stamp) throw new ReviewError('changed');
}

// opendir lets the caller stop counting without materialising a whole directory.
// Check both sides of the open and discard observations from a replaced folder.
async function list(dir: string, stamp: string, budget: { remaining: number }) {
  const handle = await fs.opendir(dir);
  const names: string[] = [];
  let limited = false;
  try {
    await unchanged(dir, stamp);
    for (;;) {
      const entry = await handle.read();
      if (!entry) break;
      if (!budget.remaining) { limited = true; break; }
      // Count successful reads immediately. A late I/O error or a changed
      // directory must not return its consumed budget to the next folder.
      budget.remaining--;
      names.push(entry.name);
    }
  } finally { await handle.close(); }
  await unchanged(dir, stamp);
  return { names, limited };
}

async function candidateSize(dir: string, name: string): Promise<number | ModRecoveryIssue> {
  if (!copyName.test(name) || Number.parseInt(name, 10) >= MAX_ZIP_ENTRIES) return 'unexpected';
  try {
    const stat = await fs.lstat(path.join(dir, name), { bigint: true });
    if (stat.isSymbolicLink() || (stat.isFile() && stat.nlink !== 1n)) return 'link';
    if (!stat.isFile() || !stat.size) return 'unexpected';
    if (stat.size > MAX_ZIP_SOURCE_BYTES) return 'limit';
    return Number(stat.size);
  } catch (error) { return classify(error); }
}

/** A surviving directory is not proof of a failed removal. Receipt deletion
 * precedes cleanup, and old numbered copies never recorded the enabled state.
 * Never infer a destination, read contents, repair or delete anything here. */
export async function reviewModRemovalCopies(root: string): Promise<ModRemovalReview> {
  const incomplete = (issue: ModRecoveryIssue): ModRemovalReview =>
    ({ status: 'incomplete', folders: [], issues: [issue] });
  if (!path.isAbsolute(root) || (process.platform === 'win32' && !/^[a-z]:[\\/]/i.test(root)) ||
      /^[\\/]{2}/.test(root) || root.includes('\0') ||
      root.split(/[\\/]/).includes('..') || root.slice(path.parse(root).root.length).includes(':')) {
    return incomplete('unsafe');
  }
  const game = path.resolve(root), base = path.join(game, '.indiedeck');
  const folders: ModRecoveryFolder[] = [];
  const issues = new Set<ModRecoveryIssue>();
  let gameStamp: string;
  try { gameStamp = await directoryStamp(game); }
  catch (error) {
    return incomplete((error as NodeJS.ErrnoException)?.code === 'ENOENT' ? 'unreadable' : classify(error));
  }
  try {
    let baseStamp: string;
    try { baseStamp = await directoryStamp(base); }
    catch (error) {
      if ((error as NodeJS.ErrnoException)?.code !== 'ENOENT') throw error;
      await unchanged(game, gameStamp);
      return { status: 'clear', folders, issues: [] };
    }
    const top = await list(base, baseStamp, { remaining: maxRootEntries });
    if (top.limited) issues.add('limit');
    const budget = { remaining: maxChildren };
    for (const name of top.names.sort()) {
      if (!/^mod-recovery-/i.test(name)) continue;
      if (!folderName.test(name)) { issues.add('unexpected'); continue; }
      if (folders.length >= maxFolders || !budget.remaining) { issues.add('limit'); break; }
      const dir = path.join(base, name);
      const row: ModRecoveryFolder = { path: '.indiedeck/' + name, copies: 0, issues: [] };
      folders.push(row);
      const problems = new Set<ModRecoveryIssue>();
      try {
        await unchanged(base, baseStamp);
        const stamp = await directoryStamp(dir);
        const group = await list(dir, stamp, budget);
        if (group.limited) problems.add('limit');
        let total = 0;
        for (let i = 0; i < group.names.length; i += 16) {
          await unchanged(dir, stamp);
          const batch = await Promise.all(group.names.slice(i, i + 16).map(file => candidateSize(dir, file)));
          for (const value of batch) {
            if (typeof value === 'string') { problems.add(value); continue; }
            total += value;
            row.copies++;
          }
        }
        if (total > MAX_ZIP_TOTAL_BYTES) problems.add('limit');
        await unchanged(dir, stamp);
      } catch (error) {
        row.copies = 0;
        problems.add(classify(error));
      }
      row.issues = [...problems].sort();
    }
    await unchanged(base, baseStamp);
    await unchanged(game, gameStamp);
  } catch (error) { return incomplete(classify(error)); }
  const partial = issues.size > 0 || folders.some(row => row.issues.length);
  return { status: partial ? 'incomplete' : folders.length ? 'found' : 'clear', folders, issues: [...issues].sort() };
}
