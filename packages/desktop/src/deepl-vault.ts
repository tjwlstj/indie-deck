import { randomUUID } from 'node:crypto';
import type { Stats } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';

export interface DeepLKeyInfo {
  id: string;
  name: string;
  free: boolean;
  isDefault: boolean;
}

interface Protector {
  isEncryptionAvailable(): boolean;
  encryptString(value: string): Buffer;
  decryptString(value: Buffer): string;
}

type Entry = DeepLKeyInfo & { key: string };
type Failure = 'unavailable' | 'invalid' | 'missing' | 'corrupt' | 'failed';
class VaultError extends Error {}
function fail(code: Failure): never { throw new VaultError(code); }

const FILE = 'deepl-vault.bin';
const MAX_BYTES = 1024 * 1024;
const MAX_KEYS = 256;
const ID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const KEY = /^[a-zA-Z0-9][a-zA-Z0-9._-]{3,255}(?::fx)?$/;
const queues = new Map<string, Promise<void>>();

function info({ id, name, free, isDefault }: Entry): DeepLKeyInfo {
  return { id, name, free, isDefault };
}

function validName(name: string): boolean {
  return typeof name === 'string' && name.length <= 64 && name.trim().length > 0 &&
    !/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]|[a-z0-9._-]{20,}|:fx\b/iu.test(name);
}

function containsKey(name: string, key: string): boolean {
  return name.toLowerCase().includes(key.toLowerCase().replace(/:fx$/, ''));
}

function decode(text: string): Entry[] {
  const data = JSON.parse(text);
  if (data?.version !== 1 || Object.keys(data).length !== 2 || !Array.isArray(data.items) ||
      data.items.length > MAX_KEYS) fail('corrupt');
  const items: Entry[] = data.items;
  const ids = new Set<string>(), keys = new Set<string>(), names = new Set<string>();
  for (const item of items) {
    if (!item || Object.keys(item).length !== 5 || typeof item.id !== 'string' || !ID.test(item.id) ||
        !validName(item.name) || item.name !== item.name.trim() || typeof item.free !== 'boolean' ||
        typeof item.isDefault !== 'boolean' || typeof item.key !== 'string' || !KEY.test(item.key) ||
        ids.has(item.id) || keys.has(item.key) || names.has(item.name.toLowerCase())) fail('corrupt');
    ids.add(item.id);
    keys.add(item.key);
    names.add(item.name.toLowerCase());
  }
  if (items.filter(item => item.isDefault).length !== (items.length ? 1 : 0) ||
      items.some(item => items.some(other => containsKey(item.name, other.key)))) fail('corrupt');
  return items;
}

function find(items: Entry[], id: string): Entry {
  if (typeof id !== 'string' || !ID.test(id)) fail('invalid');
  return items.find(item => item.id === id) ?? fail('missing');
}

