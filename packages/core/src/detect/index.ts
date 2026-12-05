import fs from 'node:fs';
import path from 'node:path';
import { DriveQueue, driveForDirectory, scheduledVisits, type DirectoryVisit, type ScanPhase } from './scan-drive.ts';
import type { GameProfile, InstalledLoader, InstalledTranslator, Registry } from '../types.ts';
import { tRegistry } from '../i18n/index.ts';
import { dirSize, FsProbe, matchesGlob } from '../util/fsx.ts';
import { peVersionString } from '../util/pe.ts';
import { rankEngines } from './rules.ts';
import { runProbes, unityDataDir, type ProbeContext } from './probes.ts';

/** Executables that are never the thing a player launches. */
const HELPER_EXE = [
  /^UnityCrashHandler(32|64)?\.exe$/i,
  /^unins\d*\.exe$/i,
  /^(?:setup|install(?:er)?|uninstall(?:er)?|update(?:r)?)(?:[-_. ](?:x86|x64|win32|win64|\d+(?:[.-]\d+)*))?\.exe$/i,
  /^(vc_redist|dxwebsetup|DXSETUP|dotnetfx)/i,
  /^notification_helper\.exe$/i,
  /^MTool_Game\.exe$/i,
  /\.console\.exe$/i,
  /^Config\.exe$/i,
  /^crashpad_handler\.exe$/i,
  /^7za?\.exe$/i,
  /^SetupReiPatcherAndAutoTranslator\.exe$/i,
];

// These names cannot be game-library containers. Ordinary names such as
// Windows, Users and Program Files are deliberately not global exclusions:
// archives use Windows for a playable build and Steam often lives in the latter.
const SKIP_DIRS = new Set([
  '$recycle.bin',
  'system volume information',
  'node_modules',
  '.git',
]);

export interface DetectOptions {
  /** Deep probes read IL2CPP metadata (tens of MB). Off during bulk scans. */
  deep?: boolean;
  /** Include a recursive folder size. Off during bulk scans. */
  measureSize?: boolean;
  /** Optional per-engine listing cap for bulk scans; direct detection is unchanged. */
  probeDirectoryLimit?: number;
  /** Refuse linked marker files and directories during sensitive direct probes. */
  rejectLinks?: boolean;
  onProbeLimit?: (engineId: string) => void;
}

export function isGameExecutableName(name: string): boolean {
  return !/[\\/]/.test(name) && /\.exe$/i.test(name) && !HELPER_EXE.some(pattern => pattern.test(name));
}

export function listExecutables(probe: FsProbe): string[] {
  return probe.namesIn('').filter(name => isGameExecutableName(name) && probe.hasFile(name));
}

export function pickPrimaryExecutable(probe: FsProbe, exes: string[], folderName: string): string | undefined {
  if (exes.length === 0) return undefined;
  if (exes.length === 1) return exes[0];

  // A Unity game names its payload folder after the executable.
  const dataStems = new Set(probe.namesIn('')
    .filter(name => /_Data$/i.test(name) && probe.hasDir(name))
    .map(name => name.slice(0, -5).toLowerCase()));
  const paired = exes.filter(name => dataStems.has(name.slice(0, -4).toLowerCase()));
  const candidates = paired.length ? paired : exes;
  if (candidates.length === 1) return candidates[0];

  const folder = folderName.toLowerCase();
  const unversioned = folder.replace(/[ _.-]+v?\d+(?:\.\d+)+(?:[ _.-]*(?:x64|x86))?$/, '');
  const byTitle = candidates.find(name => name.slice(0, -4).toLowerCase() === folder) ??
    (unversioned !== folder && candidates.find(name => name.slice(0, -4).toLowerCase() === unversioned));
  if (byTitle) return byTitle;

  const gameish = candidates.find((e) => /^(game|start|launch|play)/i.test(e));
  if (gameish) return gameish;

  return [...candidates].sort((a, b) => (probe.stat(b)?.size ?? 0) - (probe.stat(a)?.size ?? 0))[0];
}

function resolveMarker(marker: string, captures: Record<string, string>, dataDir?: string): string {
  return marker.replace('$dataDir', dataDir ?? captures['dataDir'] ?? '__nodata__');
}

