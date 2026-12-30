import { createHash, randomUUID } from 'node:crypto';
import type { BigIntStats } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { digest } from '../util/game-record.ts';
import { MAX_ZIP_SOURCE_BYTES } from '../install/unzip.ts';
import { assertModOwnership } from '../install/mod-removal.ts';
import { readSafeRemovalReceipts } from '../install/receipt-guard.ts';
import {
  assertInstallation, bindPublication, installReceipt, intendedReceipt, matchesMove, movedIdentity, publicationParent,
  type Installation, type Publication,
} from './install-record.ts';
import { inspectModPath, readModBytes, requireVacant } from './target.ts';

type Part = 'payload' | 'publication';
type Guard = () => Promise<void>;
const stale = () => new Error('ui.mods.stale');
const blocked = () => new Error('ui.mods.installPending');
const encoded = (j: Installation) => Buffer.from(JSON.stringify(intendedReceipt(j), null, 2));
const hash = (data: Buffer) => createHash('sha256').update(data).digest('hex');

function target(j: Installation, part: Part) {
  if (part === 'payload' && j.marker.version !== 2) throw stale();
  return part === 'payload' ? j.marker.file : installReceipt(j.marker.name);
}

function tempName(j: Installation, part: Part, nonce: string) {
  const folder = path.posix.dirname(target(j, part));
  return folder + '/.indiedeck-' + (part === 'payload' ? 'dll' : 'receipt') + '-' + nonce + '.tmp';
}

async function requireParent(j: Installation, part: Part, pub: Publication) {
  if (await publicationParent(j.root, path.posix.dirname(target(j, part))) !== pub.parent) throw stale();
}

function identity(info: BigIntStats) {
  if (!info.isFile() || !info.ino || info.isSymbolicLink()) throw stale();
  return digest([info.dev, info.ino, info.birthtimeNs, info.size, info.mtimeNs].map(String));
}

async function lookup(file: string) {
  try { return await fs.lstat(file, { bigint: true }); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    return undefined;
  }
}

/** Ordinary readers still reject hard links. During publication require
 * both exact names, their common identity and the complete expected file.
 * Stream DLLs so a second full copy is not needed to check a large mod. */
async function proof(j: Installation, part: Part, pub: Publication, phase: 'staged' | 'linked' | 'published',
  occupiedFinal = false) {
  const bytes = part === 'publication' ? encoded(j) : undefined;
  const final = path.join(j.root, target(j, part));
  const temp = path.join(j.root, tempName(j, part, pub.nonce));
  const links = phase === 'linked' ? 2n : 1n;
  const check = (info: BigIntStats | undefined) => {
    if (!info || info.nlink !== links || info.size > BigInt(MAX_ZIP_SOURCE_BYTES) ||
        (bytes && info.size !== BigInt(bytes.length)) || identity(info) !== pub.file) throw stale();
    return String(info.ctimeNs);
  };
  const checkPair = async () => {
    await requireParent(j, part, pub);
    const a = await lookup(final), b = await lookup(temp);
    if (phase === 'linked') {
      const stamp = check(a);
      if (check(b) !== stamp) throw stale();
      return stamp;
    }
    if (phase === 'staged' ? a && !occupiedFinal : b) throw stale();
    return check(phase === 'staged' ? b : a);
  };
  const stamp = await checkPair();
  const handle = await fs.open(phase === 'staged' ? temp : final, 'r');
  try {
    const stat = await handle.stat({ bigint: true });
    if (check(stat) !== stamp) throw stale();
    const sum = createHash('sha256');
    const block = Buffer.alloc(64 * 1024);
    let offset = 0;
    while (offset < Number(stat.size)) {
      const { bytesRead } = await handle.read(block, 0, block.length, offset);
      if (!bytesRead) throw stale();
      const chunk = block.subarray(0, bytesRead);
      if (bytes) {
        if (!bytes.subarray(offset, offset + bytesRead).equals(chunk)) throw stale();
      } else sum.update(chunk);
      offset += bytesRead;
    }
    if (offset !== Number(stat.size) || (!bytes && sum.digest('hex') !== j.body.after) ||
        check(await handle.stat({ bigint: true })) !== stamp) throw stale();
  } finally { await handle.close(); }
  if (await checkPair() !== stamp) throw stale();
  return digest([pub, phase, stamp]);
}

