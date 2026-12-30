import assert from 'node:assert/strict';
import test from 'node:test';
import { applyCatalog } from '../../desktop/renderer/i18n.js';
import { operationBackup, sameWriteHold } from '../../desktop/renderer/maintenance-model.js';
import { removalOutcome } from '../../desktop/src/operations.ts';
import { getCatalog, getLocale, setLocale, t } from '../src/i18n/index.ts';
import { readFileSync } from 'node:fs';

class Element {
  className = ''; dataset: Record<string, string> = {}; children: Element[] = [];
  textContent = ''; hidden = false; value?: number;
  attributes = new Map<string, string>();
  append(...items: Element[]) { this.children.push(...items); }
  addEventListener() {}
  setAttribute(key: string, value: string) { this.attributes.set(key, value); }
  removeAttribute(key: string) { if (key === 'value') delete this.value; }
  querySelector(selector: string): Element | undefined {
    if (this.className.split(' ').includes(selector.slice(1))) return this;
    for (const child of this.children) {
      const match = child.querySelector(selector);
      if (match) return match;
    }
  }
}

test('only an unchanged game and an identical confirmed preflight reason may share a notice', () => {
  const key = 'ui.maintenance.reason.modRemovalPending';
  const detail = { profile: { id: 'A' }, pendingOperationKey: key, recoveryPriority: 'pending' };
  const held = { gameId: 'A', kind: 'reinstall-translator', status: 'failed', mutationStatus: 'rolled-back',
    rollbackStatus: 'not-run', rollbackFailures: [], refreshStatus: 'complete', pendingReasonKey: key,
    error: 'Translated before the renderer reloaded' };
  assert.equal(sameWriteHold(held, detail), true);
  assert.equal(sameWriteHold(held, { ...detail, pendingOperationKey: 'ui.maintenance.reason.configPending' }), true);
  for (const other of [undefined, {}, { ...detail, profile: { id: 'B' } }, { ...detail, recoveryPriority: 'switch' },
    { ...detail, recoveryPriority: undefined, pendingOperationKey: undefined }]) assert.equal(sameWriteHold(held, other), false);
  for (const change of [
    { kind: 'uninstall' }, { status: 'success' }, { status: 'needs-user-action' },
    { pendingReasonKey: undefined }, { pendingReasonKey: 'ui.maintenance.reason.stale' },
    { mutationStatus: 'partial' }, { mutationStatus: 'committed' }, { rollbackStatus: 'complete' },
    { rollbackStatus: 'partial' }, { rollbackFailures: undefined }, { rollbackFailures: [{ path: 'Mods/changed' }] },
    { result: { backupDirectory: 'backup' } }, { result: [] }, { removalStop: { phase: 'execution' } },
    { refreshStatus: 'failed' }, { refreshError: 'stale' },
  ]) assert.equal(sameWriteHold({ ...held, ...change }, detail), false, JSON.stringify(change));
});

