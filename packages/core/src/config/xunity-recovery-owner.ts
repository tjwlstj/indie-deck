import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import type { GameProfile } from '../types.ts';
import { checkRepairPath, readReviewedIni, receiptFingerprint } from './index.ts';
import { inspectXUnityPaths, pendingConfigFile, xunityLayouts, xunityOtherFiles, xunityPluginIdentity } from './xunity-paths.ts';

// Only the launcher profile may attest to a save. The game marker is an
// untrusted locator. None of the following evidence is returned over IPC.
const session = randomUUID();
const active = new Set<string>();
const digest = (value: string | Buffer) => createHash('sha256').update(value).digest('hex');
const invalid = () => new Error('Invalid recovery evidence');
type Owner = { pid: number; session: string; token: string };
type Attestation = Owner & { version: 1; binding: string; original: string; planned: string; inode?: string; selectedHost?: string };
type Selection = { host: string; others: string; receipts: string };
type FileEvidence = { file: string; revision: string };

function ownerRunning(owner: Owner) {
  if (!Number.isSafeInteger(owner.pid) || owner.pid < 1 || owner.pid > 0x7fffffff ||
      typeof owner.token !== 'string' || typeof owner.session !== 'string') throw invalid();
  if (owner.pid === process.pid && owner.session === session) return active.has(owner.token);
  // Signal 0 probes liveness. Access denied and PID reuse both block recovery.
  try { process.kill(owner.pid, 0); return true; }
  catch (error) { return (error as NodeJS.ErrnoException).code !== 'ESRCH'; }
}

async function recordPath(root: string, dataDir: string, id: string) {
  if (!/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(id) ||
      !path.isAbsolute(dataDir) || /^[\\/]{2}/.test(dataDir)) throw invalid();
  const dir = path.resolve(dataDir, 'config-recovery');
  const relative = path.relative(root, dir);
  if (!(path.isAbsolute(relative) || relative === '..' || relative.startsWith('..' + path.sep))) throw invalid();
  await checkRepairPath(dir, false);
  return path.join(dir, id + '.json');
}

export async function recoveryIdentity(file: string) {
  await checkRepairPath(file, true);
  const s = await fs.lstat(file, { bigint: true });
  if (!s.isFile() || s.nlink !== 1n) throw invalid();
  return [s.dev, s.ino, s.size, s.mtimeNs, s.ctimeNs].join('/');
}

async function readRecord(file: string) {
  const before = await recoveryIdentity(file);
  if ((await fs.lstat(file)).size > 2048) throw invalid();
  const bytes = await readReviewedIni(file);
  if (before !== await recoveryIdentity(file)) throw invalid();
  return { file, revision: digest(before + digest(bytes)), value: JSON.parse(bytes.toString()) };
}

async function discard(record: FileEvidence) {
  if ((await readRecord(record.file)).revision !== record.revision) throw invalid();
  await fs.unlink(record.file);
}

async function publish(file: string, data: object) {
  const value = { ...data, pid: process.pid, session, token: randomUUID() };
  const bytes = Buffer.from(JSON.stringify(value));
  await checkRepairPath(path.dirname(file), false);
  // Another request in the same process may observe a readable file before
  // sync/close resolves. Publish liveness before the first filesystem change.
  active.add(value.token);
  try {
    const handle = await fs.open(file, 'wx', 0o600);
    try {
      await handle.writeFile(bytes);
      await handle.sync();
    } finally { await handle.close(); }
    const record = await readRecord(file);
    if (JSON.stringify(record.value) !== bytes.toString()) throw invalid();
    return {
      revision: record.revision,
      release: () => { active.delete(value.token); },
      remove: () => discard(record).catch(() => {}),
    };
  } catch (error) {
    active.delete(value.token);
    throw error;
  }
}

function inode(identity: string) { return identity.split('/').slice(0, 2).join('/'); }

