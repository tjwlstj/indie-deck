import fs from 'node:fs';
import crypto from 'node:crypto';
import path from 'node:path';
import process from 'node:process';
import { extractFile, listPackage } from '@electron/asar';
import yaml from 'js-yaml';
import { assertInstallerMetadata } from './check-release-assets.mjs';

const archive = path.resolve(
  process.argv.slice(2).find((arg) => arg !== '--runtime-only') ?? path.join('release', 'win-unpacked', 'resources', 'app.asar'),
);

if (!fs.existsSync(archive)) {
  console.error(`[package] missing packaged ASAR: ${archive}`);
  process.exit(1);
}

const required = [
  '\\packages\\desktop\\dist\\main.js',
  '\\packages\\desktop\\dist\\operations.js',
  '\\packages\\desktop\\dist\\receipt-guard.js',
  '\\packages\\desktop\\dist\\font-guard.js',
  '\\packages\\desktop\\dist\\deepl-vault.js',
  '\\packages\\desktop\\dist\\deepl-game.js',
  '\\packages\\desktop\\renderer\\panels\\deepl.js',
  '\\packages\\desktop\\renderer\\deepl.css',
  '\\packages\\desktop\\dist\\font-diagnostics.js',
  '\\packages\\desktop\\dist\\mtool.js',
  '\\packages\\desktop\\dist\\translator-maintenance.js',
  '\\packages\\desktop\\dist\\translation-config-comparison.js',
  '\\packages\\desktop\\dist\\translation-config-history.js',
  '\\packages\\desktop\\dist\\translation-files.js',
  '\\packages\\desktop\\dist\\security-scanner.js',
  '\\packages\\desktop\\renderer\\panels\\mod-profiles.js',
  '\\packages\\desktop\\renderer\\mod-profiles.css',
  '\\packages\\desktop\\dist\\managed-child.js',
  '\\packages\\desktop\\dist\\managed-service.js',
  '\\packages\\desktop\\dist\\managed-service-windows.js',
  '\\packages\\desktop\\dist\\ocr-tools.js',
  '\\packages\\desktop\\renderer\\panels\\ocr.js',
  '\\packages\\desktop\\renderer\\ocr.css',
  '\\node_modules\\@indiedeck\\core\\dist\\ocr-launch.js',
  '\\node_modules\\@indiedeck\\core\\dist\\ocr-links.js',
  '\\node_modules\\@indiedeck\\core\\dist\\util\\launch-file.js',
  '\\node_modules\\@indiedeck\\core\\dist\\util\\game-record.js',
  '\\node_modules\\@indiedeck\\core\\dist\\security-scanner.js',
  '\\node_modules\\@indiedeck\\core\\dist\\mods\\profile-switch.js',
  '\\node_modules\\@indiedeck\\core\\dist\\mods\\switch-journal.js',
  '\\node_modules\\@indiedeck\\core\\dist\\mods\\switch-guard.js',
  '\\node_modules\\@indiedeck\\core\\dist\\install\\mod-removal.js',
  '\\packages\\desktop\\dist\\security-controller.js',
  '\\packages\\desktop\\dist\\security-launch-policy.js',
  '\\packages\\desktop\\dist\\launch-diagnostics.js',
  '\\packages\\desktop\\dist\\launch-target-guard.js',
  '\\packages\\desktop\\dist\\owned-game-sessions.js',
  '\\packages\\desktop\\dist\\gaming-entry.js',
  '\\packages\\desktop\\dist\\gaming-preferences.js',
  '\\packages\\desktop\\dist\\library-preferences.js',
  '\\packages\\desktop\\dist\\browser-security.js',
  '\\packages\\desktop\\dist\\process-environment.js',
  '\\packages\\desktop\\dist\\game-archives.js',
  '\\packages\\desktop\\dist\\game-installations.js',
  '\\packages\\desktop\\dist\\store-connections.js',
  '\\packages\\desktop\\dist\\store-artwork.js',
  '\\packages\\desktop\\dist\\browser-companion-export.js',
  '\\packages\\desktop\\dist\\launcher-updates.js',
  '\\packages\\desktop\\dist\\library-roots.js',
  '\\packages\\desktop\\dist\\library-scan.js',
  '\\packages\\desktop\\dist\\thumbnails.js',
  '\\packages\\desktop\\dist\\gog-search-authority.js',
  '\\packages\\desktop\\dist\\thumbnail-preferences.js',
  '\\packages\\desktop\\dist\\manual-thumbnails.js',
  '\\packages\\desktop\\preload.cjs',
  '\\packages\\desktop\\renderer\\index.html',
  '\\packages\\desktop\\renderer\\state-model.js',
  '\\packages\\desktop\\renderer\\font-options.js',
  '\\packages\\desktop\\renderer\\status-model.js',
  '\\packages\\desktop\\renderer\\status.css',
  '\\packages\\desktop\\renderer\\translation-files.js',
  '\\packages\\desktop\\renderer\\mtool-model.js',
  '\\packages\\desktop\\renderer\\panels\\mtool.js',
  '\\packages\\desktop\\renderer\\maintenance-model.js',
  '\\packages\\desktop\\renderer\\config-model.js',
  '\\packages\\desktop\\renderer\\security-model.js',
  '\\packages\\desktop\\renderer\\panels\\security.js',
  '\\packages\\desktop\\renderer\\panels\\diagnostics.js',
  '\\packages\\desktop\\renderer\\gaming-mode.js',
  '\\packages\\desktop\\renderer\\panels\\gaming.js',
  '\\packages\\desktop\\renderer\\library-preferences.js',
  '\\packages\\desktop\\renderer\\archive-model.js',
  '\\packages\\desktop\\renderer\\update-model.js',
  '\\packages\\desktop\\renderer\\scan-model.js',
  '\\packages\\desktop\\renderer\\thumbnail.js',
  '\\packages\\desktop\\renderer\\thumbnail-model.js',
  '\\packages\\desktop\\renderer\\thumbnail-controls.js',
  '\\packages\\desktop\\renderer\\thumbnail-preview.js',
  '\\packages\\desktop\\renderer\\panels\\maintenance.js',
  '\\packages\\desktop\\renderer\\panels\\archives.js',
  '\\packages\\desktop\\renderer\\panels\\stores.js',
  '\\packages\\desktop\\renderer\\store-model.js',
  '\\packages\\desktop\\renderer\\panels\\updates.js',
  '\\node_modules\\@indiedeck\\core\\dist\\index.js',
  '\\node_modules\\@indiedeck\\core\\dist\\config\\index.js',
  '\\node_modules\\@indiedeck\\core\\dist\\install\\network-policy.js',
  '\\node_modules\\@indiedeck\\core\\dist\\install\\download.js',
  '\\node_modules\\@indiedeck\\core\\dist\\install\\sevenzip.js',
  '\\node_modules\\@indiedeck\\core\\dist\\install\\unzip.js',
  '\\node_modules\\@indiedeck\\core\\dist\\install\\transaction.js',
  '\\node_modules\\@indiedeck\\core\\dist\\mods\\index.js',
  '\\node_modules\\@indiedeck\\core\\dist\\detect\\rules.js',
  '\\node_modules\\@indiedeck\\core\\dist\\util\\fsx.js',
  '\\node_modules\\electron-updater\\out\\main.js',
  '\\registry\\engines.json',
  '\\registry\\configs\\xunity-autotranslator.json',
  '\\locales\\en.json',
  '\\locales\\ko.json',
  ...['manifest.json', 'manifest.firefox.json', 'store-link.js', 'artwork.js', 'popup-controller.js', 'popup.js', 'popup.html', 'popup.css',
    'browser-api.js', 'auto-panel-settings.js', 'background.js', 'panel-loader.js', 'page-panel.js', 'README.md']
    .map((name) => `\\extensions\\browser-companion\\${name}`),
];

