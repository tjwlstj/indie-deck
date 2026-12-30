import fsp from 'node:fs/promises';
import { createHash, createHmac, randomBytes, randomUUID } from 'node:crypto';
import path from 'node:path';
import type { Confidence, GameProfile, Registry } from '../types.ts';
import { message, t, tRegistry, type Message } from '../i18n/index.ts';
import { BACKUP_DIR, RECEIPT_DIR, readReceipts } from '../install/apply.ts';
import { inspectXUnityPaths, pendingConfigFile, xunityIdentity, xunityTarget, xunityLayouts,
  xunityEditChoices, xunityHostAssemblies, xunityOtherFiles, type XUnityPathReview } from './xunity-paths.ts';
import { registerConfigWriter } from './xunity-recovery-owner.ts';
import { withTransaction } from '../install/transaction.ts';
import { requireNoCompetingOperation, requireNoPendingGameOperation } from '../install/pending-operation.ts';
import { pathExists } from '../util/fsx.ts';
import { applyIni, parseIni, type IniData } from '../util/ini.ts';
import { peVersionString } from '../util/pe.ts';
import { FsProbe } from '../util/fsx.ts';
import { satisfiesRange } from '../util/version.ts';
import {
  isAvailable,
  providerById,
  resolveMapping,
  settingById,
  type ConfigSchema,
  type ProviderDef,
  type SettingDef,
} from './schema.ts';

export * from './schema.ts';

/* --------------------------------------------------------- version detection */

export interface DetectedTranslatorVersion {
  version?: string;
  source: 'receipt' | 'assembly' | 'config-tag' | 'unknown';
  confidence: Confidence;
  note?: string;
}

/**
 * Works out which translator build is installed, in the order the schema
 * declares. The assembly on disk outranks the config's own Migrations tag,
 * because that tag records the last migration that ran - usually the installed
 * version, but not by construction.
 */
export async function detectTranslatorVersion(
  schema: ConfigSchema,
  profile: GameProfile,
  configText?: string,
  selectedHost?: string,
): Promise<DetectedTranslatorVersion> {
  const probe = new FsProbe(profile.path);

  for (const step of schema.versionDetection.order) {
    if (step.kind === 'receipt') {
      // An XUnity receipt in a mixed installation may belong to another host.
      if (selectedHost) continue;
      const receipts = await readReceipts(profile.path);
      const hit = receipts.find((r) => r.kind === 'translator' && r.componentId === schema.translator);
      if (hit?.version) {
        const out: DetectedTranslatorVersion = { version: hit.version, source: 'receipt', confidence: step.confidence };
        if (step.note) out.note = step.note;
        return out;
      }
      continue;
    }

    if (step.kind === 'peFileVersion') {
      for (const candidate of step.paths ?? []) {
        if (selectedHost && !xunityHostAssemblies(selectedHost).includes(candidate)) continue;
        if (!probe.hasFile(candidate)) continue;
        const version = peVersionString(probe, candidate, 3 * 1024 * 1024);
        if (version) {
          const out: DetectedTranslatorVersion = { version, source: 'assembly', confidence: step.confidence };
          if (step.note) out.note = step.note;
          return out;
        }
      }
      continue;
    }

    if (step.kind === 'configTag') {
      let text = configText;
      if (text === undefined) {
        const location = await findConfigPath(schema, profile);
        if (!location?.exists) continue;
        text = await fsp.readFile(path.join(profile.path, location.path), 'utf8').catch(() => '');
      }
      const tag = parseIni(text)[step.section ?? '']?.[step.key ?? ''];
      if (tag && (!selectedHost || /^\d+\.\d+(?:\.\d+){0,2}$/.test(tag))) {
        const out: DetectedTranslatorVersion = { version: tag, source: 'config-tag', confidence: step.confidence };
        if (step.note) out.note = step.note;
        return out;
      }
    }
  }

  return {
    source: 'unknown',
    confidence: 'unverified',
    note: 'No installed version could be determined; the newest known config layout is assumed.',
  };
}

/* -------------------------------------------------------------- config file */

export interface ConfigFileLocation {
  path: string;
  variant: string;
  confidence: Confidence;
  exists: boolean;
  /** Explicit one-edit selection. Never a new default for this game. */
  selectedHost?: string;
}

const XUNITY = 'xunity-autotranslator';
const invalidConfig = (key = 'core.paths.blocked') => Object.assign(new Error(t(key)), { code: 'CONFIG_UNSAFE' });
function installedVariant(profile: GameProfile) {
  const entries = profile.installedTranslators.filter(t => t.translatorId === XUNITY);
  return entries.length === 1 ? entries[0]?.variantId : undefined;
}

function selectedLocation(profile: GameProfile, review: XUnityPathReview, host: string) {
  const choice = xunityEditChoices(review).find(item => item.host === host);
  if (!choice) return;
  const layout = xunityLayouts.find(item => item.config === choice.path)!;
  const il2cpp = profile.unity?.backend === 'il2cpp' ||
    (profile.unity?.backend !== 'mono' && installedVariant(profile) === host + '-il2cpp');
  const variant = il2cpp && layout.variants.includes(host + '-il2cpp') ? host + '-il2cpp' : host;
  return { variant, path: choice.path, selectedHost: host, exists: true };
}

/** Opt-in read-only comparison. Restrict the result to schema labels and
 * stable ids. Provider fields, paths in values and custom keys are excluded. */