test('changed priority and partial restoration preserve previous reason and keyboard-accessible backup details', async () => {
  (globalThis as any).window = { indiedeck: {} };
  (globalThis as any).document = { createElement: () => new Element() };
  const previous = getLocale();
  try {
    const { operationCard } = await import('../../desktop/renderer/panels/detail.js');
    for (const locale of ['ko', 'en']) {
      setLocale(locale);
      applyCatalog({ locale, catalog: getCatalog() });
      const reason = 'ui.maintenance.reason.modRemovalPending';
      const detail = { profile: { id: 'A' }, pendingOperationKey: reason, recoveryPriority: 'pending' };
      const held = { gameId: 'A', kind: 'reinstall-translator', pendingReasonKey: reason, error: t(reason),
        mutationStatus: 'rolled-back', rollbackStatus: 'not-run', status: 'failed', refreshStatus: 'complete',
        rollbackFailures: [], postState: { detail } };
      const changed = operationCard({ kind: held.kind, outcome: held }, { ...detail, recoveryPriority: 'switch' });
      assert.equal(changed.querySelector('.operation-phase').textContent, t('ui.operation.previousStop'));
      assert.equal(changed.querySelector('.operation-error').textContent, held.error);
      const backup = '.indiedeck/backups/fixture';
      const failure = { path: 'Mods/Example.dll', error: 'unavailable', backup: backup + '/Example.dll' };
      const partial = { ...held, mutationStatus: 'partial', rollbackStatus: 'partial', rollbackFailures: [failure],
        result: { backupDirectory: backup } };
      const card = operationCard({ kind: held.kind, outcome: partial }, detail);
      assert.equal(card.querySelector('.operation-error').textContent, held.error);
      assert.equal(card.querySelector('.operation-phase').textContent, t('ui.operation.failedRollbackPartial'));
      const path = card.querySelector('.operation-backup');
      assert.ok(path.open);
      assert.equal(path.querySelector('.operation-path').textContent, backup);
      assert.equal(path.querySelector('.operation-path').attributes.get('tabindex'), '0');
      assert.equal(card.querySelector('.operation-log-open').attributes.get('aria-controls'), 'installationLogDialog');
      const errors = card.querySelector('.operation-errors').children[0].children;
      assert.deepEqual(errors.filter((node: Element) => node.attributes.get('tabindex') === '0')
        .map((node: Element) => node.textContent), [failure.path, failure.backup]);
      for (const name of ['backupDirectory', 'backupPath', 'quarantine', 'backup']) {
        assert.equal(operationBackup({ ...partial, result: { [name]: backup } })?.path, backup);
      }
    }
  } finally {
    delete (globalThis as any).window;
    delete (globalThis as any).document;
    setLocale(previous);
    applyCatalog({});
  }
});

test('mod rollback card and operation log distinguish verified copies, unverified originals and earlier removals', async () => {
  (globalThis as any).window = { indiedeck: {} };
  (globalThis as any).document = { createElement: () => new Element() };
  const previous = getLocale();
  try {
    const { operationCard } = await import('../../desktop/renderer/panels/detail.js');
    const done = { removed: ['Mods/Old.dll'], restored: [], missing: [], keptModified: [] };
    const first = 'BepInEx/plugins.disabled/Pack/A.dll', second = 'BepInEx/plugins.disabled/Pack/B.dll';
    const backup = '.indiedeck/backups/recovery/1.bin';
    const conflict = { removed: [], restored: [], missing: [second], keptModified: [first], receiptRetained: true,
      recoveryFiles: [{ path: first, backup, reviewPath: 'BepInEx/plugins/Pack' }, { path: second }] };
    for (const locale of ['ko', 'en']) {
      setLocale(locale);
      applyCatalog({ locale, catalog: getCatalog() });
      const op = removalOutcome([conflict], t);
      assert.deepEqual([op.status, op.mutationStatus, op.rollbackStatus], ['failed', 'partial', 'partial']);
      const card = operationCard({ kind: 'uninstall', requestId: 'fixture', outcome: { ...op, refreshStatus: 'complete' } });
      assert.match(card.className, /\berr\b/);
      assert.equal(card.querySelector('.operation-phase').textContent, locale === 'ko' ? '모드 제거 중단' : 'Mod removal stopped');
      assert.equal(card.querySelector('.operation-error').textContent, t('ui.operation.modRecoveryRequired'));
      assert.equal(card.querySelector('.operation-actions-needed'), undefined);
      const [verified, unknown] = card.querySelector('.operation-errors').children;
      assert.equal(verified.querySelector('.mod-recovery-target').textContent, first);
      assert.equal(verified.querySelector('.mod-recovery-copy').textContent, backup);
      assert.equal(verified.querySelector('.mod-recovery-review').textContent, 'BepInEx/plugins/Pack');
      assert.equal(unknown.querySelector('.mod-recovery-review'), undefined);
      assert.equal(unknown.querySelector('.mod-recovery-target').textContent, second);
      assert.equal(unknown.querySelector('.mod-recovery-copy'), undefined);
      assert.equal(unknown.querySelector('.mod-recovery-unknown').textContent, t('ui.operation.modRecoveryUnverified'));
      assert.equal(card.querySelector('.operation-log-open').textContent, t('ui.operation.removalLog'));
      assert.deepEqual(op.rollbackFailures.map(item => item.error), [
        t('ui.operation.modRecoveryBackup', { backup }), t('ui.operation.modRecoveryUnverified')]);
      const complete = removalOutcome([], t, true);
      assert.deepEqual([complete.status, complete.mutationStatus, complete.rollbackStatus], ['failed', 'rolled-back', 'complete']);
      assert.equal(complete.error, t('ui.operation.modRemovalRolledBack'));
      const partial = removalOutcome([done], t, true);
      assert.deepEqual([partial.status, partial.mutationStatus, partial.rollbackStatus], ['failed', 'partial', 'partial']);
      assert.equal(partial.error, complete.error + ' ' + t('ui.operation.modRemovalPrior'));
      assert.equal(removalOutcome([done, conflict], t).error, op.error + ' ' + t('ui.operation.modRemovalPrior'));
      assert.equal(removalOutcome([done], t).status, 'success');
      assert.equal(removalOutcome([{ ...done, receiptRetained: true }], t).status, 'needs-user-action');
      const unsafe = removalOutcome([{ ...conflict, recoveryFiles: [{ path: first + '\u202e\nwrong' }] }], t);
      assert.equal(unsafe.rollbackFailures[0]!.path, first + '\\u202e\\u000awrong');
    }
  } finally {
    delete (globalThis as any).window;
    delete (globalThis as any).document;
    setLocale(previous);
    applyCatalog({});
  }
});

