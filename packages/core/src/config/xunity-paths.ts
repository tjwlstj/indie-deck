import fs from 'node:fs/promises';
import { createHash } from 'node:crypto';
import path from 'node:path';
import type { GameProfile } from '../types.ts';

// Plugin layouts, independent of the launcher's historic write targets. These
// paths also describe translation output roots. Never derive them from an INI.
interface Layout { base: string; config: string; variants: readonly string[] }
export const xunityLayouts: readonly Layout[] = [
  { base: 'BepInEx', config: 'BepInEx/config/AutoTranslatorConfig.ini', variants: ['bepinex', 'bepinex-il2cpp'] },
  { base: 'AutoTranslator', config: 'AutoTranslator/Config.ini', variants: ['melonmod', 'melonmod-il2cpp', 'reipatcher'] },
  { base: 'Plugins', config: 'Plugins/AutoTranslatorConfig.ini', variants: ['ipa'] },
  { base: 'UnityInjector/Config', config: 'UnityInjector/Config/AutoTranslatorPlugin.ini', variants: ['unityinjector'] },
];

const legacy = [
  { config: 'UserData/AutoTranslatorConfig.ini', variants: ['melonmod', 'ipa'] },
  { config: 'UnityInjector/Config/AutoTranslatorConfig.ini', variants: ['unityinjector'] },
];
// A loader on its own is not a translator. Collapse backend aliases, but
// keep separate hosts even when they use the same config (Melon and Rei).
const hosts = {
  bepinex: [
    'BepInEx/plugins/XUnity.AutoTranslator/XUnity.AutoTranslator.Plugin.BepInEx.dll',
    'BepInEx/plugins/XUnity.AutoTranslator/XUnity.AutoTranslator.Plugin.BepInEx-IL2CPP.dll',
    'BepInEx/plugins/XUnity.AutoTranslator/XUnity.AutoTranslator.Plugin.BepInEx_IL2CPP.dll',
    'BepInEx/plugins/XUnity.AutoTranslator/XUnity.AutoTranslator.Plugin.Core.dll',
    'BepInEx/plugins/XUnity.AutoTranslator/XUnity.AutoTranslator.dll',
    'BepInEx/plugins/XUnity.AutoTranslator.Plugin.Core.dll',
    'BepInEx/plugins/XUnity.AutoTranslator.Plugin.BepInEx.dll',
  ],
  melonmod: ['Mods/XUnity.AutoTranslator.Plugin.MelonMod.dll', 'UserLibs/XUnity.AutoTranslator.Plugin.Core.dll'],
  ipa: ['Plugins/XUnity.AutoTranslator.Plugin.IPA.dll', 'Plugins/XUnity.AutoTranslator.Plugin.Core.dll'],
  reipatcher: ['AutoTranslator/XUnity.AutoTranslator.Plugin.Core.dll', 'ReiPatcher/Patches/XUnity.AutoTranslator.Patcher.dll'],
  unityinjector: ['UnityInjector/XUnity.AutoTranslator.Plugin.Core.dll'],
};
const remnants = ['Plugins/Plugins/XUnity.AutoTranslator.Plugin.IPA.dll', 'Plugins/Plugins/XUnity.AutoTranslator.Plugin.Core.dll'];

type FileState = 'present' | 'missing' | 'unsafe' | 'unreadable';
export const pendingConfigFile = '.indiedeck/config-write.pending.json';
export type XUnityPathStatus = 'matched' | 'legacy' | 'conflict' | 'missing' | 'unknown' | 'unsafe' | 'unreadable' | 'interrupted' | 'unsupported';
export interface XUnityPathReview {
  status: XUnityPathStatus;
  hosts: string[];
  candidates: { path: string; state: FileState; legacy: boolean }[];
  expectedPath?: string;
  matchedPath?: string;
  /** Only a known previous file for this exact loader may be compared. */
  previousPath?: string;
  nestedIPA: boolean;
}

// This is a list of explicit editing choices only. It must never change the
// verdict used by install, repair, credential import or font automation.
export function xunityEditChoices(review: XUnityPathReview): { host: string; path: string }[] {
  if (review.status !== 'conflict' || review.nestedIPA) return [];
  return xunityLayouts.flatMap(layout => {
    const present = review.candidates.some(file => file.path === layout.config && !file.legacy && file.state === 'present');
    // MelonMod and ReiPatcher can both use AutoTranslator/Config.ini. A
    // selection would affect both while the UI promises a single host.
    const active = review.hosts.filter(host => layout.variants.includes(host));
    return present && active.length === 1 ? [{ host: active[0]!, path: layout.config }] : [];
  });
}

export function xunityHostAssemblies(host: string): readonly string[] {
  return Object.hasOwn(hosts, host) ? hosts[host as keyof typeof hosts] : [];
}

/** Shared policy for the editor and font-only plans. A config from another
 * loader cannot stand in for the registered host, even at a shared path. */
export function xunityTarget(review: XUnityPathReview, variant: string | undefined): string | undefined {
  if (!variant || !['matched', 'missing'].includes(review.status) || review.hosts.length !== 1) return;
  const layout = xunityLayouts.find(item => item.variants.includes(variant));
  return layout && review.hosts[0] === variant.replace(/-il2cpp$/, '') &&
    review.expectedPath === layout.config ? layout.config : undefined;
}

