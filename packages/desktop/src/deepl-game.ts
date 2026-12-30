import { lstat } from 'node:fs/promises';
import path from 'node:path';
import { findConfigPath, gte, parseIni, planConfigChanges, readGameConfig, readReviewedIni, writeGameConfig,
  type ConfigSchema, type GameProfile, type Registry } from '@indiedeck/core';
import type { DeepLVault } from './deepl-vault.ts';

const translator = 'xunity-autotranslator';
const endpoint = 'DeepLTranslateLegitimate';
export type KeyReview = {
  action: 'import' | 'primary' | 'fallback';
  file: string;
  name: string;
  free: boolean;
  replacesKey: boolean;
};
type Confirm = (review: KeyReview) => Promise<boolean>;

// Only the active runtime file can be a credential source or destination.
// Re-run discovery after the dialog, even if the first INI still has identical bytes.
async function target(schema: ConfigSchema, game: GameProfile) {
  const installed = game.installedTranslators.filter(item => item.translatorId === translator);
  if (game.engineId !== 'unity' || installed.length !== 1 || !installed[0]?.variantId) throw new Error('game');
  const location = await findConfigPath(schema, game);
  if (!location?.exists || location.variant !== installed[0].variantId) throw new Error('game');
  const file = path.resolve(game.path, location.path);
  const stat = await lstat(file, { bigint: true });
  if (!stat.isFile() || stat.nlink !== 1n) throw new Error('game');
  return { location, file, stat, installed: installed[0] };
}

async function recheck(game: GameProfile, reviewed: Awaited<ReturnType<typeof inspect>>) {
  const current = await target(reviewed.schema, game).catch(() => undefined);
  if (!current || current.file !== reviewed.file || current.location.variant !== reviewed.location.variant ||
      current.stat.dev !== reviewed.stat.dev || current.stat.ino !== reviewed.stat.ino ||
      current.stat.ctimeNs !== reviewed.stat.ctimeNs || current.stat.mtimeNs !== reviewed.stat.mtimeNs) {
    throw new Error('stale');
  }
  const bytes = await readReviewedIni(current.file).catch(() => undefined);
  if (!bytes?.equals(reviewed.original)) throw new Error('stale');
}

// Called only for one selected game. The renderer cannot supply a path, section,
// endpoint URL or secret destination. No key or INI content in the review DTO.
async function inspect(registry: Registry, game: GameProfile) {
  const schemas = registry.configSchemas as Map<string, ConfigSchema>;
  const schema = schemas.get(translator);
  if (!schema) throw new Error('game');
  const selected = await target(schema, game);
  const original = await readReviewedIni(selected.file);
  const duplicates = new Set<string>();
  const ini = parseIni(original.toString('utf8'), duplicates);
  for (const [section, keys] of [['DeepLLegitimate', ['ApiKey', 'Free']], ['Service', ['Endpoint', 'FallbackEndpoint']]] as const) {
    if (Object.keys(ini).some(s => s !== section && s.toLowerCase() === section.toLowerCase())) throw new Error('ambiguous');
    for (const key of keys) {
      const id = key.toLowerCase();
      if (duplicates.has(JSON.stringify([section.toLowerCase(), id])) ||
        Object.keys(ini[section] ?? {}).some(k => k !== key && k.toLowerCase() === id)) throw new Error('ambiguous');
    }
  }
  const key = ini.DeepLLegitimate?.ApiKey ?? '';
  const free = ini.DeepLLegitimate?.Free;
  if (free && !/^(true|false)$/i.test(free)) throw new Error('ambiguous');
  return { ...selected, original, key, free: free ? /^true$/i.test(free) : key.endsWith(':fx'),
    explicitServer: Boolean(free), schema, schemas, service: ini.Service };
}

export async function importGameKey(registry: Registry, game: GameProfile, vault: DeepLVault, name: string, confirm: Confirm) {
  if (typeof name !== 'string' || !name.trim() || name.length > 64 || /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]|[a-z0-9._-]{20,}|:fx\b/iu.test(name)) throw new Error('invalid');
  const reviewed = await inspect(registry, game);
  const { file, key, free } = reviewed;
  if (!key) throw new Error('noKey');
  if (name.toLowerCase().includes(key.toLowerCase().replace(/:fx$/, ''))) throw new Error('invalid');
  if (!await confirm({ action: 'import', file, name, free, replacesKey: false })) return null;
  await recheck(game, reviewed);
  return vault.add(name, key, free);
}

export async function applyGameKey(registry: Registry, game: GameProfile, vault: DeepLVault, id: string,
  role: 'primary' | 'fallback', confirm: Confirm, recoveryHome?: string) {
  if (role !== 'primary' && role !== 'fallback') throw new Error('invalid');
  const reviewed = await inspect(registry, game);
  const { file, original, schema, schemas, installed, service } = reviewed;
  const current = await readGameConfig(registry, schemas, game, translator);
  const version = current.detected.version;
  if (!version || !/^\d+\.\d+\.\d+(?:\.\d+)?$/.test(version) || !gte(version, '5.5.2') ||
      (installed.version && !gte(installed.version, '5.5.2'))) throw new Error('version');
  if (!current.location.exists || current.location.path !== reviewed.location.path ||
      current.location.variant !== reviewed.location.variant) throw new Error('stale');
  await recheck(game, reviewed);
  const item = await vault.get(id);
  const selected = role === 'primary' ? service?.Endpoint : service?.FallbackEndpoint;
  const other = role === 'primary' ? service?.FallbackEndpoint : service?.Endpoint;
  if (other === endpoint) throw new Error('otherRole');
  const changes = [
    { id: role === 'primary' ? 'xunity.endpoint' : 'xunity.fallbackEndpoint', value: endpoint },
    { id: 'provider:' + endpoint + ':Free', value: item.free ? 'True' : 'False' },
    { id: 'provider:' + endpoint + ':ApiKey', value: item.key },
  ];
  const plan = planConfigChanges(schema, current, changes);
  if (!plan.valid) throw new Error('game');
  if (selected === endpoint && reviewed.key === item.key && reviewed.free === item.free && reviewed.explicitServer) {
    return { changed: false };
  }
  if (!await confirm({ action: role, file, name: item.name, free: item.free,
    replacesKey: Boolean(reviewed.key && reviewed.key !== item.key) })) return null;
  const active = await vault.get(id);
  if (active.key !== item.key || active.free !== item.free) throw new Error('stale');
  await recheck(game, reviewed);
  const saved = await writeGameConfig(game, current, plan, { expectedOriginal: original, recoveryHome });
  return { changed: true, backup: saved.backup, ...(saved.recoveryPending ? { recoveryPending: true } : {}) };
}
