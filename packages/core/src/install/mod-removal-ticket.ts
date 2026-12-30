import fs from 'node:fs/promises';
import path from 'node:path';
import { inspectModPath, readModBytes } from '../mods/target.ts';
import { digest } from '../util/game-record.ts';
import type { RemovalRecord } from './mod-removal-record.ts';

export function requireValid(ok: unknown): asserts ok {
  if (!ok) throw new Error('ui.mods.removalPending');
}

export const maxAttempts = 64;
export const folderHash = (stamp: string) => digest(stamp.slice(0, stamp.lastIndexOf(':')));

// The last ticket has no successor to bind its identity. Write its own
// identity into the header while the exclusive handle is still open.
export async function startTicket(dir: string, name: string, encode: (identity: string) => string) {
  const file = path.join(dir, name);
  requireValid(!await inspectModPath(dir, name, false));
  const handle = await fs.open(file, 'wx', 0o600);
  let created: string | undefined, bytes: Buffer | undefined;
  try {
    try {
      const info = await handle.stat({ bigint: true });
      const current = await inspectModPath(dir, name, false);
      requireValid(current && info.isFile() && info.nlink === 1n && !info.size &&
        current.endsWith(':' + info.dev + '/' + info.ino + ':0/' + info.mtimeNs + '/' + info.ctimeNs));
      created = current;
      bytes = Buffer.from(encode(folderHash(current)));
      requireValid(bytes.length <= 32768);
      await handle.writeFile(bytes);
      await handle.sync();
    } finally { await handle.close(); }
    const stamp = await inspectModPath(dir, name, false);
    requireValid(stamp && folderHash(stamp) === folderHash(created) &&
      (await readModBytes(dir, name, bytes.length)).equals(bytes) && await inspectModPath(dir, name, false) === stamp);
    return { stamp, bytes };
  } catch (error) {
    // A denied write can leave the original empty file. A partial header,
    // replacement or ambiguous identity must stay for manual investigation.
    if (created && await inspectModPath(dir, name, false) === created) await fs.unlink(file);
    throw error;
  }
}

export async function checkpoint(record: RemovalRecord, name: string, stamp: string, offset: number, bytes: Buffer) {
  const id = stamp.slice(0, stamp.lastIndexOf(':'));
  requireValid(await inspectModPath(record.dir, name, false) === stamp);
  const handle = await fs.open(path.join(record.dir, name), 'r+');
  try {
    const info = await handle.stat({ bigint: true });
    requireValid(info.isFile() && info.nlink === 1n && info.size === BigInt(offset) &&
      id.endsWith(':' + info.dev + '/' + info.ino) && await inspectModPath(record.dir, name, false) === stamp);
    requireValid((await handle.write(bytes, 0, bytes.length, offset)).bytesWritten === bytes.length);
    await handle.sync();
  } finally { await handle.close(); }
  const next = await inspectModPath(record.dir, name, false);
  requireValid(next && next.slice(0, next.lastIndexOf(':')) === id);
  return next;
}
