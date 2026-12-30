import fs from 'node:fs/promises';
import path from 'node:path';
import { inspectModPath } from '../mods/target.ts';
import { modRemovalLocation } from './mod-removal.ts';
import type { RecordedFile } from './mod-removal-record.ts';
import { folderHash, requireValid } from './mod-removal-ticket.ts';
import type { RestoreHistory } from './mod-restore-history.ts';

export class Occupied extends Error {}
export type TemporaryDirectory = { path: string; id: string };
type Observe = (name: string, directory?: boolean) => Promise<string | undefined>;

// Only a disabled plugin whose original was published into a previously
// vacant active tree can own temporary folders. Its existing disabled tree
// may contain settings, saves or other files and is never enumerated here.
export async function inspectTemporaryFolders(root: string, items: RecordedFile[], history: RestoreHistory,
  observe: Observe) {
  const children = new Map<string, Set<string>>();
  const assigned = new Map<number, string[]>();
  const folders = new Map<number, TemporaryDirectory[]>();
  for (const [i, item] of items.entries()) {
    if (!item.original || item.file === item.active) continue;
    const { activeDir } = modRemovalLocation(item.active);
    if (!activeDir) continue;
    let parent = path.posix.dirname(item.active);
    const owned: string[] = [];
    // Reverse restoration removes the earliest entry last. That entry
    // alone can retire any parent shared with later entries.
    while (parent === activeDir || parent.startsWith(activeDir + '/')) {
      if (!children.has(parent)) {
        children.set(parent, new Set());
        owned.push(parent);
        if (children.size > 2048) throw new Error('ui.mods.limit');
      }
      parent = path.posix.dirname(parent);
    }
    assigned.set(i, owned);
    if (await observe(item.active)) {
      children.get(path.posix.dirname(item.active))!.add(path.posix.basename(item.active));
    }
  }
  const existing = new Map<string, string>();
  for (const [i, dirs] of assigned) {
    const withdrawal = history.withdrawn.get(i);
    if (withdrawal) requireValid(withdrawal.directories.length === dirs.length);
    const remaining: TemporaryDirectory[] = [];
    for (const [index, dir] of dirs.entries()) {
      const stamp = await observe(dir, true);
      if (!stamp) {
        requireValid(withdrawal && !remaining.length);
        continue;
      }
      const id = folderHash(stamp);
      if (withdrawal && (withdrawal.directories[index] !== id || history.published.get(i)?.complete)) {
        throw new Occupied();
      }
      remaining.push({ path: dir, id });
      existing.set(dir, stamp);
      children.get(path.posix.dirname(dir))?.add(path.posix.basename(dir));
    }
    folders.set(i, remaining);
  }
  for (const [dir, before] of existing) {
    const expected = children.get(dir)!;
    const handle = await fs.opendir(path.join(root, dir));
    try {
      requireValid(await inspectModPath(root, dir, true) === before);
      for (;;) {
        const entry = await handle.read();
        if (!entry) break;
        if (!expected.delete(entry.name)) throw new Occupied();
      }
      requireValid(expected.size === 0);
    } finally { await handle.close(); }
  }
  return { folders, managed: children };
}
