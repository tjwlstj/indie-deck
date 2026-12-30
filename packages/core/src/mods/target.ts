import fs from 'node:fs/promises';
import path from 'node:path';
import type { Logger } from '../util/log.ts';
import type { ModEntry, ModHost } from './index.ts';

export interface ModToggleOptions {
  dryRun?: boolean;
  logger?: Logger;
  loaderId?: string;
  /** Equality hint from the displayed row. Never used to construct a path. */
  expectedFile?: string;
  beforeEnable?: (absoluteTarget: string) => Promise<void>;
}

const unsafe = () => new Error('ui.mods.unsafe');

/** Single switches and read-only profile previews must agree, including
 * loaders with different rules for loose DLLs and plugin directories. */
export function modMove(host: ModHost, mod: ModEntry, enabled: boolean) {
  const strategy = mod.isDirectory && host.disabledFolderDir ? 'move-to-disabled' : host.layout.disable;
  if (strategy !== 'move-to-disabled' && strategy !== 'rename-suffix') throw unsafe();
  const suffix = host.layout.disabledSuffix ?? '.disabled';
  const dir = enabled ? host.dir : host.disabledFolderDir ?? host.layout.disabledDir ?? host.dir + '.disabled';
  const to = strategy === 'move-to-disabled' ? path.join(dir, mod.name)
    : enabled ? mod.file.slice(0, -suffix.length) : mod.file + suffix;
  return { strategy, dir, to } as const;
}

export function selectMod(mods: ModEntry[], id: string, options: ModToggleOptions): ModEntry {
  const matches = mods.filter(m => (m.id === id || m.name === id) &&
    (options.loaderId === undefined || options.loaderId === m.loaderId));
  if (matches.length > 1) throw new Error('ui.mods.ambiguous');
  const mod = matches[0];
  if (!mod || (options.expectedFile !== undefined && mod.file !== options.expectedFile)) throw new Error('ui.mods.stale');
  if (mods.some(other => other !== mod && other.file.toLowerCase() === mod.file.toLowerCase())) {
    throw new Error('ui.mods.ambiguous');
  }
  return mod;
}

/** Resolve only paths from the freshly enumerated host. Missing leaves are
 * distinct from inaccessible paths and links, even for a proposed rename. */
export async function inspectModPath(root: string, rel: string, directory: boolean): Promise<string | undefined> {
  const parts = rel.split(/[\\/]/);
  if (!path.isAbsolute(root) || parts.some(p => !p || p === '.' || p === '..' || /[:\0]|[. ]$/.test(p))) throw unsafe();
  let file = root;
  const chain: string[] = [];
  try {
    if (path.relative(path.resolve(root), await fs.realpath(root))) throw unsafe();
    for (let i = -1; i < parts.length; i++) {
      if (i >= 0) file = path.join(file, parts[i]!);
      const info = await fs.lstat(file, { bigint: true });
      const leaf = i === parts.length - 1;
      if (info.isSymbolicLink()) throw unsafe();
      if (!leaf || directory) {
        if (!info.isDirectory()) throw unsafe();
      } else if (!info.isFile() || info.nlink !== 1n) throw unsafe();
      chain.push([info.dev, info.ino].join('/'));
      if (leaf) chain.push([info.size, info.mtimeNs, info.ctimeNs].join('/'));
    }
    if (path.relative(file, await fs.realpath(file))) throw unsafe();
    return chain.join(':');
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw unsafe();
  }
}

export async function requireVacant(root: string, rel: string, directory: boolean) {
  if (await inspectModPath(root, rel, directory) !== undefined) throw new Error('ui.mods.conflict');
}

/** A bounded read for a profile snapshot. Only the enumerated path may be
 * opened. A growing file must never expand a pre-approved read. */
export async function readModBytes(root: string, rel: string, limit: number) {
  const before = await inspectModPath(root, rel, false);
  if (!before) throw new Error('ui.mods.stale');
  const file = path.join(root, rel);
  const info = await fs.lstat(file, { bigint: true });
  if (info.size > BigInt(limit)) throw new Error('ui.mods.limit');
  const handle = await fs.open(file, 'r');
  try {
    const verify = async () => {
      const stat = await handle.stat({ bigint: true });
      if (!stat.isFile() || stat.nlink !== 1n || stat.dev !== info.dev || stat.ino !== info.ino ||
          stat.size !== info.size || stat.ctimeNs !== info.ctimeNs || stat.mtimeNs !== info.mtimeNs ||
          await inspectModPath(root, rel, false) !== before) throw new Error('ui.mods.stale');
    };
    await verify();
    const buffer = Buffer.alloc(Number(info.size) + 1);
    let offset = 0;
    while (offset < buffer.length) {
      const { bytesRead } = await handle.read(buffer, offset, buffer.length - offset, offset);
      if (!bytesRead) break;
      offset += bytesRead;
    }
    if (offset !== Number(info.size)) throw new Error('ui.mods.stale');
    await verify();
    return buffer.subarray(0, offset);
  } finally { await handle.close(); }
}
