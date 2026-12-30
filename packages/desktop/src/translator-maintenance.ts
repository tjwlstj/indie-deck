import crypto from 'node:crypto';
import { constants, type Dirent, type Stats } from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import zlib from 'node:zlib';
import {
  applyIni, detectGame, downloadAsset, parseIni, readZipEntries, recommendGameFont, resolvePlans, type ApplyProgress, type DownloadOptions, type GameProfile,
  inspectXUnityPaths, pendingGameOperation, pendingOperationKey, xunityPathRevision, type FontRecommendation,
  type InstallReceipt, type ReceiptEntry, type Registry, type ResolveOptions, type TranslatorPlan,
} from '@indiedeck/core';
import { readSafeRemovalReceipts } from './receipt-guard.ts';
import { prospectiveFontBlockKey } from './font-guard.ts';
import { freshLoaderEntries } from './fresh-loader-package.ts';
import { legacyFreshReplacements } from './legacy-fresh-replacements.ts';
import { ipaReceiptFiles, reviewMissingLoaders } from './translator-recovery.ts';

const COMPONENT = 'xunity-autotranslator';
const RECEIPT = `.indiedeck/receipts/translator-${COMPONENT}.json`;
const MAX_FILE = 32 * 1024 * 1024;
const MAX_ARCHIVE = 128 * 1024 * 1024;
const KEY = 'ui.maintenance.reason.';

export interface TranslatorMaintenanceFile {
  path: string; size: number; sha256: string; managed: boolean;
  nextSha256?: string; component?: 'loader' | 'translator';
}
interface FreshDestination { path: string; nextSha256: string; component: 'loader' | 'translator' }
interface FreshPackageInventory { archives: string[]; destinations: FreshDestination[] }
export interface TranslatorMaintenancePreview {
  scope: 'standard' | 'force' | 'fresh' | 'fresh-conflicts';
  supported: boolean;
  eligible: boolean;
  removeEligible: boolean;
  reinstallEligible: boolean;
  freshInstallEligible: boolean;
  fontRecommendation?: FontRecommendation;
  freshBlockReasonKey?: string;
  blockReasonKey?: string;
  reinstallBlockReasonKey?: string;
  reinstallChoices?: { variantId: string; loaderName: string; version: string; blockedReasonKey?: string }[];
  warningKeys: string[];
  retiredRecords: string[];
  files: TranslatorMaintenanceFile[];
  replacements: TranslatorMaintenanceFile[];
  currentVersions: string[];
  version?: string;
  variantId?: string;
  preservedPaths: string[];
  /** Existing registered settings only, distinct from possible protected destinations. */
  settingsFiles: string[];
  fingerprint: string;
  /** Main-process authority only. Never accept or reconstruct this from renderer input. */
  context: { registry: Registry; profile: GameProfile; options: ResolveOptions; receipts: InstallReceipt[]; plan?: TranslatorPlan; fingerprintParts: unknown[]; conflictInventory?: FreshPackageInventory; selectedReinstall?: string };
}
export interface TranslatorMaintenanceResult {
  mode: 'remove' | 'reinstall' | 'force-remove' | 'fresh-install' | 'force-fresh-install';
  removed: string[];
  filesWritten: string[];
  backupDirectory: string;
  manifestPath: string;
  receipts: InstallReceipt[];
  mutationStatus: 'committed' | 'rolled-back' | 'partial';
  rollbackStatus: 'complete' | 'partial' | 'not-run';
  rollbackFailures: { path: string; operation: 'create' | 'modify'; error: string }[];
  receiptStatus: 'complete' | 'failed' | 'not-run';
  pendingUserActions: string[];
  failedStep?: string;
  receiptError?: string;
}
export interface TranslatorMaintenanceOptions extends DownloadOptions {
  onEvent?: (event: ApplyProgress) => void;
  beforeUseAsset?: (asset: Awaited<ReturnType<typeof downloadAsset>>) => Promise<void>;
}

const stems = [
  'XUnity.AutoTranslator.Plugin.Core', 'XUnity.AutoTranslator.Plugin.ExtProtocol',
  'XUnity.AutoTranslator.Plugin.BepInEx', 'XUnity.AutoTranslator.Plugin.BepInEx-IL2CPP',
  'XUnity.AutoTranslator.Plugin.BepInEx_IL2CPP', 'XUnity.AutoTranslator.Plugin.MelonMod',
  'XUnity.Common', 'XUnity.ResourceRedirector', 'ExIni',
];
const endpointStems = [
  'BaiduTranslate', 'BingTranslate', 'BingTranslateLegitimate', 'CustomTranslate', 'DeepLTranslate',
  'GoogleTranslate', 'GoogleTranslateCompat', 'GoogleTranslateLegitimate', 'LecPowerTranslator15',
  'LingoCloudTranslate', 'PapagoTranslate', 'ReverseTranslator', 'WatsonTranslate', 'YandexTranslate', 'ezTransXP',
];
const fullNetStems = [
  'Common.ExtProtocol', 'DeepLTranslate.ExtProtocol', 'GoogleTranslateCompat.ExtProtocol', 'Http.ExtProtocol',
  'Lec.ExtProtocol', 'ezTransXP.ExtProtocol', 'Newtonsoft.Json',
];
const extensions = ['dll', 'xml', 'pdb'];
// Versions come from the AutoTranslator core and loader hosts, including flat
// legacy layouts in PAYLOAD. Helpers, endpoints and debug files remain part of
// the full maintenance inventory and fingerprint, with independent versions.
function translatorReleaseVersion(canonical: string, content: Buffer): string | undefined {
  if (!/^XUnity\.AutoTranslator\.Plugin\.(?:Core|BepInEx(?:[-_]IL2CPP)?|MelonMod|IPA|UnityInjector)\.dll$/i.test(path.posix.basename(canonical))) return undefined;
  const text = content.toString('utf16le');
  const raw = /ProductVersion\0*(\d+(?:\.\d+){1,3})/.exec(text)?.[1] ?? /FileVersion\0*(\d+(?:\.\d+){1,3})/.exec(text)?.[1];
  return raw?.replace(/^(\d+\.\d+\.\d+)\.0$/, '$1');
}

const key = (value: string): string => value.replace(/\\/g, '/').toLowerCase();
const digest = (data: Buffer | string): string => crypto.createHash('sha256').update(data).digest('hex');
const fail = (reason: string): never => { throw new Error(KEY + reason); };

// Admission is rechecked at each publication boundary. Recovery must remain
// possible while a competing operation owns its own marker.
async function guardMaintenance(root: string) {
  const pending = await pendingGameOperation(root);
  if (pending) throw new Error(pendingOperationKey(pending));
}

export function maintenanceFailureKey(error: unknown): string {
  const { code, message } = error as NodeJS.ErrnoException;
  if (code === 'EBUSY' || code === 'ETXTBSY') return KEY + 'busyFile';
  if (code === 'EPERM' || code === 'EACCES') return KEY + 'readDenied';
  return message?.startsWith(KEY) ? message : KEY + 'receipt';
}
const conflict = (rel: string, canReviewConflicts = false): never => {
  throw Object.assign(new Error(KEY + 'freshConflict'), { params: { path: rel }, ...(canReviewConflicts ? { canReviewConflicts } : {}) });
};
const protectedConflict = (rel: string): never => {
  throw Object.assign(new Error(KEY + 'freshProtectedConflict'), { params: { path: rel } });
};

