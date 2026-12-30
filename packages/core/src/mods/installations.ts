import { createHash } from 'node:crypto';
import path from 'node:path';
import { defaultDataDir } from '../install/download.ts';
import { assertModOwnership } from '../install/mod-removal.ts';
import { readSafeRemovalReceipts } from '../install/receipt-guard.ts';
import { restoreVerifiedPreimage, withTransaction } from '../install/transaction.ts';
import { MAX_ZIP_SOURCE_BYTES } from '../install/unzip.ts';
import { digest } from '../util/game-record.ts';
import {
  assertInstallation, bindStagedDll, closeInstallation, installationTargets, installReceipt, intendedReceipt,
  loadInstallation, matchesMove, movedIdentity, notices, type Installation, type Notice,
} from './install-record.ts';
import { requireNewModOperation } from './mutation-guard.ts';
import { inspectModPath, readModBytes, requireVacant } from './target.ts';
import { claimModWrites } from './write-lease.ts';
import { finalizePublication, inspectPayload, prepareReceipt, receiptPair } from './receipt-publication.ts';

type Action = 'close' | 'finish' | 'restore' | 'finalize';
export interface ModInstallationItem {
  loaderId: string;
  name: string;
  file: string;
  firstInstall?: true;
  backup?: string;
  state: 'original' | 'replaced' | 'recorded' | 'unverified' | 'busy' | 'linked' | 'vacant' | 'added' | 'dll-linked';
  receipt: 'missing' | 'empty' | 'verified' | 'other' | 'linked';
  temporary?: string;
  waitingForPublication?: boolean;
  backupVerified: boolean;
  revision: string;
  actions: Action[];
}
export interface ModInstallationReview {
  status: 'clear' | 'found' | 'unsafe';
  items: ModInstallationItem[];
}

const stale = () => new Error('ui.mods.stale');
const hash = (data: Buffer) => createHash('sha256').update(data).digest('hex');
const encoded = (j: Installation) => Buffer.from(JSON.stringify(intendedReceipt(j), null, 2));

function held({ marker, stamp }: Notice, state: 'busy' | 'unverified'): ModInstallationItem {
  const { name, loaderId, file, backup } = marker;
  return { name, loaderId, file, ...(marker.version === 2 ? { firstInstall: true as const } : { backup }), state, receipt: 'other', backupVerified: false,
    revision: digest([marker, stamp, state]), actions: [] };
}

async function inspect(j: Installation, waiting?: Set<ModInstallationItem>) {
  const { root, body, marker: m } = j;
  const row = held(j, 'unverified');
  const receipt = installReceipt(m.name);
  let file: string | undefined, backup: string | undefined, temporary: string | undefined;
  let original = false, replaced = false;
  if (m.version === 2) {
    const payload = await inspectPayload(j);
    file = payload?.stamp;
    temporary = payload?.temporary;
    if (!file && body.publication) return row;
    replaced = !!file && !temporary;
    original = !file;
  } else {
    backup = await inspectModPath(root, m.backup, false);
    file = await inspectModPath(root, m.file, false);
    if (!file || !backup || digest(backup) !== body.backup ||
        hash(await readModBytes(root, m.backup, MAX_ZIP_SOURCE_BYTES)) !== body.before) return row;
    row.backupVerified = true;
    const actual = hash(await readModBytes(root, m.file, MAX_ZIP_SOURCE_BYTES));
    const moved = await movedIdentity(root, m.file);
    original = actual === body.before && (digest(file) === body.original || matchesMove(body, 'restored', moved));
    replaced = actual === body.after && matchesMove(body, 'staged', moved);
  }
  const recheckPayload = async () => {
    await assertInstallation(j);
    await requireVacant(root, m.file + '.disabled', false);
    if (m.version === 2) {
      const now = await inspectPayload(j);
      if (now?.stamp !== file || now?.temporary !== temporary) throw stale();
    } else if (await inspectModPath(root, m.backup, false) !== backup ||
        await inspectModPath(root, m.file, false) !== file) throw stale();
  };
  await requireVacant(root, m.file + '.disabled', false);
  const pair = await receiptPair(j);
  if (pair) {
    if (!replaced) throw stale();
    await recheckPayload();
    row.state = 'linked';
    row.receipt = 'linked';
    row.temporary = pair.temporary;
    row.revision = digest([j.checksum, j.recordStamp, j.stamp, file, backup, pair.stamp, row.state]);
    row.actions = ['finalize'];
    return row;
  }
  const record = await inspectModPath(root, receipt, false);
  if (record) {
    const bytes = await readModBytes(root, receipt, 16 * 1024);
    if (!bytes.length) row.receipt = 'empty';
    else if ((m.version === 1 || body.publication) && bytes.equals(encoded(j))) row.receipt = 'verified';
  } else row.receipt = 'missing';

  // Empty or malformed files are not evidence that this installer created
  // them. Neither finish nor restore may delete or overwrite such a file.
  if (row.receipt === 'empty' || row.receipt === 'other') return row;
  const evidence = createHash('sha256');
  // A verified pair belonging to a different mod blocks the strict shared
  // inventory. Preserve independently verified local facts but no actions.
  const records = await readSafeRemovalReceipts(root, [], evidence).catch(() => undefined);
  if (!records) {
    await recheckPayload();
    if (await inspectModPath(root, receipt, false) !== record) throw stale();
    if (replaced || ((original || temporary) && !record)) waiting?.add(row);
    return row;
  }
  const matching = records.filter(r => r.kind === 'mod' &&
    r.componentId.normalize('NFC').toUpperCase() === m.name.normalize('NFC').toUpperCase());
  if (matching.length !== (record ? 1 : 0)) return row;
  const expected = intendedReceipt(j);
  if (record && (matching[0]?.id !== expected.id || matching[0]?.componentId !== m.name)) return row;
  assertModOwnership(expected, records.filter(r => r !== matching[0]));
  await recheckPayload();
  if (await inspectModPath(root, receipt, false) !== record) throw stale();
  if (temporary && !record && !body.publication) {
    row.state = 'dll-linked';
    row.temporary = temporary;
    row.actions = ['finalize'];
  } else if (original && !record) {
    row.state = m.version === 2 ? 'vacant' : 'original';
    row.actions = ['close'];
  } else if (replaced && record) {
    row.state = 'recorded';
    row.actions = ['close'];
  } else if (replaced && !record) {
    row.state = m.version === 2 ? 'added' : 'replaced';
    row.actions = m.version === 2 ? ['finish'] : ['finish', 'restore'];
  } else return row;
  row.revision = digest([j.checksum, j.recordStamp, j.stamp, file, backup, record, evidence.digest('hex'), row.state]);
  return row;
}