export function canApplyXUnityFont(review: XUnityPathReview, variantId: string, dest: string): boolean {
  return review.status === 'matched' && review.matchedPath === dest && xunityTarget(review, variantId) === dest;
}

// File identities remain process-local. They never appear in --paths or IPC.
const identities = new WeakMap<XUnityPathReview, string>();
const pluginIdentities = new WeakMap<XUnityPathReview, string>();
const fileEvidence = new WeakMap<XUnityPathReview, [string, ...number[]][]>();
/** Stable through writes to the approved file and pending marker only. */
export function xunityOtherFiles(review: XUnityPathReview, target: string): string {
  const files = fileEvidence.get(review);
  if (!files) throw new Error('Missing path evidence');
  return JSON.stringify(files.filter(([name]) => name !== target && name !== pendingConfigFile));
}
export function xunityPluginIdentity(review: XUnityPathReview): string | undefined {
  return pluginIdentities.get(review);
}
export function xunityIdentity(review: XUnityPathReview): string | undefined {
  return identities.get(review);
}

/** Maintenance checks bind all discovered INIs and host markers without
 * exposing file identities in the renderer or reading settings values. */
export function xunityPathRevision(review: XUnityPathReview): string {
  const evidence = identities.get(review);
  if (!evidence) throw new Error('Missing XUnity path review');
  return createHash('sha256').update(evidence).digest('hex');
}

function failure(error: unknown): FileState {
  return (error as NodeJS.ErrnoException).code === 'ENOENT' ? 'missing' : 'unreadable';
}

// Metadata only. No reads of files, receipts, secrets or directory listings.
// Do not follow links or mistake a permission error for an absent file.
async function probe(root: string, names: string[], evidence: [string, ...number[]][]): Promise<Map<string, FileState>> {
  const cache = new Map<string, FileState>();
  const result = new Map<string, FileState>();
  const base = path.parse(root).root;
  if (!path.isAbsolute(root) || /^[\\/]{2}/.test(root) || path.resolve(root) === base) {
    return new Map(names.map(name => [name, 'unsafe']));
  }
  for (const name of names) {
    const parts = path.join(root, name).slice(base.length).split(path.sep);
    let current = base;
    let state: FileState = 'present';
    for (const [index, part] of parts.entries()) {
      current = path.join(current, part);
      const cached = cache.get(current);
      if (cached) state = cached;
      else {
        try {
          const info = await fs.lstat(current);
          const valid = index === parts.length - 1 ? info.isFile() && info.nlink === 1 : info.isDirectory();
          state = !info.isSymbolicLink() && valid ? 'present' : 'unsafe';
          if (state === 'present' && info.isFile()) {
            evidence.push([name, info.dev, info.ino, info.size, info.mtimeMs, info.ctimeMs]);
          }
        } catch (error) { state = failure(error); }
        cache.set(current, state);
      }
      if (state !== 'present') break;
    }
    result.set(name, state);
  }
  return result;
}

/** Display evidence only. A match is not permission to edit or migrate a file. */
export async function inspectXUnityPaths(profile: Pick<GameProfile, 'path' | 'engineId'>): Promise<XUnityPathReview> {
  const review: XUnityPathReview = { status: 'unsupported', hosts: [], candidates: [], nestedIPA: false };
  if (profile.engineId !== 'unity') return review;
  const locations = [...xunityLayouts, ...legacy];
  const evidence: [string, ...number[]][] = [];
  const files = await probe(profile.path, [...locations.map(item => item.config), ...Object.values(hosts).flat(), ...remnants, pendingConfigFile], evidence);
  identities.set(review, JSON.stringify(evidence));
  fileEvidence.set(review, evidence);
  pluginIdentities.set(review, JSON.stringify(evidence.filter(([name]) => name.endsWith('.dll'))));
  const present = (name: string) => files.get(name) === 'present';
  review.hosts = Object.entries(hosts).filter(([, names]) => names.some(present)).map(([id]) => id);
  review.nestedIPA = remnants.some(present);
  review.candidates = locations.map(({ config }) => ({
    path: config, state: files.get(config)!, legacy: legacy.some(item => item.config === config),
  }));
  const found = review.candidates.filter(item => item.state === 'present');
  const states = new Set(files.values());
  const host = review.hosts[0];
  if (states.has('unsafe')) review.status = 'unsafe';
  else if (states.has('unreadable')) review.status = 'unreadable';
  else if (present(pendingConfigFile)) review.status = 'interrupted';
  else if (review.hosts.length > 1 || (host && review.nestedIPA)) review.status = 'conflict';
  else if (!host) review.status = found.length > 1 ? 'conflict' : 'unknown';
  else {
    const expected = xunityLayouts.find(item => item.variants.includes(host))!.config;
    review.expectedPath = expected;
    const old = legacy.find(item => item.variants.includes(host) && present(item.config));
    if (old && found.every(file => file.path === expected || file.path === old.config)) {
      review.previousPath = old.config;
    }
    // An expected path describes the package layout even when the active
    // file cannot be selected. Only a unique match gets matchedPath.
    if (found.length > 1) review.status = 'conflict';
    else if (!found.length) review.status = 'missing';
    else if (found[0]!.path === expected) {
      review.status = 'matched';
      review.matchedPath = expected;
    } else if (legacy.some(item => item.config === found[0]!.path && item.variants.includes(host))) {
      review.status = 'legacy';
    } else review.status = 'unknown';
  }
  return review;
}
