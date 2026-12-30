import fs from 'node:fs/promises';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { BACKUP_DIR } from '../install/apply.ts';
import { withTransaction } from '../install/transaction.ts';
import { PendingOperationError, pendingRecoveryPriority, requireNoCompetingOperation } from '../install/pending-operation.ts';
import { t } from '../i18n/index.ts';
import type { GameProfile } from '../types.ts';
import { checkRepairPath, readConfigBytes, readReviewedIni, validIniBytes } from './index.ts';
import { inspectXUnityPaths, pendingConfigFile, xunityIdentity, xunityLayouts } from './xunity-paths.ts';
import { readAuthority } from './xunity-recovery-owner.ts';

export interface XUnityRecoveryReview {
  state: 'clear' | 'unverified' | 'noBackup' | 'backupMissing' | 'targetMissing' | 'identical' | 'different';
  target?: string;
  backup?: string;
}

// Only reconstruct names produced by beginConfigSave and Transaction.backup.
// A game can supply its own marker. It is never authority to write or restore.
function parseRecord(bytes: Buffer) {
  const text = bytes.toString('utf8');
  const record = JSON.parse(text);
  const target = xunityLayouts.find(item => item.config === record?.target)?.config;
  if (!target || record.version !== 1 || typeof record.id !== 'string' ||
      !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(record.id) ||
      Object.keys(record).length !== 4 || JSON.stringify(record) !== text) return;
  if (record.backup === null) return { target };
  if (typeof record.backup !== 'string') return;
  const stamp = record.backup.split('/')[2];
  if (!stamp || !/^\d{4}-\d\d-\d\dT\d\d-\d\d-\d\d-\d{3}Z$/.test(stamp)) return;
  const iso = stamp.slice(0, 13) + ':' + stamp.slice(14, 16) + ':' + stamp.slice(17, 19) + '.' + stamp.slice(20);
  if (new Date(iso).toISOString() !== iso) return;
  const backup = BACKUP_DIR + '/' + stamp + '/' + target;
  return record.backup === backup ? { target, backup } : undefined;
}

async function identity(file: string, limit = 1024 * 1024) {
  try {
    await checkRepairPath(file, true);
    const info = await fs.lstat(file, { bigint: true });
    if (!info.isFile() || info.nlink !== 1n || info.size > limit) throw new Error('Invalid file');
    return [info.dev, info.ino, info.size, info.mtimeNs, info.ctimeNs].join('/');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw err;
  }
}

type RecoveryEvidence = {
  id: string; target: string; backup?: string; marker: string; markerId: string; targetId?: string;
  current?: Buffer; original?: Buffer; revision: string;
};
type Snapshot = { review: XUnityRecoveryReview; evidence?: RecoveryEvidence };

async function snapshot(profile: Pick<GameProfile, 'path' | 'engineId'>): Promise<Snapshot> {
  const unknown: Snapshot = { review: { state: 'unverified' } };
  try {
    const review = await inspectXUnityPaths(profile);
    if (['unsupported', 'unsafe', 'unreadable'].includes(review.status)) return unknown;
    if (review.status !== 'interrupted') return { review: { state: 'clear' } };
    const marker = path.join(profile.path, pendingConfigFile);
    const start = await identity(marker, 1024);
    if (!start) return unknown;
    const source = await readReviewedIni(marker);
    const record = parseRecord(source);
    if (!record) return unknown;
    const target = path.join(profile.path, record.target);
    const backup = record.backup && path.join(profile.path, record.backup);
    const targetId = await identity(target);
    const backupId = backup && await identity(backup);
    const current = targetId ? await readConfigBytes(target, true) : undefined;
    const original = backup && backupId ? await readReviewedIni(backup, true) : undefined;
    if (await identity(target) !== targetId || (backup && await identity(backup) !== backupId) ||
        !(await readReviewedIni(marker)).equals(source) || await identity(marker, 1024) !== start) return unknown;
    const end = await inspectXUnityPaths(profile);
    if (end.status !== 'interrupted' || xunityIdentity(end) !== xunityIdentity(review)) return unknown;
    const state = !backup ? 'noBackup' : !original ? 'backupMissing' : !current ? 'targetMissing' :
      current.equals(original) ? 'identical' : 'different';
    const revision = createHash('sha256').update(JSON.stringify([start, targetId, backupId, xunityIdentity(end)]))
      .update(source).update(current ?? '').update(original ?? '').digest('hex');
    return { review: { state, ...record }, evidence: {
      id: JSON.parse(source.toString()).id, ...record, marker, markerId: start, targetId, original, current, revision,
    } };
  } catch {
    return unknown;
  }
}

/** Explicit read-only action. Never expose bytes, digests, marker IDs or arbitrary paths. */
export async function inspectXUnityRecovery(profile: Pick<GameProfile, 'path' | 'engineId'>): Promise<XUnityRecoveryReview> {
  const { review, evidence } = await snapshot(profile);
  return evidence?.current && !validIniBytes(evidence.current) ? { state: 'unverified' } : review;
}

export type XUnityRecoveryChoice = 'keep' | 'restore';
export interface XUnityRecoveryPlan extends XUnityRecoveryReview {
  availability: 'ready' | 'untrusted' | 'busy' | 'changed' | 'clear';
  blockedBy?: 'switch' | 'pending';
  choices: XUnityRecoveryChoice[];
}

