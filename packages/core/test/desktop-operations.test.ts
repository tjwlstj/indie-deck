import assert from 'node:assert/strict';
import { test } from 'node:test';
import { OperationManager, removalBatchOutcome, removalItemLabel, type OperationOutcome, type OperationProgress, type OperationResult } from '../../desktop/src/operations.ts';
import { applyCatalog } from '../../desktop/renderer/i18n.js';
import { appendRetainedFileLog, removalBatchLines, removalStoppedTitle, retainedFileReview } from '../../desktop/renderer/removal-display.js';
import type { RemovalStop } from '../src/install/removal-batch.ts';
import { getCatalog, getLocale, setLocale, t } from '../src/i18n/index.ts';

function harness() {
  const queue: (() => Promise<void>)[] = [];
  const progress: OperationProgress[] = [];
  const outcomes: OperationOutcome[] = [];
  const manager = new OperationManager({
    enqueue: (work) => queue.push(work), progress: (event) => progress.push(event), outcome: (event) => outcomes.push(event),
  });
  return { manager, queue, progress, outcomes };
}

const gameId = '0123456789abcdef';
const success: OperationResult = {
  status: 'success', mutationStatus: 'committed', rollbackStatus: 'not-run', rollbackFailures: [],
  refreshStatus: 'complete', postState: { gameId, gameRevision: 2 },
};

test('preflight rejection keeps unattempted items distinct from the retained receipt and never reports a rollback', async () => {
  const previous = getLocale();
  try {
    const item = { kind: 'mod', componentId: 'Bravo\u202e\nspoof' } as const;
    assert.doesNotMatch(removalItemLabel(item), /[\u202e\n]/);
    const untouched = [{ kind: 'mod', componentId: 'Alpha' } as const, { kind: 'font', componentId: 'Atlas' } as const];
    const blocked = { receipt: item.componentId, removed: [], restored: [], keptModified: ['Mods/B.dll'], missing: [], receiptRetained: true };
    for (const locale of ['ko', 'en']) {
      setLocale(locale);
      for (const reason of ['pending', 'switch', 'saving', 'ownership', 'changed', 'missing', 'backup', 'conflict', 'unsupported', 'stale', 'limit'] as const) {
        const stop: RemovalStop = { phase: 'preflight', reason, item, completed: 0, untouched };
        const results = ['pending', 'switch', 'saving'].includes(reason) ? [] : [blocked];
        const outcome = removalBatchOutcome({ results, stop }, t);
        assert.deepEqual([outcome.status, outcome.mutationStatus, outcome.rollbackStatus], ['failed', 'rolled-back', 'not-run']);
        assert.equal(outcome.error, t(reason === 'pending' ? 'ui.mods.removalPending' : 'ui.operation.removalBatch.reason.' + reason));
        assert.doesNotMatch(outcome.error!, /^ui\./);
        assert.deepEqual(outcome.rollbackFailures, []);
        assert.deepEqual(outcome.result, results);
        const h = harness();
        h.manager.start({ gameId, kind: 'uninstall', requestId: reason }, async () => ({ ...outcome, refreshStatus: 'complete' }));
        await h.queue[0]!();
        assert.deepEqual(h.manager.current().outcomes[0]?.removalStop, stop);
        assert.deepEqual(h.outcomes[0]?.removalStop, stop);
      }
    }
  } finally { setLocale(previous); }
});