export function detectInstalledLoaders(reg: Registry, probe: FsProbe, dataDir?: string): InstalledLoader[] {
  const found: InstalledLoader[] = [];
  for (const loader of reg.loaders) {
    const markers = loader.installedMarkers?.paths ?? [];
    if (markers.length === 0) continue;
    const hits = markers.map((m) => resolveMarker(m, {}, dataDir)).filter((m) => probe.has(m));
    if (hits.length === 0) continue;

    // Negative markers disambiguate loaders that share filenames - BepInEx 5
    // and 6 both ship BepInEx.dll, but only 6 ships BepInEx.Core.dll.
    const excluded = (loader.installedMarkers.excludeIfPresent ?? []).some((m) => probe.has(resolveMarker(m, {}, dataDir)));
    if (excluded) continue;

    const entry: InstalledLoader = { loaderId: loader.id, markers: hits };
    const from = loader.installedMarkers.versionFrom;
    if (from?.kind === 'peFileVersion') {
      const version = peVersionString(probe, resolveMarker(from.path, {}, dataDir), 3 * 1024 * 1024);
      if (version) entry.version = version;
    }
    const be = /be\.(\d+)/i.exec(entry.version ?? '');
    if (be) entry.build = Number(be[1]);
    found.push(entry);
  }
  return found;
}

export function detectInstalledTranslators(reg: Registry, probe: FsProbe, backend?: string): InstalledTranslator[] {
  const found: InstalledTranslator[] = [];
  for (const translator of reg.translators) {
    const xunity = translator.id === 'xunity-autotranslator';
    // Cleanup intentionally preserves user configuration/translations. Those
    // traces (or an empty plugin folder/shared Common DLL) are not an active
    // XUnity translator payload and must not keep the installed badge alive.
    if (xunity) {
      const activePayloads = [
        'BepInEx/plugins/XUnity.AutoTranslator/XUnity.AutoTranslator.Plugin.Core.dll',
        'BepInEx/plugins/XUnity.AutoTranslator/XUnity.AutoTranslator.dll',
        'BepInEx/plugins/XUnity.AutoTranslator.Plugin.Core.dll',
        'Mods/XUnity.AutoTranslator.Plugin.MelonMod.dll',
        'UserLibs/XUnity.AutoTranslator.Plugin.Core.dll',
        'UnityInjector/XUnity.AutoTranslator.Plugin.Core.dll',
        'Plugins/XUnity.AutoTranslator.Plugin.Core.dll',
        'AutoTranslator/XUnity.AutoTranslator.Plugin.Core.dll',
        'ReiPatcher/ReiPatcher.exe', 'SetupReiPatcherAndAutoTranslator.exe',
      ];
      if (!activePayloads.some((file) => probe.hasFile(file))) continue;
    }
    const markerHits: string[] = [];

    for (const p of translator.installedMarkers?.paths ?? []) if (probe.has(p)) markerHits.push(p);
    for (const g of translator.installedMarkers?.globs ?? []) {
      const hit = probe.namesIn('').find((n) => matchesGlob(n, g));
      if (hit) markerHits.push(hit);
    }

    let variantId: string | undefined;
    let configPath: string | undefined;
    // Some variants are indistinguishable on disk (both MelonMod packages ship
    // the same DLL name), so the game's scripting backend picks the winner.
    const variants = [...translator.variants].sort((a, b) => {
      const fit = (v: typeof a) =>
        backend && v.constraints?.backend ? (v.constraints.backend.includes(backend as never) ? 0 : 1) : 0.5;
      return fit(a) - fit(b);
    });
    for (const variant of variants) {
      const payloadHit = (variant.payloadPaths ?? []).find((p) => xunity ? probe.hasFile(p) : probe.has(p));
      const configHit = (variant.configCandidates ?? []).find((p) => probe.hasFile(p));
      // Force cleanup preserves configs from other loader families. Only the
      // active XUnity payload selects the variant and its corresponding config.
      if (xunity && !payloadHit) continue;
      if (payloadHit || configHit) {
        variantId ??= variant.id;
        if (payloadHit) markerHits.push(payloadHit);
        if (configHit) {
          markerHits.push(configHit);
          if (!xunity || variantId === variant.id) configPath ??= configHit;
        }
      }
    }

    if (markerHits.length === 0) continue;

    const entry: InstalledTranslator = { translatorId: translator.id, markers: [...new Set(markerHits)] };
    if (variantId) entry.variantId = variantId;
    if (configPath) entry.configPath = configPath;

    if (xunity) {
      const selected = variants.find((variant) => variant.id === variantId);
      for (const dll of selected?.payloadPaths ?? []) {
        if (!dll.toLowerCase().endsWith('.dll') || !probe.hasFile(dll)) continue;
        const version = peVersionString(probe, dll, 3 * 1024 * 1024);
        if (version) {
          entry.version = version;
          break;
        }
      }
    }

    found.push(entry);
  }
  return found;
}