// Only a fresh, process-local plan can authorize a decision. Do not retain
// settings bytes in long-lived approvals or serialize verification evidence.
const approvals = new WeakMap<XUnityRecoveryPlan, {
  revision: string; home: string; anchor: string; last: string; choices: XUnityRecoveryChoice[];
}>();
const stale = () => new Error(t('core.paths.recovery.stale'));

export async function planXUnityRecovery(profile: GameProfile, dataDir: string): Promise<XUnityRecoveryPlan> {
  const { review, evidence } = await snapshot(profile);
  const damaged = evidence?.current && !validIniBytes(evidence.current);
  const blocked = (availability: XUnityRecoveryPlan['availability']): XUnityRecoveryPlan =>
    damaged ? { state: 'unverified', availability, choices: [] } : { ...review, availability, choices: [] };
  if (!evidence) return blocked(review.state === 'clear' ? 'clear' : 'untrusted');
  const { target, backup, original, current, targetId, id, revision } = evidence;
  try {
    const authority = await readAuthority(profile, dataDir, id);
    if (authority.running) return blocked('busy');
    // A restored missing file has a fresh inode. Only a previous exclusive
    // create decision plus exact original bytes can justify acknowledging
    // that new file. This exception never permits overwriting it.
    const recreated = authority.requestedCreation && original && current?.equals(original);
    if (!await authority.matches(target, backup, original) ||
        (targetId && !authority.ownsTarget(targetId) && !recreated) ||
        (await snapshot(profile)).evidence?.revision !== revision) return blocked('changed');
    const choices: XUnityRecoveryChoice[] = [];
    if (current && !damaged && authority.canKeep(current)) choices.push('keep');
    if (original && !current?.equals(original)) choices.push('restore');
    if (!choices.length) return blocked('changed');
    const first = await pendingRecoveryPriority(profile.path);
    if (first === 'switch' || first === 'pending') return { ...blocked('busy'), blockedBy: first };
    if (first !== 'saving') return blocked('changed');
    const plan: XUnityRecoveryPlan = { ...review, availability: 'ready', choices };
    approvals.set(plan, { revision, home: path.resolve(dataDir), anchor: authority.revision,
      last: authority.last, choices: [...choices] });
    return plan;
  } catch { return blocked('untrusted'); }
}

export async function resolveXUnityRecovery(profile: GameProfile, dataDir: string,
  plan: XUnityRecoveryPlan, choice: XUnityRecoveryChoice,
): Promise<{ choice: XUnityRecoveryChoice; target: string; retained?: string }> {
  const approval = approvals.get(plan);
  approvals.delete(plan);
  if (!approval || !approval.choices.includes(choice) || approval.home !== path.resolve(dataDir)) throw stale();
  const checkOthers = () => requireNoCompetingOperation(profile.path, 'saving');
  await checkOthers();
  const check = async (claim?: string) => {
    const { evidence } = await snapshot(profile);
    if (!evidence || evidence.revision !== approval.revision) throw stale();
    const owner = await readAuthority(profile, dataDir, evidence.id);
    if (owner.revision !== approval.anchor || owner.last !== (claim ?? approval.last) ||
        (!claim && owner.running) || !await owner.matches(evidence.target, evidence.backup, evidence.original)) throw stale();
    return { owner, evidence };
  };
  const { owner, evidence: approved } = await check().catch(() => { throw stale(); });
  await checkOthers();
  const claim = await owner.claim(choice === 'restore' && !approved.current).catch(() => { throw stale(); });
  try {
    await checkOthers();
    const { evidence } = await check(claim.revision);
    const { id, target, backup, original, current, marker } = evidence;
    const expected = choice === 'restore' ? original : current;
    if (!expected) throw stale();
    let retained: string | undefined;
    const verify = async () => {
      const after = (await snapshot(profile)).evidence;
      if (!after || after.id !== id || !after.current?.equals(expected) ||
          (choice === 'keep' && after.revision !== approval.revision)) throw stale();
      const finalOwner = await readAuthority(profile, dataDir, id);
      if (finalOwner.last !== claim.revision || finalOwner.revision !== approval.anchor ||
          !await finalOwner.matches(target, backup, after.original)) throw stale();
      if (retained && !(await readConfigBytes(path.join(profile.path, retained), true)).equals(current!)) throw stale();
      // Retire only this approval's marker. A late block must still be
      // inside the INI transaction so it can undo its own write.
      await checkOthers();
      if (await identity(marker, 1024) !== evidence.markerId) throw stale();
      await fs.unlink(marker);
    };
    if (choice === 'restore') {
      await withTransaction({ root: profile.path, backupDir: BACKUP_DIR, beforeMutation: checkOthers }, async tx => {
        if (current) {
          const entry = await tx.write(target, expected, {
            expectedOriginal: current, conflictMessage: stale().message,
            beforeWrite: async () => { await check(claim.revision); },
          });
          retained = entry.backup;
          if (!retained || retained === backup) throw stale();
        } else {
          await check(claim.revision);
          await tx.create(target, expected);
        }
        await verify();
      });
    } else await verify();
    await owner.remove();
    return { choice, target, ...(retained ? { retained } : {}) };
  } catch (error) {
    if (error instanceof PendingOperationError) throw error;
    if (error instanceof Error && error.message === stale().message) throw stale();
    throw new Error(t('core.paths.recovery.failed'));
  } finally {
    await claim.remove();
    claim.release();
  }
}
