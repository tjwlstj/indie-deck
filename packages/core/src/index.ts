/**
 * @indiedeck/core - engine detection, compatibility resolution and installation.
 *
 * The launcher UI and CLI are thin shells over this package; everything that
 * decides *what* to install for *which* game lives here.
 */

export * from './types.ts';
export { planServiceLaunch, revalidateServiceLaunch, type ServiceLaunchPlan } from './service-launch.ts';
export { planOcrLaunch, revalidateOcrLaunch, ocrFilePath, ocrWitness, type OcrLaunchPlan, type OcrProvider } from './ocr-launch.ts';
export { runTranslationMemory, type MemoryCommand, type MemoryReply } from './translation-memory/index.ts';
export {
  previewLocalService, checkLocalService, type LocalServiceProvider, type LocalServicePlan,
  type LocalServicePreview, type LocalServiceResult,
} from './local-service.ts';

export {
  t,
  tRegistry,
  message,
  retranslate,
  setLocale,
  getLocale,
  detectSystemLocale,
  normaliseLocale,
  availableLocales,
  getCatalog,
  loadCatalogs,
  findLocalesDir,
  catalogSource,
  auditCatalogs,
  interpolate,
  hasKey,
  LOCALES,
  DEFAULT_LOCALE,
  type LocaleCode,
  type Message,
  type Catalog,
  type CatalogReport,
} from './i18n/index.ts';

export {
  findRegistryDir,
  loadRegistry,
  validateRegistry,
  engineById,
  loaderById,
  translatorById,
  loadersProviding,
  isNativeLoader,
  translatorsForEngine,
  variantOf,
  versionsForVariant,
  type RegistryIssue,
} from './registry/index.ts';

export {
  detectGame,
  scanLibrary,
  scanLibraryAsync,
  normalizeScanDepth,
  ScanCancelledError,
  ScanLimitError,
  listExecutables,
  isGameExecutableName,
  pickPrimaryExecutable,
  detectInstalledLoaders,
  detectInstalledTranslators,
  detectInstalledFontBundles,
  localiseProfile,
  type DetectOptions,
  type ScanOptions,
  type ScanProgress,
} from './detect/index.ts';

export { evaluateRule, scoreEngine, rankEngines } from './detect/rules.ts';
export { createLibraryDiscovery } from './library/discovery.ts';
export { runProbes, type ProbeContext, type ProbeResult } from './detect/probes.ts';
export { inspectXUnityPaths, xunityLayouts, xunityTarget, xunityEditChoices, xunityPathRevision,
  canApplyXUnityFont, type XUnityPathReview, type XUnityPathStatus } from './config/xunity-paths.ts';
export { inspectXUnityRecovery, planXUnityRecovery, resolveXUnityRecovery, type XUnityRecoveryReview,
  type XUnityRecoveryPlan, type XUnityRecoveryChoice } from './config/xunity-recovery.ts';

export {
  readGameConfig,
  configWriteRevision,
  isXUnityEditSetting,
  compareXUnityPaths,
  readReviewedIni,
  repairGameConfig,
  planConfigChanges,
  redactConfigPlan,
  writeGameConfig,
  restoreConfigBackup,
  detectTranslatorVersion,
  findConfigPath,
  loadConfigSchemas,
  resolveMapping,
  providerById,
  settingById,
  type ConfigSchema,
  type GameConfig,
  type ConfigChange,
  type ConfigPlan,
  type PublicConfigPlan,
  type ConfigValue,
  type ProviderDef,
  type SettingDef,
  type ValidationIssue,
  type DetectedTranslatorVersion,
} from './config/index.ts';

export {
  resolvePlans,
  summarisePlans,
  pickFontBundle,
  recommendGameFont,
  resolveFontPlan,
  RULE_PREDICATES,
  type RulePredicate,
} from './resolve/index.ts';

export {
  auditGame,
  auditLibrary,
  summariseAudit,
  type AuditIssue,
  type AuditOptions,
  type GameAudit,
  type AuditSummary,
} from './audit/index.ts';