export async function compareXUnityPaths(registry: Registry, profile: GameProfile) {
  const schema = registry.configSchemas.get(XUNITY);
  const review = await inspectXUnityPaths(profile);
  const variant = installedVariant(profile);
  const { previousPath, expectedPath, status } = review;
  if (!schema || !previousPath || !expectedPath || !variant ||
      !review.hosts.includes(variant.replace(/-il2cpp$/, '')) ||
      !schema.configLocations.some(item => item.variant === variant && item.path === expectedPath) ||
      !schema.configLocations.some(item => item.variant === variant && item.path === previousPath)) throw invalidConfig();
  const targetExists = review.candidates.some(item => item.path === expectedPath && item.state === 'present');
  const read = async (relative: string) => {
    const duplicates = new Set<string>();
    const bytes = await readReviewedIni(path.join(profile.path, relative), true);
    return { data: parseIni(bytes.toString('utf8'), duplicates), duplicates };
  };
  const source = await read(previousPath);
  const target = targetExists ? await read(expectedPath) : undefined;
  const after = await inspectXUnityPaths(profile);
  if (after.status !== status || xunityIdentity(after) !== xunityIdentity(review)) throw invalidConfig('core.paths.stale');
  const changes: { id: string; label: string; difference: 'absent' | 'different' }[] = [];
  for (const setting of schema.settings) {
    if (!['boolean', 'integer', 'number', 'enum', 'language', 'provider-select'].includes(setting.ui.type)) continue;
    // Compare literal registered keys only. Do not infer migrations across
    // schema versions or count a missing value as an implicit default.
    const candidates = setting.versions.filter(item => source.data[item.section]?.[item.key] !== undefined);
    if (!candidates.length) continue;
    const { section, key } = candidates[0]!;
    const identity = JSON.stringify([section.toLowerCase(), key.toLowerCase()]);
    if (candidates.length > 1 || source.duplicates.has(identity) || target?.duplicates.has(identity)) throw invalidConfig();
    const value = target?.data[section]?.[key];
    if (value !== source.data[section]![key]) changes.push({
      id: setting.id, label: tRegistry(`configSchema.${XUNITY}.settings.${setting.id}.label`, setting.ui.label),
      difference: value === undefined ? 'absent' : 'different',
    });
  }
  return { previousPath, expectedPath, status, variant, targetExists, changes };
}

function xunityLocation(schema: ConfigSchema, profile: GameProfile, review: XUnityPathReview, comparison?: string) {
  const variant = installedVariant(profile);
  let target = xunityTarget(review, variant);
  // A planned replacement can compare its own existing INI even during
  // duplicate cleanup. Comparison snapshots never receive write authority.
  if (!target && comparison && review.status === 'conflict' && comparison === variant &&
      review.hosts.includes(comparison.replace(/-il2cpp$/, ''))) {
    const layout = xunityLayouts.find(item => item.variants.includes(comparison));
    target = review.candidates.find(file => file.path === layout?.config && file.state === 'present')?.path;
  }
  if (!target || !variant) return;
  const registered = schema.configLocations.find(loc => loc.variant === variant && loc.path === target);
  if (!registered) return;
  return { path: target, variant, confidence: registered.confidence ?? 'community', exists: review.status !== 'missing' };
}

/** Never fall through to a different loader's preserved settings. */
export async function findConfigPath(schema: ConfigSchema, profile: GameProfile): Promise<ConfigFileLocation | undefined> {
  if (schema.translator === XUNITY) return xunityLocation(schema, profile, await inspectXUnityPaths(profile));
  const installed = profile.installedTranslators.find((t) => t.translatorId === schema.translator);

  const ordered = [...schema.configLocations].sort((a, b) => {
    const score = (loc: { variant: string }) => (loc.variant === installed?.variantId ? 0 : 1);
    return score(a) - score(b);
  });

  for (const location of ordered) {
    if (await pathExists(path.join(profile.path, location.path))) {
      return { path: location.path, variant: location.variant, confidence: location.confidence ?? 'community', exists: true };
    }
  }

  // Nothing on disk yet - the plugin writes it on first launch. Report where it
  // will appear so the UI can say so rather than showing nothing.
  const expected = ordered.find((l) => l.variant === installed?.variantId) ?? ordered[0];
  if (!expected) return undefined;
  return { path: expected.path, variant: expected.variant, confidence: expected.confidence ?? 'community', exists: false };
}

/* ------------------------------------------------------------------ reading */

export interface ConfigValue {
  id: string;
  label: string;
  category: string;
  type: SettingDef['ui']['type'];
  value: string;
  isDefault: boolean;
  /** Actual INI key presence, distinct from an explicit factory-default value.
   * Older caller-supplied snapshots may omit this evidence. */
  present?: boolean;
  section: string;
  key: string;
  /** The mapping was guessed because no declared range covered this version. */
  assumed: boolean;
  confidence: Confidence;
  help?: string;
  deprecated?: boolean;
  ui: SettingDef['ui'];
  default?: string;
}

export interface ProviderState {
  provider: ProviderDef;
  selected: boolean;
  fields: { key: string; label: string; type: ProviderField['type']; value: string; required: boolean; isSecret: boolean; present?: boolean }[];
}

type ProviderField = ProviderDef['fields'][number];

export interface GameConfig {
  translatorId: string;
  translatorName: string;
  detected: DetectedTranslatorVersion;
  location: ConfigFileLocation;
  /** Settings the schema describes, in UI order. */
  values: ConfigValue[];
  /** Provider sections with their credential fields, current values included. */
  providers: ProviderState[];
  /**
   * Keys present in the file that the schema says nothing about. They are never
   * touched, and the expert view shows them so nothing looks lost.
   */
  unknown: { section: string; key: string; value: string }[];
  /** How much of the file the schema actually describes. */
  coverage: { described: number; total: number };
  warnings: Message[];
  repair?: {
    reviewId: string;
    changes: { id: string; section: string; key: string; from: string; to: string; reason: Message }[];
  };
}

const SECRET_TYPES = new Set(['secret']);

function redact(value: string): string {
  if (!value) return '';
  return value.length <= 4 ? '••••' : `${'•'.repeat(Math.max(4, value.length - 4))}${value.slice(-4)}`;
}

export interface ReadConfigOptions {
  /** Return credential values in the clear. Off by default. */
  revealSecrets?: boolean;
  /** Only for the read-only replacement comparison. Never authorizes a save. */
  comparisonVariant?: string;
  /** A host id, never a renderer-supplied file path. Conflicts only. */
  selectedHost?: string;
}

const revisions = new WeakMap<GameConfig, string>();
const selections = new WeakMap<GameConfig, { host: string; root: string; target: string; others: string; receipts: string }>();
const selectedPlans = new WeakMap<ConfigPlan, { source: GameConfig; digest: string }>();
const revisionKey = randomBytes(32);
const planDigest = (plan: ConfigPlan) => createHmac('sha256', revisionKey).update(JSON.stringify(plan)).digest('hex');
export const isXUnityEditSetting = (setting: SettingDef) => !['font', 'files'].includes(setting.ui.category) &&
  ['boolean', 'integer', 'number', 'enum', 'language', 'provider-select'].includes(setting.ui.type);

