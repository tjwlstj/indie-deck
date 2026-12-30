import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import type { GameProfile, InstallReceipt, LoaderDef, ModLayout, ReceiptEntry, Registry } from '../types.ts';

import { ensureDir } from '../util/fsx.ts';
import type { Logger } from '../util/log.ts';
import { silentLogger } from '../util/log.ts';
import { isNativeLoader } from '../registry/index.ts';
import { BACKUP_DIR, isSafeReceiptComponentId, receiptStoragePath, writeReceipt } from '../install/apply.ts';
import { updateModRegistry, withTransaction } from '../install/transaction.ts';
import { modSourceHash, reviewModOutputs } from './install-review.ts';
import { originalModHashes, bindModBackups } from '../install/mod-removal.ts';
import { requireNewModOperation } from './mutation-guard.ts';
import { claimModWrites, modWriteTargets } from './write-lease.ts';
import { preparePayload, prepareReceipt } from './receipt-publication.ts';
import { confirmFirstInstall } from './installations.ts';
import {
  assertInstallation, bindStagedDll, closeInstallation, intendedReceipt, requireFreeModTargets,
  startInstallation, supportedInstall, type Installation,
} from './install-record.ts';
import { inspectModPath, modMove, readModBytes, requireVacant, selectMod, type ModToggleOptions } from './target.ts';

export type { ModLayout };

export interface ModEntry {
  id: string;
  name: string;
  /** Path relative to the game root. */
  file: string;
  enabled: boolean;
  isDirectory: boolean;
  loaderId: string;
  managedByIndieDeck: boolean;
  sizeBytes?: number;
}

export interface ModHost {
  loader: LoaderDef;
  layout: ModLayout;
  /** Resolved, root-relative mod directory. */
  dir: string;
  /** Hosts that keep disabled folders separately but rename loose files. */
  disabledFolderDir?: string;
  registryFile?: string;
}

const EXT_BY_ENTRY: Record<ModLayout['entry'], string[]> = {
  dll: ['.dll'],
  'dll-or-folder': ['.dll'],
  folder: [],
  js: ['.js'],
  rpy: ['.rpy', '.rpyc', '.rpa'],
};

function substitute(value: string, profile: GameProfile): string {
  return value.replace('$shippingBinDir', profile.captures['shippingBinDir'] ?? 'Binaries/Win64');
}

/** Which mod hosts are actually usable for this game right now. */
export function modHosts(reg: Registry, profile: GameProfile): ModHost[] {
  const hosts: ModHost[] = [];
  const engineLoaders = reg.engines.find((e) => e.id === profile.engineId)?.loaders ?? [];
  const installedIds = new Set(profile.installedLoaders.map((l) => l.loaderId));

  for (const loader of reg.loaders) {
    const layout = loader.modLayout;
    if (!layout) continue;
    if (!engineLoaders.includes(loader.id)) continue;
    // Native hosts (RPG Maker plugins, Ren'Py game/) always apply; external
    // loaders only count once they are actually installed.
    const isNative = isNativeLoader(reg, loader.id);
    if (!isNative && !installedIds.has(loader.id)) continue;

    const primary = substitute(layout.dir, profile);
    const dir = layout.altDir && !existsRelSync(profile, primary) && existsRelSync(profile, layout.altDir) ? layout.altDir : primary;
    const host: ModHost = { loader, layout, dir };
    // BepInEx 5 scans *.dll recursively. A renamed folder is still active
    // anywhere below plugins/, regardless of its original name.
    if (loader.id === 'bepinex5') host.disabledFolderDir = dir + '.disabled';
    const registryFile =
      dir === layout.altDir ? layout.altRegistryFile ?? layout.registryFile : layout.registryFile;
    if (registryFile) host.registryFile = substitute(registryFile, profile);
    hosts.push(host);
  }
  return hosts;
}

function existsRelSync(profile: GameProfile, rel: string): boolean {
  try {
    return fs.existsSync(path.join(profile.path, rel));
  } catch {
    return false;
  }
}