/** The payload may be absent before publication. Never accept an existing
 * DLL without the independently bound identity, even for identical bytes. */
export async function inspectPayload(j: Installation) {
  const part = 'payload';
  await requireVacant(j.root, j.marker.file + '.disabled', false);
  const file = await lookup(path.join(j.root, target(j, part)));
  if (!file) return;
  const pub = j.body.payload;
  if (!pub) throw stale();
  if (file.nlink === 1n) return { stamp: await proof(j, part, pub, 'published') };
  const stamp = await proof(j, part, pub, 'linked');
  return { stamp, temporary: tempName(j, part, pub.nonce) };
}

/** Verify a complete pair left by an interrupted publication. A single
 * canonical file still has to pass the normal strict reader afterwards. */
export async function receiptPair(j: Installation) {
  const pub = j.body.publication;
  if (!pub) return;
  await requireParent(j, 'publication', pub);
  const record = await lookup(path.join(j.root, installReceipt(j.marker.name)));
  if (!record) return;
  if (record.nlink === 1n) {
    // A foreign empty file stays visible as an unverified receipt.
    if (record.size > 0n) await proof(j, 'publication', pub, 'published');
    return;
  }
  const stamp = await proof(j, 'publication', pub, 'linked');
  return { temporary: tempName(j, 'publication', pub.nonce), stamp };
}

async function retire(j: Installation, part: Part, stamp: string, guard: Guard) {
  const pub = j.body[part];
  if (!pub) throw stale();
  await guard();
  if (j.marker.version === 2) {
    await requireVacant(j.root, j.marker.file + '.disabled', false);
    if (part === 'payload') await requireVacant(j.root, installReceipt(j.marker.name), false);
  }
  if (await proof(j, part, pub, 'linked') !== stamp) throw stale();
  await fs.unlink(path.join(j.root, tempName(j, part, pub.nonce)));
}

export async function finalizePublication(j: Installation, part: Part, guard: Guard) {
  const pub = j.body[part];
  if (!pub) throw stale();
  await retire(j, part, await proof(j, part, pub, 'linked'), guard);
  await proof(j, part, pub, 'published');
  await assertInstallation(j);
}

// A failed publication may leave a file which belongs to this live attempt.
// Do not enumerate or remove older stages. Even a byte-identical replacement
// of this name must survive the error path.
async function discardStage(j: Installation, part: Part, pub: Publication, ready: string) {
  if (await proof(j, part, pub, 'staged', true) !== ready) return;
  await fs.unlink(path.join(j.root, tempName(j, part, pub.nonce)));
}

// Check the original operation again just before the no-replace link.
// A competing mod may have gained ownership while the DLL was being copied.
async function verifyInstalledDll(j: Installation) {
  const { root, marker: m, body } = j;
  if (m.version === 2) {
    const payload = await inspectPayload(j);
    if (!payload || payload.temporary) throw stale();
    return;
  }
  const backup = await inspectModPath(root, m.backup, false);
  const moved = await movedIdentity(root, m.file);
  if (!backup || digest(backup) !== body.backup || !matchesMove(body, 'staged', moved) ||
      hash(await readModBytes(root, m.file, MAX_ZIP_SOURCE_BYTES)) !== body.after ||
      hash(await readModBytes(root, m.backup, MAX_ZIP_SOURCE_BYTES)) !== body.before ||
      await inspectModPath(root, m.backup, false) !== backup || await movedIdentity(root, m.file) !== moved) throw stale();
  await requireVacant(root, m.file + '.disabled', false);
}

export function prepareReceipt(j: Installation, guard: Guard, approved?: Guard) {
  return prepareFile(j, 'publication', encoded(j), guard, approved);
}