/** Process-private approval evidence. Never serialise this with a config. */
export function configWriteRevision(config: GameConfig): string | undefined {
  return revisions.get(config);
}

async function revision(profile: GameProfile, review: XUnityPathReview, location: ConfigFileLocation, bytes: Buffer, receipts?: string) {
  const fingerprint = createHmac('sha256', revisionKey)
    .update(JSON.stringify([path.resolve(profile.path), installedVariant(profile), location, review.status, xunityIdentity(review)]))
    .update(bytes);
  return fingerprint.update(receipts ?? await receiptFingerprint(profile)).digest('hex');
}

export async function receiptFingerprint(profile: GameProfile) {
  const fingerprint = createHash('sha256');
  const dir = path.join(profile.path, RECEIPT_DIR);
  await checkRepairPath(dir, false);
  const names = await fsp.readdir(dir).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return [];
    throw error;
  });
  let total = 0;
  if (names.length > 1000) throw invalidConfig();
  for (const name of names.filter(n => n.toLowerCase().endsWith('.json')).sort()) {
    const file = path.join(dir, name);
    const stat = await fsp.lstat(file);
    total += stat.size;
    if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1 || total > 4 * 1024 * 1024) {
      throw invalidConfig();
    }
    fingerprint.update(JSON.stringify([name, stat.dev, stat.ino, stat.ctimeMs, stat.mtimeMs, stat.size]));
    fingerprint.update(await fsp.readFile(file));
  }
  return fingerprint.digest('hex');
}

export async function readGameConfig(
  reg: Registry,
  schemas: Map<string, ConfigSchema>,
  profile: GameProfile,
  translatorId: string,
  options: ReadConfigOptions = {},
): Promise<GameConfig> {
  const schema = schemas.get(translatorId);
  if (!schema) {
    throw new Error(
      t('core.config.error.no-schema', { translator: translatorId }, `No config schema is registered for "${translatorId}".`),
    );
  }

  const review = translatorId === XUNITY ? await inspectXUnityPaths(profile) : undefined;
  const host = options.selectedHost;
  let location: ConfigFileLocation | undefined;
  if (host !== undefined) {
    if (!review || typeof host !== 'string' || options.comparisonVariant !== undefined || schema.translator !== XUNITY) throw invalidConfig();
    const selected = selectedLocation(profile, review, host);
    const registered = selected && schema.configLocations.find(item => item.variant === selected.variant && item.path === selected.path);
    if (!selected || !registered) throw invalidConfig();
    location = { ...selected, confidence: registered.confidence ?? 'community' };
  } else {
    location = review ? xunityLocation(schema, profile, review, options.comparisonVariant) : await findConfigPath(schema, profile);
  }
  if (!location) {
    if (review) throw invalidConfig(review.status === 'interrupted' ? 'core.paths.interrupted' : undefined);
    throw new Error(
      t(
        'core.config.error.no-location',
        { translator: translatorId },
        `Could not work out where ${translatorId} keeps its config in this game.`,
      ),
    );
  }

  const absolute = path.join(profile.path, location.path);
  const bytes = !location.exists ? Buffer.alloc(0) : review ? await readReviewedIni(absolute, true) : await fsp.readFile(absolute);
  const selection = host && review ? {
    host, root: profile.path, target: location.path, others: xunityOtherFiles(review, location.path), receipts: await receiptFingerprint(profile),
  } : undefined;
  const signature = review && !options.comparisonVariant ? await revision(profile, review, location, bytes, selection?.receipts) : undefined;
  const text = bytes.toString('utf8');
  const detected = await detectTranslatorVersion(schema, profile, text, host);
  if (selection && review) {
    const after = await inspectXUnityPaths(profile);
    if (after.status !== 'conflict' || xunityIdentity(after) !== xunityIdentity(review)) throw invalidConfig('core.paths.stale');
  }
  const installed = profile.installedTranslators.filter((item) => item.translatorId === translatorId);
  const canRepair = !selection && !!signature && translatorId === XUNITY && profile.engineId === 'unity'
    && installed.length === 1 && installed[0]?.variantId === location.variant && location.exists
    && /^\d+\.\d+(?:\.\d+){0,2}$/.test(detected.version ?? '');
  const duplicates = canRepair ? new Set<string>() : undefined;
  const data = parseIni(text, duplicates);
  const repairs: NonNullable<GameConfig['repair']>['changes'] = [];
  const warnings: Message[] = [];

  if (!location.exists) {
    warnings.push(
      message(
        'core.config.warning.file-missing',
        { path: location.path },
        '{path} does not exist yet - it is generated the first time the game runs with the plugin installed. Values written now will be applied when it appears.',
      ),
    );
  }
  if (detected.source === 'unknown') {
    warnings.push(
      message(
        'core.config.warning.version-unknown',
        {},
        'The installed version could not be determined, so the newest known config layout is assumed.',
      ),
    );
  } else if (detected.source === 'config-tag') {
    warnings.push(
      message(
        'core.config.warning.version-from-tag',
        { version: detected.version },
        "Version {version} was read from the config's own Migrations tag, not from the installed assembly - treat it as a hint.",
      ),
    );
  }

  const describedKeys = new Set<string>();
  const values: ConfigValue[] = [];

  for (const setting of schema.settings) {
    if (selection && !isXUnityEditSetting(setting)) continue;
    if (!isAvailable(setting, detected.version)) continue;
    const mapping = resolveMapping(setting, detected.version);
    if (!mapping) continue;

    describedKeys.add(`${mapping.section.toLowerCase()}.${mapping.key.toLowerCase()}`);
    const raw = data[mapping.section]?.[mapping.key];
    const value = raw ?? setting.default ?? '';

    const entry: ConfigValue = {
      id: setting.id,
      label: tRegistry(`configSchema.${schema.translator}.settings.${setting.id}.label`, setting.ui.label),
      category: setting.ui.category,
      type: setting.ui.type,
      value: SECRET_TYPES.has(setting.ui.type) && !options.revealSecrets ? redact(value) : value,
      isDefault: raw === undefined || raw === setting.default,
      present: raw !== undefined,
      section: mapping.section,
      key: mapping.key,
      assumed: mapping.assumed,
      confidence: mapping.confidence,
      ui: setting.ui,
    };
    if (setting.help) entry.help = tRegistry(`configSchema.${schema.translator}.settings.${setting.id}.help`, setting.help);
    if (setting.ui.deprecated) entry.deprecated = true;
    if (setting.default !== undefined) entry.default = setting.default;
    if (duplicates && !mapping.assumed && !entry.deprecated && raw !== undefined && setting.default !== undefined
      && ['boolean', 'integer', 'number'].includes(entry.type)
      && !duplicates.has(JSON.stringify([entry.section.toLowerCase(), entry.key.toLowerCase()]))) {
      const reason = validateScalar(entry.type, raw, setting.ui);
      if (reason && !validateScalar(entry.type, setting.default, setting.ui)) {
        repairs.push({ id: entry.id, section: entry.section, key: entry.key, from: raw, to: setting.default, reason });
      }
    }
    values.push(entry);
  }

  values.sort((a, b) => {
    const catA = schema.categories.findIndex((c) => c.id === a.category);
    const catB = schema.categories.findIndex((c) => c.id === b.category);
    return catA - catB || (a.ui.order ?? 0) - (b.ui.order ?? 0);
  });

  const selectedEndpoint = data['Service']?.['Endpoint'] ?? values.find((v) => v.id === 'xunity.endpoint')?.value ?? '';
  const providers: ProviderState[] = schema.providers.map((provider) => {
    const fields = provider.fields.map((field) => {
      if (provider.section) describedKeys.add(`${provider.section.toLowerCase()}.${field.key.toLowerCase()}`);
      const stored = provider.section ? data[provider.section]?.[field.key] : undefined;
      const raw = stored ?? '';
      return {
        key: field.key,
        label: tRegistry(
          `configSchema.${schema.translator}.providers.${provider.id}.fields.${field.key}.label`,
          field.label,
        ),
        type: field.type,
        value: selection ? (raw.trim() ? '••••' : '') : field.type === 'secret' && !options.revealSecrets ? redact(raw) : raw,
        required: field.required === true,
        isSecret: field.type === 'secret',
        present: stored !== undefined,
      };
    });
    const label = tRegistry(`configSchema.${schema.translator}.providers.${provider.id}.label`, provider.label);
    const note = provider.note
      ? tRegistry(`configSchema.${schema.translator}.providers.${provider.id}.note`, provider.note)
      : undefined;
    return {
      provider: { ...provider, label, ...(note ? { note } : {}) },
      selected: provider.id === selectedEndpoint,
      fields,
    };
  });

  const unknown: GameConfig['unknown'] = [];
  let total = 0;
  for (const [section, kv] of Object.entries(data)) {
    for (const [key, value] of Object.entries(kv)) {
      total += 1;
      if (describedKeys.has(`${section.toLowerCase()}.${key.toLowerCase()}`)) continue;
      unknown.push({ section, key, value: /key|secret|token|password/i.test(key) ? redact(value) : value });
    }
  }

  const found = reg.translators.find((entry) => entry.id === translatorId);
  const translatorName = tRegistry(`registry.translators.${translatorId}.name`, found?.name ?? translatorId);
  const result: GameConfig = {
    translatorId,
    translatorName,
    detected,
    location,
    values,
    providers,
    unknown: selection ? [] : unknown,
    coverage: { described: total - unknown.length, total },
    warnings,
    ...(canRepair ? { repair: {
      reviewId: createHash('sha256').update(JSON.stringify([signature, profile.path, location.path, location.variant, detected.version,
        repairs.map(({ id, from, to }) => [id, from, to])])).digest('hex'),
      changes: repairs,
    } } : {}),
  };
  if (signature) revisions.set(result, signature);
  if (selection) selections.set(result, selection);
  return result;
}

