import fsp from 'node:fs/promises';
import path from 'node:path';
import { pendingConfigFile } from '../config/xunity-paths.ts';
import { t } from '../i18n/index.ts';
import { requireNoModSwitch } from '../mods/switch-guard.ts';
import { requireNoModRemoval } from './mod-removal-record.ts';

// A pending save protects the whole removal sequence. A receipt can own
// several kinds of file and must not override the guard, even with force.
export async function requireNoPendingSave(root: string) {
  const marker = path.join(root, pendingConfigFile);
  try {
    const parent = await fsp.lstat(path.dirname(marker));
    if (!parent.isDirectory() || parent.isSymbolicLink()) throw new Error(t('core.paths.inaccessible'));
    await fsp.lstat(marker);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw new Error(t('core.paths.inaccessible'));
  }
  throw new Error(t('core.paths.interrupted'));
}

const reasons = {
  saving: 'ui.maintenance.reason.configPending',
  switch: 'ui.maintenance.reason.modSwitchPending',
  pending: 'ui.maintenance.reason.modRemovalPending',
} as const;
export type PendingGameOperation = keyof typeof reasons;

/** Only the removal journal may use this subset. It verifies its own claim separately. */
export async function pendingOutsideRemoval(root: string): Promise<'saving' | 'switch' | undefined> {
  try { await requireNoPendingSave(root); } catch { return 'saving'; }
  try { await requireNoModSwitch(root); } catch { return 'switch'; }
}

/** Never read a marker's contents or treat a malformed/inaccessible one as permission. */
export async function pendingGameOperation(root: string): Promise<PendingGameOperation | undefined> {
  const first = await pendingOutsideRemoval(root);
  if (first) return first;
  try { await requireNoModRemoval(root); } catch { return 'pending'; }
}

export function pendingOperationKey(code: PendingGameOperation) {
  return reasons[code];
}

export class PendingOperationError extends Error {
  readonly code: PendingGameOperation;
  constructor(code: PendingGameOperation) {
    super(t(reasons[code]));
    this.code = code;
  }
}

// Recovery is ordered by what each operation must wait for. Profile recovery
// can run first, removal already waits for it, then config recovery may run.
// This ranks the next review only. A marker never authorizes a write.
async function firstConflict(root: string, own?: PendingGameOperation): Promise<PendingGameOperation | undefined> {
  if (own !== 'switch') {
    try { await requireNoModSwitch(root); } catch { return 'switch'; }
  }
  if (own !== 'pending') {
    try { await requireNoModRemoval(root); } catch { return 'pending'; }
  }
  if (own !== 'saving') {
    try { await requireNoPendingSave(root); } catch { return 'saving'; }
  }
}

export async function pendingRecoveryPriority(root: string): Promise<PendingGameOperation | undefined> {
  return firstConflict(root);
}

/** Only for a writer that separately verifies its own marker and authority. */
export async function requireNoCompetingOperation(root: string, owner: PendingGameOperation): Promise<void> {
  const code = await firstConflict(root, owner);
  if (code) throw new PendingOperationError(code);
}

export async function requireNoPendingGameOperation(root: string): Promise<void> {
  const code = await pendingGameOperation(root);
  if (code) throw new PendingOperationError(code);
}
