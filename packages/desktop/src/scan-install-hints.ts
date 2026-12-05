import { constants } from 'node:fs';
import * as fs from 'node:fs/promises';
import path from 'node:path';
import { withinLibraryRoots } from './library-roots.ts';

interface InstallSources {
  steamClients?: string[];
  epicManifests?: string;
  heroicGogIndex?: string;
  gogLocations?: string[];
  itchLocations?: string[];
}

export interface InstallHintOptions {
  sources?: InstallSources;
  signal?: AbortSignal;
}

const maxEntries = 4096;
const maxManifests = 512;
const manifestSize = 256 * 1024;
const indexSize = 2 * 1024 * 1024;

function volumeOf(directory: string) {
  return path.parse(path.resolve(directory)).root.toLowerCase();
}

function absolutePath(value: unknown): value is string {
  if (typeof value !== 'string' || value.length > 4096 || !path.isAbsolute(value) ||
    /[\x00-\x1f]/.test(value) || /^[\\/]{2}[?.][\\/]/.test(value) || value.split(/[\\/]/).includes('..')) return false;
  if (process.platform !== 'win32') return true;
  const root = path.parse(value).root;
  return (/^[a-z]:[\\/]$/i.test(root) || /^[\\/]{2}[^\\/]+[\\/][^\\/]+[\\/]?$/.test(root)) &&
    !value.slice(root.length).includes(':');
}

async function ordinaryDirectory(directory: string): Promise<boolean> {
  if (!absolutePath(directory)) return false;
  const absolute = path.resolve(directory);
  const root = path.parse(absolute).root;
  let current = root;
  try {
    for (const part of ['', ...absolute.slice(root.length).split(path.sep).filter(Boolean)]) {
      if (part) current = path.join(current, part);
      const stat = await fs.lstat(current);
      if (!stat.isDirectory() || stat.isSymbolicLink()) return false;
    }
    return true;
  } catch { return false; }
}

async function readIndex(file: string, limit: number, budget?: { bytes: number }): Promise<string> {
  try {
    const directory = path.dirname(file);
    if (!await ordinaryDirectory(directory)) return '';
    const before = await fs.lstat(file);
    if (!before.isFile() || before.nlink !== 1 || before.size === 0 || before.size > limit) return '';
    if (budget && before.size > budget.bytes) return '';
    if (budget) budget.bytes -= before.size;
    const handle = await fs.open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    try {
      const stat = await handle.stat();
      if (!stat.isFile() || stat.ino !== before.ino || stat.dev !== before.dev || stat.size !== before.size) return '';
      const bytes = Buffer.alloc(stat.size);
      let offset = 0;
      while (offset < bytes.length) {
        const { bytesRead } = await handle.read(bytes, offset, bytes.length - offset, offset);
        if (!bytesRead) return '';
        offset += bytesRead;
      }
      const after = await fs.lstat(file);
      if (after.ino !== before.ino || after.dev !== before.dev || after.size !== before.size ||
        after.mtimeMs !== before.mtimeMs || !await ordinaryDirectory(directory)) return '';
      return bytes.toString('utf8').replace(/^\uFEFF/, '');
    } finally { await handle.close(); }
  } catch { return ''; }
}

async function* entries(directory: string, signal?: AbortSignal, limit = maxEntries) {
  if (signal?.aborted || !await ordinaryDirectory(directory)) return;
  try {
    const dir = await fs.opendir(directory);
    let visited = 0;
    for await (const entry of dir) {
      if (signal?.aborted || ++visited > limit) break;
      if (!entry.isSymbolicLink()) yield entry;
    }
  } catch { /* An unavailable store never prevents ordinary discovery. */ }
}