test('execution stops retain earlier commits and distinguish an interrupted step from a verified rollback', () => {
  const completed = { receipt: 'Alpha', removed: ['Mods/A.dll'], restored: [], keptModified: [], missing: [] };
  const item = { kind: 'mod', componentId: 'Bravo' } as const;
  const unchanged = { kind: 'mod', componentId: 'Charlie' } as const;
  const recovery = { ...completed, receipt: 'Bravo', removed: [], receiptRetained: true,
    recoveryFiles: [{ path: 'Mods/B.dll', backup: '.indiedeck/mod-recovery/0.bin', reviewPath: 'Mods/B.dll.disabled' }] };
  assert.equal(removalBatchOutcome({ results: [completed] }, t).status, 'success');
  for (const [reason, key] of [
    ['rolled-back', 'ui.operation.modRemovalRolledBack'], ['recovery', 'ui.operation.modRecoveryRequired'],
    ['pending', 'ui.mods.removalPending'], ['failed', 'ui.operation.removalBatch.reason.failed'],
    ['stale', 'ui.operation.removalBatch.reason.stale'],
  ] as const) {
    const stop: RemovalStop = { phase: 'execution', reason, item, untouched: [unchanged], completed: 1 };
    const results = reason === 'recovery' ? [completed, recovery] : [completed];
    const outcome = removalBatchOutcome({ results, stop }, t);
    assert.equal(outcome.status, 'failed');
    assert.equal(outcome.mutationStatus, 'partial');
    assert.equal(outcome.rollbackStatus, reason === 'rolled-back' || reason === 'recovery' ? 'partial' : 'not-run');
    assert.equal(outcome.error, t(key) + ' ' + t('ui.operation.modRemovalPrior'));
    assert.deepEqual(outcome.removalStop, stop);
    assert.deepEqual(outcome.result, results);
    if (reason === 'recovery') {
      assert.deepEqual(outcome.rollbackFailures, [{ ...recovery.recoveryFiles[0],
        error: t('ui.operation.modRecoveryBackup', { backup: recovery.recoveryFiles[0]!.backup }) }]);
    } else assert.deepEqual(outcome.rollbackFailures, []);
  }
});

test('a font preflight stop distinguishes edited settings, already missing files and unavailable backups in both languages', () => {
  const previous = getLocale();
  try {
    const ini = 'BepInEx/config/AutoTranslatorConfig.ini';
    const missing = '.IndieDeck/BACKUPS/original.ini';
    const saved = '.indiedeck/backups/retained.ini';
    const row = { receipt: 'Atlas', receiptRetained: true, removed: [], restored: [], keptModified: [ini],
      missing: ['old.asset', missing], preservedBackups: [saved], ignored: 'fixture-private' };
    const stop: RemovalStop = { phase: 'preflight', reason: 'backup', completed: 0, item: { kind: 'font', componentId: 'Atlas' },
      untouched: [{ kind: 'translator', componentId: 'XUnity' }] };
    for (const locale of ['ko', 'en']) {
      setLocale(locale);
      applyCatalog({ locale, catalog: getCatalog() });
      const outcome = removalBatchOutcome({ stop, results: [row] }, t);
      const key = 'ui.operation.removalBatch.';
      assert.deepEqual([outcome.status, outcome.mutationStatus, outcome.rollbackStatus], ['failed', 'rolled-back', 'not-run']);
      assert.equal(removalStoppedTitle(outcome), t(key + 'stopped') + ' · ' + t(key + 'preflight'));
      assert.equal(removalBatchLines(outcome).completed, t(key + 'completed', { count: 0 }));
      assert.equal(outcome.error, t(key + 'reason.backup'));
      const review = retainedFileReview(outcome)!;
      assert.equal(review.partial, '');
      assert.equal(review.overflow, '');
      const log: string[] = [];
      appendRetainedFileLog(log, outcome);
      const expected = { keptModified: ini, missing: 'old.asset', missingBackup: missing, preservedBackups: saved };
      assert.deepEqual(review.groups.map(group => group.name), Object.keys(expected));
      for (const [name, file] of Object.entries(expected)) {
        const group = review.groups.find(group => group.name === name)!;
        assert.equal(group.label, t(key + 'files.' + name, { count: 1 }));
        assert.deepEqual(group.preview, [file]);
        assert.ok(log.includes(group.label) && log.includes('  "' + file + '"'));
      }
      assert.doesNotMatch(log.join('\n'), /fixture-private|ui\.operation\./);
    }
  } finally { setLocale(previous); applyCatalog({}); }
});

