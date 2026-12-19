import type { GameProfile, InstallReceipt, Registry } from '@indiedeck/core';

const passiveLoaderFiles = new Set(['.doorstop_version', 'doorstop_config.ini', 'changelog.txt']);
const knownLoaders = new Set(['bepinex5', 'bepinex6-mono', 'bepinex6-il2cpp', 'melonloader']);
const normal = (name: string) => name.replace(/\\/g, '/').toLowerCase();

export interface LoaderRecovery {
  archive: string[];
  retained: string[];
  blocked: string[];
}

/** Only retire metadata when the loader has actually disappeared. A receipt
 * which modified any pre-existing file must keep its restore baseline. A
 * proxy, even if unchanged, may still be executing and is never retired here. */
export async function reviewMissingLoaders(
  registry: Registry, profile: GameProfile, receipts: InstallReceipt[],
  inspect: (rel: string, hash: boolean) => Promise<string | undefined>,
): Promise<LoaderRecovery> {
  const result: LoaderRecovery = { archive: [], retained: [], blocked: [] };
  for (const receipt of receipts) {
    const id = receipt.componentId;
    if (receipt.kind !== 'loader' || !knownLoaders.has(id) ||
        profile.installedLoaders.some((loader) => loader.loaderId === id)) continue;
    const markers = registry.loaders.find((item) => item.id === id)?.installedMarkers?.paths ?? [];
    const owned = new Set(receipt.entries.map((entry) => normal(entry.path)));
    let safe = markers.some((marker) => owned.has(normal(marker))) &&
      receipt.entries.every((entry) => entry.operation === 'create');
    const retained: string[] = [];
    if (safe) for (const marker of markers) {
      if (await inspect(marker, false) !== undefined) { safe = false; break; }
    }
    if (safe) for (const entry of receipt.entries) {
      const passive = id !== 'melonloader' && passiveLoaderFiles.has(normal(entry.path));
      const current = await inspect(entry.path, passive);
      if (current === undefined) continue;
      if (!passive || current !== entry.sha256) { safe = false; break; }
      retained.push(entry.path);
    }
    if (!safe) result.blocked.push(id);
    else {
      result.archive.push(`.indiedeck/receipts/loader-${id}.json`);
      result.retained.push(...retained);
    }
  }
  return result;
}

/** The IPA release already contains Plugins/. Older launcher versions added
 * another Plugins/ prefix. Only an IPA receipt can claim the package helpers
 * at either location. Never grant delete authority over an entire directory. */
export function ipaReceiptFiles(payload: ReadonlyMap<string, string>): Map<string, string> {
  const prefix = 'BepInEx/plugins/XUnity.AutoTranslator/';
  const names = [
    '0Harmony.dll', 'ExIni.dll', 'Mono.Cecil.dll', 'MonoMod.RuntimeDetour.dll', 'MonoMod.Utils.dll',
    'README (AutoTranslator).md', 'XUnity.Common.dll', 'XUnity.ResourceRedirector.dll',
    'XUnity.AutoTranslator.Plugin.Core.dll', 'XUnity.AutoTranslator.Plugin.ExtProtocol.dll',
    'XUnity.AutoTranslator.Plugin.IPA.dll',
    ...[...payload.values()].filter((name) => name.startsWith(prefix + 'Translators/') && /\.(dll|exe)$/.test(name))
      .map((name) => name.slice(prefix.length)),
  ];
  return new Map(['Plugins/', 'Plugins/Plugins/'].flatMap((dir) =>
    names.map((name) => [normal(dir + name), dir + name] as const)));
}