/* --------------------------------------------------------------- validation */

export interface ConfigChange {
  /** Semantic setting id, or `provider:<ProviderId>:<FieldKey>` for credentials. */
  id: string;
  value: string;
}

export interface ValidationIssue {
  id: string;
  severity: 'error' | 'warn' | 'info';
  /** Rendered in the active locale. */
  message: string;
  messageKey?: string;
  messageParams?: Record<string, string | number | undefined>;
}

function issueFrom(id: string, severity: ValidationIssue['severity'], msg: Message): ValidationIssue {
  const out: ValidationIssue = { id, severity, message: msg.text, messageKey: msg.key };
  if (msg.params) out.messageParams = msg.params;
  return out;
}

export interface ConfigPlan {
  changes: { id: string; section: string; key: string; from: string; to: string; isSecret: boolean }[];
  issues: ValidationIssue[];
  /** Section -> key -> value, ready to hand to applyIni. */
  patch: IniData;
  valid: boolean;
}

/** A renderer/log-safe plan. The executable INI patch never crosses the boundary. */
export type PublicConfigPlan = Omit<ConfigPlan, 'patch'>;

export function redactConfigPlan(plan: ConfigPlan): PublicConfigPlan {
  return {
    changes: plan.changes.map((change) => ({
      ...change,
      from: change.isSecret ? redact(change.from) : change.from,
      to: change.isSecret ? redact(change.to) : change.to,
    })),
    issues: plan.issues,
    valid: plan.valid,
  };
}

function parseProviderChangeId(id: string): { providerId: string; fieldKey: string } | undefined {
  const parts = id.split(':');
  if (parts.length !== 3 || parts[0] !== 'provider') return undefined;
  return { providerId: parts[1]!, fieldKey: parts[2]! };
}

/**
 * Turns requested changes into a concrete INI patch, validating each one
 * against the schema and the game's own state first.
 */