test('installation card reports only measured file progress and drops obsolete asset labels on phase changes', async () => {
  (globalThis as any).window = { indiedeck: {} };
  (globalThis as any).document = { createElement: () => new Element() };
  try {
    const { operationCard, updateOperationProgress } = await import('../../desktop/renderer/panels/detail.js');
    for (const locale of ['en', 'ko']) {
      const strings = JSON.parse(readFileSync(new URL('../../../locales/' + locale + '.json', import.meta.url), 'utf8')).ui.operation;
      const catalog = Object.fromEntries(Object.entries(strings).map(([key, value]) => ['ui.operation.' + key, value]));
      for (const [key, value] of Object.entries(strings.phase)) catalog['ui.operation.phase.' + key] = value;
      applyCatalog({ locale, catalog });
      const op = { requestId: 'r1', kind: 'install', phase: 'download', stepIndex: 2, stepCount: 5,
        assetId: 'Translator.zip', total: 1000, received: 999 };
      const card = operationCard(op);
      const find = (name: string) => card.querySelector('.operation-' + name);
      const update = (change: object) => updateOperationProgress(card, { ...op, ...change });
      const progress = find('progress'), log = find('log-open');
      assert.equal(progress.value, 99.9);
      assert.equal(find('percent').textContent, '99%');
      assert.equal(find('item').textContent, 'Translator.zip');
      assert.equal(find('phase').textContent, strings.phase.download);
      update({ requestId: 'older', received: 5 });
      assert.equal(progress.value, 99.9);
      update({ received: 2048, total: 0, assetId: 'Fonts.7z' });
      assert.equal(find('amount').textContent, '2.0 KiB · ' + strings.unknownSize);
      assert.equal(find('item').textContent, 'Fonts.7z');
      assert.equal(progress.value, undefined);
      assert.equal(find('percent').hidden, true);
      update({ fromCache: true });
      assert.equal(find('phase').textContent, strings.usingCache);
      assert.equal(progress.value, undefined);
      update({ phase: 'verify' });
      assert.equal(find('phase').textContent, strings.phase.verify);
      assert.equal(progress.value, undefined);
      update({ phase: 'backup' });
      assert.equal(find('phase').textContent, strings.phase.backup);
      assert.equal(find('meta').hidden, true);
      assert.equal(find('item').textContent, '');
      update({ phase: 'extract', kind: 'install-font' });
      assert.equal(find('phase').textContent, strings.writingFont);
      update({ phase: 'audit' });
      assert.equal(find('step').hidden, true);
      assert.equal(find('progress'), progress);
      assert.equal(find('log-open'), log);
    }
  } finally {
    delete (globalThis as any).window;
    delete (globalThis as any).document;
    applyCatalog({});
  }
});