/* -------------------------------------------------------- registry formats */

/** A mod as recorded in a loader's own registry file. */
export interface RegistryRecord {
  name: string;
  status: boolean;
}

export interface RegistryFormat {
  parse(text: string): RegistryRecord[];
  setStatus(text: string, name: string, status: boolean): string;
  append(text: string, name: string): string;
}

/* ------------------------------------------------------- RPG Maker plugins.js */

export interface RpgPluginRecord {
  name: string;
  status: boolean;
  description?: string;
}

/**
 * plugins.js is `var $plugins = [ ... ];` - a JS array literal, not JSON.
 * Reading it with a regex avoids evaluating untrusted code from a game folder.
 */
export function parsePluginsJs(text: string): RpgPluginRecord[] {
  const records: RpgPluginRecord[] = [];
  const re = /\{\s*"name"\s*:\s*"([^"]+)"\s*,\s*"status"\s*:\s*(true|false)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) {
    records.push({ name: m[1]!, status: m[2] === 'true' });
  }
  return records;
}

export function setPluginStatus(text: string, name: string, status: boolean): string {
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const re = new RegExp(`("name"\\s*:\\s*"${escaped}"\\s*,\\s*"status"\\s*:\\s*)(true|false)`);
  if (!re.test(text)) return text;
  return text.replace(re, `$1${status}`);
}

export function appendPlugin(text: string, name: string): string {
  const entry = `{"name":"${name}","status":true,"description":"Added by IndieDeck","parameters":{}}`;
  const close = text.lastIndexOf(']');
  if (close < 0) return text;
  const before = text.slice(0, close).trimEnd();
  const needsComma = /[}\]]\s*$/.test(before);
  return `${before}${needsComma ? ',\n' : '\n'}${entry}\n${text.slice(close)}`;
}

/* ------------------------------------------------------------ UE4SS mods.txt */

/**
 * UE4SS keeps one mod per line: `ModName : 1` enabled, `ModName : 0` disabled.
 * A different file format from RPG Maker's plugins.js - parsing it with the
 * plugins.js regex simply found nothing, which is why the format is declared in
 * the registry rather than inferred from the disable strategy.
 */
export function parseModsTxt(text: string): RegistryRecord[] {
  const records: RegistryRecord[] = [];
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith(';') || trimmed.startsWith('#')) continue;
    const m = /^(.+?)\s*:\s*([01])\s*$/.exec(trimmed);
    if (m) records.push({ name: m[1]!.trim(), status: m[2] === '1' });
  }
  return records;
}

export function setModsTxtStatus(text: string, name: string, status: boolean): string {
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const re = new RegExp(`^(\\s*${escaped}\\s*:\\s*)[01](\\s*)$`, 'm');
  if (!re.test(text)) return text;
  return text.replace(re, `$1${status ? '1' : '0'}$2`);
}

export function appendModsTxt(text: string, name: string): string {
  const needsNewline = text.length > 0 && !text.endsWith('\n');
  return `${text}${needsNewline ? '\n' : ''}${name} : 1\n`;
}

/**
 * Registry-file formats, keyed by the `registryFormat` a modLayout declares.
 * Adding a loader with its own manifest format is one entry here.
 */
export const REGISTRY_FORMATS: Record<string, RegistryFormat> = {
  'plugins-js': { parse: parsePluginsJs, setStatus: setPluginStatus, append: appendPlugin },
  lines: { parse: parseModsTxt, setStatus: setModsTxtStatus, append: appendModsTxt },
};

function formatFor(host: ModHost): RegistryFormat {
  return REGISTRY_FORMATS[host.layout.registryFormat ?? 'plugins-js'] ?? REGISTRY_FORMATS['plugins-js']!;
}

/* ------------------------------------------------------------------- listing */

export async function listMods(reg: Registry, profile: GameProfile): Promise<ModEntry[]> {
  return inventory(reg, profile, false);
}