export function planConfigChanges(
  schema: ConfigSchema,
  current: GameConfig,
  changes: ConfigChange[],
  context: { fontBundles?: string[]; systemFallbacks?: string[] } = {},
): ConfigPlan {
  const issues: ValidationIssue[] = [];
  const patch: IniData = {};
  const planned: ConfigPlan['changes'] = [];
  const selected = selections.has(current) || current.location.selectedHost !== undefined;
  if (selected && (schema.translator !== XUNITY || new Set(changes.map(edit => edit.id)).size !== changes.length ||
      changes.some(change => {
        const setting = settingById(schema, change.id);
        return !setting || !isXUnityEditSetting(setting) || typeof change.value !== 'string' || /[\r\n\0]/.test(change.value);
      }))) {
    return { changes: [], patch: {}, valid: false,
      issues: [issueFrom('selection', 'error', message('core.paths.selection.restricted', {}))] };
  }

  const put = (section: string, key: string, value: string): void => {
    patch[section] ??= {};
    patch[section]![key] = value;
  };

  // Applying the endpoint change first means later validation sees the intended
  // provider, not the one that happens to be in the file.
  const endpointChange = changes.find((c) => c.id === 'xunity.endpoint');
  const targetEndpoint = endpointChange?.value ?? current.values.find((v) => v.id === 'xunity.endpoint')?.value ?? '';
  const fallbackChange = changes.find((c) => c.id === 'xunity.fallbackEndpoint');
  const fallbackEndpoint = fallbackChange?.value ?? current.values.find((v) => v.id === 'xunity.fallbackEndpoint')?.value ?? '';
  const targetLanguage = changes.findLast(c => c.id === 'xunity.targetLanguage')?.value ??
    current.values.find(v => v.id === 'xunity.targetLanguage')?.value;

  for (const change of changes) {
    const providerRef = parseProviderChangeId(change.id);
    if (providerRef) {
      const def = providerById(schema, providerRef.providerId);
      const field = def?.fields.find((f) => f.key === providerRef.fieldKey);
      if (!def || !field || !def.section) {
        issues.push(
          issueFrom(change.id, 'error', message('core.config.validation.unknown-credential', { id: change.id }, 'Unknown credential field "{id}".')),
        );
        continue;
      }
      const fieldIssue = validateScalar(field.type, change.value, field);
      if (fieldIssue) {
        issues.push(issueFrom(change.id, 'error', message(fieldIssue.key, { ...fieldIssue.params, label: field.label }, `{label}: ${fieldIssue.text}`)));
        continue;
      }
      const before = current.providers.find((p) => p.provider.id === def.id)?.fields.find((f) => f.key === field.key);
      put(def.section, field.key, change.value);
      planned.push({
        id: change.id,
        section: def.section,
        key: field.key,
        from: before?.value ?? '',
        to: field.type === 'secret' ? redact(change.value) : change.value,
        isSecret: field.type === 'secret',
      });
      continue;
    }

    const setting = settingById(schema, change.id);
    if (!setting) {
      issues.push(issueFrom(change.id, 'error', message('core.config.validation.unknown-setting', { id: change.id }, 'Unknown setting "{id}".')));
      continue;
    }
    const label = tRegistry(`configSchema.${schema.translator}.settings.${setting.id}.label`, setting.ui.label);
    if (!isAvailable(setting, current.detected.version)) {
      issues.push(
        issueFrom(
          change.id,
          'error',
          message(
            'core.config.validation.setting-unavailable',
            { label, version: current.detected.version },
            '{label} does not exist in version {version}.',
          ),
        ),
      );
      continue;
    }
    const mapping = resolveMapping(setting, current.detected.version);
    if (!mapping) {
      issues.push(
        issueFrom(
          change.id,
          'error',
          message('core.config.validation.no-location', { label }, 'No config location known for {label}.'),
        ),
      );
      continue;
    }

    const koreanFallback = setting.id === 'xunity.fallbackFontTextMeshPro' && context.systemFallbacks?.includes(change.value);
    const problem = koreanFallback && targetLanguage?.toLowerCase() !== 'ko'
      ? message('core.config.invalid.system-language', {}, 'This system font option requires Korean as the target language.')
      : validateSetting(setting, change.value, schema, context);
    if (problem) {
      issues.push(issueFrom(change.id, 'error', problem));
      continue;
    }
    if (mapping.assumed) {
      issues.push(
        issueFrom(
          change.id,
          'warn',
          message(
            'core.config.validation.assumed-mapping',
            { label, section: mapping.section, key: mapping.key },
            '{label} is being written to [{section}] {key}, assumed from the newest known layout because the installed version is unclear.',
          ),
        ),
      );
    }
    if (setting.ui.deprecated) {
      issues.push(
        issueFrom(
          change.id,
          'info',
          message('core.config.validation.deprecated', { label }, '{label} is deprecated upstream.'),
        ),
      );
    }

    const before = current.values.find((v) => v.id === setting.id);
    put(mapping.section, mapping.key, change.value);
    planned.push({
      id: change.id,
      section: mapping.section,
      key: mapping.key,
      from: before?.value ?? '',
      to: setting.ui.type === 'secret' ? redact(change.value) : change.value,
      isSecret: setting.ui.type === 'secret',
    });
  }

  // Both services can make translation requests. Validate the resulting primary
  // and fallback state, but do not repeat the same provider's warnings twice.
  const checkedProviders = new Set<string>();
  for (const selected of [
    { id: 'xunity.endpoint', endpoint: targetEndpoint },
    { id: 'xunity.fallbackEndpoint', endpoint: fallbackEndpoint },
  ]) {
    if (!selected.endpoint || checkedProviders.has(selected.endpoint)) continue;
    checkedProviders.add(selected.endpoint);
    const provider = providerById(schema, selected.endpoint);
    if (provider) {
      issues.push(...validateProviderFit(provider, schema, current, changes, selected.id));
    } else {
      issues.push(
        issueFrom(
          selected.id,
          'warn',
          message(
            'core.config.validation.unknown-provider',
            { endpoint: selected.endpoint },
            '"{endpoint}" is not a provider IndieDeck knows about; its credential fields cannot be checked.',
          ),
        ),
      );
    }
  }

  const plan = { changes: planned, issues, patch, valid: !issues.some((i) => i.severity === 'error') };
  if (selected && plan.valid) selectedPlans.set(plan, { source: current, digest: planDigest(plan) });
  return plan;
}

function validateScalar(
  type: string,
  value: string,
  bounds: { min?: number; max?: number } = {},
): Message | undefined {
  if (type === 'boolean') {
    if (!/^(true|false)$/i.test(value)) return message('core.config.invalid.boolean', {}, 'must be True or False');
    return undefined;
  }
  if (type === 'integer' || type === 'number') {
    if (value === '') return undefined;
    const parsed = Number(value);
    if (!Number.isFinite(parsed)) return message('core.config.invalid.number', {}, 'must be a number');
    if (type === 'integer' && !Number.isInteger(parsed)) {
      return message('core.config.invalid.integer', {}, 'must be a whole number');
    }
    if (bounds.min !== undefined && parsed < bounds.min) {
      return message('core.config.invalid.min', { min: bounds.min }, 'must be at least {min}');
    }
    if (bounds.max !== undefined && parsed > bounds.max) {
      return message('core.config.invalid.max', { max: bounds.max }, 'must be at most {max}');
    }
  }
  return undefined;
}

