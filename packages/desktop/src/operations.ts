import crypto from 'node:crypto';
import type { RemovalBatchResult, RemovalItem, RemovalStop, t, UninstallResult } from '@indiedeck/core';

export type OperationKind = 'install' | 'install-font' | 'uninstall' | 'remove-translator' | 'reinstall-translator' | 'force-remove-translator' | 'install-after-cleanup' | 'force-install-after-cleanup';
export type OperationPhase =
  | 'queued' | 'preflight' | 'download' | 'verify' | 'backup' | 'extract'
  | 'configure' | 'manual' | 'receipt' | 'rollback' | 'redetect' | 'audit';

export interface OperationRequest {
  requestId: string;
  gameId: string;
  kind: OperationKind;
  planId?: string;
  includeFont?: boolean;
}

export interface OperationProgress extends OperationRequest {
  operationId: string;
  sequence: number;
  phase: OperationPhase;
  stepIndex: number;
  stepCount: number;
  description?: string;
  descriptionKey?: string;
  descriptionParams?: Record<string, string | number | undefined>;
  assetId?: string;
  received?: number;
  total?: number;
  fromCache?: boolean;
  status?: 'started' | 'progress' | 'completed' | 'skipped' | 'pending-user' | 'failed';
  integrity?: 'verified' | 'unverified' | 'mismatch';
  detail?: string;
  log?: string;
}

export interface OperationSnapshot extends OperationProgress {
  logs: string[];
}

export interface OperationResult {
  status: 'success' | 'needs-user-action' | 'failed';
  mutationStatus: 'committed' | 'rolled-back' | 'partial';
  rollbackStatus: 'complete' | 'partial' | 'not-run';
  rollbackFailures: { path: string; error: string; backup?: string; reviewPath?: string }[];
  removalStop?: RemovalStop;
  pendingReasonKey?: string;
  result?: unknown;
  error?: string;
  refreshStatus: 'complete' | 'failed';
  refreshError?: string;
  postState?: unknown;
}

export interface OperationOutcome extends OperationRequest, OperationResult {
  operationId: string;
  sequence: number;
  logs: string[];
}

// A rollback covers only the current receipt. Earlier removals stay committed.
// Keep control characters in file names from changing the visible log layout.
function displayPath(file: string): string {
  return file.replace(/[\u0000-\u001f\u007f-\u009f\u061c\u200e\u200f\u2028-\u202e\u2066-\u2069]/g,
    ch => '\\u' + ch.charCodeAt(0).toString(16).padStart(4, '0'));
}

export function removalOutcome(removed: UninstallResult[], translate: typeof t, rolledBack = false): Omit<OperationResult, 'refreshStatus'> {
  const recovery = removed.flatMap(row => row.recoveryFiles ?? []);
  if (rolledBack || recovery.length) {
    const prior = removed.length > (rolledBack ? 0 : 1);
    const complete = rolledBack && !prior;
    const error = translate(rolledBack ? 'ui.operation.modRemovalRolledBack' : 'ui.operation.modRecoveryRequired');
    return {
      status: 'failed', mutationStatus: complete ? 'rolled-back' : 'partial', rollbackStatus: complete ? 'complete' : 'partial',
      error: error + (prior ? ' ' + translate('ui.operation.modRemovalPrior') : ''), result: removed,
      rollbackFailures: recovery.map(({ path, backup, reviewPath }) => ({
        path: displayPath(path), ...(backup && { backup: displayPath(backup) }),
        ...(reviewPath && { reviewPath: displayPath(reviewPath) }),
        error: backup ? translate('ui.operation.modRecoveryBackup', { backup: displayPath(backup) })
          : translate('ui.operation.modRecoveryUnverified'),
      })),
    };
  }
  const needsReview = removed.some(row => row.receiptRetained || row.keptModified.length || row.missing.length);
  return {
    status: needsReview ? 'needs-user-action' : 'success', mutationStatus: 'committed',
    rollbackStatus: 'not-run', rollbackFailures: [], result: removed,
  };
}

export function removalItemLabel(item: RemovalItem): string {
  return item.kind + ' ' + displayPath(JSON.stringify(item.componentId));
}

export function removalBatchOutcome({ results, stop }: RemovalBatchResult, translate: typeof t): Omit<OperationResult, 'refreshStatus'> {
  const outcome = removalOutcome(results, translate, stop?.item.kind === 'mod' && stop.reason === 'rolled-back');
  if (!stop) return outcome;
  // Only the current receipt can have rolled back. Preserve verified copies
  // and any earlier committed removals in the normal recovery presentation.
  if (outcome.status === 'failed') return { ...outcome, removalStop: stop };
  const reason = stop.reason === 'pending' ? 'ui.mods.removalPending'
    : stop.reason === 'rolled-back' || stop.reason === 'recovery' ? 'ui.operation.removalBatch.reason.failed'
    : 'ui.operation.removalBatch.reason.' + stop.reason;
  // A non-mod writer may stop after changing only a subset of this
  // receipt. Never imply that a zero completed count reversed those writes.
  const partial = stop.completed > 0 || (stop.phase === 'execution' &&
    (stop.item.kind !== 'mod' || stop.reason === 'failed'));
  return {
    ...outcome, status: 'failed', mutationStatus: partial ? 'partial' : 'rolled-back',
    rollbackStatus: 'not-run', removalStop: stop,
    error: translate(reason) + (stop.completed ? ' ' + translate('ui.operation.modRemovalPrior') : ''),
  };
}