export function preparePayload(j: Installation, bytes: Buffer, guard: Guard) {
  if (!bytes.length || hash(bytes) !== j.body.after) throw stale();
  return prepareFile(j, 'payload', bytes, guard);
}

async function prepareFile(j: Installation, part: Part, bytes: Buffer, guard: Guard, approved?: Guard) {
  const file = target(j, part);
  const final = path.join(j.root, file);
  const folder = path.posix.dirname(file);
  const nonce = randomUUID(), temp = path.join(j.root, tempName(j, part, nonce));
  await guard();
  if (part === 'publication' && !await publicationParent(j.root, folder)) {
    try { await fs.mkdir(path.dirname(final), { mode: 0o700 }); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; }
  }
  const parent = await publicationParent(j.root, folder);
  if (!parent || (part === 'payload' && parent !== j.body.parent)) throw stale();
  await requireVacant(j.root, file, false);
  const handle = await fs.open(temp, 'wx', 0o600);
  let created: BigIntStats;
  try {
    created = await handle.stat({ bigint: true });
    if (!created.isFile() || created.nlink !== 1n || created.size || !created.ino ||
        await publicationParent(j.root, folder) !== parent) throw stale();
    await handle.writeFile(bytes);
    await handle.sync();
  } finally { await handle.close(); }
  const written = await fs.lstat(temp, { bigint: true });
  if (written.dev !== created.dev || written.ino !== created.ino || written.birthtimeNs !== created.birthtimeNs) throw stale();
  const pub = { nonce, parent, file: identity(written) };
  const ready = await proof(j, part, pub, 'staged');
  const clean = () => discardStage(j, part, pub, ready).catch(() => { /* preserve uncertain files */ });
  let reviewed: string | undefined;
  try {
    await guard();
    if (approved) {
      const evidence = createHash('sha256');
      await readSafeRemovalReceipts(j.root, [], evidence);
      reviewed = evidence.digest('hex');
      await approved();
    }
    await bindPublication(j, part, pub);
  } catch (error) {
    await clean();
    throw error;
  }
  return {
    file, bytes, id: { dev: Number(created.dev), ino: Number(created.ino) },
    async link(onLinked: () => void) {
      try {
        if (part === 'publication') await verifyInstalledDll(j);
        else {
          await requireVacant(j.root, installReceipt(j.marker.name), false);
          await requireVacant(j.root, j.marker.file + '.disabled', false);
        }
        const evidence = createHash('sha256');
        assertModOwnership(intendedReceipt(j), await readSafeRemovalReceipts(j.root, [], evidence));
        if (reviewed && evidence.digest('hex') !== reviewed) throw stale();
        await guard();
        if (await proof(j, part, pub, 'staged') !== ready) throw stale();
      } catch (error) {
        await clean();
        throw error;
      }
      try {
        // link() has no overwrite mode. Even a competitor arriving after
        // the last check cannot have its file replaced by this operation.
        await fs.link(temp, final);
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        // Even EEXIST can mean a second writer linked the very same stage.
        // Preserve the journal if the final name could refer to our file.
        const unpublished = async () => {
          await requireParent(j, part, pub);
          const current = await lookup(final);
          return !current || (code === 'EEXIST' && (current.dev !== created.dev || current.ino !== created.ino));
        };
        if (!await unpublished().catch(() => false)) {
          onLinked(); // An ambiguous outcome must not roll back the DLL alone.
          throw blocked();
        }
        await clean();
        if (code === 'EEXIST') throw new Error(part === 'payload' ? 'ui.mods.conflict' : 'ui.mods.record');
        if (['EPERM', 'EACCES', 'ENOSYS', 'ENOTSUP', 'EOPNOTSUPP', 'EXDEV', 'EMLINK', 'EINVAL'].includes(code ?? '')) {
          throw new Error('ui.mods.receiptUnsupported');
        }
        throw error;
      }
      onLinked();
      const stamp = await proof(j, part, pub, 'linked');
      await retire(j, part, stamp, guard);
    },
    async verify() { await proof(j, part, pub, 'published'); },
  };
}

export type ModPublication = Awaited<ReturnType<typeof prepareFile>>;