// A partial inventory is useful for display, but cannot prove that a
// requested name is unique across all installed hosts.
export async function inventory(reg: Registry, profile: GameProfile, strict: boolean,
  review?: { registrations: Map<string, 'missing' | 'duplicate'> }): Promise<ModEntry[]> {
  const out: ModEntry[] = [];
  let remaining = 8192;
  async function namesIn(dir: string): Promise<string[]> {
    try {
      if (!await inspectModPath(profile.path, dir, true)) return [];
      const names = await fsp.readdir(path.join(profile.path, dir));
      if (review && (remaining -= names.length) < 0) throw new Error('ui.mods.limit');
      return names;
    } catch (error) {
      if (error instanceof Error && error.message === 'ui.mods.limit') throw error;
      if (strict) throw new Error('ui.mods.unsafe');
      return [];
    }
  }
  async function entry(file: string) {
    try {
      const info = await fsp.lstat(file);
      if (info.isSymbolicLink()) throw new Error('ui.mods.unsafe');
      return info;
    } catch {
      if (strict) throw new Error('ui.mods.unsafe');
    }
  }

  for (const host of modHosts(reg, profile)) {
    const absDir = path.join(profile.path, host.dir);
    const names = await namesIn(host.dir);

    if (host.layout.disable === 'registry-flag' && host.registryFile) {
      if (!names.length) continue;
      const registryPath = path.join(profile.path, host.registryFile);
      let text = '';
      try {
        if (await inspectModPath(profile.path, host.registryFile, false)) {
          text = review ? (await readModBytes(profile.path, host.registryFile, 4 * 1024 ** 2)).toString('utf8')
            : await fsp.readFile(registryPath, 'utf8');
        }
      } catch (error) {
        if (error instanceof Error && error.message === 'ui.mods.limit') throw error;
        if (strict) throw new Error('ui.mods.unsafe');
        continue;
      }
      const records = new Map<string, boolean>();
      const duplicates = new Set<string>();
      for (const r of formatFor(host).parse(text)) {
        if (records.has(r.name)) duplicates.add(r.name);
        records.set(r.name, r.status);
      }
      const wanted = EXT_BY_ENTRY[host.layout.entry];

      for (const name of names) {
        const full = path.join(absDir, name);
        const stat = await entry(full);
        if (!stat) continue;
        // A folder-entry host (UE4SS) lists directories; a js-entry host
        // (RPG Maker) lists .js files.
        if (host.layout.entry === 'folder' ? !stat.isDirectory() : !wanted.some((e) => name.toLowerCase().endsWith(e))) {
          continue;
        }
        const id = wanted.length > 0 ? name.replace(/\.[^.]+$/, '') : name;
        if (review && (!records.has(id) || duplicates.has(id))) {
          review.registrations.set(host.dir + '/' + name, duplicates.has(id) ? 'duplicate' : 'missing');
        }
        out.push({
          id,
          name: id,
          file: `${host.dir}/${name}`,
          enabled: records.get(id) ?? false,
          isDirectory: stat.isDirectory(),
          loaderId: host.loader.id,
          managedByIndieDeck: id.startsWith(host.layout.filePrefix ?? 'indiedeck_'),
        });
      }
      continue;
    }

    const foldersOnly = host.layout.disable === 'move-to-disabled';
    const disabledDir = foldersOnly ? host.layout.disabledDir ?? host.dir + '.disabled' : host.disabledFolderDir;
    if (disabledDir) {
      for (const name of await namesIn(disabledDir)) {
        const stat = await entry(path.join(profile.path, disabledDir, name));
        if (!stat?.isDirectory()) continue;
        out.push({
          id: name, name, file: disabledDir + '/' + name, enabled: false, isDirectory: true,
          loaderId: host.loader.id, managedByIndieDeck: name.startsWith(host.layout.filePrefix ?? 'indiedeck_'),
        });
      }
    }

    const exts = EXT_BY_ENTRY[host.layout.entry];
    const suffix = host.layout.disabledSuffix ?? '.disabled';

    for (const name of names) {
      const full = path.join(absDir, name);
      const stat = await entry(full);
      if (!stat) continue;
      if (foldersOnly && !stat.isDirectory()) continue;
      const disabled = !(stat.isDirectory() && disabledDir) && name.toLowerCase().endsWith(suffix);
      const bare = disabled ? name.slice(0, -suffix.length) : name;

      if (stat.isDirectory()) {
        if (host.layout.entry === 'dll' || host.layout.entry === 'js' || host.layout.entry === 'rpy') continue;
        out.push({
          id: bare,
          name: bare,
          file: `${host.dir}/${name}`,
          enabled: !disabled,
          isDirectory: true,
          loaderId: host.loader.id,
          managedByIndieDeck: bare.startsWith(host.layout.filePrefix ?? 'indiedeck_'),
        });
        continue;
      }

      if (exts.length > 0 && !exts.some((e) => bare.toLowerCase().endsWith(e))) continue;
      out.push({
        id: bare.replace(/\.[^.]+$/, ''),
        name: bare,
        file: `${host.dir}/${name}`,
        enabled: !disabled,
        isDirectory: false,
        loaderId: host.loader.id,
        managedByIndieDeck: bare.startsWith(host.layout.filePrefix ?? 'indiedeck_'),
        sizeBytes: stat.size,
      });
    }
  }

  return out.sort((a, b) => a.name.localeCompare(b.name));
}