async function statIfPresent(target: string): Promise<Stats | undefined> {
  try { return await fs.lstat(target); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
}

// Walk from the filesystem root so an intermediate junction cannot redirect a save.
async function directory(target: string, create = false): Promise<boolean> {
  const root = path.parse(target).root;
  let current = root;
  for (const part of target.slice(root.length).split(path.sep)) {
    current = path.join(current, part);
    let stat = await statIfPresent(current);
    if (!stat) {
      if (!create) return false;
      try { await fs.mkdir(current, { mode: 0o700 }); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; }
      stat = await fs.lstat(current);
    }
    if (!stat.isDirectory() || stat.isSymbolicLink()) fail('corrupt');
  }
  return true;
}

function ordinary(stat: Stats, expected: Stats): boolean {
  return stat.isFile() && !stat.isSymbolicLink() && stat.nlink === 1 &&
    stat.dev === expected.dev && stat.ino === expected.ino && stat.size === expected.size &&
    stat.ctimeMs === expected.ctimeMs && stat.mtimeMs === expected.mtimeMs;
}

async function ciphertext(dir: string): Promise<Buffer | undefined> {
  if (!await directory(dir)) return;
  const file = path.join(dir, FILE), before = await statIfPresent(file);
  if (!before) return;
  if (!ordinary(before, before) || !before.size || before.size > MAX_BYTES) fail('corrupt');
  const handle = await fs.open(file, 'r');
  try {
    if (!ordinary(await handle.stat(), before)) fail('corrupt');
    const bytes = Buffer.alloc(before.size + 1);
    const { bytesRead } = await handle.read(bytes, 0, bytes.length, 0);
    if (bytesRead !== before.size || !ordinary(await handle.stat(), before) ||
        !await directory(dir) || !ordinary(await fs.lstat(file), before)) fail('corrupt');
    return bytes.subarray(0, bytesRead);
  } finally { await handle.close(); }
}

async function replace(dir: string, previous: Buffer | undefined, bytes: Buffer): Promise<void> {
  if (!Buffer.isBuffer(bytes) || !bytes.length || bytes.length > MAX_BYTES) fail('failed');
  await directory(dir, true);
  const temp = path.join(dir, `.${FILE}.${randomUUID()}.tmp`);
  const handle = await fs.open(temp, 'wx', 0o600);
  try {
    let written: Stats;
    try {
      await handle.writeFile(bytes);
      await handle.sync();
      written = await handle.stat();
    } finally { await handle.close(); }
    // Never repair or overwrite a vault changed since this operation read it.
    const current = await ciphertext(dir);
    if (previous ? !current?.equals(previous) : current !== undefined) fail('failed');
    if (!await directory(dir) || !ordinary(await fs.lstat(temp), written)) fail('corrupt');
    await fs.rename(temp, path.join(dir, FILE));
  } catch (error) {
    try { if (await directory(dir)) await fs.unlink(temp); } catch { /* Preserve the original failure. */ }
    throw error;
  }
}

export class DeepLVault {
  private readonly dir: string;
  private readonly protector: Protector;

  constructor(dataDir: string, protector: Protector) {
    if (typeof dataDir !== 'string' || !path.isAbsolute(dataDir) || /^[\\/]{2}/.test(dataDir) ||
        dataDir.includes('\0')) fail('invalid');
    this.dir = path.resolve(dataDir);
    this.protector = protector;
  }

  // Serialize read-modify-write across all instances using the same data directory.
  private run<T>(action: (items: Entry[]) => T): Promise<T> {
    const dir = this.dir, queue = process.platform === 'win32' ? dir.toLowerCase() : dir;
    const result = (queues.get(queue) ?? Promise.resolve()).then(async () => {
      try {
        if (!this.protector.isEncryptionAvailable()) fail('unavailable');
        const previous = await ciphertext(dir);
        let items: Entry[] = [];
        if (previous) {
          try { items = decode(this.protector.decryptString(previous)); }
          catch { fail('corrupt'); }
        }
        const original = JSON.stringify(items);
        const value = action(items);
        if (JSON.stringify(items) !== original) {
          const bytes = this.protector.encryptString(JSON.stringify({ version: 1, items }));
          await replace(dir, previous, bytes);
        }
        return value;
      } catch (error) {
        if (error instanceof VaultError) throw error;
        fail('failed');
      }
    });
    const settled = result.then(() => {}, () => {});
    queues.set(queue, settled);
    void settled.then(() => { if (queues.get(queue) === settled) queues.delete(queue); });
    return result;
  }

  list(): Promise<DeepLKeyInfo[]> {
    return this.run(items => items.map(info));
  }

  add(name: string, key: string, free: boolean): Promise<{ item: DeepLKeyInfo; duplicate: boolean }> {
    return this.run(items => {
      if (!validName(name) || typeof key !== 'string' || !KEY.test(key) || typeof free !== 'boolean' ||
          containsKey(name, key) || items.some(item => containsKey(name, item.key))) fail('invalid');
      const existing = items.find(item => item.key === key);
      if (existing) return { item: info(existing), duplicate: true };
      const label = name.trim();
      if (items.length >= MAX_KEYS || items.some(item =>
        item.name.toLowerCase() === label.toLowerCase() || containsKey(item.name, key))) fail('invalid');
      const entry = { id: randomUUID(), name: label, free, isDefault: items.length === 0, key };
      items.push(entry);
      return { item: info(entry), duplicate: false };
    });
  }

  setDefault(id: string): Promise<void> {
    return this.run(items => {
      const selected = find(items, id);
      for (const item of items) item.isDefault = item === selected;
    });
  }

  remove(id: string): Promise<void> {
    return this.run(items => {
      const selected = find(items, id);
      items.splice(items.indexOf(selected), 1);
      if (selected.isDefault && items[0]) items[0].isDefault = true;
    });
  }

  get(id: string): Promise<DeepLKeyInfo & { key: string }> {
    return this.run(items => find(items, id));
  }
}
