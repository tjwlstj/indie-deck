import { pendingRecoveryPriority, PendingOperationError } from '../install/pending-operation.ts';

/** Only for a new game change, never a preview, rollback or recovery. */
export async function requireNewModOperation(root: string) {
  const code = await pendingRecoveryPriority(root);
  if (!code) return;
  const error = new PendingOperationError(code);
  // Preserve the existing single-mod switch key for older callers.
  if (code === 'switch') error.message = 'ui.modProfiles.status.pending';
  throw error;
}
