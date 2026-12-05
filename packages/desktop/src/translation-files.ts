import { constants, type Stats } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { lt, settingById, type GameProfile, type Registry } from '@indiedeck/core';
import { inspectLaunchDirectory, relativeExecutable } from './launch-target-guard.ts';

export interface TranslationFilesInfo {
  directory?: string;
  outputFile?: string;
  openFolder?: string;
  languageRoot?: string;
  directoryExists: boolean;
  folderAvailable: boolean;
  generatedAvailable: boolean;
  reason?: 'unsupported' | 'unsafe' | 'ambiguous';
}

interface Locations {
  info: TranslationFilesInfo;
  folder?: string;
  generated?: string;
  languageRoot?: string;
}

const translatorId = 'xunity-autotranslator';
// Upstream IPluginEnvironment.TranslationPath is also the base for OutputFile,
// even when the configured Directory is elsewhere. MelonMod and ReiPatcher
// share the default plugin environment layout.
const layouts = [
  { base: 'BepInEx', config: 'BepInEx/config/AutoTranslatorConfig.ini', variants: ['bepinex', 'bepinex-il2cpp'] },
  { base: 'AutoTranslator', config: 'AutoTranslator/Config.ini', variants: ['melonmod', 'melonmod-il2cpp', 'reipatcher'] },
  { base: 'Plugins', config: 'Plugins/AutoTranslatorConfig.ini', variants: ['ipa'] },
  { base: 'UnityInjector/Config', config: 'UnityInjector/Config/AutoTranslatorPlugin.ini', variants: ['unityinjector'] },
];
const unsafe = (): never => { throw new Error('Unverified translation path'); };
const asDisplay = (root: string, target: string) => path.relative(root, target).split(path.sep).join('/') || '.';