function validateSetting(
  setting: SettingDef,
  value: string,
  schema: ConfigSchema,
  context: { fontBundles?: string[]; systemFallbacks?: string[] },
): Message | undefined {
  const ui = setting.ui;

  if (ui.type === 'provider-select') {
    if (value === '' && ui.allowEmpty) return undefined;
    if (!providerById(schema, value)) {
      return message('core.config.invalid.engine', { value }, '"{value}" is not a known translation engine.');
    }
    return undefined;
  }
  if (ui.type === 'language') {
    // Upstream permits endpoint-dependent automatic source detection. It is
    // not a target language, and provider language-fit warnings still apply.
    if (setting.id === 'xunity.sourceLanguage' && value === 'auto') return undefined;
    if (!/^[a-z]{2,3}(-[A-Za-z]{2,4})?$/.test(value)) {
      return message(
        'core.config.invalid.language',
        { value },
        '"{value}" is not a language code (expected e.g. ko, ja, zh-CN).',
      );
    }
    return undefined;
  }
  if (ui.type === 'font-bundle') {
    if (value === '') return undefined;
    if (setting.id === 'xunity.fallbackFontTextMeshPro' && context.systemFallbacks?.includes(value)) return undefined;
    const bundles = context.fontBundles ?? [];
    if ((bundles.length > 0 || context.systemFallbacks !== undefined) && !bundles.includes(value)) {
      return message(
        'core.config.invalid.font-bundle',
        { value, bundles: bundles.join(', ') },
        '"{value}" is not among the font bundles present in the game folder ({bundles}).',
      );
    }
    return undefined;
  }
  return validateScalar(ui.type, value, { ...(ui.min !== undefined ? { min: ui.min } : {}), ...(ui.max !== undefined ? { max: ui.max } : {}) });
}

/** Endpoint-level checks: credentials present, version new enough, languages supported. */
function validateProviderFit(
  provider: ProviderDef,
  schema: ConfigSchema,
  current: GameConfig,
  changes: ConfigChange[],
  endpointId: string,
): ValidationIssue[] {
  const issues: ValidationIssue[] = [];
  const valueOf = (id: string): string =>
    changes.find((c) => c.id === id)?.value ?? current.values.find((v) => v.id === id)?.value ?? '';

  if (provider.requiresTranslatorVersion && current.detected.version) {
    if (!satisfiesRange(current.detected.version, provider.requiresTranslatorVersion)) {
      const reasonKey = `configSchema.${schema.translator}.providers.${provider.id}.requiresTranslatorVersion.reason`;
      issues.push(
        issueFrom(
          endpointId,
          'warn',
          provider.requiresTranslatorVersion.reason
            ? { key: reasonKey, text: tRegistry(reasonKey, provider.requiresTranslatorVersion.reason) }
            : message(
                'core.config.validation.provider-version',
                {
                  provider: provider.label,
                  min: provider.requiresTranslatorVersion.min ?? '',
                  installed: current.detected.version,
                },
                '{provider} needs translator {min} or newer; {installed} is installed.',
              ),
        ),
      );
    }
  }

  for (const field of provider.fields) {
    if (!field.required) continue;
    const changed = changes.find((c) => c.id === `provider:${provider.id}:${field.key}`)?.value;
    const existing = current.providers.find((p) => p.provider.id === provider.id)?.fields.find((f) => f.key === field.key)?.value;
    // An explicit empty edit clears a credential; it must not fall back to the
    // old (possibly redacted) value when evaluating the resulting config.
    const resulting = changed !== undefined ? changed : existing;
    if (!resulting?.trim()) {
      issues.push(
        issueFrom(
          `provider:${provider.id}:${field.key}`,
          'warn',
          message(
            'core.config.validation.missing-credential',
            { provider: provider.label, field: field.label },
            '{provider} needs {field}, which is not set. Translation will fail until it is.',
          ),
        ),
      );
    }
  }

  if (provider.languages) {
    const source = valueOf('xunity.sourceLanguage');
    const target = valueOf('xunity.targetLanguage');
    if (source && !provider.languages.source.includes(source)) {
      issues.push(
        issueFrom(
          'xunity.sourceLanguage',
          'warn',
          message(
            'core.config.validation.language-unsupported-source',
            { provider: provider.label, language: source, note: provider.languages.note ? ` - ${provider.languages.note}` : '' },
            '{provider} does not list "{language}" as a source language{note}.',
          ),
        ),
      );
    }
    if (target && !provider.languages.target.includes(target)) {
      issues.push(
        issueFrom(
          'xunity.targetLanguage',
          'warn',
          message(
            'core.config.validation.language-unsupported-target',
            { provider: provider.label, language: target, note: provider.languages.note ? ` - ${provider.languages.note}` : '' },
            '{provider} does not list "{language}" as a target language{note}.',
          ),
        ),
      );
    }
  }

  return issues;
}

/* ------------------------------------------------------------------ writing */

export interface WriteConfigResult {
  path: string;
  changed: number;
  backup?: string;
  diff: string[];
  recoveryPending?: boolean;
}

// Leave a small, exclusive record before the first mutation. It contains
// relative names only. Never follow a persisted record to restore a file.
async function beginConfigSave(root: string, id: string, target: string, backup?: string) {
  const file = path.join(root, pendingConfigFile);
  const directory = path.dirname(file);
  await checkRepairPath(directory, false);
  await fsp.mkdir(directory, { recursive: true });
  await checkRepairPath(directory, false);
  const content = Buffer.from(JSON.stringify({ version: 1, id, target, backup: backup ?? null }));
  await requireNoPendingGameOperation(root);
  const handle = await fsp.open(file, 'wx', 0o600);
  let identity;
  try {
    await handle.writeFile(content);
    await handle.sync();
    identity = await handle.stat({ bigint: true });
  } finally { await handle.close(); }
  const check = async () => {
    await checkRepairPath(file, true);
    const verify = async () => {
      const stat = await fsp.lstat(file, { bigint: true });
      if (!stat.isFile() || stat.nlink !== 1n || stat.dev !== identity.dev || stat.ino !== identity.ino ||
          stat.size !== BigInt(content.length) || stat.mtimeNs !== identity.mtimeNs || stat.ctimeNs !== identity.ctimeNs) {
        throw invalidConfig('core.paths.interrupted');
      }
    };
    await verify();
    if (!(await readReviewedIni(file)).equals(content)) throw invalidConfig('core.paths.interrupted');
    await verify();
  };
  return { check, clear: async () => { await check(); await fsp.unlink(file); } };
}

