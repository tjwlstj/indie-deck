import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { readSafeRemovalReceipts } from '../install/receipt-guard.ts';
import { digest } from '../util/game-record.ts';
import type { GameProfile, InstallReceipt, Registry } from '../types.ts';
import { inventory, modHosts, type ModEntry, type ModHost } from './index.ts';
import { inspectModPath, readModBytes } from './target.ts';
import type { ModOwner } from './profile-types.ts';
import type { PluginEvidence, PluginDeclaration } from './dependencies.ts';
import { readBepInExMetadata } from './bepinex-metadata.ts';
import { maxManifestBytes, readGDWeaveMetadata } from './gdweave-metadata.ts';

export const maxMods = 2048;
export interface ObservedMod {
  name: string;
  loaderId: string;
  file: string;
  canonical: string;
  enabled: boolean;
  owner: ModOwner;
  version: string | null;
  fingerprint: string;
}

const key = (s: string) => s.replace(/\\/g, '/').toLowerCase();
const selector = (s: string) => key(s.normalize('NFC'));
export const modKey = (mod: ObservedMod) => JSON.stringify([mod.loaderId, key(mod.canonical)]);
const validPart = (p: string) => !!p && p !== '.' && p !== '..' && !/[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}<>:"|?*]|[ .]$/u.test(p);
export const relativeFile = (s: unknown): s is string =>
  typeof s === 'string' && s.length <= 1024 && !s.includes('\\') && s.split('/').every(validPart);
export const knownVersion = (v: unknown): v is string =>
  typeof v === 'string' && v.length <= 64 && /^v?\d+(?:\.\d+){0,4}(?:[-+][a-z0-9.-]+)?$/i.test(v);

function enabledPath(host: ModHost, mod: ModEntry) {
  const suffix = host.layout.disabledSuffix ?? '.disabled';
  if (mod.enabled || host.layout.disable === 'registry-flag') return mod.file;
  if (host.layout.disable === 'move-to-disabled' || (host.disabledFolderDir && mod.isDirectory)) return host.dir + '/' + mod.name;
  if (!key(mod.file).endsWith(key(suffix))) throw new Error('ui.mods.unsafe');
  return mod.file.slice(0, -suffix.length);
}

interface Claim { receipt: InstallReceipt; hash?: string }
interface Budget {
  remaining: number;
  count: number;
  plugins: number;
  relations: number;
  witnesses: Array<{file: string; directory: boolean; before: string}>;
}
type Item = { relative: string; mark: string; hash?: string };

