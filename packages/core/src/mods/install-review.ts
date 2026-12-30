import { createHash } from 'node:crypto';
import path from 'node:path';
import type { GameProfile } from '../types.ts';
import { readSafeRemovalReceipts } from '../install/receipt-guard.ts';
import { MAX_ZIP_SOURCE_BYTES } from '../install/unzip.ts';
import type { ModHost } from './index.ts';
import { inspectModPath, readModBytes, requireVacant } from './target.ts';

const key = (p: string) => p.replace(/\\/g, '/').normalize('NFC').toUpperCase().toLowerCase();
const problem = (reason: string) => new Error('ui.mods.' + reason);

/** A ZIP must not supply different output paths after the initial review.
 * Loose-file copies also use the exact reviewed bytes, including from the CLI. */
export async function modSourceHash(source: string, expected?: string) {
  if (expected !== undefined) {
    if (!/^[0-9a-f]{64}$/i.test(expected)) throw problem('unsafe');
    return expected.toLowerCase();
  }
  const file = path.resolve(source);
  const bytes = await readModBytes(path.dirname(file), path.basename(file), MAX_ZIP_SOURCE_BYTES);
  return createHash('sha256').update(bytes).digest('hex');
}

async function inspectOutputs(profile: GameProfile, host: ModHost, files: readonly string[], source: string) {
  const root = profile.path;
  const evidence = createHash('sha256');
  const records = await readSafeRemovalReceipts(root, profile.executable ? [profile.executable] : [], evidence)
    .catch(() => { throw problem('unsafe'); });
  const claims = new Set<string>();
  for (const record of records) {
    for (const entry of record.entries) claims.add(key(entry.path));
  }

  // A loader registry is a shared edit, not a payload. Never allow an
  // archive entry to replace it or the selected game's executable.
  if (host.registryFile) evidence.update(JSON.stringify([host.registryFile, await inspectModPath(root, host.registryFile, false)]));
  const protectedFiles = new Set([profile.executable, host.registryFile].filter((p): p is string => !!p).map(key));
  const overwrites: string[] = [];
  const siblings = new Map<string, boolean>();
  const outputs = new Set<string>();
  const dir = host.dir.replace(/\\/g, '/') + '/';
  for (const file of files) {
    const target = key(file);
    if (!file.startsWith(dir) || target.startsWith('.indiedeck/') || protectedFiles.has(target) ||
        key(path.resolve(source)) === key(path.resolve(root, file))) throw problem('unsafe');
    if (claims.has(target)) throw problem('claimed');
    if (outputs.has(target)) throw problem('conflict');
    outputs.add(target);
    const identity = await inspectModPath(root, file, false);
    evidence.update(JSON.stringify([file, identity]));
    if (identity) overwrites.push(file);
    const [name, ...rest] = file.slice(dir.length).split('/');
    if (!name) throw problem('unsafe');
    // Enabling a second copy of a disabled mod creates an ambiguous toggle,
    // even when the old file has no install record.
    if (host.disabledFolderDir && rest.length) {
      // The suffix of a BepInEx 5 directory is part of the mod name.
      siblings.set(host.disabledFolderDir + '/' + name, true);
    } else if (host.layout.disable === 'rename-suffix') {
      const suffix = host.layout.disabledSuffix ?? '.disabled';
      if (key(name).endsWith(key(suffix))) throw problem('conflict');
      siblings.set(dir + name + suffix, rest.length > 0);
    } else if (host.layout.disable === 'move-to-disabled') {
      siblings.set((host.layout.disabledDir ?? host.dir + '.disabled') + '/' + name, true);
    }
  }
  if (!outputs.size) throw problem('unsafe');
  for (const [other, directory] of siblings) {
    if (claims.has(key(other))) throw problem('claimed');
    await requireVacant(root, other, directory);
  }
  return { overwrites, revision: evidence.digest('hex') };
}

/** A rejected or obsolete confirmation must not even have a backup to undo. */
export async function reviewModOutputs(profile: GameProfile, host: ModHost, files: readonly string[], source: string,
  expectedSha256: string, confirm?: (overwrites: readonly string[]) => Promise<boolean>, reserve?: () => Promise<void>) {
  const preview = await inspectOutputs(profile, host, files, source);
  if (confirm && preview.overwrites.length && !await confirm([...preview.overwrites])) throw problem('cancelled');
  if (reserve) {
    // No writes or locks while a user is deciding. The original review can
    // expire even with an empty target, or without an interactive caller.
    await reserve();
    if (await modSourceHash(source) !== expectedSha256) throw problem('stale');
    const refreshed = await inspectOutputs(profile, host, files, source);
    if (preview.revision !== refreshed.revision) throw problem('stale');
  }
  return preview.overwrites;
}
