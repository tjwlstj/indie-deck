import { createHash } from 'node:crypto';
import type { BigIntStats } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { peArchFromBuffer } from './pe.ts';

const invalid = () => new Error('File unavailable');

// Reject device paths, network shares, alternate streams, dot components and
// invisible name aliases before Windows can normalize them or touch the disk.
export function localPath(input: unknown): string | undefined {
  if (typeof input !== 'string' || input.length > 32767 || !/^[a-zA-Z]:[\\/]/.test(input)) return;
  for (const part of input.slice(3).split(/[\\/]/)) {
    if (!part || /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Cs}<>:"|?*]|[ .]$/u.test(part) ||
        /^(?:con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³]) *(?:\.|$)/i.test(part)) return;
  }
  return path.resolve(input);
}

function identity(file: BigIntStats): string {
  if (!file.isFile() || file.isSymbolicLink() || file.nlink !== 1n) throw invalid();
  return [file.dev, file.ino, file.size, file.mtimeNs, file.ctimeNs].join('/');
}

async function inspectPath(file: string) {
  let dir = path.parse(file).root;
  const ancestry: string[] = [];
  for (const part of file.slice(dir.length).split(path.sep).slice(0, -1)) {
    dir = path.join(dir, part);
    const info = await fs.lstat(dir, { bigint: true });
    if (info.isSymbolicLink() || !info.isDirectory()) throw invalid();
    ancestry.push(info.dev + '/' + info.ino);
  }
  const info = await fs.lstat(file, { bigint: true });
  const id = identity(info);
  if ((await fs.realpath(file)).toLowerCase() !== file.toLowerCase()) throw invalid();
  return { id, size: info.size, chain: ancestry.join(':') };
}

// File name and structure are only sanity checks. They establish neither
// publisher identity nor model compatibility. Never load a model here.
function executableHeader(bytes: Buffer, size: bigint, allowX86: boolean): boolean {
  const arch = peArchFromBuffer(bytes);
  if (arch !== 'x64' && arch !== 'arm64' && !(allowX86 && arch === 'x86')) return false;
  const pe = bytes.readUInt32LE(0x3c);
  if (pe < 64 || pe + 26 > bytes.length) return false;
  const sections = bytes.readUInt16LE(pe + 6);
  const optional = bytes.readUInt16LE(pe + 20);
  const flags = bytes.readUInt16LE(pe + 22);
  return sections >= 1 && sections <= 96 && optional >= (arch === 'x86' ? 96 : 112) &&
    BigInt(pe + 24 + optional + sections * 40) <= size &&
    (flags & 0x2002) === 2 && bytes.readUInt16LE(pe + 24) === (arch === 'x86' ? 0x10b : 0x20b);
}

function modelHeader(bytes: Buffer, size: bigint): boolean {
  if (bytes.length < 24 || bytes.toString('latin1', 0, 4) !== 'GGUF' ||
      ![2, 3].includes(bytes.readUInt32LE(4))) return false;
  const tensors = bytes.readBigUInt64LE(8);
  const metadata = bytes.readBigUInt64LE(16);
  return tensors > 0n && metadata > 0n && 24n + tensors * 24n + metadata * 12n < size;
}

/** Inspect a previously validated local path. OCR applications also ship as PE32. */
export async function inspectFile(file: string, kind: 'executable' | 'ocr' | 'model'): Promise<string | undefined> {
  try {
    const before = await inspectPath(file);
    const cap = kind === 'model' ? 24n : 65536n;
    const head = Buffer.alloc(Number(before.size > cap ? cap : before.size));
    const handle = await fs.open(file, 'r');
    try {
      if (identity(await handle.stat({ bigint: true })) !== before.id) return;
      let offset = 0;
      while (offset < head.length) {
        const part = await handle.read(head, offset, head.length - offset, offset);
        if (!part.bytesRead) return;
        offset += part.bytesRead;
      }
      if (identity(await handle.stat({ bigint: true })) !== before.id) return;
    } finally { await handle.close(); }
    const after = await inspectPath(file);
    if (before.id !== after.id || before.chain !== after.chain) return;
    if (!(kind === 'model' ? modelHeader(head, before.size) : executableHeader(head, before.size, kind === 'ocr'))) return;
    return createHash('sha256').update(JSON.stringify([before.chain, before.id])).update(head).digest('hex');
  } catch { return; }
}
