import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import type { Stats } from 'node:fs';

type Space = 'translation-memory' | 'mod-profiles' | 'mod-switches' | 'mod-removals' | 'mod-installs' | 'ocr-links';

type Failure = 'damaged' | 'storage' | 'busy' | 'stale' | 'limit';
export class GameRecordError extends Error {
  readonly reason: Failure;
  constructor(reason: Failure) {
    super(reason);
    this.reason = reason;
  }
}

const maxBytes = 4 * 1024 * 1024;
export function digest(value: unknown): string {
  return crypto.createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

async function stat(file: string) {
  try { return await fs.lstat(file); }
  catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
    return undefined;
  }
}

function sameFile(a: Stats | undefined, b: Stats): boolean {
  return !!a && a.isFile() && b.isFile() && a.nlink === 1 && b.nlink === 1 &&
    a.dev === b.dev && a.ino === b.ino;
}

export async function directory(space: Space, home: string, create: boolean) {
  const folder = path.join(home, space);
  // An ancestor junction could place a seemingly separate profile inside
  // a game folder. Check existing components before creating the profile.
  let ancestor = path.parse(home).root;
  for (const name of path.relative(ancestor, path.dirname(home)).split(path.sep).filter(Boolean)) {
    ancestor = path.join(ancestor, name);
    const info = await stat(ancestor);
    if (!info) break;
    if (info.isSymbolicLink() || !info.isDirectory()) throw new GameRecordError('storage');
  }
  for (const candidate of [home, folder]) {
    let info = await stat(candidate);
    if (!info && create) {
      await fs.mkdir(candidate, { recursive: true, mode: 0o700 });
      info = await stat(candidate);
    }
    if (!info) return;
    if (!info.isDirectory() || info.isSymbolicLink()) throw new GameRecordError('storage');
  }
  return folder;
}

async function readFile(file: string) {
  const info = await stat(file);
  if (!info) return;
  if (!info.isFile() || info.nlink !== 1) throw new GameRecordError('storage');
  if (info.size === 0 || info.size > maxBytes) throw new GameRecordError('damaged');
  const handle = await fs.open(file, 'r');
  try {
    const current = await handle.stat();
    if (!sameFile(info, current) || info.size !== current.size) throw new GameRecordError('stale');
    const buffer = Buffer.alloc(info.size + 1);
    let offset = 0;
    while (offset < buffer.length) {
      const { bytesRead } = await handle.read(buffer, offset, buffer.length - offset, offset);
      if (!bytesRead) break;
      offset += bytesRead;
    }
    if (offset !== info.size) throw new GameRecordError('stale');
    return buffer.subarray(0, offset);
  } finally {
    await handle.close();
  }
}

// The checksum catches partial writes and accidental edits. It is not a
// signature. Domain validation still runs before this data reaches either UI.
export async function readGameRecord(space: Space, home: string, game: string, beforeWrite = false): Promise<{ checksum: string; body?: unknown }> {
  if (!/^[a-f0-9]{64}$/.test(game)) throw new GameRecordError('storage');
  const folder = await directory(space, home, false);
  // Also gate a no-op such as clearing a seemingly empty game. An
  // interrupted first save can leave a stage with no committed file.
  if (folder && beforeWrite && await stat(path.join(folder, game + '.json.pending'))) {
    throw new GameRecordError('busy');
  }
  const bytes = folder && await readFile(path.join(folder, game + '.json'));
  if (!bytes) return { checksum: '' };
  try {
    const raw = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    const { checksum, body } = JSON.parse(raw);
    if (checksum !== digest(body) || !body || JSON.stringify({ checksum, body }) !== raw ||
        Buffer.byteLength(raw) !== bytes.length) throw new GameRecordError('damaged');
    return { checksum, body };
  } catch {
    throw new GameRecordError('damaged');
  }
}

export function encodeGameRecord(body: { game: string }) {
  if (!/^[a-f0-9]{64}$/.test(body.game)) throw new GameRecordError('storage');
  const checksum = digest(body);
  const raw = JSON.stringify({ checksum, body });
  if (Buffer.byteLength(raw) > maxBytes) throw new GameRecordError('limit');
  return { checksum, raw };
}

export async function saveGameRecord(space: Space, home: string, body: { game: string }, expected: string,
  beforePublish?: () => Promise<void>) {
  const { checksum, raw } = encodeGameRecord(body);
  const folder = await directory(space, home, true);
  if (!folder) throw new GameRecordError('storage');
  const file = path.join(folder, body.game + '.json');
  // All clients reserve the same staging file exclusively. Never steal a
  // pending save, including one left behind by an interrupted app.
  const pending = file + '.pending';
  const handle = await fs.open(pending, 'wx', 0o600).catch(err => {
    if (err.code === 'EEXIST') throw new GameRecordError('busy');
    throw err;
  });
  let created: Stats | undefined;
  let published = false;
  try {
    try {
      created = await handle.stat();
      if ((await readGameRecord(space, home, body.game)).checksum !== expected) throw new GameRecordError('stale');
      await handle.writeFile(raw, 'utf8');
      await handle.sync();
    } finally {
      await handle.close();
    }
    await beforePublish?.();
    if (await directory(space, home, false) !== folder || !sameFile(await stat(pending), created) ||
        !(await readFile(pending))?.equals(Buffer.from(raw)) ||
        (await readGameRecord(space, home, body.game)).checksum !== expected) throw new GameRecordError('stale');
    await fs.rename(pending, file);
    published = true;
    return checksum;
  } finally {
    if (!published && created && await directory(space, home, false) === folder && sameFile(await stat(pending), created)) {
      await fs.unlink(pending);
    }
  }
}
