import { createHash } from 'node:crypto';
import { constants, type Stats } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { compareVersions, type FontRecommendation, type GameConfig, type GameProfile } from '@indiedeck/core';
import { inspectLaunchDirectory } from './launch-target-guard.ts';

/** Only these coarse observations cross IPC. Neither bytes nor names from a
 * game's configuration, files, receipts or logs are part of the result. */
export interface FontDiagnostics {
  engine: 'unity' | 'rpgmaker-mv' | 'rpgmaker-mz' | 'renpy' | 'godot' | 'unreal' | 'unsupported';
  integrity: 'not-applicable' | 'missing' | 'unverified' | 'receipt-match' | 'mismatch' | 'unsafe';
  fallback: 'unknown' | 'unset' | 'recommended' | 'custom';
  override: boolean;
  runtime: 'unknown' | 'stale' | 'loaded' | 'failed' | 'unity6-interop';
  hasFontFiles: boolean;
  hasFontConfig: boolean;
  limited: boolean;
}

const XUNITY = 'xunity-autotranslator';
const INI = 'BepInEx/config/AutoTranslatorConfig.ini';
const CORE_DLLS = [
  'BepInEx/plugins/XUnity.AutoTranslator/XUnity.AutoTranslator.Plugin.Core.dll',
  'BepInEx/plugins/XUnity.AutoTranslator.Plugin.Core.dll',
  'BepInEx/plugins/XUnity.AutoTranslator/XUnity.AutoTranslator.dll',
];
const MAX_TEXT = 512 * 1024;
const MAX_BUNDLE = 64 * 1024 * 1024;
const MAX_LOG_AGE = 7 * 24 * 60 * 60 * 1000;
const TIME_SLOP = 2000;
const key = (s: string) => process.platform === 'win32' ? s.toLowerCase() : s;
const regular = (s: Stats) => s.isFile() && !s.isSymbolicLink() && s.nlink === 1;
const unchanged = (a: Stats, b: Stats) => regular(b) && a.dev === b.dev && a.ino === b.ino &&
  a.size === b.size && a.mtimeMs === b.mtimeMs && a.ctimeMs === b.ctimeMs;