/**
 * TMP font bundles are loose files dropped in the game root, so a folder can
 * accumulate several of them across attempts. Listing what is already there is
 * how IndieDeck tells "font installed" from "font for the wrong Unity line".
 */
export function detectInstalledFontBundles(reg: Registry, probe: FsProbe): string[] {
  const names = probe.namesIn('');
  return reg.fonts.bundles.filter((b) => names.some((n) => n.toLowerCase() === b.file.toLowerCase())).map((b) => b.id);
}

/**
 * Re-renders the display strings on a stored profile in the active locale.
 *
 * The library index is written once at scan time, so the engine name baked into
 * it is in whatever language was active then. The registry - not the stored
 * profile - is the fallback, so switching back to English recovers the English
 * name rather than keeping the translated one.
 */
export function localiseProfile(reg: Registry, profile: GameProfile): GameProfile {
  const def = reg.engines.find((e) => e.id === profile.engineId);
  return {
    ...profile,
    engineName: tRegistry(`registry.engines.${profile.engineId}.name`, def?.displayName ?? def?.name ?? profile.engineName),
  };
}

/** Full profile for one game folder. Returns undefined when nothing matches. */
export function detectGame(reg: Registry, gamePath: string, options: DetectOptions = {}): GameProfile | undefined {
  const abs = path.resolve(gamePath);
  let stats: fs.Stats;
  try {
    stats = fs.statSync(abs);
  } catch {
    return undefined;
  }
  if (!stats.isDirectory()) return undefined;

  const probe = new FsProbe(abs, { rejectLinks: options.rejectLinks === true || options.probeDirectoryLimit !== undefined });
  const folderName = path.basename(abs);
  const exes = listExecutables(probe);
  const ranked = rankEngines(probe, reg.engines, exes, {
    probeDirectoryLimit: options.probeDirectoryLimit, onProbeLimit: options.onProbeLimit,
  });

  const best = ranked.find((m) => {
    const def = reg.engines.find((e) => e.id === m.engineId);
    return def !== undefined && m.score >= def.minScore;
  });
  if (!best) return undefined;

  const engineDef = reg.engines.find((e) => e.id === best.engineId)!;
  const primaryExe = pickPrimaryExecutable(probe, exes, folderName);
  if (engineDef.id === 'unity' && primaryExe) {
    const pairedName = primaryExe.slice(0, -4).toLowerCase() + '_data';
    const paired = probe.namesIn('').find(name => name.toLowerCase() === pairedName && probe.hasDir(name));
    if (paired) best.captures['dataDir'] = paired;
  }

  const ctx: ProbeContext = {
    probe,
    captures: best.captures,
    exeNames: exes,
    deep: options.deep ?? false,
  };
  if (primaryExe) ctx.primaryExe = primaryExe;

  const probed = runProbes(ctx, engineDef.probes);
  const dataDir = probed.unity?.dataDir ?? unityDataDir(ctx);

  const profile: GameProfile = {
    path: abs,
    name: folderName,
    engineId: engineDef.id,
    engineName: tRegistry(`registry.engines.${engineDef.id}.name`, engineDef.displayName ?? engineDef.name),
    confidence: Math.min(100, Math.round((best.score / Math.max(engineDef.minScore, 1)) * 60)),
    alternatives: ranked.filter((m) => m.engineId !== best.engineId).slice(0, 3).map((m) => ({ engineId: m.engineId, score: m.score })),
    arch: probed.arch ?? 'unknown',
    captures: best.captures,
    installedLoaders: detectInstalledLoaders(reg, probe, dataDir),
    installedTranslators: detectInstalledTranslators(reg, probe, probed.unity?.backend),
    installedFontBundles: detectInstalledFontBundles(reg, probe),
    notes: probed.notes ?? [],
    scannedAt: new Date().toISOString(),
  };

  if (primaryExe) profile.executable = primaryExe;
  if (probed.unity) profile.unity = probed.unity;
  if (probed.engineVersion) profile.engineVersion = probed.engineVersion;
  if (probed.title) profile.title = probed.title;
  if (probed.extra && Object.keys(probed.extra).length > 0) {
    Object.assign(profile.captures, Object.fromEntries(Object.entries(probed.extra).map(([k, v]) => [k, String(v)])));
  }
  if (options.measureSize) profile.sizeBytes = dirSize(abs);

  return profile;
}