test('non-mod execution keeps the partial row out of completed counts and exposes overflow only in the full log', () => {
  const previous = getLocale();
  try {
    const done = { receipt: 'Earlier', removed: ['Mods/Earlier.dll'], restored: [], keptModified: [], missing: [] };
    const held = { receipt: 'Pack', receiptRetained: true, removed: ['A.dll', 'B.dll', 'C.dll', 'D.dll'],
      restored: ['Config.ini'], keptModified: ['Folder/X\u202e\nY'], missing: [], preservedBackups: ['.indiedeck/backups/Config.ini'] };
    for (const locale of ['ko', 'en']) {
      setLocale(locale);
      applyCatalog({ locale, catalog: getCatalog() });
      for (const [kind, reason, completed] of [
        ['font', 'stale', 0], ['loader', 'failed', 1], ['translator', 'saving', 0],
        // Unexpected contradictory metadata must never claim a mod rollback.
        ['font', 'rolled-back', 0],
      ] as const) {
        const stop: RemovalStop = { phase: 'execution', reason, completed, item: { kind, componentId: 'Pack' }, untouched: [] };
        const outcome = removalBatchOutcome({ stop, results: completed ? [done, held] : [held] }, t);
        assert.deepEqual([outcome.status, outcome.mutationStatus, outcome.rollbackStatus], ['failed', 'partial', 'not-run']);
        assert.equal(outcome.error!.includes(t('ui.operation.modRemovalPrior')), completed > 0);
        assert.ok(!outcome.error!.includes(t('ui.operation.modRemovalRolledBack')));
        const summary = removalBatchLines(outcome);
        assert.ok(summary.completed && summary.blocked);
        assert.equal(summary.completed.includes('Earlier'), completed > 0);
        assert.ok(!summary.completed.includes('Pack') && summary.blocked.includes('Pack'));
        const review = retainedFileReview(outcome)!;
        assert.equal(review.partial, t('ui.operation.removalBatch.partial'));
        assert.equal(review.overflow, t('ui.operation.removalBatch.more', { count: 1 }));
        assert.ok(review.groups[0] && review.groups[1]);
        assert.deepEqual(review.groups[0].preview, held.removed.slice(0, 3));
        assert.equal(review.groups[0].label, t('ui.operation.removalBatch.files.removed', { count: 4 }));
        assert.deepEqual(review.groups[1].preview, held.restored);
        const log: string[] = [];
        appendRetainedFileLog(log, outcome);
        assert.ok(log.includes(review.partial) && log.includes('  "D.dll"') && log.includes('  "Folder/X\\u202e\\nY"'));
        assert.ok(log.every(line => !/Earlier|\u202e|\n|ui\.operation\./.test(line)));
        assert.equal(retainedFileReview({ ...outcome, result: [done] }), undefined);
        assert.equal(retainedFileReview({ ...outcome, removalStop: undefined }), undefined);
        const mod = { ...stop, item: { ...stop.item, kind: 'mod' } };
        assert.equal(retainedFileReview({ ...outcome, removalStop: mod }), undefined);
      }
    }
  } finally { setLocale(previous); applyCatalog({}); }
});

test('Unity translator cleanup and reinstall use the same recoverable slot and preview correlation', async () => {
  const h = harness();
  for (const kind of ['remove-translator', 'reinstall-translator', 'force-remove-translator'] as const) {
    const started = h.manager.start({ gameId, kind, requestId: kind, planId: 'opaque-preview' }, async (report) => {
      report({ phase: 'backup', stepIndex: 3, stepCount: 5 });
      return success;
    });
    assert.equal(h.manager.current().active?.kind, kind);
    await h.queue.at(-1)!();
    assert.equal(h.manager.outcome(started.operationId)?.planId, 'opaque-preview');
    assert.equal(h.manager.acknowledge(started.operationId), true);
  }
});

test('font maintenance uses the same queue, correlation and recoverable outcome', async () => {
  const h = harness();
  h.manager.start({ gameId, kind: 'install-font', requestId: 'font-request', planId: 'opaque-font-plan' }, async (report) => {
    report({ phase: 'configure', stepIndex: 2, stepCount: 3 });
    return success;
  });
  assert.equal(h.manager.current().active?.kind, 'install-font');
  assert.throws(() => h.manager.start({ gameId, kind: 'install', requestId: 'overlap' }, async () => success), /already running/);
  await h.queue[0]!();
  assert.equal(h.outcomes[0]?.kind, 'install-font');
  assert.equal(h.outcomes[0]?.planId, 'opaque-font-plan');
  assert.equal(h.outcomes[0]?.refreshStatus, 'complete');
});