const safeName = (s: string) => s.length > 0 && s.length <= 255 && s !== '.' && s !== '..' &&
  !/[\x00-\x1f\x7f<>:"|?*\\/]|[ .]$|\.asar$/i.test(s) &&
  !/^(?:con|prn|aux|nul|clock\$|conin\$|conout\$|com[0-9¹²³]|lpt[0-9¹²³]) *(?:\.|$)/iu.test(s);

interface Observation { mtime: number; size: number; text?: string; sha256?: string }

/** Single-use budgets. Probe only known locations, never a path read from a
 * log, receipt, user font setting or script. Missing optional files are normal. */
class Probe {
  root: string;
  limited = false;
  files = 16;
  entries = 192;

  constructor(root: string) { this.root = root; }

  private async directory(relative: string) {
    let current = this.root;
    for (const name of relative ? relative.split('/') : []) {
      if (!safeName(name)) throw new Error('Invalid directory');
      current = path.join(current, name);
      const entry = await fs.lstat(current);
      if (!entry.isDirectory() || entry.isSymbolicLink()) throw new Error('Linked directory');
    }
    return current;
  }

  // undefined = absent, null = could not safely check.
  async file(relative: string, mode: 'stat' | 'text' | 'hash' = 'stat'): Promise<Observation | undefined | null> {
    const parts = relative.split('/');
    const name = parts.pop()!;
    let found = false;
    try {
      if (!safeName(name) || --this.files < 0) throw new Error('Invalid file or limit exceeded');
      const parent = parts.join('/');
      const file = path.join(await this.directory(parent), name);
      const before = await fs.lstat(file);
      found = true;
      if (!regular(before)) throw new Error('Unsafe file');
      const observation: Observation = { size: before.size, mtime: before.mtimeMs };
      if (mode === 'stat') return observation;
      if (before.size > (mode === 'hash' ? MAX_BUNDLE : MAX_TEXT)) {
        this.limited = true;
        return observation;
      }
      const handle = await fs.open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
      try {
        if (!unchanged(before, await handle.stat())) throw new Error('File changed');
        await inspectLaunchDirectory(path.dirname(file));
        const digest = mode === 'hash' ? createHash('sha256') : undefined;
        const buffer = Buffer.alloc(digest ? Math.min(256 * 1024, before.size) : before.size);
        for (let offset = 0; offset < before.size;) {
          const length = Math.min(before.size - offset, buffer.length);
          const { bytesRead } = await handle.read(buffer, digest ? 0 : offset, length, offset);
          if (!bytesRead) throw new Error('Short read');
          digest?.update(buffer.subarray(0, bytesRead));
          offset += bytesRead;
        }
        await inspectLaunchDirectory(path.dirname(file));
        if (!unchanged(before, await handle.stat()) || !unchanged(before, await fs.lstat(file))) throw new Error('Changed file');
        if (digest) observation.sha256 = digest.digest('hex');
        else observation.text = new TextDecoder('utf-8', { fatal: true }).decode(buffer);
        return observation;
      } finally { await handle.close(); }
    } catch (error) {
      if (!found && (error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
      this.limited = true;
      return null;
    }
  }

  async list(relative: string, directories = false) {
    const names: string[] = [];
    try {
      const folder = await this.directory(relative);
      const dir = await fs.opendir(folder, { bufferSize: 8 });
      let remaining = 96;
      for await (const item of dir) {
        if (--remaining < 0 || --this.entries < 0) { this.limited = true; break; }
        if (item.isSymbolicLink() || !safeName(item.name)) { this.limited = true; continue; }
        if (directories ? item.isDirectory() : item.isFile()) names.push(item.name);
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') this.limited = true;
    }
    return names;
  }
}

// A receipt is local history, not a trusted upstream checksum. Only consult
// the two exact storage names which can own the selected atlas in applyPlan.
async function receiptHash(probe: Probe, id: string, file: string): Promise<string | undefined> {
  let expected: string | undefined;
  for (const [kind, component] of [['font', id], ['translator', XUNITY]] as const) {
    const receipt = await probe.file('.indiedeck/receipts/' + kind + '-' + component + '.json', 'text');
    if (receipt === undefined) continue;
    try {
      const raw = JSON.parse(receipt?.text ?? '');
      if (raw?.schemaVersion !== 2 || raw.kind !== kind || raw.componentId !== component ||
          typeof raw.id !== 'string' || !raw.id || typeof raw.version !== 'string' || !raw.version ||
          typeof raw.gamePath !== 'string' || !path.isAbsolute(raw.gamePath) ||
          key(path.resolve(raw.gamePath)) !== key(path.resolve(probe.root)) ||
          typeof raw.installedAt !== 'string' || !Number.isFinite(Date.parse(raw.installedAt)) ||
          !Array.isArray(raw.entries) || raw.entries.length > 2048) throw new Error('Invalid receipt');
      for (const entry of raw.entries) {
        if (typeof entry?.path !== 'string') throw new Error('Invalid receipt entry');
        if (key(entry.path) !== key(file)) continue;
        if (expected || !['create', 'modify'].includes(entry.operation) ||
            typeof entry.sha256 !== 'string' || !/^[\da-f]{64}$/i.test(entry.sha256)) throw new Error('Ambiguous digest');
        expected = entry.sha256.toLowerCase();
      }
    } catch { probe.limited = true; return undefined; }
  }
  return expected;
}

async function bundleState(probe: Probe, result: FontDiagnostics, bundle: NonNullable<FontRecommendation['bundle']>) {
  if (![bundle.id, bundle.file].every(name => /^[\w-]{1,128}$/.test(name) && safeName(name))) {
    result.integrity = 'unsafe';
    probe.limited = true;
    return;
  }
  const expected = await receiptHash(probe, bundle.id, bundle.file);
  const file = await probe.file(bundle.file, expected ? 'hash' : 'stat');
  if (file === undefined) result.integrity = 'missing';
  else if (!file?.size) result.integrity = 'unsafe';
  else {
    result.hasFontFiles = true;
    result.integrity = !file.sha256 ? 'unverified' : file.sha256 === expected ? 'receipt-match' : 'mismatch';
    return file.mtime;
  }
}

const xunityLine = /^\[(?:Info|Message|Warning|Error|Debug)\s*:\s*XUnity\.AutoTranslator\]\s*(.*)$/i;
const sessionStart = /^\[(?:Message|Info)\s*:\s*(?:Preloader|BepInEx)\]\s*BepInEx\s+\d/i;
const translatorStart = /^\[Info\s*:\s*BepInEx\]\s*Loading \[XUnity Auto Translator ([^\]]+)\]/i;
const unityStart = /^\[Info\s*:\s*BepInEx\]\s*Running under Unity\s+(\S+)/i;
const namedResult = /^(Loaded fallback font for TextMesh Pro|Could not load fallback font for TextMesh Pro|An error occurred while loading text mesh pro fallback font):\s*(.+)$/i;
const loaderError = /^An error occurred while loading text mesh pro fallback font\.\s*(?:Retrying load with custom proxies\.\.\.)?$/i;
const interop = /ICall with signature UnityEngine\.AssetBundle::LoadFromFile_Internal\([^)]{0,200}\) was not resolved|MissingMethodException:.{0,300}\bGetPinnableReference\b/i;
const dotted = /^\d+(?:\.\d+){1,3}$/;

/** Ignore other plugins, older appended sessions and generic font messages.
 * A failed first attempt can be followed by a successful custom-proxy retry.
 * An interop signature only counts in an adjacent fallback exception stack. */
function parseLog(log: string, font: string, profile: GameProfile, version?: string): FontDiagnostics['runtime'] {
  const rows = log.split(/\r?\n/);
  let state: FontDiagnostics['runtime'] = 'unknown';
  let outdated = false;
  let lastInterop = -100;
  const unity6 = profile.unity?.backend === 'il2cpp' && /^6000\./.test(profile.unity.version ?? '');
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i]!;
    if (sessionStart.test(row)) {
      state = 'unknown'; lastInterop = -100; outdated = false;
      continue;
    }
    const unityVersion = unityStart.exec(row)?.[1];
    if (unityVersion && profile.unity?.version && unityVersion !== profile.unity.version) outdated = true;
    const translatorVersion = translatorStart.exec(row)?.[1];
    if (translatorVersion) {
      state = 'unknown'; lastInterop = -100;
      if (version && (!dotted.test(translatorVersion) || !dotted.test(version) ||
          compareVersions(version, translatorVersion) !== 0)) outdated = true;
    }
    const text = xunityLine.exec(row)?.[1];
    if (!text) continue;
    const result = namedResult.exec(text);
    const retry = loaderError.test(text);
    if (!result && !retry) {
      if (/override font|fallback font/i.test(text)) lastInterop = -100;
      continue;
    }
    if (result && result[2]!.trim().toLowerCase() !== font.toLowerCase()) {
      state = 'unknown'; lastInterop = -100;
      continue;
    }
    if (result?.[1]?.toLowerCase().startsWith('loaded ')) {
      state = 'loaded'; lastInterop = -100;
      continue;
    }
    if (unity6) {
      for (let j = i + 1; j <= i + 8 && j < rows.length; j++) {
        const line = rows[j]!.trim();
        if (line.startsWith('[')) break;
        if (interop.test(line)) { lastInterop = j; break; }
      }
    }
    state = retry ? 'unknown' : i - lastInterop <= 16 ? 'unity6-interop' : 'failed';
  }
  return state !== 'unknown' && outdated ? 'stale' : state;
}