/** Apply only the schema repairs that were actually displayed for this installed game. */
export async function repairGameConfig(
  schema: ConfigSchema, profile: GameProfile, current: GameConfig, reviewed: unknown, recoveryHome?: string,
): Promise<{ plan: PublicConfigPlan; result: WriteConfigResult }> {
  const repair = current.repair;
  if (!repair || repair.reviewId !== reviewed || !repair.changes.length) {
    throw new Error(t('core.config.error.repair-stale'));
  }
  const plan = planConfigChanges(schema, current, repair.changes.map(({ id, to }) => ({ id, value: to })));
  if (!plan.valid || plan.changes.length !== repair.changes.length) throw new Error(t('core.config.error.invalid-plan'));
  return { plan: redactConfigPlan(plan), result: await writeGameConfig(profile, current, plan, { repair: true, recoveryHome }) };
}

/**
 * Applies a validated plan.
 *
 * The file is patched line by line and written through a transaction, so the
 * comments upstream generates, the key order, the line endings and every key
 * the schema does not describe all survive, and a failure restores the original.
 */
export async function writeGameConfig(
  profile: GameProfile,
  config: GameConfig,
  plan: ConfigPlan,
  options: { dryRun?: boolean; repair?: boolean; expectedOriginal?: Buffer; recoveryHome?: string } = {},
): Promise<WriteConfigResult> {
  if (!plan.valid) throw new Error(t('core.config.error.invalid-plan', {}, 'Refusing to write an invalid config plan.'));
  if (plan.changes.length === 0) {
    return { path: config.location.path, changed: 0, diff: [] };
  }

  const signature = configWriteRevision(config);
  const xunity = config.translatorId === XUNITY;
  const selection = selections.get(config);
  if (selection || config.location.selectedHost !== undefined || selectedPlans.has(plan)) {
    const approval = selectedPlans.get(plan);
    if (!xunity || !selection || selection.host !== config.location.selectedHost || !config.location.exists ||
        profile.path !== selection.root || config.location.path !== selection.target ||
        options.repair || options.expectedOriginal || approval?.source !== config) {
      throw invalidConfig('core.paths.stale');
    }
    // Do not keep a caller-owned mutable patch or path across filesystem waits.
    plan = structuredClone(plan);
    if (approval.digest !== planDigest(plan)) throw invalidConfig('core.paths.stale');
    config = { ...config, location: { ...config.location } };
    profile = { ...profile };
  }
  const absolute = path.join(profile.path, config.location.path);
  const guarded = xunity || options.repair || options.expectedOriginal !== undefined;
  const recheck = async (bytes: Buffer) => {
    const review = await inspectXUnityPaths(profile);
    const variant = installedVariant(profile);
    const selected = selection && selectedLocation(profile, review, selection.host);
    const matches = selection
      ? selected?.path === config.location.path && selected.variant === config.location.variant
      : variant === config.location.variant && xunityTarget(review, variant) === config.location.path &&
        (review.status === 'matched') === config.location.exists;
    if (!signature || !matches ||
        await revision(profile, review, config.location, bytes) !== signature) throw new Error(t('core.paths.stale'));
  };
  if (xunity && !signature) throw new Error(t('core.paths.blocked'));
  if (guarded) {
    if (config.location.exists) await checkRepairPath(absolute, true);
    await checkRepairPath(path.join(profile.path, BACKUP_DIR), false);
  }
  const bytes = xunity ? (config.location.exists ? await readReviewedIni(absolute, true) : Buffer.alloc(0))
    : options.expectedOriginal ? await readReviewedIni(absolute)
    : (await pathExists(absolute)) ? await fsp.readFile(absolute) : Buffer.alloc(0);
  if (xunity) await recheck(bytes);
  if (options.expectedOriginal && !bytes.equals(options.expectedOriginal)) throw new Error(t('core.config.error.repair-stale'));
  const existing = bytes.toString('utf8');
  if (guarded && (!Buffer.from(existing, 'utf8').equals(bytes) || existing.includes('\0')
    || (existing.includes('\r\n') && /(?<!\r)\n/.test(existing)))) throw new Error(t('core.config.error.repair-file'));
  const updated = applyIni(existing, plan.patch);
  if (xunity || options.expectedOriginal) {
    const duplicates = new Set<string>();
    const after = parseIni(updated, duplicates);
    for (const [section, fields] of Object.entries(plan.patch)) {
      for (const [key, value] of Object.entries(fields)) {
        if (duplicates.has(JSON.stringify([section.toLowerCase(), key.toLowerCase()])) || after[section]?.[key] !== value) {
          throw new Error(t('core.config.error.repair-stale'));
        }
      }
    }
  }
  if (options.repair) {
    const duplicates = new Set<string>();
    const before = parseIni(existing, duplicates), after = parseIni(updated);
    if (plan.changes.some(({ section, key, from, to }) =>
      duplicates.has(JSON.stringify([section.toLowerCase(), key.toLowerCase()])) ||
      before[section]?.[key] !== from || after[section]?.[key] !== to)) throw new Error(t('core.config.error.repair-stale'));
  }

  const diff = plan.changes.map((change) => {
    const from = change.isSecret ? redact(change.from) : change.from;
    const to = change.isSecret ? redact(change.to) : change.to;
    return `[${change.section}] ${change.key}: ${from || '(empty)'} -> ${to || '(empty)'}`;
  });

  if (options.dryRun) return { path: config.location.path, changed: plan.changes.length, diff };

  // A read-only preview never takes a ticket. Before claiming our save, all
  // three markers block us. Afterwards only this exact claim may be ignored.
  let claim: Awaited<ReturnType<typeof beginConfigSave>> | undefined;
  const checkWriter = async () => {
    if (!claim) return requireNoPendingGameOperation(profile.path);
    await claim.check();
    await requireNoCompetingOperation(profile.path, 'saving');
  };
  if (xunity) await checkWriter();

  let finish: ((outcome: 'saved' | 'rolledBack' | 'occupied') => Promise<void>) | undefined;
  let writer: Awaited<ReturnType<typeof registerConfigWriter>> | undefined;
  const prepare = async (backup?: string) => {
    await recheck(bytes);
    const id = randomUUID();
    const ticket = await beginConfigSave(profile.path, id, config.location.path, backup);
    claim = ticket;
    try {
      await checkWriter();
      if (options.recoveryHome !== undefined) {
        writer = await registerConfigWriter(profile, options.recoveryHome, id, config.location.path, backup, bytes, Buffer.from(updated), selection)
          .catch(() => { throw invalidConfig('core.paths.recovery.failed'); });
      }
    } catch (error) {
      await ticket.clear();
      throw error;
    }
    const clearRecord = async () => {
      await ticket.clear();
      await writer?.remove();
    };
    finish = async outcome => {
      // A completed transaction does not guarantee that another process
      // hasn't since edited the INI or replaced the original backup.
      if (backup && !(await readReviewedIni(path.join(profile.path, backup), true)).equals(bytes)) throw invalidConfig('core.paths.interrupted');
      if (outcome === 'rolledBack' && !config.location.exists) {
        try { await fsp.lstat(absolute); }
        catch (error) {
          if ((error as NodeJS.ErrnoException).code === 'ENOENT') return clearRecord();
          throw error;
        }
        throw invalidConfig('core.paths.interrupted');
      }
      if (outcome !== 'occupied' && !(await readReviewedIni(absolute, true)).equals(
        outcome === 'saved' ? Buffer.from(updated) : bytes,
      )) throw invalidConfig('core.paths.interrupted');
      await clearRecord();
    };
  };
  const { entries } = await withTransaction({
    root: profile.path, backupDir: BACKUP_DIR, ...(xunity ? { beforeMutation: checkWriter } : {}),
  }, async (tx) => {
    if (xunity && !config.location.exists) {
      await prepare();
      await tx.create(config.location.path, Buffer.from(updated));
    } else {
      await tx.write(config.location.path, updated, guarded
        ? { expectedOriginal: bytes, conflictMessage: t('core.config.error.repair-stale'),
          ...(xunity ? { beforeWrite: prepare } : {}) } : undefined);
    }
    // A mod writer can start even while the final file handle is closing.
    // Keep the rollback journal live until this check has succeeded.
    if (xunity) await requireNoCompetingOperation(profile.path, 'saving');
    return undefined;
  }).catch(async error => {
    if (finish && error?.rollbackResult?.status === 'complete') {
      const occupied = !config.location.exists && error.code === 'EEXIST' && !error.rollbackResult.attempted;
      await finish(occupied ? 'occupied' : 'rolledBack').catch(() => {});
    }
    writer?.release();
    throw error;
  });

  const result: WriteConfigResult = { path: config.location.path, changed: plan.changes.length, diff };
  if (finish) await finish('saved').catch(() => { result.recoveryPending = true; });
  writer?.release();
  const backup = entries.find((e) => e.path === config.location.path.replace(/\\/g, '/'))?.backup;
  if (backup) result.backup = backup;
  return result;
}