/* -------------------------------------------------------------- enable/disable */

export interface ToggleResult {
  mod: string;
  from: string;
  to: string;
  strategy: ModLayout['disable'];
}

// A folder rename changes the visibility of every nested DLL. Reject links
// before scanning and bind the result to the same bounded tree afterwards.
async function inspectPluginFolder(root: string, folder: string) {
  const entries: [string, string][] = [];
  let remaining = 8192;
  async function visit(dir: string, depth: number) {
    if (depth > 16) throw new Error('ui.mods.limit');
    const names = await fsp.readdir(path.join(root, dir), { withFileTypes: true });
    if ((remaining -= names.length) < 0) throw new Error('ui.mods.limit');
    for (const item of names.sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0)) {
      if (item.name.includes('\\') || (!item.isDirectory() && !item.isFile())) throw new Error('ui.mods.unsafe');
      const file = dir + '/' + item.name;
      const identity = await inspectModPath(root, file, item.isDirectory());
      if (!identity) throw new Error('ui.mods.stale');
      entries.push([file, identity]);
      if (item.isDirectory()) await visit(file, depth + 1);
    }
  }
  await visit(folder, 0);
  return JSON.stringify(entries);
}

export async function setModEnabled(
  reg: Registry,
  profile: GameProfile,
  modId: string,
  enabled: boolean,
  options: ModToggleOptions = {},
): Promise<ToggleResult> {
  const log = options.logger ?? silentLogger;
  if (!options.dryRun) await requireNewModOperation(profile.path);
  const mod = selectMod(await inventory(reg, profile, true), modId, options);
  const host = modHosts(reg, profile).find((h) => h.loader.id === mod.loaderId);
  if (!host) throw new Error('ui.mods.stale');
  // A parked BepInEx 5 folder can be unique in the inventory while
  // restoring it would still activate it under another detected loader.
  const parked = mod.isDirectory && host.disabledFolderDir;
  if (parked) selectModHost(reg, profile, mod.loaderId);
  const strategy = parked ? 'move-to-disabled' : host.layout.disable;
  const source = await inspectModPath(profile.path, mod.file, mod.isDirectory);
  if (!source) throw new Error('ui.mods.stale');
  if (mod.enabled === enabled) return { mod: mod.name, from: mod.file, to: mod.file, strategy };
  const tree = parked ? await inspectPluginFolder(profile.path, mod.file) : undefined;
  const change = async (active: string, write: (guard: () => Promise<void>) => Promise<void>) => {
    if (enabled && options.beforeEnable) {
      await requireNewModOperation(profile.path);
      await options.beforeEnable(path.join(profile.path, mod.file));
      await requireNewModOperation(profile.path);
      const next = selectMod(await inventory(reg, profile, true), modId, options);
      if (next.loaderId !== mod.loaderId || next.file !== mod.file || next.enabled !== mod.enabled) throw new Error('ui.mods.stale');
    }
    const lease = await claimModWrites(profile.path, modWriteTargets(host, [active]));
    try {
      const guard = async () => {
        await requireNewModOperation(profile.path);
        await requireFreeModTargets(profile.path, [active]);
        lease.check();
      };
      await guard();
      if (tree !== undefined && enabled && options.beforeEnable) {
        selectModHost(reg, profile, mod.loaderId);
        if (await inspectPluginFolder(profile.path, mod.file) !== tree) throw new Error('ui.mods.stale');
      }
      if (await inspectModPath(profile.path, mod.file, mod.isDirectory) !== source) throw new Error('ui.mods.stale');
      await write(guard);
    } finally { await lease.release(); }
  };

  if (host.layout.disable === 'registry-flag' && host.registryFile) {
    const registryPath = path.join(profile.path, host.registryFile);
    const initial = await inspectModPath(profile.path, host.registryFile, false);
    if (!initial) throw new Error('ui.mods.stale');
    const original = await fsp.readFile(registryPath);
    const text = original.toString('utf8');
    const records = formatFor(host).parse(text).filter(record => record.name === mod.id);
    if (records.length > 1) throw new Error('ui.mods.ambiguous');
    if (records[0]?.status !== mod.enabled) throw new Error('ui.mods.stale');
    const updated = formatFor(host).setStatus(text, mod.id, enabled);
    if (updated === text) throw new Error('ui.mods.stale');
    const backup = host.registryFile + '.indiedeck.bak';
    await inspectModPath(profile.path, backup, false);
    const registryFile = host.registryFile;
    if (!options.dryRun) await change(mod.file, async guard => {
      const checkReview = async () => {
        if (await inspectModPath(profile.path, registryFile, false) !== initial) throw new Error('ui.mods.stale');
      };
      await checkReview();
      // Preserve the first snapshot through subsequent registry edits.
      if (!await inspectModPath(profile.path, backup, false)) {
        await guard();
        await fsp.copyFile(registryPath, path.join(profile.path, backup), fs.constants.COPYFILE_EXCL);
      }
      await updateModRegistry(registryPath, original, Buffer.from(updated), checkReview, guard);
    });
    log.info(`${enabled ? 'Enabled' : 'Disabled'} ${mod.id} in ${host.registryFile}`);
    return { mod: mod.name, from: host.registryFile, to: host.registryFile, strategy: 'registry-flag' };
  }

  const { dir, to } = modMove(host, mod, enabled);
  if (options.dryRun) await requireFreeModTargets(profile.path, [enabled ? to : mod.file]);
  await requireVacant(profile.path, to, mod.isDirectory);
  if (!options.dryRun) await change(enabled ? to : mod.file, async guard => {
    if (strategy === 'move-to-disabled') await ensureDir(path.join(profile.path, dir));
    await guard();
    await requireVacant(profile.path, to, mod.isDirectory);
    if (await inspectModPath(profile.path, mod.file, mod.isDirectory) !== source) throw new Error('ui.mods.stale');
    await fsp.rename(path.join(profile.path, mod.file), path.join(profile.path, to));
  });
  log.info(`${enabled ? 'Enabled' : 'Disabled'} ${mod.name}`);
  return { mod: mod.name, from: mod.file, to: path.normalize(to), strategy };
}

