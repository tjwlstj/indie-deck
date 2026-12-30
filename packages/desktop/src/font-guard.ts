import fsp from 'node:fs/promises';
import path from 'node:path';
import { canApplyXUnityFont, compareVersions, inspectXUnityPaths } from '@indiedeck/core';
import type { GameConfig, GameProfile, InstallReceipt, ReceiptEvidence, TranslatorInstallEvidence, TranslatorPlan } from '@indiedeck/core';
import { inspectLaunchDirectory } from './launch-target-guard.ts';
import { readSafeRemovalReceipts } from './receipt-guard.ts';
import type { FontDiagnostics } from './font-diagnostics.ts';

export type FontBlockKey = 'receipt' | 'payload' | 'config' | 'linkedPath' | 'existingFont' | 'managedFont' | 'ownedPath';

// XUnity checks a same-named asset bundle before consulting Windows. Never
// derive a path from a configured family name or a renderer-supplied value.
export const KOREAN_SYSTEM_FONT = 'Malgun Gothic';
export async function koreanSystemFallback(profile: GameProfile, config: GameConfig): Promise<string[]> {
  return windowsFontCandidate(profile, config, /^5\.6\.4(?:\.0)?$/);
}

/** Showing an upgrade review does not grant the older translator a new
 * config value. Only a fresh detection of 5.6.4 enables that field. */
export async function canReviewFontUpgrade(profile: GameProfile, config: GameConfig | undefined, d: FontDiagnostics) {
  if (!config || d.override || d.fallback !== 'recommended' || !['failed', 'unity6-interop'].includes(d.runtime) ||
      !['receipt-match', 'unverified'].includes(d.integrity) || !['x86', 'x64'].includes(profile.arch)) return false;
  return (await windowsFontCandidate(profile, config, /^5\.6\.1(?:\.0)?$/)).length === 1;
}

async function windowsFontCandidate(profile: GameProfile, config: GameConfig, version: RegExp): Promise<string[]> {
  const installed = profile.installedTranslators.filter(item => item.translatorId === 'xunity-autotranslator');
  if (process.platform !== 'win32' || profile.engineId !== 'unity' || profile.unity?.backend !== 'il2cpp' ||
      !/^6000\./.test(profile.unity.version ?? '') || profile.unity.usesTextMeshPro !== true ||
      profile.installedLoaders.length !== 1 || profile.installedLoaders[0]?.loaderId !== 'bepinex6-il2cpp' ||
      installed.length !== 1 || installed[0]?.variantId !== 'bepinex-il2cpp' ||
      (installed[0].version && !version.test(installed[0].version)) ||
      config.translatorId !== 'xunity-autotranslator' || !config.location.exists ||
      config.location.path.replace(/\\/g, '/').toLowerCase() !== 'bepinex/config/autotranslatorconfig.ini' ||
      config.location.variant !== installed[0].variantId || !version.test(config.detected.version ?? '') ||
      !['assembly', 'receipt'].includes(config.detected.source) ||
      !config.values.some(entry => entry.id === 'xunity.targetLanguage' && entry.value.toLowerCase() === 'ko') ||
      !config.values.some(entry => entry.id === 'xunity.fallbackFontTextMeshPro' && !entry.assumed &&
        entry.section === 'Behaviour' && entry.key === 'FallbackFontTextMeshPro')) return [];
  try {
    await inspectLaunchDirectory(profile.path);
    if (await safeFile(profile.path, config.location.path) !== 'file' ||
        await safeFile(profile.path, 'BepInEx/plugins/XUnity.AutoTranslator/XUnity.AutoTranslator.Plugin.Core.dll') !== 'file' ||
        await safeFile(profile.path, KOREAN_SYSTEM_FONT) !== 'missing') return [];
    const windows = process.env['SystemRoot'];
    if (!windows || !path.isAbsolute(windows)) return [];
    const font = await fsp.lstat(path.join(windows, 'Fonts', 'malgun.ttf'));
    return font.isFile() && font.size > 0 && !font.isSymbolicLink() ? [KOREAN_SYSTEM_FONT] : [];
  } catch { return []; }
}

/** Do not follow a junction, even when its lexical path is inside the game. */
async function safeFile(root: string, relative: string): Promise<'missing' | 'file' | 'unsafe'> {
  const parts = relative.replace(/\\/g, '/').split('/');
  if (!relative || path.isAbsolute(relative) || parts.some((part) => !part || part === '.' || part === '..' || /[:\0]/.test(part))) return 'unsafe';
  let current = root;
  try {
    const rootStat = await fsp.lstat(root);
    if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) return 'unsafe';
    for (let index = 0; index < parts.length; index += 1) {
      current = path.join(current, parts[index]!);
      const stat = await fsp.lstat(current);
      if (stat.isSymbolicLink()) return 'unsafe';
      if (index === parts.length - 1) return stat.isFile() && stat.nlink === 1 ? 'file' : 'unsafe';
      if (!stat.isDirectory()) return 'unsafe';
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return 'missing';
    return 'unsafe';
  }
  return 'unsafe';
}