export {
  collectTranslatorEvidence,
  readReceiptEvidence,
  type EvidenceOptions,
  type ReceiptEvidence,
} from './health/index.ts';

export {
  downloadAsset,
  resolveAssetUrl,
  latestReleaseTag,
  sha256,
  defaultDataDir,
  defaultCacheDir,
  defaultToolsDir,
  type DownloadOptions,
  type DownloadProgressEvent,
  type DownloadResult,
} from './install/download.ts';

export { extract7z, find7zExtractor, findExtractedEntry, type Extractor } from './install/sevenzip.ts';
export { extractZip, readZipEntries, readEntryData, safeJoin, type ZipEntry } from './install/unzip.ts';

export {
  FileTransaction,
  withTransaction,
  type RollbackFailure,
  type RollbackResult,
  type TransactionOptions,
} from './install/transaction.ts';

export {
  applyPlan,
  normaliseReceipt,
  writeReceipt,
  readReceipts,
  uninstallReceipt,
  isSafeReceiptComponentId,
  RECEIPT_DIR,
  BACKUP_DIR,
  type ApplyOptions,
  type ApplyProgress,
  type ApplyProgressPhase,
  type ApplyResult,
  type ApplyRollbackFailure,
  type UninstallResult,
  type UninstallOptions,
} from './install/apply.ts';

export {
  listMods,
  modHosts,
  selectModHost,
  setModEnabled,
  installModFromFile,
  parsePluginsJs,
  setPluginStatus,
  appendPlugin,
  type ModEntry,
  type ModHost,
  type ModLayout,
} from './mods/index.ts';

export { readSafeRemovalReceipts } from './install/receipt-guard.ts';
export { prepareRemovalBatch, type RemovalBatchResult, type RemovalStop, type RemovalItem } from './install/removal-batch.ts';
export { reviewModRemovalCopies, type ModRemovalReview, type ModRecoveryFolder, type ModRecoveryIssue } from './install/mod-recovery-review.ts';
export {
  reviewModRemovalProgress, reviewModRemovalState, prepareModRemovalPreview,
  type ModRemovalProgress, type ModRemovalPreview, type ModRemovalState,
} from './install/mod-removal-progress.ts';
export { runModProfiles } from './mods/profiles.ts';
export {
  reviewModInstallations, resolveModInstallation, type ModInstallationReview, type ModInstallationItem,
} from './mods/installations.ts';
export { requireNoModSwitch } from './mods/switch-guard.ts';
export {
  pendingGameOperation, pendingOperationKey, pendingRecoveryPriority, requireNoPendingGameOperation, type PendingGameOperation,
} from './install/pending-operation.ts';
export * from './security-scanner.ts';
export type * from './mods/profile-types.ts';

export {
  loadConfig,
  LauncherConfigRecoveryError,
  recoverLauncherConfig,
  saveConfig,
  addRoot,
  removeRoot,
  loadLibrary,
  saveLibrary,
  refreshLibrary,
  refreshLibraryGame,
  findGames,
  resolveGameArg,
  libraryStats,
  configPath,
  libraryPath,
  type LauncherConfig,
  type LibraryIndex,
  type RefreshLibraryGameOptions,
  type RefreshLibraryGameResult,
  type LibraryStats,
} from './library/index.ts';

export { FsProbe, matchesGlob, globToRegExp, dirSize, ensureDir, pathExists } from './util/fsx.ts';
export { compareVersions, parseVersion, gte, lt, satisfiesRange, unityMajor } from './util/version.ts';
export { peArch, peArchFromBuffer, peVersionString } from './util/pe.ts';
export { parseIni, applyIni, type IniData } from './util/ini.ts';
export { createLogger, silentLogger, type Logger, type LogLevel } from './util/log.ts';
export { readOcrLink, writeOcrLink, OcrLinkError, type OcrLinkSnapshot } from './ocr-links.ts';