export const DEFAULT_SCAN_DEPTH = 6;
export const MAX_SCAN_DEPTH = 12;
const DEFAULT_MAX_DIRECTORIES = 20_000;

/** Invalid persisted/IPC values never turn a bounded scan into an unbounded one. */
export function normalizeScanDepth(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0
    ? Math.min(MAX_SCAN_DEPTH, Math.floor(value)) : DEFAULT_SCAN_DEPTH;
}

export interface ScanProgress {
  phase?: 'quick' | 'full';
  /** Current drive or UNC share. driveVisited counts visits in this allowance. */
  drive?: string;
  driveVisited?: number;
  driveLimit?: number;
  /** Unique inspected directories, including the registered roots themselves. */
  visited: number;
  /** Directories with a regular, non-helper root executable. */
  candidates: number;
  found: number;
  skipped: number;
  unreadable: number;
  /** Candidates with inconclusive bounded engine rules (not an access error). */
  probeLimited?: number;
  /** Child directories not visited because the configured depth was reached. */
  depthLimited: number;
  current: string;
  depth: number;
}

export interface ScanOptions extends DetectOptions {
  /** Levels below each root; 0 still inspects an explicitly selected game. */
  depth?: number;
  onProgress?: (current: string, found: number) => void;
  onStatus?: (progress: ScanProgress) => void;
  signal?: AbortSignal;
  /** Unique directories per drive per allowance; defaults to 20,000, capped at 100,000. */
  maxDirectories?: number;
  /** Preserve rows affected by unavailable roots, access errors or limited probes. */
  onUnreadable?: (directory: string) => void;
}

export class ScanCancelledError extends Error {
  constructor() { super('Library scan cancelled.'); this.name = 'ScanCancelledError'; }
}

export class ScanLimitError extends Error {
  readonly maxDirectories: number;
  constructor(maxDirectories: number) {
    super(`Library scan reached its per-drive limit of ${maxDirectories} directories. The previous library was kept. Narrow the roots or lower the search depth.`);
    this.name = 'ScanLimitError'; this.maxDirectories = maxDirectories;
  }
}

/** Kept separate so persistence can check again after its asynchronous reads. */
export function throwIfScanCancelled(signal?: AbortSignal): void {
  if (signal?.aborted) throw new ScanCancelledError();
}

export function directoryKey(directory: string): string {
  const key = path.resolve(directory);
  return path.sep === '\\' ? key.toLowerCase() : key;
}

function missingDirectory(error: unknown): boolean {
  return ['ENOENT', 'ENOTDIR'].includes((error as NodeJS.ErrnoException)?.code ?? '');
}

/** Only actual OS locations are excluded, not identically named game folders. */
function environmentDirectory(name: string): string | undefined {
  const value = process.env[name];
  return value && !value.includes('\0') && path.isAbsolute(value) ? directoryKey(value) : undefined;
}