async function unityState(probe: Probe, result: FontDiagnostics, profile: GameProfile,
  bundle?: FontRecommendation['bundle'], config?: GameConfig) {
  const modified = bundle ? await bundleState(probe, result, bundle) : undefined;
  if (config?.translatorId !== XUNITY || !config.location.exists) return;
  const fallback = config.values.find(v => v.id === 'xunity.fallbackFontTextMeshPro')?.value.trim();
  result.override = config.values.some(v => v.id === 'xunity.overrideFontTextMeshPro' && !!v.value.trim());
  result.hasFontConfig = !!fallback || result.override;
  if (fallback === undefined) return;
  result.fallback = !fallback ? 'unset' : fallback.toLowerCase() === bundle?.file.toLowerCase() ? 'recommended' : 'custom';
  const installed = profile.installedTranslators.filter(item => item.translatorId === XUNITY);
  const active = installed[0];
  if (!fallback || fallback.length > 240 || /[\x00-\x1f\x7f]/.test(fallback) ||
      installed.length !== 1 || active?.variantId !== config.location.variant ||
      !['bepinex', 'bepinex-il2cpp'].includes(config.location.variant) ||
      config.location.path.replace(/\\/g, '/').toLowerCase() !== INI.toLowerCase()) return;

  const ini = await probe.file(INI);
  if (!ini?.size) { probe.limited = true; return; }
  const log = await probe.file('BepInEx/LogOutput.log', 'text');
  if (!log?.text) return;
  const state = parseLog(log.text, fallback, profile, active.version ?? config.detected.version);
  if (state === 'unknown') return;
  // Some logs have no plugin version line. A newer core DLL invalidates
  // evidence from the previous installation even if the INI was preserved.
  let newest = Math.max(ini.mtime, result.fallback === 'recommended' ? modified ?? 0 : 0);
  for (const candidate of CORE_DLLS) {
    if (!active.markers.some(name => key(name.replace(/\\/g, '/')) === key(candidate))) continue;
    const plugin = await probe.file(candidate);
    if (!plugin?.size) { probe.limited = true; return; }
    newest = Math.max(newest, plugin.mtime);
  }
  const now = Date.now();
  const tooOld = log.mtime + TIME_SLOP < newest || log.mtime < now - MAX_LOG_AGE || log.mtime > now + TIME_SLOP;
  result.runtime = tooOld ? 'stale' : state;
}