/** Both fresh and standalone plans use the same path/ownership checks. Before
 * installation there is no translator receipt that can own the new INI. */
export async function prospectiveFontBlockKey(
  profile: GameProfile, bundleFile: string, configPath: string, owners: InstallReceipt[],
  plan?: TranslatorPlan,
): Promise<FontBlockKey | undefined> {
  try { await inspectLaunchDirectory(profile.path); } catch { return 'linkedPath'; }
  const atlas = await safeFile(profile.path, bundleFile);
  const ini = await safeFile(profile.path, configPath);
  if (atlas === 'unsafe' || ini === 'unsafe') return 'linkedPath';
  const preserving = plan?.preservedFontFile === bundleFile && !plan.fontBundle && plan.purpose !== 'font';
  if (preserving && atlas !== 'file') return 'existingFont';
  const copy = plan ? plan.steps.some((step) => step.action === 'copy') : atlas === 'missing';
  if (copy && atlas === 'file') return 'existingFont';
  const key = (rel: string) => rel.replace(/\\/g, '/').toLowerCase();
  const config = key(configPath), font = key(bundleFile);
  for (const receipt of owners) {
    // An existing font overlay keeps sole ownership of its original INI.
    // The preserving installer can only create a missing INI, never modify one.
    const ownConfig = (plan && receipt.kind === 'translator' && receipt.componentId === plan.translatorId &&
      (!receipt.variantId || receipt.variantId === plan.variantId)) ||
      (preserving && ini === 'file' && receipt.kind === 'font' && receipt.componentId === bundleFile);
    for (const entry of receipt.entries) {
      const claimed = key(entry.path);
      if (config.startsWith(claimed + '/') || (config === claimed && (!ownConfig || entry.operation === 'snapshot')) ||
          (copy && (font === claimed || font.startsWith(claimed + '/')))) return 'ownedPath';
    }
  }
  if ((!plan || plan.purpose === 'font') && owners.some((record) => record.kind === 'font')) return 'managedFont';
  return undefined;
}

/** Font writes use stricter gates than a recommendation. Existing atlas files
 * are never overwritten. Standalone maintenance preserves every other setting
 * and may only patch the known installed variant's existing config file. */
export async function fontWriteBlockKey(
  profile: GameProfile,
  plan: TranslatorPlan,
  receipts: ReceiptEvidence,
  installations: TranslatorInstallEvidence[],
  config?: GameConfig,
): Promise<FontBlockKey | undefined> {
  const bundleFile = plan.fontBundle?.file ?? plan.preservedFontFile;
  if (!bundleFile) return undefined;
  let owners: InstallReceipt[];
  try {
    // Validate the exact objects and every backup/target ancestor, not just the
    // evidence summary. This also rejects a linked metadata directory.
    owners = await readSafeRemovalReceipts(profile.path, profile.executable ? [profile.executable] : []);
    const backupDirectory = await fsp.lstat(path.join(profile.path, '.indiedeck', 'backups')).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return undefined;
      throw error;
    });
    if (backupDirectory && (!backupDirectory.isDirectory() || backupDirectory.isSymbolicLink())) return 'linkedPath';
  } catch { return 'receipt'; }
  if (receipts.issues.length) return 'receipt';
  const configStep = plan.steps.find((step) => step.action === 'config');
  if (!configStep?.dest) return 'config';
  const blocked = await prospectiveFontBlockKey(profile, bundleFile, configStep.dest, owners, plan);
  // A managed atlas may still be offered for a separate settings preview
  // when this translator uses a different, otherwise eligible INI.
  if (blocked && blocked !== 'managedFont') return blocked;
  if (plan.purpose !== 'font') return undefined;
  const fallback = config?.values.find((value) => value.id === 'xunity.fallbackFontTextMeshPro');
  if (!config?.location.exists || config.translatorId !== plan.translatorId ||
      config.location.variant !== plan.variantId || configStep?.dest !== config.location.path ||
      !fallback || fallback.assumed || fallback.section !== 'Behaviour' || fallback.key !== 'FallbackFontTextMeshPro') return 'config';
  if (await safeFile(profile.path, config.location.path) !== 'file') return 'linkedPath';
  const evidence = installations.find((entry) => entry.translatorId === plan.translatorId);
  if (!evidence?.payloadPaths.length || evidence.healthIssues.some((issue) =>
    ['duplicate-variants', 'multiple-versions', 'corrupt-receipt', 'newer-than-registry', 'orphaned'].includes(issue)) ||
    evidence.variantHits.some((hit) => hit.paths.length && hit.variantId !== plan.variantId) ||
    evidence.modifiedOwnedPaths.some((value) => value !== config.location.path) ||
    (evidence.healthIssues.includes('managed-drift') && evidence.modifiedOwnedPaths.length === 0) ||
    (evidence.assemblyVersions.length && evidence.receipts.some((record) => !record.version || compareVersions(record.version, evidence.assemblyVersions[0]!.version) !== 0))) return 'payload';
  if (!canApplyXUnityFont(await inspectXUnityPaths(profile), plan.variantId, configStep.dest)) return 'config';
  return blocked;
}
