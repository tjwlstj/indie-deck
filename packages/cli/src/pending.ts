import { pendingOperationKey, pendingRecoveryPriority, t, type PendingGameOperation } from '@indiedeck/core';

export function pendingInfo(code: PendingGameOperation) {
  return { code, error: t(pendingOperationKey(code)) };
}

/** Guide the next recovery even when several operations have left markers. */
export async function writeBlock(root: string) {
  const code = await pendingRecoveryPriority(root);
  if (code) return pendingInfo(code);
}

/** Never forward a raw filesystem error or a caller-supplied code. */
export function pendingFailure(error: unknown) {
  const code = error instanceof Error && 'code' in error ? error.code : undefined;
  if (code === 'pending' || code === 'switch' || code === 'saving') return pendingInfo(code);
}