// Folder observations never retain child names or read arbitrary game data.
// Compare ordinary mod code by content within the budget. For other files
// compare metadata only, and never claim a matching installation hash.
async function observe(root: string, mod: ModEntry, canonical: string, budget: Budget) {
  const items: Item[] = [];
  const plugins: PluginEvidence = { declarations: [], incomplete: false };
  const bep = mod.loaderId === 'bepinex5';
  const godot = mod.loaderId === 'gdweave';
  let manifest: Uint8Array | undefined;
  const files = new Set<string>();
  let scanned = false;
  const collect = (declarations?: PluginDeclaration[]) => {
    scanned = true;
    if (!declarations) { plugins.incomplete = true; return; }
    for (const declaration of declarations) {
      budget.relations += declaration.requires.length + declaration.conflicts.length;
      if (++budget.plugins > 4096 || budget.relations > 32768) throw new Error('ui.mods.limit');
      plugins.declarations.push(declaration);
    }
  };
  const identity = createHash('sha256');
  const stable = createHash('sha256');
  const walk = async (file: string, directory: boolean, relative: string, depth: number) => {
    if (++budget.count > 8192 || depth > 16) throw new Error('ui.mods.limit');
    const before = await inspectModPath(root, file, directory);
    if (!before) throw new Error('ui.mods.stale');
    budget.witnesses.push({ file, directory, before });
    identity.update(JSON.stringify([relative, before]));
    // A move preserves the volume + file IDs of the tree, but changes
    // parents and ctime. Keep both kinds of identity for crash recovery.
    const chain = before.split(':');
    stable.update(JSON.stringify([relative, chain[0], chain.at(-2)]));
    const absolute = path.join(root, file);
    if (directory) {
      const names = await fs.readdir(absolute);
      if (names.length + budget.count > 8192) throw new Error('ui.mods.limit');
      if (!names.length) items.push({ relative, mark: 'empty-folder' });
      for (const part of names.sort()) {
        if (!validPart(part) || part.includes('\\')) throw new Error('ui.mods.unsafe');
        const stat = await fs.lstat(path.join(absolute, part));
        if (stat.isSymbolicLink() || !(stat.isFile() || stat.isDirectory())) throw new Error('ui.mods.unsafe');
        await walk(file + '/' + part, stat.isDirectory(), relative + '/' + part, depth + 1);
      }
    } else {
      const stat = await fs.lstat(absolute, { bigint: true });
      const size = Number(stat.size);
      const code = /\.(?:dll|js|rpyc?)$/i.test(canonical + relative);
      const dll = bep && /\.dll$/i.test(canonical + relative);
      const metadata = godot && relative === '/manifest.json';
      if (godot) files.add(relative.slice(1));
      if (((code && size <= 32 * 1024 ** 2) || (metadata && size <= maxManifestBytes)) && size <= budget.remaining) {
        const data = await readModBytes(root, file, size);
        budget.remaining -= data.length;
        const hash = createHash('sha256').update(data).digest('hex');
        items.push({ relative, hash, mark: hash });
        if (metadata) manifest = data;
        if (dll) collect(readBepInExMetadata(data));
      } else {
        if (dll) plugins.incomplete = true;
        items.push({ relative, mark: 'metadata/' + stat.size + '/' + stat.mtimeNs });
      }
    }
    if (before !== await inspectModPath(root, file, directory)) throw new Error('ui.mods.stale');
  };
  await walk(mod.file, mod.isDirectory, '', 0);
  if (manifest) {
    const declaration = readGDWeaveMetadata(manifest, files);
    collect(declaration ? [declaration] : undefined);
  }
  if (!scanned) plugins.incomplete = true;
  return { items, plugins, identity: identity.digest('hex'), stable: stable.digest('hex') };
}

function evidence(claims: Map<string, Claim[]>, mod: ModEntry, canonical: string, items: Item[]) {
  const base = key(canonical);
  const observed = key(mod.file);
  const actual = new Map(items.map(item => [key(item.relative), item]));
  const matched = new Set<InstallReceipt>();
  const covered = new Set<Item>();
  let different = false, overlap = actual.size !== items.length, partial = false;
  const recorded: string[] = [];
  for (const [target, owners] of claims) {
    const parent = [base, observed].find(p => target === p || (mod.isDirectory && target.startsWith(p + '/')));
    if (!parent) continue;
    const item = actual.get(target.slice(parent.length));
    if (owners.length > 1) overlap = true;
    for (const { receipt, hash } of owners) {
      matched.add(receipt);
      recorded.push(digest([target, receipt.kind, receipt.id, receipt.componentId, receipt.version, hash]));
      if (!item) different = true;
      else if (!hash || !item.hash) partial = true;
      else if (hash !== item.hash) different = true;
      else if (covered.has(item)) overlap = true;
      else covered.add(item);
    }
  }
  const [record] = matched;
  const owner: ModOwner = overlap || matched.size > 1 ? 'conflict'
    : !record ? 'user'
    : record.kind !== 'mod' ? 'unverified'
    : different ? 'modified'
    : partial || covered.size !== items.length ? 'unverified' : 'verified';
  return {
    owner,
    version: owner === 'verified' && knownVersion(record?.version) ? record.version : null,
    fingerprint: digest([mod.isDirectory, items.map(item => [item.relative, item.mark]), recorded.sort()]),
  };
}

async function scanList(reg: Registry, profile: GameProfile) {
  const registrations = new Map<string, 'missing' | 'duplicate'>();
  const entries = await inventory(reg, profile, true, { registrations });
  if (entries.length > maxMods) throw new Error('ui.mods.limit');
  entries.sort((a, b) => a.loaderId.localeCompare(b.loaderId) || a.file.localeCompare(b.file));
  return { entries, registrations, check: digest([entries, [...registrations].sort()]) };
}

