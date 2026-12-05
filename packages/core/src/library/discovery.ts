import { createLibraryScanSession, directoryKey, throwIfScanCancelled, type ScanOptions } from '../detect/index.ts';
import type { Registry } from '../types.ts';
import { t } from '../i18n/index.ts';
import { hasUnverifiedPath, saveLibrary, type LibraryIndex } from './index.ts';

interface DiscoveryOptions extends Pick<ScanOptions, 'depth' | 'deep' | 'maxDirectories'> {
  priorityPaths?: string[];
  dataDir?: string;
}

/** The desktop writer queue serialises page commits. A new process starts a new traversal. */
export function createLibraryDiscovery(registry: Registry, roots: string[], previous: LibraryIndex, options: DiscoveryOptions) {
  if (!roots.length) throw new Error(t('core.error.no-roots'));
  const configuredRoots = [...roots];
  const session = createLibraryScanSession(registry, configuredRoots, {
    depth: options.depth, deep: options.deep, maxDirectories: options.maxDirectories,
    priorityPaths: [...previous.games.map(game => game.path), ...(options.priorityPaths ?? [])],
  });
  const unverified = new Set<string>();
  const keepPrevious = (directory: string) => { unverified.add(directory); };
  let index = previous;
  let ready = true;
  return {
    get revision() { return index.revision; },
    async nextPage(controls: Pick<ScanOptions, 'signal' | 'onStatus'> & { onBeforeSave?: () => void } = {}) {
      if (!ready) throw new Error('This discovery cannot start another page.');
      // A failed or cancelled page may have consumed work without saving it.
      // Only a successful partial commit makes this cursor reusable.
      ready = false;
      const page = await session.nextPage({
        signal: controls.signal, onStatus: controls.onStatus, onUnreadable: keepPrevious, onExcluded: keepPrevious,
      });
      throwIfScanCancelled(controls.signal);
      // The walker returns all verified games to date. Only a completed walk
      // can evict missing games or advance the last full-scan timestamp.
      const byPath = new Map(page.games.map(game => [directoryKey(game.path), game]));
      for (const old of index.games) {
        const key = directoryKey(old.path);
        if (!byPath.has(key) && (!page.complete || hasUnverifiedPath(old.path, unverified))) byPath.set(key, old);
      }
      throwIfScanCancelled(controls.signal);
      controls.onBeforeSave?.();
      throwIfScanCancelled(controls.signal);
      index = await saveLibrary({
        games: [...byPath.values()].sort((a, b) => a.name.localeCompare(b.name)),
        scannedAt: page.complete ? new Date().toISOString() : index.scannedAt,
        roots: configuredRoots, revision: index.revision,
      }, options.dataDir, index.revision);
      ready = !page.complete;
      return { index, phase: page.phase, complete: page.complete, limitedDrives: page.limitedDrives };
    },
  };
}