export type ProgressUpdate = Partial<Omit<OperationProgress, keyof OperationRequest | 'operationId' | 'sequence'>>;
type Reporter = (update: ProgressUpdate) => void;

/** In-memory operation lifetime, independent of Electron and the file writer.
 * A renderer reload can recover the last snapshot and every unacknowledged
 * outcome. This deliberately does not claim recovery after an app/OS crash. */
export class OperationManager {
  private active: OperationSnapshot | null = null;
  private readonly outcomes = new Map<string, OperationOutcome>();
  private readonly hooks: {
    enqueue: (work: () => Promise<void>) => void;
    progress: (event: OperationProgress) => void;
    outcome: (event: OperationOutcome) => void;
  };

  constructor(hooks: OperationManager['hooks']) { this.hooks = hooks; }

  start(request: OperationRequest, run: (report: Reporter) => Promise<OperationResult>) {
    if (this.active) throw new Error('Another file operation is already running.');
    // Preserve every result until ACK, and apply backpressure rather than
    // silently evicting the only recoverable final state of an older operation.
    if (this.outcomes.size >= 10) throw new Error('Reload the launcher to acknowledge pending operation results before starting another task.');
    if (typeof request.requestId !== 'string' || !/^[a-zA-Z0-9_-]{1,80}$/.test(request.requestId)) {
      throw new Error('Malformed operation request id.');
    }
    if (!['install', 'install-font', 'uninstall', 'remove-translator', 'reinstall-translator', 'force-remove-translator', 'install-after-cleanup', 'force-install-after-cleanup'].includes(request.kind)) throw new Error('Unknown operation kind.');
    if (!/^[0-9a-f]{16}$/.test(request.gameId)) throw new Error('Malformed game id.');

    const operationId = crypto.randomUUID();
    const snapshot: OperationSnapshot = {
      ...request, operationId, sequence: 0, phase: 'queued', stepIndex: 0, stepCount: 0, logs: [],
    };
    this.active = snapshot;
    const report: Reporter = (update) => {
      if (this.active !== snapshot) return;
      if (update.phase && update.phase !== snapshot.phase) {
        delete snapshot.received;
        delete snapshot.total;
        delete snapshot.fromCache;
        delete snapshot.assetId;
        delete snapshot.status;
        delete snapshot.integrity;
        delete snapshot.detail;
        delete snapshot.description;
        delete snapshot.descriptionKey;
        delete snapshot.descriptionParams;
      }
      delete snapshot.log;
      Object.assign(snapshot, update);
      snapshot.sequence += 1;
      if (update.log) {
        snapshot.logs.push(update.log);
        // Logs are supplemental UI data; avoid unbounded memory during a long
        // install. The final result still contains all performed plan steps.
        if (snapshot.logs.length > 500) snapshot.logs.shift();
      }
      const { logs: _logs, ...event } = snapshot;
      this.hooks.progress(structuredClone(event));
    };
    report({ phase: 'queued' });

    this.hooks.enqueue(async () => {
      let result: OperationResult;
      try {
        result = await run(report);
      } catch (err) {
        // All expected filesystem errors are normalised by the caller. This
        // last boundary still publishes exactly one terminal result if the
        // operation runner itself fails unexpectedly.
        result = {
          status: 'failed', mutationStatus: 'partial', rollbackStatus: 'not-run', rollbackFailures: [],
          error: err instanceof Error ? err.message : String(err),
          refreshStatus: 'failed', refreshError: 'The final game state could not be read.',
        };
      }
      const outcome: OperationOutcome = {
        ...request, operationId, sequence: snapshot.sequence + 1, logs: [...snapshot.logs], ...result,
      };
      this.outcomes.set(operationId, outcome);
      this.active = null;
      this.hooks.outcome(structuredClone(outcome));
    });
    return { requestId: request.requestId, operationId, gameId: request.gameId };
  }

  isActive(): boolean { return this.active !== null; }

  current(): { active: OperationSnapshot | null; outcomes: OperationOutcome[] } {
    return structuredClone({ active: this.active, outcomes: [...this.outcomes.values()] });
  }

  outcome(operationId: string): OperationOutcome | null {
    return structuredClone(this.outcomes.get(operationId) ?? null);
  }

  acknowledge(operationId: string): boolean { return this.outcomes.delete(operationId); }
}