/* ------------------------------------------------------------------ install */

/** A bare loader ID is sufficient only if it resolves to one distinct
 * installation folder in the freshly detected game. */
export function selectModHost(reg: Registry, profile: GameProfile, loaderId?: string): ModHost {
  const hosts = modHosts(reg, profile);
  const selected = loaderId === undefined ? hosts : hosts.filter(h => h.loader.id === loaderId);
  if (selected.length !== 1) throw new Error('ui.mods.chooseHost');
  const host = selected[0]!;
  const key = (dir: string) => path.resolve(profile.path, dir).normalize('NFC').toLowerCase();
  if (hosts.some(h => h !== host && key(h.dir) === key(host.dir))) throw new Error('ui.mods.sharedHost');
  return host;
}

export interface InstallModOptions {
  /** Bind UI antivirus inspection to the exact bytes used by the transaction. */
  expectedSha256?: string;
  /** Desktop approval for existing, unclaimed payloads. Not called during dry runs. */
  confirmOverwrites?: (files: readonly string[]) => Promise<boolean>;
  loaderId?: string;
  dryRun?: boolean;
  logger?: Logger;
  /** Name to record in the receipt; defaults to the archive/file basename. */
  name?: string;
}

/**
 * Installs a mod from a local .zip (or a single loose file) into the right host
 * directory for the game's engine, and records a receipt so it can be removed
 * again cleanly.
 */