function object(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function json(text: string): Record<string, unknown> {
  try { return object(JSON.parse(text)); } catch { return {}; }
}

// Steam's local indexes use quoted Valve KeyValues, nested objects and // comments.
// Only immediate fields of the expected record can identify an installation.
function steamRecord(text: string, section: string): Record<string, unknown> {
  const tokens = /\s+|\/\/[^\r\n]*|"((?:[^"\\]|\\.)*)"|([{}])/gy;
  const doc: Record<string, unknown> = Object.create(null);
  const stack = [doc];
  let key: string | undefined;
  while (tokens.lastIndex < text.length) {
    const match = tokens.exec(text);
    if (!match) return {};
    const record = stack[stack.length - 1]!;
    if (match[1] !== undefined) {
      const value = match[1].replace(/\\(["\\])/g, '$1');
      if (key === undefined) {
        key = value.toLowerCase();
        if (Object.hasOwn(record, key)) return {};
      } else {
        record[key] = value;
        key = undefined;
      }
    } else if (match[2] === '{') {
      if (key === undefined || stack.length >= 16) return {};
      const nested: Record<string, unknown> = Object.create(null);
      record[key] = nested;
      key = undefined;
      stack.push(nested);
    } else if (match[2] === '}') {
      if (key !== undefined || stack.length <= 1) return {};
      stack.pop();
    }
  }
  return key === undefined && stack.length === 1 ? object(doc[section]) : {};
}

function windowsSources(): InstallSources {
  if (process.platform !== 'win32') return {};
  const apps = process.env.APPDATA;
  const data = process.env.ProgramData;
  return {
    steamClients: [process.env['ProgramFiles(x86)'], process.env.ProgramFiles]
      .filter(absolutePath).map(directory => path.join(directory, 'Steam')),
    epicManifests: absolutePath(data) ? path.join(data, 'Epic', 'EpicGamesLauncher', 'Data', 'Manifests') : undefined,
    heroicGogIndex: absolutePath(apps) ? path.join(apps, 'heroic', 'gog_store', 'installed.json') : undefined,
    gogLocations: [process.env['ProgramFiles(x86)'], process.env.ProgramFiles].filter(absolutePath)
      .map(directory => path.join(directory, 'GOG Galaxy', 'Games')),
    itchLocations: absolutePath(apps) ? [path.join(apps, 'itch', 'apps')] : [],
  };
}

export async function findInstalledGameHints(roots: readonly string[], options: InstallHintOptions = {}): Promise<string[]> {
  const registered = [...new Set(roots.filter(absolutePath).map(root => path.resolve(root)))];
  const { signal } = options;
  if (!registered.length || signal?.aborted) return [];
  const sources = options.sources ?? windowsSources();
  const hints = new Map<string, string>();
  const inScope = (candidate: string) => withinLibraryRoots(candidate, registered);
  const systemRoot = process.env.SystemRoot;
  const canReadIndexAt = (candidate: string) => absolutePath(candidate) && (options.sources !== undefined ||
    inScope(candidate) || (absolutePath(systemRoot) && volumeOf(candidate) === volumeOf(systemRoot)));
  const add = async (candidate: unknown) => {
    if (signal?.aborted || !absolutePath(candidate) || !inScope(candidate)) return;
    const directory = path.resolve(candidate);
    const key = process.platform === 'win32' ? directory.toLowerCase() : directory;
    if (!hints.has(key) && await ordinaryDirectory(directory)) hints.set(key, directory);
  };

  // The launcher index may be on the system volume while its game library is elsewhere.
  // Inspect manifests only for libraries whose common directory intersects a registered root.
  const libraries = new Set<string>();
  const considerLibrary = (candidate: unknown) => {
    if (!absolutePath(candidate) || libraries.size >= 64) return;
    const common = path.join(candidate, 'steamapps', 'common');
    if (inScope(common) || registered.some(root => withinLibraryRoots(root, [common]))) libraries.add(path.resolve(candidate));
  };
  for (const client of sources.steamClients?.slice(0, 4) ?? []) {
    if (signal?.aborted || !canReadIndexAt(client)) continue;
    considerLibrary(client);
    for (const subdir of ['config', 'steamapps']) {
      const records = steamRecord(await readIndex(path.join(client, subdir, 'libraryfolders.vdf'), indexSize), 'libraryfolders');
      for (const [id, value] of Object.entries(records)) {
        if (/^\d+$/.test(id) && object(value).mounted !== '0')
          considerLibrary(typeof value === 'string' ? value : object(value).path);
      }
    }
  }
  // Also recognise a directly registered Steam library or its default drive-root layout.
  for (const root of registered) {
    considerLibrary(root);
    if (path.basename(root).toLowerCase() === 'steamapps') considerLibrary(path.dirname(root));
    if (path.basename(root).toLowerCase() === 'common' && path.basename(path.dirname(root)).toLowerCase() === 'steamapps')
      considerLibrary(path.dirname(path.dirname(root)));
    if (path.parse(root).root === root) considerLibrary(path.join(root, 'SteamLibrary'));
  }
  const steamBudgets = new Map<string, { manifests: number; bytes: number }>();
  for (const library of libraries) {
    if (signal?.aborted) break;
    const drive = volumeOf(library);
    const budget = steamBudgets.get(drive) ?? { manifests: 0, bytes: 16 * 1024 * 1024 };
    steamBudgets.set(drive, budget);
    if (budget.manifests >= maxManifests) continue;
    const apps = path.join(library, 'steamapps');
    for await (const entry of entries(apps, signal)) {
      const match = /^appmanifest_([1-9]\d{0,9})\.acf$/i.exec(entry.name);
      if (!entry.isFile() || !match) continue;
      if (++budget.manifests > maxManifests) break;
      const app = steamRecord(await readIndex(path.join(apps, entry.name), manifestSize, budget), 'appstate');
      const folder = app.installdir, flags = app.stateflags;
      if (app.appid !== match[1] || typeof flags !== 'string' || !/^\d{1,10}$/.test(flags) || !(Number(flags) & 4) ||
        typeof folder !== 'string' || !folder || /[\\/:]/.test(folder) || folder === '.' || folder === '..') continue;
      await add(path.join(apps, 'common', folder));
    }
  }

  if (sources.epicManifests && canReadIndexAt(sources.epicManifests)) {
    let readEpic = 0;
    const epicBudget = { bytes: 16 * 1024 * 1024 };
    for await (const entry of entries(sources.epicManifests, signal)) {
      if (!entry.isFile() || !entry.name.toLowerCase().endsWith('.item')) continue;
      if (++readEpic > maxManifests) break;
      const app = json(await readIndex(path.join(sources.epicManifests, entry.name), manifestSize, epicBudget));
      if (typeof app.AppName === 'string' && app.AppName && !app.bIsIncompleteInstall &&
        (!app.MainGameAppName || app.MainGameAppName === app.AppName) &&
        typeof app.LaunchExecutable === 'string' && app.LaunchExecutable) await add(app.InstallLocation);
    }
  }
  if (!signal?.aborted && sources.heroicGogIndex && canReadIndexAt(sources.heroicGogIndex)) {
    const { installed } = json(await readIndex(sources.heroicGogIndex, indexSize));
    if (Array.isArray(installed)) for (const value of installed.slice(0, maxManifests)) {
      const game = object(value);
      if (!game.is_dlc && typeof game.appName === 'string' && /^\d+$/.test(game.appName)) await add(game.install_path);
    }
  }
  // Offline GOG installs and itch install locations also carry per-game receipts.
  // Only check actual registered game locations, never recurse to look for a receipt.
  const gogLocations = new Set(sources.gogLocations ?? []);
  const itchLocations = new Set(sources.itchLocations ?? []);
  for (const location of registered) {
    if (path.parse(location).root === location) gogLocations.add(path.join(location, 'GOG Games'));
    else {
      if (path.basename(location).toLowerCase() === 'gog games') gogLocations.add(location);
      itchLocations.add(location);
    }
  }
  const gogBudgets = new Map<string, { directories: number; bytes: number }>();
  for (const location of gogLocations) {
    if (signal?.aborted || !absolutePath(location) || !inScope(location)) continue;
    const drive = volumeOf(location);
    const budget = gogBudgets.get(drive) ?? { directories: 0, bytes: 4 * 1024 * 1024 };
    gogBudgets.set(drive, budget);
    if (budget.directories >= maxManifests) continue;
    for await (const entry of entries(location, signal)) {
      if (!entry.isDirectory()) continue;
      if (++budget.directories > maxManifests) break;
      const directory = path.join(location, entry.name);
      for await (const marker of entries(directory, signal, 128)) {
        const id = /^goggame-(\d{1,20})\.info$/i.exec(marker.name)?.[1];
        if (!id || !marker.isFile()) continue;
        const info = json(await readIndex(path.join(directory, marker.name), manifestSize, budget));
        if (info.gameId === id && (!info.rootGameId || info.rootGameId === id)) { await add(directory); break; }
      }
    }
  }
  const itchChecked = new Map<string, number>();
  for (const location of itchLocations) {
    if (signal?.aborted || !absolutePath(location) || !inScope(location)) continue;
    const drive = volumeOf(location);
    let checked = itchChecked.get(drive) ?? 0;
    if (checked >= maxManifests) continue;
    for await (const entry of entries(location, signal)) {
      if (!entry.isDirectory() || entry.name === 'downloads') continue;
      if (++checked > maxManifests) break;
      const directory = path.join(location, entry.name), receipt = path.join(directory, '.itch');
      if (!await ordinaryDirectory(receipt)) continue;
      for (const name of ['receipt.json.gz', 'receipt.json']) {
        const stat = await fs.lstat(path.join(receipt, name)).catch(() => null);
        if (stat?.isFile() && stat.size > 0 && stat.nlink === 1) { await add(directory); break; }
      }
    }
    itchChecked.set(drive, checked);
  }
  return [...hints.values()];
}