export async function observeMods(reg: Registry, profile: GameProfile) {
  const hosts = new Map(modHosts(reg, profile).map(h => [h.loader.id, h]));
  const { entries, registrations, check } = await scanList(reg, profile);
  const stamp = createHash('sha256');
  const receiptStamp = createHash('sha256');
  const protectedPaths = profile.executable ? [profile.executable] : [];
  const records = await readSafeRemovalReceipts(profile.path, protectedPaths, receiptStamp);
  const originalReceipts = receiptStamp.digest('hex');
  stamp.update(originalReceipts);
  const claims = new Map<string, Claim[]>();
  let count = 0;
  for (const receipt of records) {
    for (const e of receipt.entries) {
      if (++count > 20_000) throw new Error('ui.mods.limit');
      const target = key(e.path);
      const prior = claims.get(target) ?? [];
      prior.push({ receipt, hash: e.sha256 });
      claims.set(target, prior);
    }
  }
  const budget: Budget = { remaining: 128 * 1024 ** 2, count: 0, plugins: 0, relations: 0, witnesses: [] };
  const rows: ObservedMod[] = [];
  const files: Item[][] = [];
  const stableIds: string[] = [];
  const checks: Array<() => Promise<void>> = [];
  const declarations: PluginEvidence[] = [];
  const seen = new Map<string, ObservedMod>();
  for (const mod of entries) {
    const host = hosts.get(mod.loaderId);
    if (!host) throw new Error('ui.mods.stale');
    const canonical = enabledPath(host, mod).replace(/\\/g, '/');
    const file = mod.file.replace(/\\/g, '/');
    if (!relativeFile(file) || !relativeFile(canonical) || !validPart(mod.name)) throw new Error('ui.mods.unsafe');
    const first = budget.witnesses.length;
    const { items, identity, plugins, stable } = await observe(profile.path, mod, canonical, budget);
    const tree = budget.witnesses.slice(first);
    checks.push(async () => {
      for (const witness of tree) {
        if (await inspectModPath(profile.path, witness.file, witness.directory) !== witness.before) throw new Error('ui.mods.stale');
      }
    });
    files.push(items);
    stableIds.push(stable);
    declarations.push(plugins);
    stamp.update(identity);
    const row: ObservedMod = { name: mod.name, file, canonical, loaderId: mod.loaderId,
      enabled: mod.enabled, ...evidence(claims, mod, canonical, items) };
    // A duplicate registration, two physical copies, two loaders claiming a
    // path or a non-unique selector cannot be represented as a single state.
    if (registrations.has(mod.file)) row.owner = 'conflict';
    const prefix = 'id:' + mod.loaderId + '/';
    for (const id of new Set(['file:' + selector(canonical), prefix + selector(mod.id), prefix + selector(mod.name)])) {
      const previous = seen.get(id);
      if (previous) { previous.owner = row.owner = 'conflict'; previous.version = null; }
      seen.set(id, row);
    }
    if (row.owner === 'conflict') row.version = null;
    rows.push(row);
  }
  const recheck = async () => {
    if ((await scanList(reg, profile)).check !== check) throw new Error('ui.mods.stale');
    const current = createHash('sha256');
    await readSafeRemovalReceipts(profile.path, protectedPaths, current);
    if (current.digest('hex') !== originalReceipts) throw new Error('ui.mods.stale');
    // A later item may take time to read. Recheck earlier items, including
    // equal-length edits and replacements hidden by unchanged directory lists.
    for (const checkTree of checks) await checkTree();
  };
  await recheck();
  // A missing file can still have a receipt. Match whole path components
  // without expanding every possible ancestor of the receipt entries.
  const reserved = [...claims.keys()].map(target => selector(target) + '/').sort();
  function claimed(file: string) {
    const prefix = selector(file) + '/';
    let lo = 0, hi = reserved.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (reserved[mid]! < prefix) lo = mid + 1;
      else hi = mid;
    }
    return reserved[lo]?.startsWith(prefix) ?? false;
  }
  return { rows, entries, files, checks, declarations, stableIds, hosts: [...hosts.keys()].sort(), identity: stamp.digest('hex'),
    receiptStamp: originalReceipts, claimed, recheck };
}