test('start reserves one slot and exposes queued progress before the file writer runs', async () => {
  const h = harness();
  let writes = 0;
  const first = h.manager.start({ gameId, kind: 'install', requestId: 'request1' }, async (report) => {
    writes += 1;
    report({ phase: 'download', stepIndex: 1, stepCount: 3, assetId: 'loader', received: 10, total: 20 });
    report({ log: 'downloaded loader' });
    report({ phase: 'extract', stepIndex: 2 });
    return success;
  });
  assert.equal(writes, 0);
  assert.equal(h.manager.current().active?.operationId, first.operationId);
  assert.equal(h.progress[0]?.phase, 'queued');
  assert.throws(() => h.manager.start({ gameId, kind: 'uninstall', requestId: 'request2' }, async () => success), /already running/);
  await h.queue[0]!();
  assert.equal(writes, 1);
  assert.equal(h.outcomes.length, 1);
  assert.deepEqual(h.progress.map((event) => event.sequence), [1, 2, 3, 4]);
  assert.equal(h.progress.at(-1)?.received, undefined, 'download bytes cannot become extraction percent');
  assert.equal(h.progress.at(-1)?.assetId, undefined);
  assert.equal(h.outcomes[0]?.sequence, 5);
  assert.equal(h.manager.current().active, null);
});

test('a renderer can recover and acknowledge results after missing every event', async () => {
  const h = harness();
  const started = h.manager.start({ gameId, kind: 'install', requestId: 'recover' }, async (report) => {
    report({ phase: 'verify', fromCache: true, log: 'cached archive verified' });
    const snapshot = h.manager.current().active;
    assert.equal(snapshot?.fromCache, true);
    assert.deepEqual(snapshot?.logs, ['cached archive verified']);
    snapshot!.logs.push('renderer cannot mutate main state');
    return success;
  });
  await h.queue[0]!();
  assert.deepEqual(h.manager.current().outcomes[0]?.logs, ['cached archive verified']);
  assert.equal(h.manager.outcome(started.operationId)?.refreshStatus, 'complete');
  assert.equal(h.manager.acknowledge('unknown'), false);
  assert.equal(h.manager.outcome(started.operationId)?.status, 'success');
  assert.equal(h.manager.acknowledge(started.operationId), true);
  assert.equal(h.manager.outcome(started.operationId), null);
  assert.deepEqual(h.manager.current().outcomes, []);
});

test('unexpected runner failure settles once, releases the slot and does not claim rollback', async () => {
  const h = harness();
  h.manager.start({ gameId, kind: 'install', requestId: 'failure' }, async () => { throw new Error('unexpected'); });
  await h.queue[0]!();
  assert.equal(h.outcomes.length, 1);
  assert.equal(h.outcomes[0]?.status, 'failed');
  assert.equal(h.outcomes[0]?.error, 'unexpected');
  assert.equal(h.outcomes[0]?.rollbackStatus, 'not-run');
  assert.equal(h.outcomes[0]?.refreshStatus, 'failed');
  const next = h.manager.start({ gameId, kind: 'uninstall', requestId: 'next' }, async () => success);
  await h.queue[1]!();
  assert.equal(h.outcomes.length, 2);
  assert.equal(h.manager.outcome(next.operationId)?.status, 'success');
  assert.notEqual(h.outcomes[0]?.operationId, next.operationId);
});

test('operation ids are main-issued and malformed correlation ids cannot reserve a slot', () => {
  const h = harness();
  for (const requestId of [undefined, '', '../bad', 'x'.repeat(81)]) {
    assert.throws(() => h.manager.start({ gameId, kind: 'install', requestId: requestId as string }, async () => success), /request id/);
  }
  assert.equal(h.manager.isActive(), false);
  assert.equal(h.queue.length, 0);
});

test('unacknowledged results apply backpressure without losing recovery evidence', async () => {
  const h = harness();
  for (let index = 0; index < 10; index += 1) {
    h.manager.start({ gameId, kind: 'install', requestId: `retained-${index}` }, async () => success);
    await h.queue[index]!();
  }
  assert.throws(() => h.manager.start({ gameId, kind: 'install', requestId: 'overflow' }, async () => success), /acknowledge/);
  assert.equal(h.manager.current().outcomes.length, 10);
  h.manager.acknowledge(h.outcomes[0]!.operationId);
  h.manager.start({ gameId, kind: 'install', requestId: 'resumed' }, async () => success);
  assert.equal(h.manager.isActive(), true);
});