let contents;
try {
  contents = new Set(listPackage(archive, {}));
} catch (error) {
  console.error(`[package] could not inspect ${archive}: ${error.message}`);
  process.exit(1);
}

const missing = required.filter((entry) => !contents.has(entry));
if (missing.length > 0) {
  for (const entry of missing) console.error(`[package] missing ${entry}`);
  process.exit(1);
}

console.log(`[package] ${required.length} required runtime entries found in ${archive}`);

const currentRuntime = [
  ['packages/desktop/dist/main.js', 'packages/desktop/dist/main.js'],
  ['packages/desktop/dist/operations.js', 'packages/desktop/dist/operations.js'],
  ['packages/desktop/dist/receipt-guard.js', 'packages/desktop/dist/receipt-guard.js'],
  ['packages/desktop/dist/translator-maintenance.js', 'packages/desktop/dist/translator-maintenance.js'],
  ['packages/desktop/dist/translation-config-comparison.js', 'packages/desktop/dist/translation-config-comparison.js'],
  ['packages/desktop/dist/translation-config-history.js', 'packages/desktop/dist/translation-config-history.js'],
  ['packages/desktop/dist/translation-files.js', 'packages/desktop/dist/translation-files.js'],
  ['packages/desktop/dist/security-scanner.js', 'packages/desktop/dist/security-scanner.js'],
  ['packages/desktop/renderer/panels/mod-profiles.js', 'packages/desktop/renderer/panels/mod-profiles.js'],
  ['packages/desktop/renderer/mod-profiles.css', 'packages/desktop/renderer/mod-profiles.css'],
  ['packages/desktop/dist/managed-child.js', 'packages/desktop/dist/managed-child.js'],
  ['packages/desktop/dist/managed-service.js', 'packages/desktop/dist/managed-service.js'],
  ['packages/desktop/dist/managed-service-windows.js', 'packages/desktop/dist/managed-service-windows.js'],
  ['packages/desktop/dist/ocr-tools.js', 'packages/desktop/dist/ocr-tools.js'],
  ['packages/desktop/renderer/panels/ocr.js', 'packages/desktop/renderer/panels/ocr.js'],
  ['packages/desktop/renderer/ocr.css', 'packages/desktop/renderer/ocr.css'],
  ['node_modules/@indiedeck/core/dist/ocr-launch.js', 'packages/core/dist/ocr-launch.js'],
  ['node_modules/@indiedeck/core/dist/ocr-links.js', 'packages/core/dist/ocr-links.js'],
  ['node_modules/@indiedeck/core/dist/util/launch-file.js', 'packages/core/dist/util/launch-file.js'],
  ['node_modules/@indiedeck/core/dist/util/game-record.js', 'packages/core/dist/util/game-record.js'],
  ['node_modules/@indiedeck/core/dist/security-scanner.js', 'packages/core/dist/security-scanner.js'],
  ['node_modules/@indiedeck/core/dist/mods/profile-switch.js', 'packages/core/dist/mods/profile-switch.js'],
  ['node_modules/@indiedeck/core/dist/mods/switch-journal.js', 'packages/core/dist/mods/switch-journal.js'],
  ['node_modules/@indiedeck/core/dist/mods/switch-guard.js', 'packages/core/dist/mods/switch-guard.js'],
  ['node_modules/@indiedeck/core/dist/install/mod-removal.js', 'packages/core/dist/install/mod-removal.js'],
  ['packages/desktop/dist/security-controller.js', 'packages/desktop/dist/security-controller.js'],
  ['packages/desktop/dist/security-launch-policy.js', 'packages/desktop/dist/security-launch-policy.js'],
  ['packages/desktop/dist/launch-diagnostics.js', 'packages/desktop/dist/launch-diagnostics.js'],
  ['packages/desktop/dist/launch-target-guard.js', 'packages/desktop/dist/launch-target-guard.js'],
  ['packages/desktop/dist/owned-game-sessions.js', 'packages/desktop/dist/owned-game-sessions.js'],
  ['packages/desktop/dist/gaming-entry.js', 'packages/desktop/dist/gaming-entry.js'],
  ['packages/desktop/dist/gaming-preferences.js', 'packages/desktop/dist/gaming-preferences.js'],
  ['packages/desktop/dist/library-preferences.js', 'packages/desktop/dist/library-preferences.js'],
  ['packages/desktop/dist/browser-security.js', 'packages/desktop/dist/browser-security.js'],
  ['packages/desktop/dist/process-environment.js', 'packages/desktop/dist/process-environment.js'],
  ['packages/desktop/dist/game-archives.js', 'packages/desktop/dist/game-archives.js'],
  ['packages/desktop/dist/game-installations.js', 'packages/desktop/dist/game-installations.js'],
  ['packages/desktop/dist/store-connections.js', 'packages/desktop/dist/store-connections.js'],
  ['packages/desktop/dist/store-artwork.js', 'packages/desktop/dist/store-artwork.js'],
  ['packages/desktop/dist/browser-companion-export.js', 'packages/desktop/dist/browser-companion-export.js'],
  ['packages/desktop/dist/launcher-updates.js', 'packages/desktop/dist/launcher-updates.js'],
  ['packages/desktop/dist/library-roots.js', 'packages/desktop/dist/library-roots.js'],
  ['packages/desktop/dist/library-scan.js', 'packages/desktop/dist/library-scan.js'],
  ['packages/desktop/dist/thumbnails.js', 'packages/desktop/dist/thumbnails.js'],
  ['packages/desktop/dist/gog-search-authority.js', 'packages/desktop/dist/gog-search-authority.js'],
  ['packages/desktop/dist/thumbnail-preferences.js', 'packages/desktop/dist/thumbnail-preferences.js'],
  ['packages/desktop/dist/manual-thumbnails.js', 'packages/desktop/dist/manual-thumbnails.js'],
  ['packages/desktop/dist/font-guard.js', 'packages/desktop/dist/font-guard.js'],
  ['packages/desktop/dist/deepl-vault.js', 'packages/desktop/dist/deepl-vault.js'],
  ['packages/desktop/dist/deepl-game.js', 'packages/desktop/dist/deepl-game.js'],
  ['packages/desktop/renderer/panels/deepl.js', 'packages/desktop/renderer/panels/deepl.js'],
  ['packages/desktop/renderer/deepl.css', 'packages/desktop/renderer/deepl.css'],
  ['packages/desktop/dist/font-diagnostics.js', 'packages/desktop/dist/font-diagnostics.js'],
  ['packages/desktop/dist/mtool.js', 'packages/desktop/dist/mtool.js'],
  ['packages/desktop/preload.cjs', 'packages/desktop/preload.cjs'],
  ['packages/desktop/renderer/panels/settings.js', 'packages/desktop/renderer/panels/settings.js'],
  ['packages/desktop/renderer/app.js', 'packages/desktop/renderer/app.js'],
  ['packages/desktop/renderer/dom.js', 'packages/desktop/renderer/dom.js'],
  ['packages/desktop/renderer/state-model.js', 'packages/desktop/renderer/state-model.js'],
  ['packages/desktop/renderer/store.js', 'packages/desktop/renderer/store.js'],
  ['packages/desktop/renderer/index.html', 'packages/desktop/renderer/index.html'],
  ['packages/desktop/renderer/style.css', 'packages/desktop/renderer/style.css'],
  ['packages/desktop/renderer/panels/index.js', 'packages/desktop/renderer/panels/index.js'],
  ['packages/desktop/renderer/panels/detail.js', 'packages/desktop/renderer/panels/detail.js'],
  ['packages/desktop/renderer/font-options.js', 'packages/desktop/renderer/font-options.js'],
  ['packages/desktop/renderer/status-model.js', 'packages/desktop/renderer/status-model.js'],
  ['packages/desktop/renderer/status.css', 'packages/desktop/renderer/status.css'],
  ['packages/desktop/renderer/translation-files.js', 'packages/desktop/renderer/translation-files.js'],
  ['packages/desktop/renderer/mtool-model.js', 'packages/desktop/renderer/mtool-model.js'],
  ['packages/desktop/renderer/panels/mtool.js', 'packages/desktop/renderer/panels/mtool.js'],
  ['packages/desktop/renderer/maintenance-model.js', 'packages/desktop/renderer/maintenance-model.js'],
  ['packages/desktop/renderer/archive-model.js', 'packages/desktop/renderer/archive-model.js'],
  ['packages/desktop/renderer/update-model.js', 'packages/desktop/renderer/update-model.js'],
  ['packages/desktop/renderer/scan-model.js', 'packages/desktop/renderer/scan-model.js'],
  ['packages/desktop/renderer/thumbnail.js', 'packages/desktop/renderer/thumbnail.js'],
  ['packages/desktop/renderer/thumbnail-model.js', 'packages/desktop/renderer/thumbnail-model.js'],
  ['packages/desktop/renderer/thumbnail-controls.js', 'packages/desktop/renderer/thumbnail-controls.js'],
  ['packages/desktop/renderer/thumbnail-preview.js', 'packages/desktop/renderer/thumbnail-preview.js'],
  ['packages/desktop/renderer/panels/maintenance.js', 'packages/desktop/renderer/panels/maintenance.js'],
  ['packages/desktop/renderer/config-model.js', 'packages/desktop/renderer/config-model.js'],
  ['packages/desktop/renderer/security-model.js', 'packages/desktop/renderer/security-model.js'],
  ['packages/desktop/renderer/panels/security.js', 'packages/desktop/renderer/panels/security.js'],
  ['packages/desktop/renderer/panels/diagnostics.js', 'packages/desktop/renderer/panels/diagnostics.js'],
  ['packages/desktop/renderer/gaming-mode.js', 'packages/desktop/renderer/gaming-mode.js'],
  ['packages/desktop/renderer/panels/gaming.js', 'packages/desktop/renderer/panels/gaming.js'],
  ['packages/desktop/renderer/library-preferences.js', 'packages/desktop/renderer/library-preferences.js'],
  ['packages/desktop/renderer/panels/config.js', 'packages/desktop/renderer/panels/config.js'],
  ['packages/desktop/renderer/panels/archives.js', 'packages/desktop/renderer/panels/archives.js'],
  ['packages/desktop/renderer/panels/stores.js', 'packages/desktop/renderer/panels/stores.js'],
  ['packages/desktop/renderer/store-model.js', 'packages/desktop/renderer/store-model.js'],
  ['packages/desktop/renderer/panels/updates.js', 'packages/desktop/renderer/panels/updates.js'],
  ['packages/desktop/renderer/panels/library.js', 'packages/desktop/renderer/panels/library.js'],
  ['node_modules/@indiedeck/core/dist/detect/index.js', 'packages/core/dist/detect/index.js'],
  ['node_modules/@indiedeck/core/dist/index.js', 'packages/core/dist/index.js'],
  ['node_modules/@indiedeck/core/dist/config/index.js', 'packages/core/dist/config/index.js'],
  ['node_modules/@indiedeck/core/dist/install/network-policy.js', 'packages/core/dist/install/network-policy.js'],
  ['node_modules/@indiedeck/core/dist/install/download.js', 'packages/core/dist/install/download.js'],
  ['node_modules/@indiedeck/core/dist/install/sevenzip.js', 'packages/core/dist/install/sevenzip.js'],
  ['node_modules/@indiedeck/core/dist/install/unzip.js', 'packages/core/dist/install/unzip.js'],
  ['node_modules/@indiedeck/core/dist/install/transaction.js', 'packages/core/dist/install/transaction.js'],
  ['node_modules/@indiedeck/core/dist/mods/index.js', 'packages/core/dist/mods/index.js'],
  ['node_modules/@indiedeck/core/dist/detect/rules.js', 'packages/core/dist/detect/rules.js'],
  ['node_modules/@indiedeck/core/dist/util/fsx.js', 'packages/core/dist/util/fsx.js'],
  ['node_modules/@indiedeck/core/dist/resolve/index.js', 'packages/core/dist/resolve/index.js'],
  ['node_modules/@indiedeck/core/dist/install/apply.js', 'packages/core/dist/install/apply.js'],
  ['node_modules/@indiedeck/core/dist/health/index.js', 'packages/core/dist/health/index.js'],
  ['node_modules/@indiedeck/core/dist/audit/index.js', 'packages/core/dist/audit/index.js'],
  ['node_modules/@indiedeck/core/dist/library/config.js', 'packages/core/dist/library/config.js'],
  ['node_modules/@indiedeck/core/dist/library/index.js', 'packages/core/dist/library/index.js'],
  ['locales/en.json', 'locales/en.json'],
  ['locales/ko.json', 'locales/ko.json'],
  ['registry/translators.json', 'registry/translators.json'],
  ['registry/schema/translators.schema.json', 'registry/schema/translators.schema.json'],
  ['registry/compat.json', 'registry/compat.json'],
  ...['manifest.json', 'manifest.firefox.json', 'store-link.js', 'artwork.js', 'popup-controller.js', 'popup.js', 'popup.html', 'popup.css',
    'browser-api.js', 'auto-panel-settings.js', 'background.js', 'panel-loader.js', 'page-panel.js', 'README.md']
    .map((name) => [`extensions/browser-companion/${name}`, `extensions/browser-companion/${name}`]),
];
for (const [packagedPath, sourcePath] of currentRuntime) {
  const hash = (bytes) => crypto.createHash('sha256').update(bytes).digest('hex');
  if (hash(extractFile(archive, path.normalize(packagedPath))) !== hash(fs.readFileSync(sourcePath))) {
    console.error(`[package] stale runtime content: ${packagedPath}`);
    process.exit(1);
  }
}
console.log(`[package] ${currentRuntime.length} critical runtime files match the current build by SHA-256`);