async function looseFonts(probe: Probe, directories: string[], candidates = /\.(?:tt[fc]|ot[fc]|woff2?)$/i) {
  for (const directory of directories) {
    if (probe.entries <= 0 || probe.files <= 0) { probe.limited = true; break; }
    for (const name of await probe.list(directory)) {
      if (candidates.test(name) && (await probe.file(directory ? directory + '/' + name : name))?.size) return true;
    }
  }
  return false;
}

function declaresFontFace(css: string) {
  // Drop comments in one pass, including an unterminated trailing comment.
  const fragments: string[] = [];
  let cursor = 0;
  while (cursor < css.length) {
    const open = css.indexOf('/*', cursor);
    if (open < 0) { fragments.push(css.slice(cursor)); break; }
    fragments.push(css.slice(cursor, open));
    const close = css.indexOf('*/', open + 2);
    if (close < 0) break;
    cursor = close + 2;
  }
  return /@font-face\s*\{[^{}]*\bsrc\s*:\s*(?:url|local)\(/i.test(fragments.join(' '));
}

async function engineState(probe: Probe, result: FontDiagnostics, profile: GameProfile) {
  if (result.engine === 'rpgmaker-mv' || result.engine === 'rpgmaker-mz') {
    const script = profile.captures.rpgCoreScript?.replace(/\\/g, '/').toLowerCase();
    const prefixes = script?.startsWith('www/js/') ? ['www/'] : script?.startsWith('js/') ? [''] : ['', 'www/'];
    for (const prefix of prefixes) {
      result.hasFontFiles ||= await looseFonts(probe, [prefix + 'fonts']);
      if (result.engine === 'rpgmaker-mv') {
        const css = (await probe.file(prefix + 'fonts/gamefont.css', 'text'))?.text;
        if (css) result.hasFontConfig ||= declaresFontFace(css);
      } else {
        const system = (await probe.file(prefix + 'data/System.json', 'text'))?.text;
        if (!system) continue;
        try {
          const advanced = JSON.parse(system)?.advanced;
          result.hasFontConfig ||= ['mainFontFilename', 'numberFontFilename', 'fallbackFonts']
            .some(field => typeof advanced?.[field] === 'string' && !!advanced[field].trim());
        } catch { probe.limited = true; }
      }
    }
  } else if (result.engine === 'renpy') {
    result.hasFontFiles = await looseFonts(probe, ['game/fonts', 'game']);
    const gui = (await probe.file('game/gui.rpy', 'text'))?.text;
    result.hasFontConfig = !!gui && gui.split(/\r?\n/).some(line => /^\s*(?:define\s+)?gui\.(?:\w+_)?font\s*=\s*["'][^"']+["']/.test(line));
  } else if (result.engine === 'godot') {
    result.hasFontFiles = await looseFonts(probe, ['fonts', 'assets/fonts', ''], /\.(?:tt[fc]|ot[fc]|woff2?|fnt)$/i);
    let gui = false;
    const project = (await probe.file('project.godot', 'text'))?.text;
    for (const line of project?.split(/\r?\n/) ?? []) {
      if (line.trimStart().startsWith('[')) gui = line.trim() === '[gui]';
      if (gui && /^\s*theme\/custom_font\s*=\s*"[^"]+"/.test(line)) { result.hasFontConfig = true; break; }
    }
  } else if (result.engine === 'unreal') {
    const projects = (await probe.list('', true)).filter(name => !/^(?:(?:Engine|Content|Saved|Config|Binaries)$|\.)/i.test(name));
    if (projects.length > 8) probe.limited = true;
    result.hasFontFiles = await looseFonts(probe, ['Content/Fonts', 'Engine/Content/Slate/Fonts',
      ...projects.slice(0, 8).map(name => name + '/Content/Fonts')], /\.(?:ttf|otf)$/i);
  }
}

export async function diagnoseFonts(profile: GameProfile, recommendation?: FontRecommendation,
  config?: GameConfig): Promise<FontDiagnostics> {
  const id = profile.engineId;
  const result: FontDiagnostics = {
    engine: id === 'unity' || id === 'rpgmaker-mv' || id === 'rpgmaker-mz' || id === 'renpy' ||
      id === 'godot' || id === 'unreal' ? id : 'unsupported',
    integrity: 'not-applicable', fallback: 'unknown', override: false, runtime: 'unknown',
    hasFontFiles: false, hasFontConfig: false, limited: false,
  };
  if (result.engine === 'unsupported') return result;
  const probe = new Probe(profile.path);
  try {
    await inspectLaunchDirectory(profile.path);
    if (result.engine === 'unity') await unityState(probe, result, profile, recommendation?.bundle, config);
    else await engineState(probe, result, profile);
  } catch {
    probe.limited = true;
    if (result.engine === 'unity' && recommendation?.bundle) result.integrity = 'unsafe';
  }
  result.limited = probe.limited;
  return result;
}