async function binding(profile: GameProfile, dataDir: string, id: string, target: string, backup?: string,
  selectedHost?: string, initial?: Selection) {
  const review = await inspectXUnityPaths(profile);
  const variants = profile.installedTranslators.filter(item => item.translatorId === 'xunity-autotranslator');
  const variant = variants.length === 1 && variants[0]?.variantId;
  if (review.status !== 'interrupted' || review.nestedIPA) throw invalid();
  const receipts = await receiptFingerprint(profile);
  const layout = xunityLayouts.find(item => item.config === target);
  if (!layout) throw invalid();
  let selection;
  if (selectedHost !== undefined) {
    // A pending write may have lost its target. The backup, original host
    // and *all other* candidate identities must still match the approved edit.
    const active = review.hosts.filter(host => layout.variants.includes(host));
    const others = xunityOtherFiles(review, target);
    if (!backup || active.length !== 1 || active[0] !== selectedHost ||
        (initial && (initial.others !== others || initial.receipts !== receipts))) throw invalid();
    selection = [selectedHost, others, profile.unity?.backend];
  } else if (!variant || review.hosts.length !== 1 || review.hosts[0] !== variant.replace(/-il2cpp$/, '') ||
      !layout.variants.includes(variant) ||
      review.candidates.some(candidate => candidate.path !== target && candidate.state !== 'missing')) throw invalid();
  const root = await fs.lstat(profile.path, { bigint: true });
  const home = await fs.lstat(dataDir, { bigint: true });
  if (!home.isDirectory() || home.isSymbolicLink()) throw invalid();
  const marker = path.join(profile.path, pendingConfigFile);
  const expected = JSON.stringify({ version: 1, id, target, backup: backup ?? null });
  if ((await readReviewedIni(marker)).toString() !== expected) throw invalid();
  return digest(JSON.stringify([
    await fs.realpath(dataDir), String(home.dev), String(home.ino),
    await fs.realpath(profile.path), String(root.dev), String(root.ino), variant, xunityPluginIdentity(review),
    receipts, expected, await recoveryIdentity(marker),
    backup && await recoveryIdentity(path.join(profile.path, backup)),
    ...(selection ? [selection] : []),
  ]));
}

export async function registerConfigWriter(profile: GameProfile, dataDir: string, id: string, target: string,
  backup: string | undefined, original: Buffer, planned: Buffer, selection?: Selection) {
  const file = await recordPath(profile.path, dataDir, id);
  await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  const evidence = {
    version: 1, binding: await binding(profile, dataDir, id, target, backup, selection?.host, selection),
    selectedHost: selection?.host,
    original: digest(original), planned: digest(planned),
    inode: backup ? inode(await recoveryIdentity(path.join(profile.path, target))) : undefined,
  };
  return publish(file, evidence);
}

// Exclusive numbered claims let another launcher resume after a recovery
// process itself crashed. Never unlink another owner's lock to take over.
export async function readAuthority(profile: GameProfile, dataDir: string, id: string) {
  const anchor = await recordPath(profile.path, dataDir, id);
  const first = await readRecord(anchor);
  const data = first.value as Attestation;
  if (data.version !== 1 || ![data.original, data.planned, data.binding].every(v =>
    typeof v === 'string' && /^[0-9a-f]{64}$/.test(v))) throw invalid();
  const records: FileEvidence[] = [first];
  let running = ownerRunning(data);
  let requestedCreation = false;
  for (let n = 1; n <= 32; n++) {
    const file = anchor + '.' + n;
    try {
      const next = await readRecord(file);
      if (next.value.previous !== records.at(-1)!.revision) throw invalid();
      records.push(next);
      if (next.value.recreate === true) requestedCreation = true;
      running = ownerRunning(next.value) || running;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      const last = records.at(-1)!.revision;
      return {
        running, revision: first.revision, last, requestedCreation,
        claim: (recreate: boolean) => publish(file, { previous: last, recreate }),
        remove: async () => {
          // Once the game marker is gone, leftovers can never authorize another save.
          for (const record of records) await discard(record).catch(() => {});
        },
        async matches(target: string, backup: string | undefined, original: Buffer | undefined) {
          return (backup ? !!original && digest(original) === data.original : !data.inode) &&
            data.binding === await binding(profile, dataDir, id, target, backup, data.selectedHost);
        },
        ownsTarget: (identity: string) => !data.inode || inode(identity) === data.inode,
        canKeep: (bytes: Buffer) => digest(bytes) === data.planned || (!!data.inode && digest(bytes) === data.original),
      };
    }
  }
  throw invalid();
}