/** Only use with a path derived from a registered game and the bundled schema. */
export async function readReviewedIni(absolute: string, allowEmpty = false): Promise<Buffer> {
  const bytes = await readConfigBytes(absolute, allowEmpty);
  if (!validIniBytes(bytes)) throw invalidConfig('core.config.error.repair-file');
  return bytes;
}

export function validIniBytes(bytes: Buffer): boolean {
  const text = bytes.toString('utf8');
  return Buffer.from(text, 'utf8').equals(bytes) && !text.includes('\0') && !/\r(?!\n)/.test(text);
}

/** Byte-preserving recovery only. A truncated last character must never
 * enter the text editor or be normalized in a retained copy. */
export async function readConfigBytes(absolute: string, allowEmpty: boolean): Promise<Buffer> {
  await checkRepairPath(absolute, true);
  const stat = await fsp.lstat(absolute);
  const invalid = () => invalidConfig('core.config.error.repair-file');
  if (!stat.isFile() || stat.nlink !== 1 || (!allowEmpty && !stat.size) || stat.size > 1024 * 1024) throw invalid();
  const same = (s: typeof stat) => s.isFile() && s.nlink === 1 && s.ino === stat.ino && s.dev === stat.dev &&
    s.mtimeMs === stat.mtimeMs && s.ctimeMs === stat.ctimeMs && s.size === stat.size;
  const handle = await fsp.open(absolute, 'r');
  try {
    if (!same(await handle.stat())) throw invalid();
    const buffer = Buffer.alloc(stat.size + 1);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    await checkRepairPath(absolute, true);
    if (bytesRead !== stat.size || !same(await handle.stat()) || !same(await fsp.lstat(absolute))) throw invalid();
    return buffer.subarray(0, bytesRead);
  } finally { await handle.close(); }
}

/** A repair needs an existing, singly linked INI and an ordinary backup directory. */
export async function checkRepairPath(target: string, file: boolean): Promise<void> {
  const absolute = path.resolve(target), root = path.parse(absolute).root;
  const parts = absolute.slice(root.length).split(path.sep).filter(Boolean);
  let cursor = root;
  for (const [index, part] of parts.entries()) {
    cursor = path.join(cursor, part);
    const stat = await fsp.lstat(cursor).catch((error: NodeJS.ErrnoException) => {
      if (!file && error.code === 'ENOENT') return null;
      throw error;
    });
    if (!stat) return;
    const leafFile = file && index === parts.length - 1;
    if (stat.isSymbolicLink() || (leafFile ? !stat.isFile() || stat.nlink !== 1 : !stat.isDirectory())) {
      throw invalidConfig('core.config.error.repair-file');
    }
  }
}

/** Restores a config file from a backup an earlier write produced. */
export async function restoreConfigBackup(profile: GameProfile, backupRelative: string, targetRelative: string): Promise<void> {
  const beforeMutation = () => requireNoPendingGameOperation(profile.path);
  await beforeMutation();
  const from = path.join(profile.path, backupRelative);
  if (!(await pathExists(from))) throw new Error(`Backup ${backupRelative} is gone.`);
  await withTransaction({ root: profile.path, backupDir: BACKUP_DIR, beforeMutation, verifyBackups: true }, async (tx) => {
    await tx.write(targetRelative, await fsp.readFile(from));
    await beforeMutation();
  });
}
