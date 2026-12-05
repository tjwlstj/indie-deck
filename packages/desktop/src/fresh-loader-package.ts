import type { TranslatorPlan } from '@indiedeck/core';

const hostMarkers: Record<string, string[]> = {
  bepinex5: ['BepInEx.dll', 'BepInEx.Preloader.dll'],
  'bepinex6-mono': ['BepInEx.Core.dll', 'BepInEx.Unity.Mono.dll', 'BepInEx.Unity.Mono.Preloader.dll'],
  'bepinex6-il2cpp': ['BepInEx.Core.dll', 'BepInEx.Unity.IL2CPP.dll', 'BepInEx.Preloader.Core.dll'],
};

/** Admit Windows loader payloads from the selected registry package after ZIP validation.
 * Game executables, player data, mods and translator settings are outside these destinations. */
export function freshLoaderEntries(plan: TranslatorPlan, files: { name: string; data: Buffer }[]): Map<string, Buffer> {
  const loader = plan.loader;
  const required = loader && Object.hasOwn(hostMarkers, loader.loaderId) ? hostMarkers[loader.loaderId] : undefined;
  if (!required || !loader || loader.alreadyInstalled) throw new Error('ui.maintenance.reason.freshHost');
  const il2cpp = loader.loaderId === 'bepinex6-il2cpp';
  const payload = new Map<string, Buffer>();
  const seen = new Set<string>();
  for (const { name, data } of files) {
    const lower = name.toLowerCase();
    if (seen.has(lower) || name.split('/').some((part) => /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(part))) {
      throw new Error('ui.maintenance.reason.archive');
    }
    seen.add(lower);
    if (name === 'changelog.txt') continue;
    const doorstop = ['winhttp.dll', 'doorstop_config.ini', '.doorstop_version'].includes(name);
    const core = /^BepInEx\/core\/[A-Za-z0-9][A-Za-z0-9._-]*\.(?:dll|xml|pdb)$/.test(name)
      || (il2cpp && name === 'BepInEx/core/BepInEx.Unity.IL2CPP.dll.config');
    const runtime = il2cpp && (/^dotnet\/[A-Za-z0-9][A-Za-z0-9._-]*\.dll$/.test(name)
      || ['dotnet/.version', 'dotnet/Microsoft.NETCore.App.deps.json', 'dotnet/Microsoft.NETCore.App.runtimeconfig.json'].includes(name));
    if (!doorstop && !core && !runtime) throw new Error('ui.maintenance.reason.archive');
    payload.set(name, data);
  }
  const mandatory = ['winhttp.dll', 'doorstop_config.ini', ...required.map((name) => 'BepInEx/core/' + name)];
  if (il2cpp) mandatory.push('dotnet/coreclr.dll');
  if (!mandatory.every((name) => payload.get(name)?.length)) throw new Error('ui.maintenance.reason.archive');
  return payload;
}