function scanExclusions() {
  const system = new Set(['SystemRoot', 'WINDIR', 'ProgramData'].map(environmentDirectory).filter(Boolean));
  const local = environmentDirectory('LOCALAPPDATA');
  const temporary = new Set(['TEMP', 'TMP'].map(environmentDirectory).filter(Boolean));
  const browserData = new Set<string>();
  if (local) {
    temporary.add(directoryKey(path.join(local, 'Temp')));
    for (const browser of ['Google/Chrome', 'Microsoft/Edge', 'Naver/Naver Whale']) {
      browserData.add(directoryKey(path.join(local, browser, 'User Data')));
    }
  }
  return (directory: string, name: string, explicit: boolean): 'system' | 'cache' | undefined => {
    const lower = name.toLowerCase(), key = directoryKey(directory);
    if (SKIP_DIRS.has(lower) || system.has(key) || lower.startsWith('.staging') || lower.startsWith('.indiedeck')) return 'system';
    if (explicit) return;
    if (temporary.has(key)) return 'cache';
    if (name.startsWith('.')) return 'system';
    if (!['cache', 'code cache', 'gpucache'].includes(lower)) return;
    const parent = path.dirname(key);
    if (browserData.has(path.dirname(parent)) && /^(?:default|profile \d+|guest profile|system profile)$/i.test(path.basename(parent))) return 'cache';
  };
}

function normalizedLimit(options: ScanOptions): number {
  const value = options.maxDirectories;
  return typeof value === 'number' && Number.isFinite(value) && value > 0
    ? Math.max(1, Math.min(100_000, Math.floor(value))) : DEFAULT_MAX_DIRECTORIES;
}

export interface LibraryScanPage {
  phase: ScanPhase;
  games: GameProfile[];
  complete: boolean;
  limitedDrives: string[];
}

type PageControls = Pick<ScanOptions, 'signal' | 'onStatus' | 'onUnreadable'> & {
  /** A previously known location under an automatically excluded cache. */
  onExcluded?: (directory: string) => void;
};
export interface LibraryScanSession {
  nextPage(controls?: PageControls): Promise<LibraryScanPage>;
}

type StagedScanOptions = ScanOptions & { priorityPaths?: readonly string[] };

/** Hints identify preferred edges of the ordinary walk. They never open an arbitrary
 * path: every component must be a real child of a registered root, outside exclusions
 * and outside any terminal game. Only that exact chain can exceed the normal depth. */
function preferredDirectories(roots: Set<string>, hints: readonly string[]): Set<string> {
  const preferred = new Set<string>();
  for (const hint of hints) {
    if (typeof hint !== 'string' || !path.isAbsolute(hint) || hint.includes('\0') || hint.length > 32767) continue;
    const chain: string[] = [];
    let current = directoryKey(hint);
    while (!roots.has(current) && !preferred.has(current)) {
      const parent = path.dirname(current);
      if (parent === current) break;
      chain.push(current);
      current = parent;
    }
    if (roots.has(current) || preferred.has(current)) {
      for (const item of chain) preferred.add(item);
    }
  }
  return preferred;
}

/** A pending directory may have been replaced with a junction while a page was
 * paused. Validate the full path before reading files through it. */
interface DirectoryIssue { directory: string; error?: unknown }

function firstDirectoryIssue(directory: string): DirectoryIssue | undefined {
  try {
    // A handle-resolved canonical path checks all ancestors in one native
    // operation. Aliases (e.g. short names or SUBST), links and errors need
    // the component-by-component fallback to identify the exact boundary.
    if (directoryKey(fs.realpathSync.native(directory)) === directoryKey(directory)) {
      const leaf = fs.lstatSync(directory);
      if (leaf.isDirectory() && !leaf.isSymbolicLink()) return;
    }
  } catch { /* Diagnose an unavailable ancestor below. */ }
  let current = path.parse(directory).root;
  const parts = directory.slice(current.length).split(path.sep).filter(Boolean);
  for (let index = 0; ; index++) {
    try {
      const stat = fs.lstatSync(current);
      if (!stat.isDirectory() || stat.isSymbolicLink()) return { directory: current };
    } catch (error) { return { directory: current, error }; }
    if (index === parts.length) return undefined;
    current = path.join(current, parts[index]!);
  }
}

