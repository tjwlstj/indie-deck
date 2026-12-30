import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import type { InstallReceipt } from '../types.ts';
import { inspectModPath, readModBytes } from '../mods/target.ts';
import type { UninstallResult } from './apply.ts';
import { MAX_ZIP_ENTRIES, MAX_ZIP_TOTAL_BYTES } from './unzip.ts';

export type RemovalItem = Pick<InstallReceipt, 'kind' | 'componentId'>;
export interface RemovalStop {
  phase: 'preflight' | 'execution';
  reason: 'pending' | 'switch' | 'saving' | 'ownership' | 'changed' | 'missing' | 'backup' | 'conflict'
    | 'unsupported' | 'stale' | 'rolled-back' | 'recovery' | 'failed' | 'limit';
  item: RemovalItem;
  untouched: RemovalItem[];
  completed: number;
}
export type RemovalBatchResult = { results: ({ receipt: string } & UninstallResult)[]; stop?: RemovalStop };
export type Reason = RemovalStop['reason'];
export type Slot = [file: string, directory: boolean, stamp: string | undefined];

export class Blocked extends Error {
  readonly record: InstallReceipt;
  readonly reason: Reason;
  readonly missing?: string;
  readonly modified?: string;
  constructor(record: InstallReceipt, reason: Reason, missing?: string, modified?: string) {
    super(reason);
    this.record = record;
    this.reason = reason;
    this.missing = missing;
    this.modified = modified;
  }
}

export async function checkSlot(root: string, record: InstallReceipt, [file, directory, expected]: Slot) {
  let current: string | undefined;
  try { current = await inspectModPath(root, file, directory); }
  catch { throw new Blocked(record, 'stale'); }
  if (current !== expected) throw new Blocked(record, 'stale');
}

// A snapshot may be a regular file or a tree. Keep stamps, never its bytes.
export function observeFiles(root: string, record: InstallReceipt, slots: Slot[]) {
  let remaining = MAX_ZIP_TOTAL_BYTES;
  async function observe(file: string, backup: boolean, tree: boolean, limit: number): Promise<string> {
    if (slots.length >= 2 * MAX_ZIP_ENTRIES) throw new Blocked(record, 'limit');
    const absolute = path.join(root, file);
    const directory = tree && await fs.lstat(absolute).then(stat => stat.isDirectory(), () => false);
    const stamp = await inspectModPath(root, file, directory);
    if (!stamp) throw new Blocked(record, backup ? 'backup' : 'missing', file);
    slots.push([file, directory, stamp]);
    if (!directory) {
      const bytes = await readModBytes(root, file, Math.min(remaining, limit));
      remaining -= bytes.length;
      return createHash('sha256').update(bytes).digest('hex');
    }
    const children: [string, string][] = [];
    const dir = await fs.opendir(absolute);
    for await (const child of dir) {
      children.push([child.name, await observe(file + '/' + child.name, backup, true, limit)]);
    }
    children.sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0);
    return 'dir:' + createHash('sha256').update(JSON.stringify(children)).digest('hex');
  }
  return observe;
}