function relative(value: string): string {
  const normal = value.replace(/\\/g, '/');
  if (!normal || normal.startsWith('/') || /^[a-z]:/i.test(normal) ||
      normal.split('/').some((part) => !part || part === '.' || part === '..' || /[\u0000-\u001f<>:"|?*]/.test(part) || /[ .]$/.test(part))) fail('linkedPath');
  return normal;
}

/** Fixed upstream component names, not a recursive-delete prefix or an arbitrary DLL wildcard. */
function payloadNames(): Map<string, string> {
  const names = new Map<string, string>();
  const add = (name: string) => names.set(key(name), name);
  const addStem = (dir: string, stem: string) => extensions.forEach((ext) => add(`${dir}/${stem}.${ext}`));
  for (const stem of stems) {
    addStem('BepInEx/plugins/XUnity.AutoTranslator', stem);
    addStem('UserLibs', stem);
  }
  for (const stem of ['XUnity.Common']) addStem('BepInEx/core', stem);
  for (const stem of ['XUnity.ResourceRedirector', 'XUnity.ResourceRedirector.BepInEx', 'XUnity.ResourceRedirector.BepInEx-IL2CPP', 'XUnity.ResourceRedirector.BepInEx_IL2CPP']) {
    addStem('BepInEx/plugins/XUnity.ResourceRedirector', stem);
  }
  for (const stem of ['XUnity.AutoTranslator.Plugin.Core', 'XUnity.AutoTranslator.Plugin.BepInEx', 'XUnity.AutoTranslator.Plugin.BepInEx-IL2CPP', 'XUnity.AutoTranslator.Plugin.ExtProtocol']) addStem('BepInEx/plugins', stem);
  addStem('Mods', 'XUnity.AutoTranslator.Plugin.MelonMod');
  for (const dir of ['UnityInjector', 'Plugins']) addStem(dir, 'XUnity.AutoTranslator.Plugin.Core');
  for (const base of ['BepInEx/plugins/XUnity.AutoTranslator/Translators', 'UserLibs/Translators']) {
    endpointStems.forEach((stem) => addStem(base, stem));
    fullNetStems.forEach((stem) => addStem(`${base}/FullNET`, stem));
    add(`${base}/FullNET/Common.ExtProtocol.Executor.exe`);
    add(`${base}/FullNET/Common.ExtProtocol.Executor.exe.config`);
    add(`${base}/FullNET/ezTransXP.ExtProtocol.exe`);
    add(`${base}/FullNET/Lec.ExtProtocol.exe`);
    addStem(`${base}/FullNET`, 'XUnity.AutoTranslator.Plugin.ExtProtocol');
  }
  add('BepInEx/plugins/README (AutoTranslator).md');
  add('Mods/README (AutoTranslator).md');
  return names;
}
const PAYLOAD = payloadNames();
const IPA_FILES = ipaReceiptFiles(PAYLOAD);
// These runtime libraries are also used by unrelated plugins. An unmanaged
// copy is never cleanup authority; new copies may be installed only if absent.
const SHARED = new Map(['MonoMod.RuntimeDetour', 'MonoMod.Utils', 'Mono.Cecil'].flatMap((stem) =>
  extensions.map((ext) => { const name = `BepInEx/core/${stem}.${ext}`; return [key(name), name] as const; })));
const sharedXUnityComponents = new Set([
  'XUnity.Common', 'XUnity.ResourceRedirector', 'XUnity.ResourceRedirector.BepInEx',
  'XUnity.ResourceRedirector.BepInEx-IL2CPP', 'XUnity.ResourceRedirector.BepInEx_IL2CPP',
]);
// XUnity.Common/ResourceRedirector also ship independently of AutoTranslator.
// A familiar name alone never authorises deleting a standalone/shared install.
for (const [normal, canonical] of PAYLOAD) {
  if (sharedXUnityComponents.has(path.posix.basename(canonical).replace(/\.(?:dll|xml|pdb)$/i, ''))) {
    SHARED.set(normal, canonical);
    PAYLOAD.delete(normal);
  }
}
const BEPINEX_TRANSLATOR_DIR = 'BepInEx/plugins/XUnity.AutoTranslator';
const STRICT_TREES = [BEPINEX_TRANSLATOR_DIR, 'BepInEx/plugins/XUnity.ResourceRedirector'];
const PATCH_MARKERS = ['ReiPatcher/ReiPatcher.exe', 'SetupReiPatcherAndAutoTranslator.exe', 'AutoTranslator/XUnity.AutoTranslator.Plugin.Core.dll'];
const manualPluginStems = new Set([
  ...stems.filter((stem) => stem.startsWith('XUnity.AutoTranslator.Plugin.')),
  'XUnity.AutoTranslator.Plugin.UnityInjector', 'XUnity.AutoTranslator.Plugin.IPA',
].map(key));
const manualEndpointStems = new Set(endpointStems.map(key));
const canonicalManualStems = new Set([...manualPluginStems, 'xunity.autotranslator']);
const manualFullNetStems = new Set([
  ...fullNetStems.filter((stem) => stem.endsWith('.ExtProtocol')),
  'XUnity.AutoTranslator.Plugin.ExtProtocol',
].map(key));

async function statOrMissing(file: string) {
  try { return await fsp.lstat(file); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined; throw error; }
}

/** Check every ancestor, including ancestors of the game root and Windows junctions. */
async function noLinks(root: string, rel?: string): Promise<void> {
  if (!path.isAbsolute(root) || /^(?:\\\\[?.]\\|\/\/\?\/)/.test(root)) fail('linkedPath');
  const absolute = path.resolve(root);
  const parsed = path.parse(absolute);
  let current = parsed.root;
  const pieces = absolute.slice(parsed.root.length).split(path.sep).filter(Boolean);
  if (rel) pieces.push(...relative(rel).split('/'));
  for (const [index, part] of pieces.entries()) {
    current = path.join(current, part);
    const stat = await statOrMissing(current);
    if (!stat) return;
    if (stat.isSymbolicLink() || (index < pieces.length - 1 && !stat.isDirectory())) fail('linkedPath');
  }
  const rootStat = await statOrMissing(absolute);
  if (!rootStat?.isDirectory()) fail('linkedPath');
}

async function readRegular(root: string, rel: string, singleLink = false): Promise<Buffer | undefined> {
  await noLinks(root, rel);
  const file = path.join(root, relative(rel));
  const before = await statOrMissing(file);
  if (!before) return undefined;
  if (singleLink && before.nlink !== 1) fail('linkedPath');
  if (!before.isFile() || before.isSymbolicLink() || before.size > MAX_FILE) fail('unknownFile');
  const handle = await fsp.open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const opened = await handle.stat();
    if (!opened.isFile() || opened.dev !== before.dev || opened.ino !== before.ino || opened.size !== before.size || opened.mtimeMs !== before.mtimeMs) fail('stale');
    // Read at most the already validated size, plus a one-byte growth probe.
    // readFile() could otherwise allocate an unbounded file grown after stat().
    const content = Buffer.alloc(opened.size);
    let offset = 0;
    while (offset < content.length) {
      const { bytesRead } = await handle.read(content, offset, content.length - offset, null);
      if (!bytesRead) fail('stale');
      offset += bytesRead;
    }
    if ((await handle.read(Buffer.alloc(1), 0, 1, null)).bytesRead !== 0) fail('stale');
    const after = await handle.stat();
    await noLinks(root, rel);
    const final = await fsp.lstat(file);
    if (singleLink && (opened.nlink !== 1 || after.nlink !== 1 || final.nlink !== 1)) fail('linkedPath');
    if (after.dev !== opened.dev || after.ino !== opened.ino || after.size !== opened.size || after.mtimeMs !== opened.mtimeMs ||
        final.dev !== after.dev || final.ino !== after.ino || final.size !== after.size || final.mtimeMs !== after.mtimeMs) fail('stale');
    return content;
  } finally { await handle.close(); }
}

interface WrittenFile { dev: number; ino: number; bytes: Buffer; started: boolean; complete: boolean }

async function verifySlot(root: string, rel: string, before: Stats) {
  await noLinks(root, rel);
  const now = await fsp.lstat(path.join(root, rel));
  if (!now.isFile() || now.nlink !== 1 || now.dev !== before.dev || now.ino !== before.ino ||
      now.size !== before.size || now.mtimeMs !== before.mtimeMs || now.ctimeMs !== before.ctimeMs) fail('stale');
}

async function removeApproved(root: string, rel: string, expected: Buffer) {
  await guardMaintenance(root);
  await noLinks(root, rel);
  const before = await fsp.lstat(path.join(root, rel));
  if (!(await readRegular(root, rel, true))?.equals(expected)) fail('stale');
  // Reading the whole payload can take long enough for another writer to start.
  await guardMaintenance(root);
  await verifySlot(root, rel, before);
  await fsp.unlink(path.join(root, rel));
}

async function verifyWritten(root: string, rel: string, item: WrittenFile) {
  const content = await readRegular(root, rel, true);
  // Before the first write even a matching prefix belongs to another writer.
  if (!content || (!item.started && content.length !== 0) ||
      !content.equals(item.complete ? item.bytes : item.bytes.subarray(0, content.length))) return fail('stale');
  const stat = await fsp.lstat(path.join(root, rel));
  if (!stat.isFile() || stat.nlink !== 1 || stat.dev !== item.dev || stat.ino !== item.ino) fail('stale');
}

async function writeNew(root: string, rel: string, data: Buffer, changed: Set<string> | undefined, writes?: Map<string, WrittenFile>): Promise<void> {
  await noLinks(root, rel);
  if (writes) await guardMaintenance(root);
  await fsp.mkdir(path.dirname(path.join(root, rel)), { recursive: true });
  await noLinks(root, rel);
  // A failed exclusive open has not touched the target and must not journal a
  // competitor's newly-created file for rollback deletion.
  if (writes) await guardMaintenance(root);
  await noLinks(root, rel);
  const handle = await fsp.open(path.join(root, rel), 'wx');
  changed?.add(rel);
  try {
    const opened = await handle.stat();
    const item = { dev: opened.dev, ino: opened.ino, bytes: data, started: false, complete: false };
    writes?.set(rel, item);
    if (writes) await guardMaintenance(root);
    if (opened.size !== 0) fail('stale');
    await verifySlot(root, rel, opened);
    item.started = true;
    await handle.writeFile(data);
    item.complete = true;
  } finally { await handle.close(); }
}

async function replaceReceipt(root: string, bytes: Buffer, expected: Buffer | undefined, changed: Set<string>, writes: Map<string, WrittenFile>): Promise<void> {
  if (!expected) { await writeNew(root, RECEIPT, bytes, changed, writes); return; }
  await noLinks(root, RECEIPT);
  const before = await fsp.lstat(path.join(root, RECEIPT));
  if (!before.isFile() || before.isSymbolicLink()) fail('stale');
  const handle = await fsp.open(path.join(root, RECEIPT), constants.O_RDWR | (constants.O_NOFOLLOW ?? 0));
  try {
    const opened = await handle.stat();
    if (!opened.isFile() || opened.nlink !== 1 || opened.dev !== before.dev || opened.ino !== before.ino ||
        opened.size !== expected.length || !(await handle.readFile()).equals(expected)) fail('stale');
    await guardMaintenance(root);
    await verifySlot(root, RECEIPT, opened);
    await handle.truncate(0);
    changed.add(RECEIPT);
    const item = { dev: opened.dev, ino: opened.ino, bytes, started: false, complete: false };
    writes.set(RECEIPT, item);
    const empty = await handle.stat();
    await guardMaintenance(root);
    if (empty.size !== 0) fail('stale');
    await verifySlot(root, RECEIPT, empty);
    item.started = true;
    if ((await handle.write(bytes, 0, bytes.length, 0)).bytesWritten !== bytes.length) fail('receipt');
    item.complete = true;
  } finally { await handle.close(); }
}

async function pruneEmptyPayloadFolders(root: string): Promise<void> {
  // rmdir is non-recursive and fails if any user-added file remains. Never prune
  // shared host roots (BepInEx, plugins, Mods, UserLibs, Plugins, or game data).
  for (const rel of [
    'BepInEx/plugins/XUnity.AutoTranslator/Translators/FullNET',
    'BepInEx/plugins/XUnity.AutoTranslator/Translators', ...STRICT_TREES,
  ]) {
    if (await pendingGameOperation(root)) return;
    try { await noLinks(root, rel); await fsp.rmdir(path.join(root, rel)); }
    catch { /* non-empty or absent folders are preserved */ }
  }
}

async function checkTree(root: string, rel: string): Promise<void> {
  await noLinks(root, rel);
  const stat = await statOrMissing(path.join(root, rel));
  if (!stat) return;
  if (!stat.isDirectory()) fail('unknownFile');
  for (const entry of await fsp.readdir(path.join(root, rel), { withFileTypes: true })) {
    const child = `${rel}/${entry.name}`;
    if (entry.isSymbolicLink()) fail('linkedPath');
    if (entry.isDirectory()) await checkTree(root, child);
    else if (!entry.isFile() || (!PAYLOAD.has(key(child)) && !SHARED.has(key(child)))) fail('unknownFile');
  }
}

function allowedForPlan(name: string, plan: TranslatorPlan): boolean {
  const normal = key(name);
  if (!PAYLOAD.has(normal) && !SHARED.has(normal)) return false;
  if (plan.variantId.startsWith('bepinex')) return normal.startsWith('bepinex/');
  if (plan.variantId.startsWith('melonmod')) return normal.startsWith('mods/') || normal.startsWith('userlibs/');
  return false;
}

function preservedNames(registry: Registry, profile: GameProfile): string[] {
  const translator = registry.translators.find((item) => item.id === COMPONENT);
  return [...new Set([
    ...(profile.executable ? [profile.executable] : []),
    ...(translator?.variants.flatMap((variant) => variant.configCandidates ?? []) ?? []),
    ...registry.fonts.bundles.map((font) => font.file),
    'BepInEx/Translation', 'AutoTranslator/Translation', 'Translation', 'UserData/AutoTranslator',
    'AutoTranslator/Config.ini', 'Plugins/AutoTranslatorConfig.ini', 'Plugins/Translation',
  ])];
}

// Installer snapshots may claim a whole directory as a single receipt entry.
function claimedParent(file: string, owners: ReadonlySet<string>): boolean {
  for (let dir = path.posix.dirname(key(file)); dir !== '.'; dir = path.posix.dirname(dir)) {
    if (owners.has(dir)) return true;
  }
  return false;
}

/** Inspect loader roots and bounded plugin packages. Unknown siblings do not
 * grant authority, and settings, translations, shared libraries and backups are left alone. */
async function manualPluginFiles(root: string, owners: ReadonlySet<string>): Promise<string[]> {
  let directories = 0, entries = 0;
  const files: string[] = [];
  async function list(rel: string): Promise<Dirent[]> {
    await noLinks(root, rel);
    const stat = await statOrMissing(path.join(root, rel));
    if (!stat) return [];
    if (!stat.isDirectory()) fail('linkedPath');
    if (++directories > 256) fail('forceLimit');
    const result = [];
    for await (const entry of await fsp.opendir(path.join(root, rel))) {
      if (++entries > 8192) fail('forceLimit');
      result.push(entry);
    }
    return result;
  }
  // Documentation and symbols are candidates only alongside the actual DLL.
  function collect(dir: string, listing: Dirent[], allowed: Set<string>) {
    const dlls = new Set<string>();
    let sharedDirectory = false;
    for (const entry of listing) {
      const stem = key(entry.name).replace(/\.dll$/, '');
      if (!entry.name.toLowerCase().endsWith('.dll') || !allowed.has(stem)) continue;
      if (!entry.isFile()) fail('linkedPath');
      dlls.add(stem);
      const dll = key(`${dir}/${entry.name}`);
      if (owners.has(dll) || claimedParent(dll, owners)) sharedDirectory = true;
    }
    for (const entry of listing) {
      const match = /^(.+)\.(?:dll|pdb|xml)$/i.exec(entry.name);
      if (!match || !dlls.has(key(match[1]!))) continue;
      if (!entry.isFile()) fail('linkedPath');
      files.push(`${dir}/${entry.name}`);
    }
    // An endpoint directory can be shared by a managed and a manual variant.
    // Never remove its providers just because an extra host DLL sits alongside.
    return dlls.size > 0 && !sharedDirectory;
  }
  async function inspect(dir: string, listing: Dirent[]) {
    const allowed = key(dir) === key(BEPINEX_TRANSLATOR_DIR) ? canonicalManualStems : manualPluginStems;
    if (!collect(dir, listing, allowed)) return;
    const endpoints = `${dir}/Translators`;
    collect(endpoints, await list(endpoints), manualEndpointStems);
    const fullNet = `${endpoints}/FullNET`;
    collect(fullNet, await list(fullNet), manualFullNetStems);
  }
  async function visit(dir: string, levels: number, nestedBepInEx: boolean) {
    const listing = await list(dir);
    await inspect(dir, listing);
    if (!levels) return;
    for (const entry of listing) {
      const namedPackage = key(entry.name) === 'xunity.autotranslator';
      if (entry.isSymbolicLink() && namedPackage) fail('linkedPath');
      if (!entry.isDirectory()) continue;
      if (!namedPackage && (!nestedBepInEx ||
          /(^\.|backup|quarantine|disabled|^(old|config|translations?|translators|cache|logs?|assets|resources|userdata|saves?)$)/i.test(entry.name))) continue;
      await visit(`${dir}/${entry.name}`, levels - 1, nestedBepInEx);
    }
  }
  await visit('BepInEx/plugins', 3, true);
  for (const host of ['Mods', 'UserLibs', 'UnityInjector', 'Sybaris/UnityInjector', 'Plugins']) await visit(host, 1, false);
  await visit('Plugins/Plugins', 0, false);
  return files.sort();
}

async function previewForceFiles(root: string, preview: TranslatorMaintenancePreview): Promise<void> {
  const { receipts, profile } = preview.context;
  const hasManagedTranslator = receipts.some((receipt) => receipt.kind === 'translator' && receipt.componentId === COMPONENT);
  if (hasManagedTranslator) preview.warningKeys.push('ui.maintenance.forceManagedRemains');
  const protectedFiles = new Set(preview.preservedPaths.map(key));
  const owners = new Set(receipts.flatMap((receipt) => receipt.entries.map((entry) => key(entry.path))));
  const paths = await manualPluginFiles(root, owners);
  let totalBytes = 0;
  let claimedCandidate = false;
  for (const rel of paths) {
    if (protectedFiles.has(key(rel))) fail('ownership');
    if (owners.has(key(rel)) || claimedParent(rel, owners) || owners.has(key(rel).replace(/\.(?:pdb|xml)$/, '.dll'))) {
      // Receipt-owned files remain in place even if the owner or user edited them.
      claimedCandidate = true;
      preview.preservedPaths.push(rel);
      continue;
    }
    const content = await readRegular(root, rel) ?? fail('stale');
    totalBytes += content.length;
    if (totalBytes > MAX_ARCHIVE) fail('forceLimit');
    preview.files.push({ path: rel, size: content.length, sha256: digest(content), managed: false });
  }
  if (!preview.files.length) {
    if (hasManagedTranslator) fail('forceManaged');
    if (claimedCandidate) fail('ownership');
    if (preview.warningKeys.includes('ui.maintenance.forcePatchRemains')) fail('host');
    fail('forceAbsent');
  }
  const identity = await gameIdentity(root, profile);
  preview.fingerprint = digest(JSON.stringify([preview.scope, path.resolve(root), identity, receipts,
    preview.context.fingerprintParts, preview.preservedPaths, preview.files]));
  preview.eligible = preview.removeEligible = true;
}

async function gameIdentity(root: string, profile: GameProfile) {
  // Unity executables can be much larger than the bounded plugin file reader.
  const identity = [];
  for (const rel of [profile.executable, ...profile.installedLoaders.flatMap((loader) => loader.markers)]) {
    if (!rel) continue;
    await noLinks(root, rel);
    const stat = await fsp.lstat(path.join(root, rel));
    identity.push([rel, stat.dev, stat.ino, stat.size, stat.mtimeMs]);
  }
  return identity;
}

function registeredPluginPlans(registry: Registry, profile: GameProfile, options: ResolveOptions, allowNewLoader = false) {
  // Keep the detected version so an opt-in package is not silently downgraded on reinstall.
  const plans = resolvePlans(registry, profile, { ...options, translatorId: COMPONENT, includeFont: false });
  return plans.filter((plan) => {
    if (!plan.viable || !plan.loader || !['bepinex', 'bepinex-il2cpp', 'melonmod', 'melonmod-il2cpp'].includes(plan.variantId)) return false;
    const newLoader = !plan.loader.alreadyInstalled;
    if (newLoader && !(allowNewLoader && plan.variantId.startsWith('bepinex') && !profile.installedLoaders.length &&
        (profile.arch === 'x86' || profile.arch === 'x64') && ['mono', 'il2cpp'].includes(profile.unity?.backend ?? ''))) return false;
    const extracts = plan.steps.filter((step) => step.action === 'extract');
    return plan.steps.every((step) => ['download', 'extract', 'config'].includes(step.action) ||
        (step.action === 'manual' && step.details?.['informational'] === true)) &&
      plan.steps.filter((step) => step.action === 'download').length === (newLoader ? 2 : 1) &&
      extracts.length === (newLoader ? 2 : 1) && extracts.every((step) => step.dest === '.') &&
      extracts.filter((step) => step.details?.['loaderId'] === plan.loader!.loaderId).length === Number(newLoader) &&
      extracts.filter((step) => !step.details?.['loaderId']).length === 1;
  });
}

async function previewFreshInstall(root: string, preview: TranslatorMaintenancePreview): Promise<void> {
  const { profile, receipts, registry, options } = preview.context;
  if (receipts.some((item) => item.kind === 'translator' && item.componentId === COMPONENT)) fail('freshManaged');
  if (profile.installedTranslators.some((item) => item.translatorId === COMPONENT) ||
      (await manualPluginFiles(root, new Set())).length) fail('freshActive');
  const plans = registeredPluginPlans(registry, profile, options, true);
  if (new Set(plans.map((item) => item.loader?.loaderId)).size > 1) fail('loaderChoice');
  const plan = plans[0] ?? fail('freshHost');
  if (!plan.loader!.alreadyInstalled && receipts.some((item) => item.kind === 'loader')) fail('loaderRecord');
  const configPath = plan.steps.find((step) => step.action === 'config')?.dest ?? fail('freshHost');
  const config = await readRegular(root, configPath);
  const legacy = legacyFreshReplacements(plan.variantId, plan.version);
  const witness = legacy.size ? await forceCleanupWitness(root, true) : undefined;
  if (witness) {
    const claims = new Set(receipts.flatMap((receipt) => receipt.entries.map((entry) => key(entry.path))));
    for (const [rel, known] of legacy) {
      if (claims.has(key(rel)) || claimedParent(key(rel), claims)) continue;
      const existing = await readRegular(root, rel, true);
      if (!existing) continue;
      const sha256 = digest(existing);
      if (known.previous.includes(sha256) && sha256 !== known.current) {
        preview.replacements.push({ path: rel, size: existing.length, sha256, managed: false });
      }
    }
    preview.replacements.sort((a, b) => a.path.localeCompare(b.path));
  }
  preview.context.plan = plan;
  preview.variantId = plan.variantId;
  preview.version = plan.version;
  // Fresh installs preserve the game's INI; recommend against the language it
  // will actually use, even when it differs from the launcher default.
  const ini = config ? parseIni(config.toString('utf8')) : plan.config;
  const font = recommendGameFont(registry, profile, {
    targetLanguage: ini.General?.Language ?? 'en',
    currentFallbackFontTextMeshPro: ini.Behaviour?.FallbackFontTextMeshPro ?? '',
  });
  if (font.status === 'recommended' && font.bundle) {
    // The translator and loader will have their own committed receipts before
    // the font-only writer checks the detected installation again.
    delete font.blockReason;
    delete font.blockReasonKey;
    const block = await prospectiveFontBlockKey(profile, font.bundle.file, configPath, receipts);
    font.installable = !block;
    if (block) font.blockReasonKey = `ui.font.block.${block}`;
  }
  preview.fontRecommendation = font;
  preview.fingerprint = digest(JSON.stringify([preview.scope, root, await gameIdentity(root, profile), receipts, preview.context.fingerprintParts,
    plan.variantId, plan.version, plan.steps, plan.config, config ? digest(config) : null, witness, preview.replacements]));
  preview.eligible = preview.freshInstallEligible = true;
}

/** Read-only preview. A failed check never becomes permission to remove a broader folder. */
export async function previewTranslatorMaintenance(
  registry: Registry, profile: GameProfile, options: ResolveOptions = {}, scope: TranslatorMaintenancePreview['scope'] = 'standard',
): Promise<TranslatorMaintenancePreview> {
  const preview: TranslatorMaintenancePreview = {
    scope, supported: profile.engineId === 'unity', eligible: false, removeEligible: false, reinstallEligible: false, freshInstallEligible: false,
    files: [], replacements: [], currentVersions: [], warningKeys: [], retiredRecords: [], settingsFiles: [],
    preservedPaths: preservedNames(registry, profile), fingerprint: '',
    context: { registry, profile, options: { ...options, includeFont: false }, receipts: [], fingerprintParts: [] },
  };
  try {
    // Conflict authority can only be minted by inspecting the complete packages.
    if (scope === 'fresh-conflicts') fail('stale');
    if (!preview.supported) fail('unsupported');
    const root = path.resolve(profile.path);
    await noLinks(root);
    await noLinks(root, '.indiedeck/backups');
    await guardMaintenance(root);
    const settings = await inspectXUnityPaths(profile);
    if (settings.status === 'interrupted') fail('configPending');
    if (settings.status === 'unsafe') fail('linkedPath');
    if (settings.status === 'unreadable') fail('readDenied');
    preview.settingsFiles = settings.candidates.filter(item => item.state === 'present').map(item => item.path);
    const receiptEvidence = crypto.createHash('sha256');
    let receipts: InstallReceipt[];
    try { receipts = await readSafeRemovalReceipts(root, profile.executable ? [profile.executable] : [], receiptEvidence); }
    catch (error) { throw new Error(maintenanceFailureKey(error)); }
    preview.context.receipts = receipts!;
    preview.context.fingerprintParts.push(xunityPathRevision(settings), receiptEvidence.digest('hex'));
    // ReiPatcher can modify game assemblies. Plugin removal cannot undo these patches.
    for (const rel of PATCH_MARKERS) {
      await noLinks(root, rel);
      if (await statOrMissing(path.join(root, rel))) {
        if (scope === 'fresh') fail('freshPatch');
        if (scope !== 'force') fail('host');
        if (!preview.warningKeys.includes('ui.maintenance.forcePatchRemains')) preview.warningKeys.push('ui.maintenance.forcePatchRemains');
        preview.preservedPaths.push(rel);
      }
    }
    if (scope === 'force') {
      await previewForceFiles(root, preview);
      return preview;
    }
    if (scope === 'fresh') {
      await previewFreshInstall(root, preview);
      return preview;
    }
    const own = receipts!.filter((receipt) => receipt.kind === 'translator' && receipt.componentId === COMPONENT);
    if (own.length > 1) fail('receipt');
    if (own.length) preview.retiredRecords.push(RECEIPT);
    const foreign = new Set(receipts!.filter((receipt) => !own.includes(receipt))
      .flatMap((receipt) => receipt.entries.map((entry) => key(entry.path))));
    const owned = new Set(own.flatMap((receipt) => receipt.entries.map((entry) => key(entry.path))));
    const ipa = own[0]?.variantId === 'ipa';
    const ipaFiles = ipa ? [...IPA_FILES].filter(([name]) => owned.has(name)) : [];
    if (ipaFiles.some(([name]) => name.startsWith('plugins/plugins/'))) preview.warningKeys.push('ui.maintenance.legacyIPA');
    const preserved = new Set(preview.preservedPaths.map(key));
    const protectedExe = profile.executable ? key(profile.executable) : undefined;
    for (const receipt of own) {
      for (const entry of receipt.entries) {
        const name = key(entry.path);
        if (!PAYLOAD.has(name) && !SHARED.has(name) && !(ipa && IPA_FILES.has(name)) && !preserved.has(name)) fail('ownership');
        if (!preserved.has(name) && (foreign.has(name) || claimedParent(name, foreign))) fail('ownership');
        if (entry.operation === 'snapshot') fail('ownership');
        if (entry.backup) {
          const bytes = await readRegular(root, entry.backup, Boolean(entry.backupSha256));
          if (!bytes || (entry.backupSha256 && digest(bytes) !== entry.backupSha256)) fail('receipt');
        }
      }
    }
    for (const tree of STRICT_TREES) await checkTree(root, tree);
    const fingerprintParts = preview.context.fingerprintParts;
    fingerprintParts.push({ engine: profile.engineId, backend: profile.unity?.backend, arch: profile.arch, unity: profile.unity?.version, loaders: profile.installedLoaders });
    const recovery = await reviewMissingLoaders(registry, profile, receipts!, async (rel, hash) => {
      await noLinks(root, rel);
      const stat = await statOrMissing(path.join(root, rel));
      if (!stat) return undefined;
      if (!hash || !stat.isFile() || stat.size > MAX_FILE) return 'present';
      return digest((await readRegular(root, rel, true)) ?? fail('stale'));
    });
    if (recovery.archive.length) {
      preview.retiredRecords.push(...recovery.archive);
      preview.preservedPaths.push(...recovery.retained);
      preview.warningKeys.push('ui.maintenance.staleLoaderRecords');
    }
    if (recovery.blocked.length) preview.warningKeys.push(KEY + 'loaderRecord');
    fingerprintParts.push(recovery);
    // Manual-only and combined cleanup use the same bounded scanner. The
    // normal path additionally accounts for exact receipt-owned package files.
    const manual = await manualPluginFiles(root, new Set([...owned, ...foreign]));
    const candidates = new Map(PAYLOAD);
    for (const rel of manual) {
      const name = key(rel);
      if (!candidates.has(name) && !SHARED.has(name)) candidates.set(name, rel);
    }
    for (const [name, rel] of ipaFiles) candidates.set(name, rel);
    let observedPayloadBytes = 0;
    for (const canonical of candidates.values()) {
      const content = await readRegular(root, canonical, true);
      if (!content) continue;
      observedPayloadBytes += content.length;
      if (observedPayloadBytes > MAX_ARCHIVE) fail('unknownFile');
      const name = key(canonical);
      if (protectedExe === name || preserved.has(name) || foreign.has(name) || claimedParent(name, foreign) ||
          foreign.has(name.replace(/\.(?:pdb|xml)$/, '.dll'))) fail('ownership');
      if (ipa && IPA_FILES.has(name) && owned.has(name) &&
          own[0]!.entries.find((entry) => key(entry.path) === name)?.sha256 !== digest(content)) fail('ownership');
      preview.files.push({ path: canonical, size: content.length, sha256: digest(content), managed: owned.has(key(canonical)) });
      // DLL version resources are evidence only, never used as write authority.
      const version = translatorReleaseVersion(canonical, content);
      if (version) preview.currentVersions.push(version);
      fingerprintParts.push([canonical, digest(content)]);
    }
    const unmanagedShared = new Set<string>();
    for (const canonical of SHARED.values()) {
      const content = await readRegular(root, canonical);
      if (!content) continue;
      observedPayloadBytes += content.length;
      if (observedPayloadBytes > MAX_ARCHIVE) fail('unknownFile');
      fingerprintParts.push([canonical, digest(content)]);
      const entry = own.flatMap((receipt) => receipt.entries).find((item) => key(item.path) === key(canonical));
      if (!entry) {
        unmanagedShared.add(key(canonical));
        preview.preservedPaths.push(canonical);
        continue; // Preserve standalone XUnity components and other shared runtime libraries.
      }
      if (entry.sha256 !== digest(content) || foreign.has(key(canonical)) || claimedParent(canonical, foreign)) fail('ownership');
      preview.files.push({ path: canonical, size: content.length, sha256: digest(content), managed: true });
    }
    for (const receipt of receipts!) {
      const rel = `.indiedeck/receipts/${receipt.kind}-${receipt.componentId}.json`;
      fingerprintParts.push([rel, digest((await readRegular(root, rel))!)]);
      // A mod may have a directory snapshot or a large archive of its own.
      // Its receipt (including all ownership claims) is already fingerprinted.
      if (!own.includes(receipt)) continue;
      for (const entry of receipt.entries) if (entry.backup) {
        const baseline = await readRegular(root, entry.backup);
        fingerprintParts.push([entry.backup, baseline ? digest(baseline) : null]);
      }
    }
    for (const rel of [...preview.preservedPaths, ...profile.installedLoaders.flatMap((loader) => loader.markers)]) {
      await noLinks(root, rel);
      const stat = await statOrMissing(path.join(root, rel));
      if (stat?.isFile()) fingerprintParts.push([rel, stat.size > MAX_FILE
        ? [stat.dev, stat.ino, stat.size, stat.mtimeMs, stat.ctimeMs] : digest((await readRegular(root, rel))!)]);
    }
    preview.currentVersions = [...new Set(preview.currentVersions)];
    preview.files.sort((a, b) => a.path.localeCompare(b.path));
    if (!preview.files.length) {
      if (!own.length && !recovery.archive.length) fail(recovery.blocked.length ? 'loaderRecord' : 'absent');
      if (own.length) preview.warningKeys.push('ui.maintenance.recoverReceipt');
    }
    if (own.length && preview.files.some((file) => !file.managed)) preview.warningKeys.push('ui.maintenance.mixedCopies');
    const plans = registeredPluginPlans(registry, profile, options);
    const multiple = new Set(plans.map((item) => item.loader?.loaderId)).size > 1;
    if (profile.installedLoaders.length > 1) preview.warningKeys.push('ui.maintenance.stackedLoaders');
    const plan = multiple ? plans.find((item) => item.variantId === own[0]?.variantId &&
      preview.files.some((file) => file.managed && allowedForPlan(file.path, item) &&
        own[0]!.entries.some((entry) => key(entry.path) === key(file.path) && entry.sha256 === file.sha256) &&
        /XUnity\.AutoTranslator\.Plugin\.(?:MelonMod|BepInEx(?:[-_]IL2CPP)?)\.dll$/i.test(file.path))) : plans[0];
    preview.context.plan = plan;
    const conflictsWithShared = (candidate: TranslatorPlan) => {
      const shared = candidate.variantId.startsWith('bepinex') ? [
        'BepInEx/core/XUnity.Common.dll',
        'BepInEx/plugins/XUnity.ResourceRedirector/XUnity.ResourceRedirector.dll',
        `BepInEx/plugins/XUnity.ResourceRedirector/XUnity.ResourceRedirector.${candidate.variantId === 'bepinex-il2cpp' ? 'BepInEx-IL2CPP' : 'BepInEx'}.dll`,
      ] : ['UserLibs/XUnity.Common.dll', 'UserLibs/XUnity.ResourceRedirector.dll'];
      return shared.some((name) => unmanagedShared.has(key(name)) || foreign.has(key(name)) || claimedParent(key(name), foreign));
    };
    const sharedConflict = plan && conflictsWithShared(plan);
    if (plan) { preview.version = plan.version; preview.variantId = plan.variantId; }
    else preview.reinstallBlockReasonKey = KEY + (multiple ? 'loaderChoice' : recovery.blocked.length ? 'loaderRecord' : 'host');
    if (sharedConflict) preview.reinstallBlockReasonKey = KEY + 'ownership';
    // Only offer already-installed hosts when there is no proven default.
    // Keep the highest ranked compatible version of each variant, including
    // blocked alternatives so one unsafe candidate never implies consent to another.
    if (multiple && !plan && !recovery.blocked.length && !recovery.archive.length &&
        (profile.arch === 'x86' || profile.arch === 'x64') &&
        (profile.unity?.backend === 'mono' || profile.unity?.backend === 'il2cpp')) {
      preview.reinstallChoices = plans.filter((item, index) =>
        index === plans.findIndex(other => other.variantId === item.variantId)).map(item => ({
        variantId: item.variantId, loaderName: item.loader!.name, version: item.version,
        ...(conflictsWithShared(item) ? { blockedReasonKey: KEY + 'sharedChanged' } : {}),
      }));
      fingerprintParts.push(preview.reinstallChoices);
    }
    preview.fingerprint = digest(JSON.stringify([scope, root, fingerprintParts, preview.files, preview.retiredRecords, plan?.variantId, plan?.version]));
    preview.eligible = preview.removeEligible = true;
    preview.reinstallEligible = Boolean(plan) && !sharedConflict;
  } catch (error) {
    preview.blockReasonKey = maintenanceFailureKey(error);
    preview.reinstallBlockReasonKey = preview.blockReasonKey;
    if (scope === 'fresh') preview.freshBlockReasonKey = preview.blockReasonKey;
  }
  return preview;
}

/** Rebuild this authority from a full unfiltered inventory on every check. */
function bindReinstallTarget(preview: TranslatorMaintenancePreview, variantId: string): TranslatorMaintenancePreview {
  const choice = preview.reinstallChoices?.find(item => item.variantId === variantId);
  if (preview.scope !== 'standard' || !preview.removeEligible || preview.reinstallEligible ||
      preview.reinstallBlockReasonKey !== KEY + 'loaderChoice' || !choice || choice.blockedReasonKey) return fail('stale');
  const { registry, profile, options } = preview.context;
  const plan = registeredPluginPlans(registry, profile, options).find(item =>
    item.variantId === variantId && item.version === choice.version && item.loader?.alreadyInstalled) ?? fail('stale');
  const selected = {
    ...preview, variantId, version: plan.version, removeEligible: false, reinstallEligible: true,
    context: { ...preview.context, plan, selectedReinstall: variantId },
    fingerprint: digest(JSON.stringify([preview.fingerprint, variantId, plan.version, plan.loader!.loaderId,
      plan.steps.filter(step => step.action === 'download').map(step => step.source)])),
  };
  delete selected.reinstallChoices;
  delete selected.reinstallBlockReasonKey;
  return selected;
}

/** The renderer may select an advertised variant ID, never a path, version, or asset. */
export async function selectReinstallTarget(previous: TranslatorMaintenancePreview, variantId: string): Promise<TranslatorMaintenancePreview> {
  const choice = previous.reinstallChoices?.find(item => item.variantId === variantId);
  if (typeof variantId !== 'string' || !choice || previous.scope !== 'standard' ||
      !previous.removeEligible || previous.reinstallEligible) return fail('stale');
  if (choice.blockedReasonKey) return fail('sharedChanged');
  const { registry, profile, options } = previous.context;
  await guardMaintenance(profile.path);
  const current = detectGame(registry, profile.path, { deep: true, rejectLinks: true });
  if (!current || current.engineId !== profile.engineId || current.executable !== profile.executable) return fail('stale');
  const fresh = await previewTranslatorMaintenance(registry, current, options);
  await guardMaintenance(profile.path);
  if (fresh.fingerprint !== previous.fingerprint) return fail('stale');
  return bindReinstallTarget(fresh, variantId);
}

function crc32(buffer: Buffer): number {
  let crc = 0xffffffff;
  for (const byte of buffer) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit += 1) crc = (crc >>> 1) ^ ((crc & 1) ? 0xedb88320 : 0);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

/** Validate headers/attributes first, then inflate each member with an allocation bound. */
function boundedZipData(buffer: Buffer): { name: string; data: Buffer }[] {
  let eocd = -1;
  for (let position = buffer.length - 22; position >= Math.max(0, buffer.length - 65557); position -= 1) {
    if (buffer.readUInt32LE(position) === 0x06054b50 && position + 22 + buffer.readUInt16LE(position + 20) === buffer.length) { eocd = position; break; }
  }
  if (eocd < 0 || buffer.readUInt16LE(eocd + 4) !== 0 || buffer.readUInt16LE(eocd + 6) !== 0 ||
      buffer.readUInt16LE(eocd + 8) !== buffer.readUInt16LE(eocd + 10)) fail('archive');
  const cdOffset = buffer.readUInt32LE(eocd + 16), cdSize = buffer.readUInt32LE(eocd + 12);
  if (cdOffset + cdSize !== eocd) fail('archive');
  let entries;
  try { entries = readZipEntries(buffer); } catch { fail('archive'); }
  if (entries!.length > 2000) fail('archive');
  const files: { name: string; data: Buffer }[] = [];
  const ranges: [number, number][] = [];
  let central = cdOffset, total = 0;
  for (const entry of entries!) {
    if (central + 46 > eocd || buffer.readUInt32LE(central) !== 0x02014b50) fail('archive');
    const nameLength = buffer.readUInt16LE(central + 28), extraLength = buffer.readUInt16LE(central + 30), commentLength = buffer.readUInt16LE(central + 32);
    const flags = buffer.readUInt16LE(central + 8), attributes = buffer.readUInt32LE(central + 38);
    const unixType = (attributes >>> 16) & 0xf000;
    if (central + 46 + nameLength + extraLength + commentLength > eocd || (flags & ~0x080e) !== 0 ||
        buffer.readUInt16LE(central + 34) !== 0 || (attributes & 0x0400) !== 0 ||
        (unixType !== 0 && unixType !== 0x8000 && unixType !== 0x4000) ||
        (unixType === 0x4000 && !entry.isDirectory) || ((attributes & 0x10) !== 0 && !entry.isDirectory)) fail('archive');
    const name = relative(entry.name.replace(/[\\/]$/, ''));
    if (entry.uncompressedSize > MAX_FILE || (entry.method !== 0 && entry.method !== 8) || entry.offset + 30 > cdOffset ||
        buffer.readUInt32LE(entry.offset) !== 0x04034b50 || buffer.readUInt16LE(entry.offset + 6) !== flags || buffer.readUInt16LE(entry.offset + 8) !== entry.method) fail('archive');
    const localNameLength = buffer.readUInt16LE(entry.offset + 26), localExtraLength = buffer.readUInt16LE(entry.offset + 28);
    const start = entry.offset + 30 + localNameLength + localExtraLength, end = start + entry.compressedSize;
    if (end > cdOffset || buffer.toString('utf8', entry.offset + 30, entry.offset + 30 + localNameLength) !== entry.name ||
        (!(flags & 8) && (buffer.readUInt32LE(entry.offset + 14) !== entry.crc32 || buffer.readUInt32LE(entry.offset + 18) !== entry.compressedSize || buffer.readUInt32LE(entry.offset + 22) !== entry.uncompressedSize))) fail('archive');
    if (ranges.some(([priorStart, priorEnd]) => entry.offset < priorEnd && end > priorStart)) fail('archive');
    ranges.push([entry.offset, end]);
    central += 46 + nameLength + extraLength + commentLength;
    if (entry.isDirectory) {
      if (entry.uncompressedSize !== 0 || entry.crc32 !== 0) fail('archive');
      try {
        const directoryData = entry.method === 0 ? buffer.subarray(start, end) : zlib.inflateRawSync(buffer.subarray(start, end), { maxOutputLength: 1 });
        if (directoryData.length !== 0) fail('archive');
      } catch { fail('archive'); }
      continue;
    }
    let data: Buffer;
    try { data = entry.method === 0 ? Buffer.from(buffer.subarray(start, end)) : zlib.inflateRawSync(buffer.subarray(start, end), { maxOutputLength: MAX_FILE }); }
    catch { fail('archive'); }
    total += data!.length;
    if (data!.length !== entry.uncompressedSize || total > MAX_ARCHIVE || crc32(data!) !== entry.crc32) fail('archive');
    files.push({ name, data: data! });
  }
  if (central !== eocd) fail('archive');
  return files;
}

async function downloadPackage(plan: TranslatorPlan, loader: boolean, options: TranslatorMaintenanceOptions, archiveDigest?: (sha: string) => void) {
  const extract = plan.steps.findIndex((step) => step.action === 'extract' && Boolean(step.details?.['loaderId']) === loader);
  const preceding = plan.steps[extract - 1];
  const source = preceding?.action === 'download' ? preceding.source : undefined;
  await guardMaintenance(plan.gamePath);
  if (!source) fail('archive');
  await guardMaintenance(plan.gamePath);
  const download = await downloadAsset(source!, options);
  await guardMaintenance(plan.gamePath);
  await options.beforeUseAsset?.(download);
  const stat = await fsp.lstat(download.path);
  if (!stat.isFile() || stat.isSymbolicLink() || stat.size > MAX_ARCHIVE || !download.path.toLowerCase().endsWith('.zip')) fail('archive');
  const buffer = await fsp.readFile(download.path);
  if (digest(buffer) !== download.sha256) fail('archive');
  archiveDigest?.(download.sha256);
  return boundedZipData(buffer);
}

async function preparePayload(preview: TranslatorMaintenancePreview, options: TranslatorMaintenanceOptions, archiveDigest?: (sha: string) => void): Promise<Map<string, Buffer>> {
  const plan = preview.context.plan ?? fail('host');
  const payload = new Map<string, Buffer>();
  for (const { name, data } of await downloadPackage(plan, false, options, archiveDigest)) {
    if (!allowedForPlan(name, plan!) || [...payload.keys()].some((prior) => key(prior) === key(name))) fail('archive');
    // The exact allowlist spelling avoids ambiguous case-colliding writes on Windows.
    payload.set((PAYLOAD.get(key(name)) ?? SHARED.get(key(name)))!, data);
  }
  if (![...payload.keys()].some((name) => /XUnity\.AutoTranslator\.Plugin\.(?:Core|MelonMod)\.dll$/i.test(name))) fail('archive');
  if (preview.scope === 'fresh' || preview.scope === 'fresh-conflicts' || preview.context.selectedReinstall) {
    const melon = plan.variantId.startsWith('melonmod');
    const coreDir = melon ? 'UserLibs' : BEPINEX_TRANSLATOR_DIR;
    const hostDir = melon ? 'Mods' : BEPINEX_TRANSLATOR_DIR;
    const stems = melon ? ['MelonMod'] : plan.variantId === 'bepinex-il2cpp' ? ['BepInEx-IL2CPP', 'BepInEx_IL2CPP'] : ['BepInEx'];
    if (!payload.has(`${coreDir}/XUnity.AutoTranslator.Plugin.Core.dll`) ||
        !stems.some((stem) => payload.has(`${hostDir}/XUnity.AutoTranslator.Plugin.${stem}.dll`))) fail('archive');
  }
  return payload;
}

function inheritEntries(old: InstallReceipt | undefined, written: Map<string, Buffer>): ReceiptEntry[] {
  const prior = new Map((old?.entries ?? []).map((entry) => [key(entry.path), entry]));
  // Retain untouched config/font entries and original install baselines. Old payloads absent
  // from the new package are intentionally not retained, so uninstall cannot resurrect them.
  const entries = (old?.entries ?? []).filter((entry) =>
    (!PAYLOAD.has(key(entry.path)) && !SHARED.has(key(entry.path)) && !IPA_FILES.has(key(entry.path))) ||
    (entry.operation === 'modify' && ![...written.keys()].some((name) => key(name) === key(entry.path))))
    .map((entry) => ({ ...entry }));
  for (const [name, data] of written) {
    const previous = prior.get(key(name));
    entries.push({
      path: name, operation: previous?.operation === 'modify' ? 'modify' : 'create', sha256: digest(data),
      ...(previous?.operation === 'modify' && previous.backup ? {
        backup: previous.backup, ...(previous.backupSha256 ? { backupSha256: previous.backupSha256 } : {}),
      } : {}),
    });
  }
  return entries;
}

async function freshPackages(preview: TranslatorMaintenancePreview, options: TranslatorMaintenanceOptions) {
  const plan = preview.context.plan ?? fail('freshHost');
  const archives: string[] = [];
  const collect = (sha: string) => { archives.push(sha); };
  const loader = plan.loader!.alreadyInstalled ? new Map<string, Buffer>() :
    freshLoaderEntries(plan, await downloadPackage(plan, true, options, collect));
  const translator = await preparePayload(preview, options, collect);
  // A shared path in both archives has one owner and one set of proposed bytes.
  const loaderPaths = new Map([...loader].map(([rel, bytes]) => [key(rel), bytes]));
  for (const [rel, bytes] of translator) {
    const fromLoader = loaderPaths.get(key(rel));
    if (!fromLoader) continue;
    if (!fromLoader.equals(bytes)) protectedConflict(rel);
    translator.delete(rel);
  }
  const destinations: FreshDestination[] = [];
  for (const [component, files] of [['loader', loader], ['translator', translator]] as const) {
    for (const [rel, bytes] of files) destinations.push({ path: rel, nextSha256: digest(bytes), component });
  }
  return { loader, translator, inventory: { archives, destinations } };
}

function protectedFreshPath(preview: TranslatorMaintenancePreview, rel: string, component: 'loader' | 'translator') {
  const target = key(rel);
  const bootstrapConfig = component === 'loader' && target === 'doorstop_config.ini' && preview.context.plan?.loader?.alreadyInstalled === false;
  return (target.endsWith('.ini') && !bootstrapConfig) || preview.preservedPaths.some((name) => target === key(name) || target.startsWith(key(name) + '/')) ||
    preview.context.profile.installedLoaders.some((loader) => loader.markers.some((marker) => target === key(marker)));
}

/** Re-read original files from the game. The immutable target names and hashes here
 * came from the registered, scanned archives in the main process. */
async function reviewFreshInventory(base: TranslatorMaintenancePreview, inventory: FreshPackageInventory): Promise<TranslatorMaintenancePreview> {
  if (!base.freshInstallEligible || !base.context.plan) throw new Error(base.freshBlockReasonKey ?? KEY + 'stale');
  const root = path.resolve(base.context.profile.path);
  const witness = await forceCleanupWitness(root, true) ?? fail('stale');
  const claims = new Set(base.context.receipts.flatMap((receipt) => receipt.entries.map((entry) => key(entry.path))));
  const claimed = (rel: string) => claims.has(key(rel)) || claimedParent(rel, claims);
  const configPath = base.context.plan.steps.find((step) => step.action === 'config')!.dest!;
  if (claimed(configPath) && !await readRegular(root, configPath, true)) protectedConflict(configPath);
  const replacements: TranslatorMaintenanceFile[] = [];
  let total = 0;
  for (const target of inventory.destinations) {
    const rel = target.path;
    const bytes = await readRegular(root, rel, true);
    if (!bytes) {
      if (claimed(rel)) protectedConflict(rel);
      continue;
    }
    const actual = digest(bytes);
    // A claimed loader file cannot be adopted as part of a new loader installation.
    if (target.component === 'loader' && claimed(rel)) protectedConflict(rel);
    if (actual === target.nextSha256) continue;
    if (claimed(rel) || protectedFreshPath(base, rel, target.component)) protectedConflict(rel);
    total += bytes.length;
    if (total > MAX_ARCHIVE) fail('forceLimit');
    replacements.push({ ...target, size: bytes.length, sha256: actual, managed: false });
  }
  if (!replacements.length) fail('freshNoConflicts');
  replacements.sort((a, b) => a.path.localeCompare(b.path));
  const scope = 'fresh-conflicts';
  return { ...base, scope, replacements, context: { ...base.context, conflictInventory: inventory },
    fingerprint: digest(JSON.stringify([scope, base.fingerprint, witness, inventory, replacements])) };
}

/** Explicit second preview, reached after a normal fresh installation reported
 * a replaceable collision. No game files or backups are written during review. */
export async function previewFreshConflicts(
  registry: Registry, profile: GameProfile, resolveOptions: ResolveOptions = {}, options: TranslatorMaintenanceOptions = {},
): Promise<TranslatorMaintenancePreview> {
  const base = await previewTranslatorMaintenance(registry, profile, resolveOptions, 'fresh');
  if (!base.freshInstallEligible) throw new Error(base.freshBlockReasonKey ?? KEY + 'stale');
  const { inventory } = await freshPackages(base, options);
  const current = detectGame(registry, path.resolve(profile.path), { deep: true, rejectLinks: true });
  if (!current || current.executable !== profile.executable) fail('stale');
  const checked = await previewTranslatorMaintenance(registry, current!, resolveOptions, 'fresh');
  await guardMaintenance(profile.path);
  if (!checked.freshInstallEligible || checked.fingerprint !== base.fingerprint) fail('stale');
  return reviewFreshInventory(checked, inventory);
}

/** Existing settings and matching shared assets stay outside uninstall receipts.
 * Explicitly reviewed replacements retain their original uninstall baseline. */
async function installFreshPlugin(
  preview: TranslatorMaintenancePreview, revalidate: () => Promise<TranslatorMaintenancePreview>,
  options: TranslatorMaintenanceOptions, result: TranslatorMaintenanceResult,
  emit: (phase: ApplyProgress['phase'], status: ApplyProgress['status'], description: string, extra?: Partial<ApplyProgress>) => void,
) {
  const plan = preview.context.plan ?? fail('freshHost');
  const loader = plan.loader ?? fail('freshHost');
  const root = path.resolve(preview.context.profile.path);
  const optionsWithProgress = { ...options, onDownloadEvent: (event: Parameters<NonNullable<DownloadOptions['onDownloadEvent']>>[0]) => {
    emit(event.phase, event.status, 'Download registered package', { stepIndex: 2, assetId: event.assetId,
      received: event.received, total: event.total, fromCache: event.fromCache, integrity: event.integrity });
    options.onDownloadEvent?.(event);
  } };
  const { loader: loaderFiles, translator, inventory } = await freshPackages(preview, optionsWithProgress);
  const force = preview.scope === 'fresh-conflicts';
  if (force && JSON.stringify(inventory) !== JSON.stringify(preview.context.conflictInventory)) fail('stale');
  const current = await revalidate();
  if (!current.freshInstallEligible || current.fingerprint !== preview.fingerprint) fail('stale');
  const receipts = preview.context.receipts;
  const claims = new Set(receipts.flatMap((receipt) => receipt.entries.map((entry) => key(entry.path))));
  const claimed = (rel: string) => claims.has(key(rel)) || claimedParent(key(rel), claims);
  const reused = new Map<string, Buffer>();
  const approved = new Map(preview.replacements.map((file) => [file.path, file]));
  const known = legacyFreshReplacements(plan.variantId, plan.version);
  const backupRoot = '.indiedeck/backups/fresh-' + crypto.randomUUID();
  const originals = new Map<string, { bytes: Buffer; dev: number; ino: number; backup: string; stage: string; moved: boolean }>();
  const configPath = plan.steps.find((step) => step.action === 'config')!.dest!;
  const existingConfig = await readRegular(root, configPath, true);
  if (existingConfig) reused.set(configPath, existingConfig);
  else {
    if (claimed(configPath)) conflict(configPath);
    translator.set(configPath, Buffer.from(applyIni('', plan.config)));
  }

  let originalBytes = 0;
  for (const [component, files] of [['loader', loaderFiles], ['translator', translator]] as const) for (const [rel, bytes] of files) {
    if (component === 'loader' && claimed(rel)) conflict(rel);
    const existing = await readRegular(root, rel, true);
    if (!existing) {
      if (claimed(rel)) conflict(rel);
      continue;
    }
    if (rel === configPath) conflict(rel);
    if (!existing.equals(bytes)) {
      const from = digest(existing);
      const rule = known.get(rel);
      const reviewed = approved.get(rel);
      const nextSha = digest(bytes);
      if (claimed(rel) || protectedFreshPath(preview, rel, component)) conflict(rel);
      if (force) {
        if (reviewed?.sha256 !== from || reviewed.nextSha256 !== nextSha || reviewed.component !== component) fail('stale');
      } else if (component !== 'translator' || !rule || reviewed?.sha256 !== from || !rule.previous.includes(from) || rule.current !== nextSha) {
        conflict(rel, Boolean(await forceCleanupWitness(root, true)));
      }
      originalBytes += existing.length;
      if (originalBytes > MAX_ARCHIVE) fail('forceLimit');
      const stat = await fsp.lstat(path.join(root, rel));
      originals.set(rel, { bytes: existing, dev: stat.dev, ino: stat.ino, backup: backupRoot + '/files/' + rel,
        stage: backupRoot + '/.previous-' + crypto.randomUUID(), moved: false });
      continue;
    }
    reused.set(rel, bytes);
    files.delete(rel);
  }
  if (originals.size !== approved.size) fail('stale');
  // Recheck the captured state after preflight. A partial force clean, a late plugin,
  // or a newly installed loader cannot turn this approval into permission to replace it.
  const writeCheck = await revalidate();
  if (!writeCheck.freshInstallEligible || writeCheck.fingerprint !== preview.fingerprint) fail('stale');
  const created = new Map<string, WrittenFile>();
  const retained = new Map<string, { dev: number; ino: number; bytes: Buffer }>();
  async function verifyNew(rel: string, item: { dev: number; ino: number; bytes: Buffer }) {
    if (!(await readRegular(root, rel, true))?.equals(item.bytes)) fail('stale');
    const stat = await fsp.lstat(path.join(root, rel));
    if (!stat.isFile() || stat.nlink !== 1 || stat.dev !== item.dev || stat.ino !== item.ino) fail('stale');
  }
  async function create(rel: string, bytes: Buffer) {
    await writeNew(root, relative(rel), bytes, undefined, created);
    await verifyNew(rel, created.get(rel)!);
  }
  async function retain(rel: string, bytes: Buffer) {
    await guardMaintenance(root);
    await noLinks(root, rel);
    const dest = path.join(root, rel);
    await fsp.mkdir(path.dirname(dest), { recursive: true });
    await guardMaintenance(root);
    await noLinks(root, rel);
    const file = await fsp.open(dest, 'wx');
    try {
      const { dev, ino } = await file.stat();
      await file.writeFile(bytes);
      retained.set(rel, { dev, ino, bytes });
    } finally { await file.close(); }
    await verifyNew(rel, retained.get(rel)!);
  }
  const protectedPaths = preview.context.profile.executable ? [preview.context.profile.executable] : [];
  try {
    if (originals.size) {
      result.failedStep = 'backup';
      emit('backup', 'started', 'Back up reviewed package files');
      await guardMaintenance(root);
      await noLinks(root, backupRoot);
      await fsp.mkdir(path.join(root, '.indiedeck/backups'), { recursive: true });
      await noLinks(root, backupRoot);
      await fsp.mkdir(path.join(root, backupRoot));
      result.backupDirectory = path.join(root, backupRoot);
      for (const [rel, original] of originals) {
        await verifyNew(rel, original);
        await retain(original.backup, original.bytes);
      }
      const inventory = [...originals].map(([rel, original]) => ({ path: rel, backup: 'files/' + rel,
        originalSha256: digest(original.bytes), installedSha256: digest((translator.get(rel) ?? loaderFiles.get(rel))!) }));
      const manifest = backupRoot + '/manifest.json';
      await retain(manifest, Buffer.from(JSON.stringify({ schemaVersion: 1, mode: result.mode, gamePath: root, files: inventory }, null, 2)));
      result.manifestPath = path.join(root, manifest);
      emit('backup', 'completed', 'Verified original package files');
      const installed = await revalidate();
      if (!installed.freshInstallEligible || installed.fingerprint !== preview.fingerprint) fail('stale');
    }
    result.failedStep = 'payload';
    emit('extract', 'started', originals.size ? 'Install package files and replace reviewed components' : 'Install missing package files');
    await guardMaintenance(root);
    for (const files of [loaderFiles, translator]) for (const [rel, bytes] of files) {
      const original = originals.get(rel);
      if (original) {
        await verifyNew(original.backup, retained.get(original.backup)!);
        await verifyNew(rel, original);
        await noLinks(root, original.stage);
        if (await statOrMissing(path.join(root, original.stage))) fail('stale');
        // Move first, then verify the actual displaced entry before publishing new bytes.
        // A competing file at the destination can never be overwritten by create().
        await guardMaintenance(root);
        await fsp.rename(path.join(root, rel), path.join(root, original.stage));
        original.moved = true;
        await verifyNew(original.stage, original);
      }
      await create(rel, bytes);
      result.filesWritten.push(rel);
    }
    emit('extract', 'completed', 'Install registered translator payload');
    await guardMaintenance(root);
    emit('receipt', 'started', 'Record newly installed files');
    result.failedStep = 'receipt';
    await guardMaintenance(root);
    for (const [rel, bytes] of reused) if (!(await readRegular(root, rel, true))?.equals(bytes)) fail('stale');
    if (JSON.stringify(await readSafeRemovalReceipts(root, protectedPaths)) !== JSON.stringify(receipts)) fail('stale');
    const installedAt = new Date().toISOString();
    async function record(kind: 'loader' | 'translator', componentId: string, version: string, files: Map<string, Buffer>) {
      const receipt: InstallReceipt = { id: crypto.randomUUID(), schemaVersion: 2, gamePath: root, kind, componentId, version,
        ...(kind === 'translator' ? { variantId: plan.variantId, planFindings: plan.findings } : {}),
        installedAt, entries: [...files].map(([rel, bytes]) => {
          const original = originals.get(rel);
          return { path: rel, sha256: digest(bytes), ...(original
            ? { operation: 'modify' as const, backup: original.backup, backupSha256: digest(original.bytes) } : { operation: 'create' as const }) };
        }) };
      await create(`.indiedeck/receipts/${kind}-${componentId}.json`, Buffer.from(JSON.stringify(receipt, null, 2)));
      result.receipts.push(receipt);
    }
    if (loaderFiles.size) await record('loader', loader.loaderId, loader.version, loaderFiles);
    await record('translator', COMPONENT, plan.version, translator);
    const finalReceipts = await readSafeRemovalReceipts(root, protectedPaths);
    const ourReceipts = new Set(result.receipts.map((receipt) => receipt.id));
    if (JSON.stringify(finalReceipts.filter((receipt) => !ourReceipts.has(receipt.id))) !== JSON.stringify(receipts)) fail('stale');
    const expectedFiles = new Set([...created.keys(), ...reused.keys()].map(key));
    if ((await manualPluginFiles(root, new Set())).some((rel) => /\.dll$/i.test(rel) && !expectedFiles.has(key(rel)))) fail('stale');
    for (const rel of PATCH_MARKERS) {
      await noLinks(root, rel);
      if (await statOrMissing(path.join(root, rel))) fail('stale');
    }
    for (const [rel, bytes] of reused) if (!(await readRegular(root, rel, true))?.equals(bytes)) fail('stale');
    for (const [rel, item] of created) await verifyNew(rel, item);
    for (const original of originals.values()) {
      await verifyNew(original.stage, original);
      await guardMaintenance(root);
      await fsp.unlink(path.join(root, original.stage));
    }
    for (const [rel, item] of retained) await verifyNew(rel, item);
    await guardMaintenance(root);
    delete result.failedStep;
    result.receiptStatus = 'complete';
    result.mutationStatus = 'committed';
    emit('receipt', 'completed', 'Translator installation complete');
    return result;
  } catch (error) {
    result.receiptStatus = result.failedStep === 'receipt' ? 'failed' : 'not-run';
    result.failedStep ??= 'payload';
    emit('rollback', 'started', 'Remove newly created installation files');
    for (const [rel, item] of [...created].reverse()) {
      try {
        await noLinks(root, rel);
        const stat = await statOrMissing(path.join(root, rel));
        if (!stat) continue;
        await verifyWritten(root, rel, item);
        await fsp.unlink(path.join(root, rel));
      } catch (cause) {
        result.rollbackFailures.push({ path: rel, operation: 'create', error: (cause as Error).message });
      }
    }
    for (const [rel, original] of [...originals].reverse()) {
      if (!original.moved) continue;
      try {
        // An untouched original or a writer's new file already occupying this path
        // must stay there. An exclusive write restores only an empty slot.
        await noLinks(root, rel);
        await writeNew(root, rel, original.bytes, new Set());
        if (!(await readRegular(root, rel, true))?.equals(original.bytes)) fail('stale');
        await noLinks(root, original.stage);
        if (await statOrMissing(path.join(root, original.stage))) {
          await verifyNew(original.stage, original);
          await fsp.unlink(path.join(root, original.stage));
        }
      } catch (cause) {
        result.rollbackFailures.push({ path: rel, operation: 'modify', error: (cause as Error).message });
      }
    }
    result.rollbackStatus = result.rollbackFailures.length ? 'partial' : 'complete';
    result.mutationStatus = result.rollbackFailures.length ? 'partial' : 'rolled-back';
    if (result.rollbackStatus === 'complete') { result.receipts = []; result.filesWritten = []; }
    emit('rollback', result.rollbackFailures.length ? 'failed' : 'completed', 'Fresh installation rollback finished');
    throw Object.assign(error as Error, { maintenanceResult: result, applyResult: result });
  }
}

/**
 * Exact-file maintenance with a retained pre-operation quarantine. No executable is run,
 * no whole mod directory is deleted, and config/translation/font bytes are never written.
 */
export async function runTranslatorMaintenance(
  authorised: TranslatorMaintenancePreview, mode: TranslatorMaintenanceResult['mode'], options: TranslatorMaintenanceOptions = {},
): Promise<TranslatorMaintenanceResult> {
  if (!['remove', 'reinstall', 'force-remove', 'fresh-install', 'force-fresh-install'].includes(mode)) fail('unsupported');
  const scope = mode === 'force-remove' ? 'force' : mode === 'fresh-install' ? 'fresh'
    : mode === 'force-fresh-install' ? 'fresh-conflicts' : 'standard';
  if (authorised.scope !== scope) fail('stale');
  const selected = authorised.context.selectedReinstall;
  if (selected && (mode !== 'reinstall' || selected !== authorised.variantId)) fail('stale');
  const freshInstall = mode === 'fresh-install' || mode === 'force-fresh-install';
  const eligible = (preview: TranslatorMaintenancePreview) => freshInstall ? preview.freshInstallEligible
    : mode === 'reinstall' ? preview.reinstallEligible : preview.removeEligible;
  if (!eligible(authorised)) throw new Error(authorised.freshBlockReasonKey ?? authorised.blockReasonKey ?? authorised.reinstallBlockReasonKey ?? KEY + 'host');
  const { registry, profile } = authorised.context;
  const root = path.resolve(profile.path);
  const revalidate = async () => {
    await noLinks(root);
    await guardMaintenance(root);
    const currentProfile = detectGame(registry, root, { deep: true, rejectLinks: true });
    if (!currentProfile || currentProfile.engineId !== profile.engineId || currentProfile.executable !== profile.executable) fail('stale');
    if (scope === 'fresh-conflicts') {
      const inventory = authorised.context.conflictInventory ?? fail('stale');
      const base = await previewTranslatorMaintenance(registry, currentProfile!, authorised.context.options, 'fresh');
      await guardMaintenance(root);
      return reviewFreshInventory(base, inventory);
    }
    const review = await previewTranslatorMaintenance(registry, currentProfile!, authorised.context.options, scope);
    await guardMaintenance(root);
    return selected ? bindReinstallTarget(review, selected) : review;
  };
  const fresh = await revalidate();
  if (!eligible(fresh) || fresh.fingerprint !== authorised.fingerprint) fail('stale');
  const result: TranslatorMaintenanceResult = {
    mode, removed: [], filesWritten: [], backupDirectory: '', manifestPath: '', receipts: [],
    mutationStatus: 'rolled-back', rollbackStatus: 'not-run', rollbackFailures: [], receiptStatus: 'not-run', pendingUserActions: [],
  };
  const emit = (phase: ApplyProgress['phase'], status: ApplyProgress['status'], description: string, extra: Partial<ApplyProgress> = {}) => {
    try { options.onEvent?.({ phase, status, description, stepIndex: phase === 'preflight' ? 1 : phase === 'backup' ? 3 : phase === 'receipt' ? 5 : 4, stepCount: 5, ...extra }); }
    catch { /* observers are not transaction authority */ }
  };
  emit('preflight', 'completed', 'Validate exact XUnity.AutoTranslator files');
  await guardMaintenance(root);
  if (freshInstall) return installFreshPlugin(fresh, revalidate, options, result, emit);
  let payload = new Map<string, Buffer>();
  // Download and validate the COMPLETE archive before touching any old payload.
  if (mode === 'reinstall') payload = await preparePayload(fresh, {
    ...options,
    onDownloadEvent: (event) => {
      emit(event.phase, event.status, 'Download compatible XUnity.AutoTranslator', { stepIndex: 2, assetId: event.assetId, received: event.received, total: event.total, fromCache: event.fromCache, integrity: event.integrity });
      try { options.onDownloadEvent?.(event); } catch { /* best effort */ }
    },
  });
  const afterDownload = await revalidate();
  if (!eligible(afterDownload) || afterDownload.fingerprint !== authorised.fingerprint) fail('stale');
  const old = mode === 'force-remove' ? undefined : fresh.context.receipts.find((receipt) => receipt.kind === 'translator' && receipt.componentId === COMPONENT);
  const snapshots = new Map<string, Buffer | undefined>();
  let snapshotBytes = 0;
  const claims = new Set(fresh.context.receipts.filter((receipt) => receipt !== old)
    .flatMap((receipt) => receipt.entries.map((entry) => key(entry.path))));
  const records = mode === 'remove' ? fresh.retiredRecords : mode === 'reinstall' ? [RECEIPT] : [];
  for (const rel of new Set([...fresh.files.map((file) => file.path), ...payload.keys(), ...records])) {
    if (payload.has(rel) && (claims.has(key(rel)) || claimedParent(rel, claims))) fail('ownership');
    const content = await readRegular(root, rel, true);
    if (mode === 'remove' && records.includes(rel) && !content) fail('stale');
    const approved = fresh.files.find((file) => key(file.path) === key(rel));
    if (approved && (!content || digest(content) !== approved.sha256)) fail('stale');
    if (payload.has(rel) && content && !approved) fail('ownership');
    snapshotBytes += content?.length ?? 0;
    if (snapshotBytes > MAX_ARCHIVE) fail('unknownFile');
    snapshots.set(rel, content);
  }
  const backupRel = `.indiedeck/backups/maintenance-${crypto.randomUUID()}`;
  result.backupDirectory = path.join(root, backupRel);
  result.manifestPath = path.join(result.backupDirectory, 'manifest.json');
  emit('backup', 'started', 'Retain exact pre-operation files and install metadata');
  await guardMaintenance(root);
  await noLinks(root, backupRel);
  await fsp.mkdir(path.dirname(result.backupDirectory), { recursive: true });
  await noLinks(root, backupRel);
  await fsp.mkdir(result.backupDirectory);
  const backupDirIdentity = await fsp.lstat(result.backupDirectory);
  const manifest = {
    schemaVersion: 1, id: path.basename(backupRel), componentId: COMPONENT, mode,
    ...(mode === 'remove' ? { unifiedCleanup: true, retiredRecords: records } : {}),
    createdAt: new Date().toISOString(), gamePath: root, fingerprint: fresh.fingerprint,
    status: 'prepared', preservedPaths: fresh.preservedPaths,
    files: [...snapshots].map(([rel, content]) => ({ path: rel, existed: Boolean(content), sha256: content ? digest(content) : undefined, backup: content ? `files/${rel}` : undefined })),
  };
  for (const [rel, content] of snapshots) if (content) {
    const backup = `${backupRel}/files/${rel}`;
    await guardMaintenance(root);
    await noLinks(root, backup);
    await fsp.mkdir(path.dirname(path.join(root, backup)), { recursive: true });
    await fsp.writeFile(path.join(root, backup), content, { flag: 'wx' });
    if (digest((await readRegular(root, backup))!) !== digest(content)) fail('receipt');
  }
  const manifestRel = `${backupRel}/manifest.json`;
  const preparedBytes = Buffer.from(JSON.stringify(manifest, null, 2));
  async function createRecord(rel: string, bytes: Buffer) {
    await noLinks(root, rel);
    const handle = await fsp.open(path.join(root, rel), 'wx');
    try {
      await handle.writeFile(bytes);
      return await handle.stat();
    } finally { await handle.close(); }
  }
  await guardMaintenance(root);
  let manifestIdentity = await createRecord(manifestRel, preparedBytes);
  let manifestBytes = preparedBytes;
  async function verifyCurrentManifest() {
    await noLinks(root, manifestRel);
    const dir = await statOrMissing(result.backupDirectory);
    const stat = await statOrMissing(result.manifestPath);
    if (!dir?.isDirectory() || dir.dev !== backupDirIdentity.dev || dir.ino !== backupDirIdentity.ino ||
        !stat?.isFile() || stat.dev !== manifestIdentity.dev || stat.ino !== manifestIdentity.ino || stat.nlink !== 1) fail('stale');
    if (!(await readRegular(root, manifestRel, true))?.equals(manifestBytes)) fail('stale');
  }
  async function verifyForceBackup() {
    await verifyCurrentManifest();
    for (const [rel, bytes] of snapshots) {
      if (bytes && !(await readRegular(root, `${backupRel}/files/${rel}`, true))?.equals(bytes)) fail('stale');
    }
  }
  async function updateManifest(record: typeof manifest & { error?: string; rollbackFailures?: typeof result.rollbackFailures }) {
    await verifyCurrentManifest();
    // Replace a verified directory entry; never write through a manifest that another
    // process may have replaced with a link/hardlink to some other file.
    const stagedRel = `${backupRel}/.manifest-${crypto.randomUUID()}.tmp`;
    const stagedPath = path.join(root, stagedRel);
    const bytes = Buffer.from(JSON.stringify(record, null, 2));
    const stagedIdentity = await createRecord(stagedRel, bytes);
    try {
      if (!(await readRegular(root, stagedRel, true))?.equals(bytes)) fail('stale');
      if (record.status === 'committed') await guardMaintenance(root);
      await verifyCurrentManifest();
      await fsp.rename(stagedPath, result.manifestPath);
      manifestBytes = bytes;
      manifestIdentity = stagedIdentity;
      await verifyCurrentManifest();
    } finally {
      await noLinks(root, stagedRel);
      const stat = await statOrMissing(stagedPath);
      if (stat?.dev === stagedIdentity.dev && stat.ino === stagedIdentity.ino && stat.nlink === 1) await fsp.unlink(stagedPath);
    }
  }
  emit('backup', 'completed', 'Retained backup and manifest');
  const changed = new Set<string>();
  const writes = new Map<string, WrittenFile>();
  let writingReceipt = false;
  try {
    // Revalidate after backup creation; the new quarantine is not part of the authority hash.
    const beforeRemove = await revalidate();
    if (!eligible(beforeRemove) || beforeRemove.fingerprint !== authorised.fingerprint) fail('stale');
    emit('extract', 'started', 'Remove only recognised translator payload files');
    await guardMaintenance(root);
    await verifyForceBackup();
    for (const file of fresh.files) {
      await removeApproved(root, file.path, snapshots.get(file.path)!);
      changed.add(file.path);
      result.removed.push(file.path);
    }
    for (const [rel, data] of payload) {
      await noLinks(root, rel);
      if (await statOrMissing(path.join(root, rel))) fail('stale');
      await writeNew(root, rel, data, changed, writes);
      await verifyWritten(root, rel, writes.get(rel)!);
      result.filesWritten.push(rel);
    }
    emit('extract', 'completed', mode === 'reinstall' ? 'Compatible payload installed; user settings preserved' : 'Translator payload removed; user data preserved');
    await guardMaintenance(root);
    writingReceipt = true;
    emit('receipt', 'started', 'Record maintenance ownership without replacing the original baseline');
    await guardMaintenance(root);
    if (mode === 'reinstall') {
      const plan = fresh.context.plan!;
      const receipt: InstallReceipt = {
        id: crypto.randomUUID(), schemaVersion: 2, gamePath: root, kind: 'translator', componentId: COMPONENT,
        variantId: plan.variantId, version: plan.version,
        // Keep the original installation chronology so unchanged font-overlay receipts
        // remain attributable to the same config baseline after payload-only maintenance.
        installedAt: old?.installedAt ?? new Date().toISOString(), entries: inheritEntries(old, payload), planFindings: plan.findings,
      };
      await noLinks(root, RECEIPT);
      await fsp.mkdir(path.dirname(path.join(root, RECEIPT)), { recursive: true });
      const expected = snapshots.get(RECEIPT);
      const current = await readRegular(root, RECEIPT);
      if ((current && digest(current)) !== (expected && digest(expected))) fail('stale');
      await replaceReceipt(root, Buffer.from(JSON.stringify(receipt, null, 2)), expected, changed, writes);
      await readSafeRemovalReceipts(root, profile.executable ? [profile.executable] : []);
      for (const [rel, item] of writes) await verifyWritten(root, rel, item);
      for (const rel of result.removed) {
        if (!writes.has(rel) && await statOrMissing(path.join(root, rel))) fail('stale');
      }
      result.receipts.push(receipt);
    } else if (mode === 'remove') {
      // No loader files are targets. Recheck missing loader evidence even if
      // the installation changed while the payload was being quarantined.
      if (records.some((rel) => rel !== RECEIPT)) {
        const remaining = await revalidate();
        if (!remaining.removeEligible || JSON.stringify(remaining.retiredRecords) !== JSON.stringify(records)) fail('stale');
      }
      for (const rel of records) {
        await removeApproved(root, rel, snapshots.get(rel)!);
        changed.add(rel);
      }
    }
    await guardMaintenance(root);
    if (mode !== 'reinstall') {
      await verifyForceBackup();
      await updateManifest({ ...manifest, status: 'committed' });
      await guardMaintenance(root);
    }
    result.receiptStatus = 'complete';
    result.mutationStatus = 'committed';
    manifest.status = 'committed';
    emit('receipt', 'completed', 'Maintenance complete; retained backup available');
  } catch (error) {
    result.failedStep = writingReceipt ? 'receipt' : 'payload';
    result.receiptStatus = writingReceipt ? 'failed' : 'not-run';
    if (writingReceipt) result.receiptError = (error as Error).message;
    emit('rollback', 'started', 'Restore exact pre-operation files and receipts');
    for (const rel of [...changed].reverse()) {
      try {
        await noLinks(root, rel);
        const original = snapshots.get(rel);
        // A path removed earlier may now contain another writer's file. Only
        // undo a verified write of our own, then restore into an empty slot.
        if (await statOrMissing(path.join(root, rel))) {
          const item = writes.get(rel) ?? fail('stale');
          await verifyWritten(root, rel, item);
          await fsp.unlink(path.join(root, rel));
        }
        if (original) {
          await fsp.mkdir(path.dirname(path.join(root, rel)), { recursive: true });
          await noLinks(root, rel);
          await fsp.writeFile(path.join(root, rel), original, { flag: 'wx' });
          if (!(await readRegular(root, rel, true))?.equals(original)) fail('stale');
        }
      } catch (restoreError) {
        result.rollbackFailures.push({ path: rel, operation: snapshots.get(rel) ? 'modify' : 'create', error: (restoreError as Error).message });
      }
    }
    result.rollbackStatus = result.rollbackFailures.length ? 'partial' : 'complete';
    result.mutationStatus = result.rollbackStatus === 'complete' ? 'rolled-back' : 'partial';
    if (result.mutationStatus === 'rolled-back') { result.removed = []; result.filesWritten = []; result.receipts = []; }
    manifest.status = result.mutationStatus;
    await updateManifest({ ...manifest, error: (error as Error).message, rollbackFailures: result.rollbackFailures }).catch(() => undefined);
    emit('rollback', result.rollbackStatus === 'complete' ? 'completed' : 'failed', 'Pre-operation recovery finished');
    throw Object.assign(error as Error, { maintenanceResult: result, applyResult: result });
  }
  // Manifest finalisation cannot turn a committed install into a false rollback claim.
  try { if (mode === 'reinstall' && !await pendingGameOperation(root)) await updateManifest(manifest); }
  catch (error) { result.pendingUserActions.push(`Maintenance committed but the backup manifest status could not be updated: ${(error as Error).message}`); }
  if (mode !== 'force-remove') await pruneEmptyPayloadFolders(root);
  return result;
}

/** The UI hint also works for old records. Replacing a legacy file additionally
 * requires an intact, identifiable plugin from a completed cleanup in this game. */
async function forceCleanupWitness(root: string, verifyBackup: boolean): Promise<string | undefined> {
  const parent = '.indiedeck/backups';
  try {
    await noLinks(root, parent);
    const dir = await fsp.opendir(path.join(root, parent));
    let visited = 0;
    let bytesRead = 0;
    for await (const entry of dir) {
      if (++visited > 4096) break;
      if (!entry.isDirectory() || !/^maintenance-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(entry.name)) continue;
      const rel = parent + '/' + entry.name + '/manifest.json';
      try {
        await noLinks(root, rel);
        const stat = await statOrMissing(path.join(root, rel));
        if (!stat?.isFile() || stat.size > 2 * 1024 * 1024) continue;
        bytesRead += stat.size;
        if (bytesRead > 8 * 1024 * 1024) break;
        const contents = await readRegular(root, rel, true);
        if (!contents) continue;
        const record = JSON.parse(contents.toString('utf8'));
        if (record?.schemaVersion !== 1 || record.id !== entry.name || record.componentId !== COMPONENT ||
            !(record.mode === 'force-remove' || (record.mode === 'remove' && record.unifiedCleanup === true)) ||
            record.status !== 'committed' || typeof record.gamePath !== 'string' ||
            path.relative(root, record.gamePath) !== '') continue;
        if (!verifyBackup) return entry.name;
        if (!/^[a-f0-9]{64}$/.test(record.fingerprint) || !Array.isArray(record.files)) continue;
        for (const file of record.files) {
          if (typeof file?.path !== 'string' || file.existed !== true || !/^[a-f0-9]{64}$/.test(file.sha256) ||
              file.backup !== 'files/' + file.path || !/^(?:BepInEx\/plugins|Mods|UserLibs|(?:Sybaris\/)?UnityInjector|Plugins)\//i.test(file.path) ||
              !/^XUnity\.AutoTranslator(?:\.Plugin\.(?:Core|BepInEx(?:[-_]IL2CPP)?|MelonMod|IPA|UnityInjector|ExtProtocol))?\.dll$/i.test(path.posix.basename(file.path))) continue;
          const original = await readRegular(root, parent + '/' + entry.name + '/' + file.backup, true);
          if (original && digest(original) === file.sha256) return entry.name + ':' + digest(contents);
          break;
        }
      } catch { /* An incomplete backup cannot establish a completed cleanup. */ }
    }
  } catch { /* A game may have no maintenance backups. */ }
  return undefined;
}

export async function hasCommittedForceCleanup(root: string): Promise<boolean> {
  return Boolean(await forceCleanupWitness(root, false));
}