const version = JSON.parse(
  fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8'),
).version;
const packagedVersion = JSON.parse(extractFile(archive, 'package.json').toString('utf8')).version;
if (packagedVersion !== version) {
  console.error(`[package] packaged version ${packagedVersion} does not match source version ${version}`);
  process.exit(1);
}
// Unpacked development previews have no installer/update metadata. This opt-in
// mode verifies only their runtime and version; release checks stay strict.
if (process.argv.includes('--runtime-only')) {
  console.log(`[package] runtime-only preview verified at ${version}; distribution/update metadata not checked`);
  process.exit(0);
}
const resourcesDir = path.dirname(archive);
const outputDir = path.dirname(path.dirname(resourcesDir));
const updateConfigPath = path.join(resourcesDir, 'app-update.yml');
const latestPath = path.join(outputDir, 'latest.yml');
const expectedArtifacts = [
  `IndieDeck-Setup-${version}-x64.exe`,
  `IndieDeck-Setup-${version}-x64.exe.blockmap`,
  `IndieDeck-Portable-${version}-x64.exe`,
];

for (const file of [updateConfigPath, latestPath, ...expectedArtifacts.map((name) => path.join(outputDir, name))]) {
  if (!fs.existsSync(file)) {
    console.error(`[package] missing updater/distribution file: ${file}`);
    process.exit(1);
  }
}

const installerName = expectedArtifacts[0];
const installerPath = path.join(outputDir, installerName);
const updateConfig = yaml.load(fs.readFileSync(updateConfigPath, 'utf8'));
if (
  !updateConfig ||
  updateConfig.provider !== 'github' ||
  updateConfig.owner !== 'tjwlstj' ||
  updateConfig.repo !== 'indie-deck' ||
  updateConfig.releaseType !== 'release'
) {
  console.error('[package] app-update.yml does not exactly target the stable tjwlstj/indie-deck GitHub channel');
  process.exit(1);
}

const installerSize = fs.statSync(installerPath).size;
const installerHash = crypto.createHash('sha512');
for await (const chunk of fs.createReadStream(installerPath)) installerHash.update(chunk);
const latest = yaml.load(fs.readFileSync(latestPath, 'utf8'));
try {
  assertInstallerMetadata(latest, version, installerName, installerSize, installerHash.digest('base64'));
} catch (error) {
  console.error('[package] ' + error.message);
  process.exit(1);
}

console.log(`[package] updater metadata targets the verified ${installerName} on GitHub Releases`);