function component(part: string): void {
  if (!part || part.startsWith('.') || part.length > 255 || /[ .]$/.test(part) ||
      /[\u0000-\u001f\u007f<>:"|?*\\/{}]/u.test(part) ||
      /^(?:con|prn|aux|nul|clock\$|conin\$|conout\$|com[0-9¹²³]|lpt[0-9¹²³]) *(?:\.|$)/iu.test(part)) unsafe();
}

// Compare absolute paths lexically before making any filesystem queries.
// In particular, never probe a UNC path, another drive or a device namespace.
function inGamePath(root: string, registeredRoot: string, base: string, template: string, language: string, executable?: string): string {
  let value = template.replace(/\\/g, '/');
  if (value.includes('{GameExeName}')) {
    const file = relativeExecutable(executable);
    const name = path.parse(file).name;
    component(name);
    value = value.replaceAll('{GameExeName}', () => name);
  }
  if (/\{(?:Lang|lang)\}/.test(value)) {
    component(language);
    value = value.replace(/\{(?:Lang|lang)\}/g, () => language);
  }
  if (!value || value.length > 4096 || value.startsWith('//') || /%.*%|\$\(.*\)/.test(value) || value.split('/').includes('..') ||
      /^[A-Za-z]:(?!\/)/.test(value) || (process.platform === 'win32' && value.startsWith('/'))) unsafe();
  const absolute = path.isAbsolute(value);
  if (!absolute && path.win32.isAbsolute(value)) unsafe();
  const inside = (relative: string) => !path.isAbsolute(relative) && !/^\.\.(?:[\\/]|$)/.test(relative);
  let local = value;
  if (absolute) {
    local = path.relative(root, value);
    if (!inside(local)) local = path.relative(registeredRoot, value);
    if (!inside(local)) unsafe();
  }
  // Only literal '.' segments may be normalized without inspection.
  for (const part of local.split(/[\\/]/).filter(part => part && part !== '.')) component(part);
  return absolute ? path.resolve(root, local) : path.resolve(root, base, local);
}

async function statIfPresent(file: string): Promise<Stats | undefined> {
  try { return await fs.lstat(file); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
}

async function closestDirectory(root: string, destination: string): Promise<string> {
  const relative = path.relative(root, destination);
  if (path.isAbsolute(relative) || relative === '..' || relative.startsWith('..' + path.sep)) unsafe();
  let current = root;
  for (const part of relative.split(path.sep).filter(Boolean)) {
    const next = path.join(current, part);
    const entry = await statIfPresent(next);
    if (!entry) break;
    if (!entry.isDirectory() || entry.isSymbolicLink()) unsafe();
    current = next;
  }
  await inspectLaunchDirectory(current);
  const canon = await fs.realpath(current);
  // Also rejects Windows' short aliases for protected paths (e.g. .indiedeck).
  if (path.relative(current, canon) !== '') unsafe();
  return current;
}

async function regularFile(root: string, file: string): Promise<Stats | undefined> {
  const parent = path.dirname(file);
  if (await closestDirectory(root, parent) !== parent) return undefined;
  const stat = await statIfPresent(file);
  if (stat && (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1 ||
      path.relative(file, await fs.realpath(file)) !== '')) unsafe();
  return stat;
}

async function readConfig(root: string, file: string): Promise<string> {
  const entry = await regularFile(root, file);
  if (!entry) return '';
  if (entry.size > 1024 * 1024) unsafe();
  const handle = await fs.open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  const same = (s: Stats) => s.isFile() && s.nlink === 1 && s.ino === entry.ino && s.dev === entry.dev &&
    s.size === entry.size && s.mtimeMs === entry.mtimeMs && s.ctimeMs === entry.ctimeMs;
  try {
    if (!same(await handle.stat())) unsafe();
    const bytes = Buffer.alloc(entry.size + 1);
    const { bytesRead } = await handle.read(bytes, 0, bytes.length, 0);
    const final = await regularFile(root, file);
    if (bytesRead !== entry.size || !final || !same(final) || !same(await handle.stat())) unsafe();
    const encoding = bytes[0] === 0xff && bytes[1] === 0xfe ? 'utf-16le'
      : bytes[0] === 0xfe && bytes[1] === 0xff ? 'utf-16be' : 'utf-8';
    const text = new TextDecoder(encoding, { fatal: true }).decode(bytes.subarray(0, bytesRead));
    if (text.includes('\0')) unsafe();
    return text;
  } finally { await handle.close(); }
}

// ExIni values retain inline semicolons and spaces following '='. Section/key
// names are case-sensitive and repeated keys update the preceding value. Only
// retain the four settings used here; the INI can also hold provider secrets.
function fileSettings(text: string): Map<string, string> {
  const wanted = new Set(['General.Language', 'Files.Directory', 'Files.OutputFile', 'Migrations.Tag']);
  const values = new Map<string, string>();
  let section = '';
  for (const raw of text.split('\n')) {
    const line = raw.trim();
    const header = /^\[([\p{L}\p{M}\p{N}\p{Pc}\s]+)\]$/u.exec(line);
    if (header) { section = header[1]!; continue; }
    const equals = line.indexOf('=');
    if (equals < 1) continue;
    const key = section + '.' + line.slice(0, equals);
    if (wanted.has(key)) values.set(key, line.slice(equals + 1));
  }
  return values;
}

function unavailable(reason: NonNullable<TranslationFilesInfo['reason']>): Locations {
  return { info: { directoryExists: false, folderAvailable: false, generatedAvailable: false, reason } };
}

export async function resolveTranslationFiles(
  profile: GameProfile, registry: Registry, executable: string | null | undefined = profile.executable,
): Promise<Locations> {
  const schema = registry.configSchemas.get(translatorId);
  if (profile.engineId !== 'unity' || !schema) return unavailable('unsupported');
  try {
    await inspectLaunchDirectory(profile.path);
    // A registered Windows game root may use a valid DOS short name. Perform
    // all descendant checks from its physical path so an alias in the root
    // doesn't look like an alias for a protected component inside the game.
    const registeredRoot = path.resolve(profile.path);
    const root = await fs.realpath(registeredRoot);
    if (root === path.parse(root).root) return unavailable('unsafe');
    await inspectLaunchDirectory(root);
    const installed = profile.installedTranslators.filter(t => t.translatorId === translatorId);
    const translator = registry.translators.find(t => t.id === translatorId);
    const markers = new Set(installed.flatMap(t => t.markers.map(p => p.replace(/\\/g, '/').toLowerCase())));
    let matches = layouts.filter(layout => installed.some(t => layout.variants.includes(t.variantId ?? '')) ||
      translator?.variants.some(v => layout.variants.includes(v.id) && v.payloadPaths?.some(p => markers.has(p.toLowerCase()))));
    if (!installed.length) {
      // Cleanup can intentionally preserve translations. Inspect only the
      // documented config and default folder of each layout, never crawl a game.
      matches = [];
      for (const layout of layouts) {
        const directory = path.join(root, layout.base, 'Translation');
        if (await regularFile(root, path.join(root, layout.config)) || await closestDirectory(root, directory) === directory) matches.push(layout);
      }
    }
    if (!matches.length) return unavailable('unsupported');
    if (matches.length !== 1) return unavailable('ambiguous');
    const layout = matches[0]!;
    const ini = fileSettings(await readConfig(root, path.join(root, layout.config)));
    const language = ini.get('General.Language') ?? settingById(schema, 'xunity.targetLanguage')?.default ?? 'en';
    const version = installed[0]?.version ?? ini.get('Migrations.Tag');
    const oldDefaults = version && /^\d+\.\d+(?:\.\d+){0,2}$/.test(version) && lt(version, '4.5.0');
    const directoryDefault = oldDefaults ? 'Translation' : settingById(schema, 'xunity.translationDirectory')?.default;
    const outputDefault = oldDefaults ? 'Translation/_AutoGeneratedTranslations.{lang}.txt' : settingById(schema, 'xunity.outputFile')?.default;
    const resolve = (template: string) => inGamePath(root, registeredRoot, layout.base, template, language, executable ?? undefined);
    const directory = ini.get('Files.Directory') ?? directoryDefault ?? unsafe();
    const output = ini.get('Files.OutputFile') ?? outputDefault ?? unsafe();
    const destination = resolve(directory), file = resolve(output);
    // Only select a regular file; shell shortcuts and shell namespace items
    // may redirect Explorer to another location.
    if (file === root || /[\\/]$/.test(output) ||
        /\.(?:lnk|url|website|scf|library-ms|search-ms|searchconnector-ms|appref-ms|settingcontent-ms|desklink|mydocs)$/i.test(file)) unsafe();
    const folder = await closestDirectory(root, destination);
    const generated = await regularFile(root, file) ? file : undefined;
    const info: TranslationFilesInfo = {
      directory: asDisplay(root, destination), openFolder: asDisplay(root, folder), outputFile: asDisplay(root, file),
      directoryExists: folder === destination, folderAvailable: true, generatedAvailable: Boolean(generated),
    };
    const registeredPath = (file: string) => path.join(registeredRoot, path.relative(root, file));
    const result: Locations = { info, folder: registeredPath(folder), generated: generated && registeredPath(generated) };
    // Existing sibling languages remain reachable after changing Language.
    const languageTemplate = /\{(?:Lang|lang)\}/.test(directory) ? directory : output;
    const prefix = languageTemplate.match(/^(.*?)(?:^|[\\/])[^\\/]*\{(?:Lang|lang)\}/)?.[1];
    if (prefix !== undefined) {
      const parent = resolve(prefix || '.');
      if (parent !== folder && await closestDirectory(root, parent) === parent) {
        result.languageRoot = registeredPath(parent);
        info.languageRoot = asDisplay(root, parent);
      }
    }
    await inspectLaunchDirectory(registeredRoot);
    if (path.relative(root, await fs.realpath(registeredRoot)) !== '') return unavailable('unsafe');
    return result;
  } catch { return unavailable('unsafe'); }
}