/** Keep only pending directory names, deduplication keys and confirmed profiles;
 * completed pages do not retain file listings or open directory handles. */
function makeScanWalker(reg: Registry, roots: string[], options: StagedScanOptions) {
  const depth = normalizeScanDepth(options.depth), limit = normalizedLimit(options);
  const progress: ScanProgress = { visited: 0, candidates: 0, found: 0, skipped: 0, unreadable: 0, probeLimited: 0, depthLimited: 0, current: '', depth };
  const games: GameProfile[] = [];
  const scheduled = new Set<string>();
  const unreadable = new Set<string>();
  const excluded = scanExclusions();
  const driveMap = new Map<string, DriveQueue>();
  const rootKeys = new Set(roots.map(directoryKey));
  const preferred = preferredDirectories(rootKeys, options.priorityPaths ?? []);
  for (const root of roots) {
    const directory = path.resolve(root), key = directoryKey(directory), id = driveForDirectory(directory);
    if (scheduled.has(key)) continue;
    const drive = driveMap.get(id) ?? new DriveQueue(path.parse(directory).root);
    driveMap.set(id, drive);
    drive.preferred.push({ directory, level: 0 });
    scheduled.add(key);
  }
  const drives = [...driveMap.values()];
  for (const drive of drives) drive.preferred.reverse();
  let nextPhase: ScanPhase = 'quick', refill = false;

  function reportReadFailure(drive: DriveQueue, directory: string, issue: DirectoryIssue, notify?: ScanOptions['onUnreadable']): void {
    let root = directory;
    while (!rootKeys.has(directoryKey(root)) && path.dirname(root) !== root) root = path.dirname(root);
    // Identify the actual blocked ancestor, even when it is above the selected
    // root. The authorized preservation scope never extends outside that root.
    const relative = path.relative(root, issue.directory);
    let affected = relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative)
      ? root : issue.directory;
    if (affected !== root && issue.error !== undefined) {
      // A pending child may vanish between pages. A disconnected drive must
      // not turn ENOENT into deletion evidence for its previously stored games.
      if (firstDirectoryIssue(root)) affected = root;
      else if (missingDirectory(issue.error)) { progress.skipped += 1; return; }
    }
    const key = directoryKey(affected);
    if (!unreadable.has(key)) {
      unreadable.add(key); progress.unreadable += 1; notify?.(affected);
      if (affected === root || issue.error === undefined) drive.discardBelow(affected);
    }
  }

  function inspect(drive: DriveQueue, visit: DirectoryVisit, controls: PageControls): void {
    const { directory, level } = visit;
    const onUnreadable = controls.onUnreadable ?? options.onUnreadable;
    const explicit = level === 0;
    if (excluded(directory, path.basename(directory), explicit)) { progress.skipped += 1; return; }

    const issue = firstDirectoryIssue(directory);
    if (issue) { reportReadFailure(drive, directory, issue, onUnreadable); return; }
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(directory, { withFileTypes: true });
    } catch (error) {
      reportReadFailure(drive, directory, { directory, error }, onUnreadable);
      return;
    }

    // Never treat an entire drive or share as a game because of a stray EXE.
    if (directory !== path.parse(directory).root) {
      const executables = entries.filter(e => e.isFile() && !e.isSymbolicLink() && isGameExecutableName(e.name)).map(e => e.name);
      if (executables.length) {
        progress.candidates += 1;
        let limited = false;
        const profile = detectGame(reg, directory, {
          deep: options.deep, measureSize: options.measureSize, probeDirectoryLimit: 128,
          onProbeLimit(engineId) {
            if (!limited) {
              limited = true; progress.probeLimited = (progress.probeLimited ?? 0) + 1;
              onUnreadable?.(directory);
            }
            options.onProbeLimit?.(engineId);
          },
        });
        if (profile?.executable && executables.includes(profile.executable)) {
          games.push(profile); progress.found = games.length;
          return;
        }
      }
    }

    for (let index = entries.length - 1; index >= 0; index--) {
      const entry = entries[index]!;
      if (entry.isSymbolicLink()) {
        progress.skipped += 1;
        const linked = path.join(directory, entry.name);
        if (preferred.has(directoryKey(linked))) reportReadFailure(drive, linked, { directory: linked }, onUnreadable);
        continue;
      }
      if (!entry.isDirectory()) continue;
      const child = path.join(directory, entry.name), key = directoryKey(child);
      if (scheduled.has(key)) continue;
      const priority = preferred.has(key);
      const exclusion = excluded(child, entry.name, false);
      if (exclusion) {
        progress.skipped += 1;
        if (priority && exclusion === 'cache') controls.onExcluded?.(child);
        continue;
      }
      if (!priority && level >= depth) { progress.depthLimited += 1; continue; }
      const queue = priority ? drive.preferred : explicit ? drive.shallow : drive.rest;
      queue.push({ directory: child, level: level + 1 });
      scheduled.add(key);
    }
  }

  function* page(controls: PageControls): Generator<void, LibraryScanPage> {
    const phase = nextPhase;
    const signal = controls.signal ?? options.signal;
    throwIfScanCancelled(signal);
    if (refill) {
      for (const drive of drives) drive.visited = 0;
      refill = false;
    }
    // Return priority discoveries promptly even on installations with thousands
    // of direct child folders. The rest use the same allowance in the full phase.
    const pageLimit = phase === 'quick' ? Math.min(limit, 1024) : limit;
    const visits = scheduledVisits(drives, phase, pageLimit);
    while (true) {
      throwIfScanCancelled(signal);
      const item = visits.next();
      if (item.done) break;
      const { drive, visit } = item.value;
      progress.visited += 1;
      progress.current = visit.directory;
      progress.phase = phase; progress.drive = drive.drive; progress.driveVisited = drive.visited; progress.driveLimit = limit;
      inspect(drive, visit, controls);
      options.onProgress?.(progress.current, progress.found);
      (controls.onStatus ?? options.onStatus)?.({ ...progress });
      yield;
    }
    nextPhase = 'full';
    const limitedDrives = phase === 'full' ? drives.filter(d => d.hasWork()).map(d => d.drive) : [];
    refill = limitedDrives.length > 0;
    return { phase, games: [...games].sort((a, b) => a.name.localeCompare(b.name)),
      complete: phase === 'full' && limitedDrives.length === 0, limitedDrives };
  }
  return { page, limit };
}