export async function installModFromFile(
  reg: Registry,
  profile: GameProfile,
  sourcePath: string,
  options: InstallModOptions = {},
): Promise<{ receipt?: InstallReceipt; files: string[]; host: ModHost; overwrites: string[] }> {
  const log = options.logger ?? silentLogger;
  let lease: Awaited<ReturnType<typeof claimModWrites>> | undefined;
  let installation: Installation | undefined;
  const guard = async () => {
    await requireNewModOperation(profile.path);
    if (installation) await assertInstallation(installation);
    lease?.check();
  };
  if (!options.dryRun) await guard();
  const host = selectModHost(reg, profile, options.loaderId);

  const name = options.name ?? path.basename(sourcePath).replace(/\.(zip|dll|js|rpy)$/i, '');
  if (!isSafeReceiptComponentId(name)) {
    throw new Error(`Mod name cannot be used as a safe receipt filename: ${JSON.stringify(name)}.`);
  }
  const isZip = sourcePath.toLowerCase().endsWith('.zip');
  // A receipt name belongs to the whole game, even when another loader
  // uses a different directory. Reject an existing record before staging.
  const identity = { kind: 'mod' as const, componentId: name };
  const receiptFile = path.relative(profile.path, receiptStoragePath(profile.path, identity));
  await requireFreeModTargets(profile.path, [receiptFile]);
  if (await inspectModPath(profile.path, receiptFile, false)) throw new Error('ui.mods.record');
  const expectedSha256 = await modSourceHash(sourcePath, options.expectedSha256);
  let overwrites: string[] = [];
  let originals = new Map<string, string>();
  const confirm = options.dryRun ? undefined : options.confirmOverwrites;
  const review = async (files: readonly string[]) => {
    const targets = modWriteTargets(host, files, receiptFile);
    await requireFreeModTargets(profile.path, targets);
    overwrites = await reviewModOutputs(profile, host, files, sourcePath, expectedSha256,
      confirm && (async targets => {
        await guard();
        const approved = await confirm(targets);
        await guard();
        return approved;
      }), options.dryRun ? undefined : async () => {
        lease = await claimModWrites(profile.path, targets);
        await guard();
        await requireFreeModTargets(profile.path, targets);
        if (await inspectModPath(profile.path, receiptFile, false)) throw new Error('ui.mods.record');
      });
    if (!options.dryRun) {
      originals = await originalModHashes(profile.path, overwrites);
      await guard();
    }
  };

  // The review runs before the first journal entry. After approval the
  // payload, any registry edit and the receipt share a rollback journal.
  const { result } = await withTransaction(
    {
      root: profile.path,
      backupDir: BACKUP_DIR,
      verifyBackups: true,
      ...(!options.dryRun && { beforeMutation: guard }),
      logger: log,
      ...(options.dryRun !== undefined ? { dryRun: options.dryRun } : {}),
    },
    async (tx) => {
      const loose = host.dir + '/' + path.basename(sourcePath);
      const installLoose = async (): Promise<ReceiptEntry> => {
        await review([loose]);
        const original = originals.get(loose);
        const recoverable = supportedInstall(host.loader.id);
        if (!options.dryRun && /\.dll$/i.test(loose)) {
          if (original) {
            return tx.replaceModDll(sourcePath, loose, expectedSha256, original, recoverable ? async entry => {
              const active = await startInstallation(profile.path, name, host.loader.id, entry);
              installation = active;
              return temporary => bindStagedDll(active, temporary, 'staged');
            } : undefined);
          }
          if (recoverable && !overwrites.length) {
            return tx.addModDll(sourcePath, loose, expectedSha256, async (entry, bytes) => {
              installation = await startInstallation(profile.path, name, host.loader.id, entry);
              return preparePayload(installation, bytes, guard);
            });
          }
        }
        return tx.copyIn(sourcePath, loose, expectedSha256, !overwrites.length);
      };
      const written = isZip
        ? await tx.extract(sourcePath, host.dir, { expectedSha256 }, review)
        : [await installLoose()];

      // RPG Maker plugins only take effect once registered in plugins.js. That
      // file belongs to the game, so it is patched - never replaced wholesale -
      // and the original is kept for uninstall.
      if (host.layout.disable === 'registry-flag' && host.registryFile) {
        // Whatever the host's entry kind is: .js files for RPG Maker, top-level
        // folder names for UE4SS.
        const wanted = EXT_BY_ENTRY[host.layout.entry];
        const names = [
          ...new Set(
            written
              .map((entry) => entry.path.slice(host.dir.length + 1))
              .filter((rel) => rel.length > 0)
              .map((rel) => (wanted.length > 0 ? rel : rel.split('/')[0]!))
              .filter((rel) => (wanted.length > 0 ? wanted.some((e) => rel.toLowerCase().endsWith(e)) : true))
              .map((rel) => (wanted.length > 0 ? path.basename(rel, path.extname(rel)) : rel)),
          ),
        ];

        if (names.length > 0) {
          const format = formatFor(host);
          const patched = await tx.patch(host.registryFile, (text) => {
            let updated = text;
            for (const name of names) {
              if (!format.parse(updated).some((r) => r.name === name)) updated = format.append(updated, name);
            }
            return updated;
          });
          if (patched) log.info(`Registered ${names.join(', ')} in ${host.registryFile}`);
        }
      }

      const files = written.map((entry) => entry.path);
      if (options.dryRun) return { files, host, overwrites };
      // Use the journal snapshot before the receipt itself is added. An
      // exclusive creation failure must roll back the payload and registry.
      try {
        const entries = tx.entries;
        await guard();
        await bindModBackups(profile.path, entries, originals);
        await guard();
        const receipt = installation ? intendedReceipt(installation) : await writeReceipt(profile.path, {
          ...identity, version: 'local', entries,
        }, tx);
        if (installation) await tx.publishModFile(await prepareReceipt(installation, guard));
        await guard();
        await tx.verifyModInstallation().catch(() => { throw new Error('ui.mods.stale'); });
        await guard();
        if (installation?.marker.version === 2) await confirmFirstInstall(installation);
        return { files, host, receipt, overwrites };
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'EEXIST') throw new Error('ui.mods.record');
        throw error;
      }
    },
  ).then(async committed => {
    if (installation) await closeInstallation(installation).catch(() => { throw new Error('ui.mods.installPending'); });
    return committed;
  }, async error => {
    if (installation && error?.rollbackResult?.status === 'complete') {
      await closeInstallation(installation).catch(() => { /* A changed marker must stay available for review. */ });
    }
    throw error;
  }).finally(() => lease?.release());

  return result;
}