/** Re-read ownership and both published names after the transaction checks
 * its last entry. A disabled sibling or another DLL can have appeared while
 * the receipt was verified. Rollback still verifies only what it owns. */
export async function confirmFirstInstall(j: Installation) {
  if (j.marker.version !== 2) throw stale();
  if ((await inspect(j)).state !== 'recorded') throw stale();
}

/** Only ever inspect notices created for this game. No search of the
 * user's other games, plugins, old backups or launcher configuration. */
export async function reviewModInstallations(root: string, home = defaultDataDir()): Promise<ModInstallationReview> {
  const items: ModInstallationItem[] = [];
  const waiting = new Set<ModInstallationItem>();
  try {
    for (const n of await notices(root)) {
      const lease = await claimModWrites(root, installationTargets(n.marker)).catch(() => undefined);
      if (!lease) { items.push(held(n, 'busy')); continue; }
      try {
        const item = await inspect(await loadInstallation(root, home, n), waiting);
        lease.check();
        items.push(item);
      } catch { items.push(held(n, 'unverified')); }
      finally { await lease.release(); }
    }
    if (items.some(item => item.state === 'linked')) {
      for (const item of waiting) item.waitingForPublication = true;
    }
    return { status: items.length ? 'found' : 'clear', items };
  } catch { return { status: 'unsafe', items: [] }; }
}

type Options = { home?: string; scanSource?: (absoluteBackup: string, sha256: string) => Promise<void> };

export async function resolveModInstallation(root: string, revision: string, action: Action, options: Options = {}) {
  const home = options.home ?? defaultDataDir();
  if (typeof revision !== 'string' || !/^[a-f0-9]{64}$/.test(revision)) throw stale();
  const review = await reviewModInstallations(root, home);
  const approved = review.items.find(i => i.revision === revision && i.actions.includes(action));
  if (!approved) throw stale();
  const found = (await notices(root)).find(n => n.marker.file === approved.file);
  if (!found) throw stale();
  const lease = await claimModWrites(root, installationTargets(found.marker));
  try {
    const j = await loadInstallation(root, home, found);
    const { marker: m, body } = j;
    const receipt = installReceipt(m.name);
    const guard = async () => {
      await requireNewModOperation(root);
      await assertInstallation(j);
      lease.check();
    };
    const recheck = async () => {
      await guard();
      const current = await inspect(j);
      if (current.revision !== revision || !current.actions.includes(action)) throw stale();
    };
    await recheck();
    if (action === 'finalize') {
      await finalizePublication(j, approved.state === 'dll-linked' ? 'payload' : 'publication', recheck);
      return;
    }
    if (action === 'restore') {
      if (m.version !== 1 || !body.before || !options.scanSource) throw new Error('ui.mods.unsafe');
      const backup = path.join(root, m.backup);
      await options.scanSource(backup, body.before);
      await recheck();
      const original = await readModBytes(root, m.backup, MAX_ZIP_SOURCE_BYTES);
      const current = await readModBytes(root, m.file, MAX_ZIP_SOURCE_BYTES);
      if (hash(original) !== body.before || hash(current) !== body.after) throw stale();
      await restoreVerifiedPreimage(path.join(root, m.file), original, {
        current, backup, receipt: path.join(root, receipt),
        bindReplacement: async temporary => {
          await recheck();
          await bindStagedDll(j, temporary, 'restored');
        },
        beforePublish: async () => {
          await guard();
          if ((await inspect(j)).state !== 'replaced') throw stale();
        },
      });
      if ((await inspect(j)).state !== 'original') throw stale();
    } else if (action === 'finish') {
      // Create exclusively. Recheck after publication while only our own
      // receipt can still be rolled back, never the displaced user's DLL.
      await withTransaction({ root, backupDir: '.indiedeck/backups', beforeMutation: guard }, async tx => {
        await recheck();
        await tx.publishModFile(await prepareReceipt(j, guard, recheck));
        if (m.version === 1 && (await inspect(j)).state !== 'recorded') throw stale();
        await guard();
        await tx.verifyModInstallation();
        if (m.version === 2) await confirmFirstInstall(j);
      });
    }
    await guard();
    await closeInstallation(j);
  } finally { await lease.release(); }
}