async function readPage(iterator: Generator<void, LibraryScanPage>): Promise<LibraryScanPage> {
  let start = performance.now(), processed = 0;
  while (true) {
    const next = iterator.next();
    if (next.done) return next.value;
    if (++processed >= 32 || performance.now() - start >= 16) {
      await new Promise<void>(resolve => setImmediate(resolve));
      processed = 0; start = performance.now();
    }
  }
}

/** The first page is a quick checkpoint; the second checks the remainder of the
 * same per-drive allowances. Further calls continue from each unfinished drive. */
export function createLibraryScanSession(reg: Registry, roots: string[], options: StagedScanOptions = {}): LibraryScanSession {
  const walker = makeScanWalker(reg, roots, options);
  let busy = false;
  return { async nextPage(controls = {}) {
    if (busy) throw new Error('A scan page is already running.');
    busy = true;
    try { return await readPage(walker.page(controls)); }
    finally { busy = false; }
  } };
}

/** Compatibility API: an incomplete scan is never returned as a complete list. */
export function scanLibrary(reg: Registry, roots: string[], options: ScanOptions = {}): GameProfile[] {
  const walker = makeScanWalker(reg, roots, options);
  for (const phase of ['quick', 'full']) {
    const page = walker.page({});
    let next = page.next();
    while (!next.done) next = page.next();
    if (phase === 'full' && next.value.complete) return next.value.games;
  }
  throw new ScanLimitError(walker.limit);
}

export async function scanLibraryAsync(reg: Registry, roots: string[], options: ScanOptions = {}): Promise<GameProfile[]> {
  const session = createLibraryScanSession(reg, roots, options);
  await session.nextPage();
  const page = await session.nextPage();
  if (!page.complete) throw new ScanLimitError(normalizedLimit(options));
  return page.games;
}
