import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  canConfirmTranslatorMaintenance, canReviewCompletedCleanup, captureFreshInstall, captureTranslatorMaintenance,
  freshConflictReviewId, freshFontOutcomeKey, hasTranslatorMaintenance, matchesReinstallChoice,
  reinstallChoices, translatorMaintenancePresentation,
} from '../../desktop/renderer/maintenance-model.js';
import {
  archiveCandidatePresentation, archiveRecordForGame, isArchiveActive,
  mergeArchiveRecords, reduceArchiveProgress,
} from '../../desktop/renderer/archive-model.js';
import { createProvisionalOperation, reduceOperationOutcome, reduceOperationProgress } from '../../desktop/renderer/state-model.js';

function context() {
  return {
    profile: { id: 'game-a', engineId: 'unity' },
    translatorMaintenance: {
      supported: true, previewId: 'opaque-preview-a', canRemove: true, canReinstall: true,
      files: [{ path: 'BepInEx/plugins/XUnity.AutoTranslator/XUnity.AutoTranslator.Plugin.Core.dll', size: 42, sha256: 'digest', managed: false }],
      preservedPaths: ['AutoTranslator/Config.ini'], targetVersion: '5.5.2',
    },
  };
}

test('translator maintenance is Unity-only and requires explicit main-issued capability and preview id', () => {
  assert.equal(hasTranslatorMaintenance(context()), true);
  for (const engineId of ['rpgmaker-mv', 'renpy', 'unknown']) {
    assert.equal(hasTranslatorMaintenance({ ...context(), profile: { id: 'game-a', engineId } }), false);
  }
  assert.equal(translatorMaintenancePresentation(context()).canRemove, true);
  assert.equal(translatorMaintenancePresentation(context(), true).canReinstall, false);
  assert.equal(translatorMaintenancePresentation({ ...context(), translatorMaintenance: { ...context().translatorMaintenance, previewId: '' } }).canRemove, false);
  assert.equal(translatorMaintenancePresentation({ ...context(), translatorMaintenance: { ...context().translatorMaintenance, canReinstall: false } }).canReinstall, false);
});

test('confirmation captures exact displayed files and opaque preview without granting arbitrary file authority', () => {
  const detail = context();
  const captured = captureTranslatorMaintenance(detail, 'reinstall-translator');
  assert.equal(captured.planId, 'opaque-preview-a');
  assert.equal(captured.gameId, 'game-a');
  assert.deepEqual(captured.files, detail.translatorMaintenance.files);
  detail.translatorMaintenance.files[0].path = 'changed-after-confirmation.dll';
  assert.notEqual(captured.files[0].path, detail.translatorMaintenance.files[0].path);
  assert.equal(captureTranslatorMaintenance(detail, 'install'), null);
  assert.equal(captureTranslatorMaintenance(detail, 'remove-translator', true), null);
});

test('confirmation refuses changed game selection and refreshed opaque authority', () => {
  const detail = context();
  const captured = captureTranslatorMaintenance(detail, 'remove-translator');
  assert.equal(canConfirmTranslatorMaintenance({ selected: 'game-a', detail }, captured), true);
  assert.equal(canConfirmTranslatorMaintenance({ selected: 'game-b', detail }, captured), false);
  assert.equal(canConfirmTranslatorMaintenance({ selected: 'game-a', detail: { ...detail, translatorMaintenance: { ...detail.translatorMaintenance, previewId: 'new-preview' } } }, captured), false);
});

test('an ambiguous loader choice requires a new reinstall-only preview for the exact displayed target', () => {
  const safe = { variantId: 'melonmod', loaderName: 'MelonLoader', version: '5.6.1' };
  const blocked = { ...safe, variantId: 'bepinex', loaderName: 'BepInEx', blockedReasonKey: 'ui.maintenance.reason.sharedChanged' };
  const base = { ...context().translatorMaintenance, scope: 'standard', canReinstall: false,
    reinstallBlockReasonKey: 'ui.maintenance.reason.loaderChoice', reinstallChoices: [safe, blocked] };
  const detail = { ...context(), translatorMaintenance: base };
  const selected = { scope: 'standard', supported: true, canRemove: false, canReinstall: true,
    variantId: safe.variantId, targetVersion: safe.version, loaderName: safe.loaderName, previewId: 'new-preview' };
  assert.deepEqual(reinstallChoices(detail), [safe, blocked]);
  assert.equal(captureTranslatorMaintenance(detail, 'reinstall-translator'), null);
  assert.ok(captureTranslatorMaintenance(detail, 'remove-translator'));
  assert.ok(matchesReinstallChoice(detail, safe, selected));
  assert.equal(matchesReinstallChoice(detail, { ...safe }, selected), false);
  assert.equal(matchesReinstallChoice(detail, blocked, { ...selected, ...blocked }), false);
  for (const change of [{ previewId: base.previewId }, { previewId: '' }, { scope: 'fresh' }, { supported: false },
    { variantId: 'bepinex' }, { loaderName: 'Other' }, { targetVersion: '6.0' }, { canReinstall: false },
    { canRemove: true }, { installsLoader: true }]) {
    assert.equal(matchesReinstallChoice(detail, safe, { ...selected, ...change }), false);
  }
  for (const change of [{ supported: false }, { scope: 'force' }, { previewId: '' }, { canRemove: false },
    { canReinstall: true }, { reinstallBlockReasonKey: 'ui.maintenance.reason.receipt' },
    { reinstallChoices: [safe, safe] }, { reinstallChoices: [{ ...safe, variantId: '../outside' }] }]) {
    assert.deepEqual(reinstallChoices({ ...detail, translatorMaintenance: { ...base, ...change } }), []);
  }
});

test('force confirmation binds the separately inspected files to the current game and game detail revision', () => {
  const detail = context();
  const forcePreview = {
    scope: 'force', supported: true, previewId: 'force-preview', canRemove: true,
    files: [{ path: 'BepInEx/plugins/old/XUnity.AutoTranslator.Plugin.Core.dll', size: 60, sha256: 'force-digest', managed: false }],
    preservedPaths: ['BepInEx/plugins/old/CustomTranslator.dll'],
    warnings: ['An assembly-patching translator remains.'],
  };
  const kind = 'force-remove-translator';
  assert.equal(captureTranslatorMaintenance(detail, kind, false), null);
  assert.equal(captureTranslatorMaintenance(detail, kind, true, forcePreview), null);
  assert.equal(captureTranslatorMaintenance(detail, kind, false, { ...forcePreview, scope: 'standard' }), null);
  assert.equal(captureTranslatorMaintenance(detail, kind, false, { ...forcePreview, files: [] }), null);
  assert.equal(captureTranslatorMaintenance(detail, kind, false, { ...forcePreview, canRemove: false }), null);
  const captured = captureTranslatorMaintenance(detail, kind, false, forcePreview);
  assert.ok(captured);
  assert.equal(captured.planId, forcePreview.previewId);
  assert.deepEqual(captured.files, forcePreview.files);
  assert.deepEqual(captured.preservedPaths, forcePreview.preservedPaths);
  assert.deepEqual(captured.warnings, forcePreview.warnings);
  assert.equal(canConfirmTranslatorMaintenance({ selected: detail.profile.id, detail }, captured), true);
  assert.equal(canConfirmTranslatorMaintenance({ selected: 'game-b', detail }, captured), false);
  const refreshed = { ...detail, translatorMaintenance: { ...detail.translatorMaintenance, previewId: 'refreshed' } };
  assert.equal(canConfirmTranslatorMaintenance({ selected: detail.profile.id, detail: refreshed }, captured), false);
  forcePreview.files[0].path = 'changed.dll';
  assert.notEqual(captured.files[0].path, forcePreview.files[0].path);
  forcePreview.warnings.length = 0;
  assert.equal(captured.warnings.length, 1);
});

test('a committed and refreshed force cleanup offers installation only in the game it cleaned', () => {
  const detail = context();
  const outcome = { status: 'success', mutationStatus: 'committed', refreshStatus: 'complete' };
  const op = { gameId: detail.profile.id, kind: 'force-remove-translator', outcome };
  assert.equal(canReviewCompletedCleanup(detail, op), true);
  assert.equal(canReviewCompletedCleanup(detail, { ...op, gameId: 'other' }), false);
  assert.equal(canReviewCompletedCleanup(detail, { ...op, kind: 'uninstall' }), false);
  assert.equal(canReviewCompletedCleanup(null, op), false);
  for (const changes of [{ refreshStatus: 'failed' }, { status: 'failed' }, { mutationStatus: 'rolled-back' }]) {
    assert.equal(canReviewCompletedCleanup(detail, { ...op, outcome: { ...outcome, ...changes } }), false);
  }
});

test('a standard or manual cleanup can offer fresh install only after refresh without any active or managed XUnity', () => {
  const detail = context();
  const outcome = { status: 'success', mutationStatus: 'committed', refreshStatus: 'complete' };
  const translatorId = 'xunity-autotranslator';
  for (const kind of ['remove-translator', 'force-remove-translator']) {
    const op = { kind, gameId: detail.profile.id, outcome };
    assert.equal(canReviewCompletedCleanup(detail, op), true);
    assert.equal(canReviewCompletedCleanup(detail, { ...op, outcome: { ...outcome, refreshStatus: 'failed' } }), false);
    assert.equal(canReviewCompletedCleanup({ ...detail, profile: { ...detail.profile, installedTranslators: [{ translatorId }] } }, op), false);
    assert.equal(canReviewCompletedCleanup({ ...detail, receipts: [{ kind: 'translator', componentId: translatorId }] }, op), false);
    assert.equal(canReviewCompletedCleanup({ ...detail, receipts: [{ kind: 'loader', componentId: 'bepinex' }] }, op), true);
  }
});

test('fresh installation uses its own reviewed build and rejects a stale detail after switching or refreshing', () => {
  const detail = context();
  const fresh = { supported: true, scope: 'fresh', canInstallFresh: true, previewId: 'game-a:fresh',
    variantId: 'bepinex', targetVersion: '5.6.1', replacements: [] };
  const captured = captureFreshInstall(detail, fresh);
  assert.ok(captured);
  assert.equal(captured.planId, fresh.previewId);
  assert.notEqual(captured.planId, detail.translatorMaintenance.previewId);
  assert.equal(captured.targetVersion, fresh.targetVersion);
  assert.equal(captureFreshInstall(detail, fresh, { variantId: 'melonmod', version: '5.6.1' }), null);
  assert.equal(captureFreshInstall(detail, fresh, { variantId: 'bepinex', version: '5.5.1' }), null);
  assert.ok(captureFreshInstall(detail, fresh, { variantId: 'bepinex', version: '5.6.1' }));
  assert.equal(canConfirmTranslatorMaintenance({ selected: 'game-a', detail }, captured), true);
  assert.equal(canConfirmTranslatorMaintenance({ selected: 'game-b', detail }, captured), false);
  const refreshed = { ...detail, translatorMaintenance: { ...detail.translatorMaintenance, previewId: 'updated' } };
  assert.equal(canConfirmTranslatorMaintenance({ selected: 'game-a', detail: refreshed }, captured), false);
  for (const changes of [{ scope: 'force' }, { canInstallFresh: false }, { variantId: undefined }, { previewId: '' },
    { replacements: undefined }, { replacements: [{ path: 'old.dll', size: 10 }] }]) {
    assert.equal(captureFreshInstall(detail, { ...fresh, ...changes }), null);
  }
  const old = { path: 'BepInEx/core/XUnity.Common.dll', size: 40, sha256: 'a'.repeat(64) };
  const reviewed = captureFreshInstall(detail, { ...fresh, replacements: [old] });
  assert.deepEqual(reviewed?.replacements, [old]);
  old.path = 'unreviewed.dll';
  assert.notEqual(reviewed?.replacements[0].path, old.path);
});

test('only a stopped fresh install with a main-issued retry id offers conflict review for the same game', () => {
  const detail = context();
  const outcome = { status: 'failed', mutationStatus: 'rolled-back', refreshStatus: 'complete', result: { conflictReviewId: 'opaque-attempt' } };
  const op = { gameId: detail.profile.id, kind: 'install-after-cleanup', outcome };
  assert.equal(freshConflictReviewId(detail, op), 'opaque-attempt');
  assert.equal(freshConflictReviewId(detail, { ...op, gameId: 'game-b' }), null);
  assert.equal(freshConflictReviewId(detail, { ...op, kind: 'force-install-after-cleanup' }), null);
  for (const changes of [{ status: 'success' }, { mutationStatus: 'partial' }, { refreshStatus: 'failed' },
    { result: { error: 'ui.maintenance.reason.freshConflict' } }, { result: { conflictReviewId: '' } }]) {
    assert.equal(freshConflictReviewId(detail, { ...op, outcome: { ...outcome, ...changes } }), null);
  }
});

test('fresh and force confirmation offer only the font authorized by the current preview', () => {
  const file = { path: 'BepInEx/core/XUnity.Common.dll', size: 32, sha256: 'a'.repeat(64) };
  const font = { status: 'recommended', installable: true, bundle: { file: 'arialuni_sdf_u2019' } };
  for (const scope of ['fresh', 'fresh-conflicts']) {
    const preview = { supported: true, scope, canInstallFresh: true, previewId: 'opaque-install',
      variantId: 'bepinex', targetVersion: '5.6.1', replacements: [file] };
    const current = { ...context(), fontRecommendation: font };
    assert.equal(captureFreshInstall(current, preview, undefined, scope).includeFont, false);
    const capture = (fontRecommendation) => captureFreshInstall(current, { ...preview, fontRecommendation }, undefined, scope);
    assert.equal(capture(font).includeFont, true);
    for (const change of [{ installable: false }, { status: 'installed' }, { bundle: undefined },
      { blockReasonKey: 'ui.font.block.ownership' }, { blockReason: 'Configuration is read-only' }]) {
      assert.equal(capture({ ...font, ...change }).includeFont, false);
    }
  }
});

test('fresh terminal status distinguishes committed translator plus font from a font-only failure', () => {
  for (const kind of ['install-after-cleanup', 'force-install-after-cleanup']) {
    const result = { kind, status: 'success', mutationStatus: 'committed', refreshStatus: 'complete' };
    assert.equal(freshFontOutcomeKey(result), null);
    assert.equal(freshFontOutcomeKey({ ...result, result: { fontStatus: 'installed' } }), 'ui.font.translatorAndFontComplete');
    for (const fontStatus of ['failed', 'needs-user-action']) {
      const partial = { ...result, status: 'needs-user-action', result: { fontStatus } };
      assert.equal(freshFontOutcomeKey(partial), 'ui.font.translatorInstalledFontPending');
      assert.equal(freshFontOutcomeKey({ ...partial, mutationStatus: 'rolled-back' }), null);
    }
    assert.equal(freshFontOutcomeKey({ ...result, refreshStatus: 'failed', result: { fontStatus: 'installed' } }), null);
    assert.equal(freshFontOutcomeKey({ ...result, kind: 'install-font', result: { fontStatus: 'installed' } }), null);
  }
});

test('force install requires a separate reviewed capability with the exact files shown in the confirmation', () => {
  const detail = context();
  const original = { path: 'BepInEx/plugins/XUnity.Common/MonoMod.Utils.dll', size: 42, sha256: 'a'.repeat(64) };
  const review = { scope: 'fresh-conflicts', previewId: 'opaque-conflicts', supported: true, canInstallFresh: true,
    targetVersion: '5.6.1', variantId: 'bepinex', replacements: [original] };
  assert.equal(captureFreshInstall(detail, review), null);
  for (const changes of [{ scope: 'fresh' }, { previewId: '' }, { canInstallFresh: false }, { replacements: [] },
    { replacements: [{ ...original, sha256: '' }] }]) {
    assert.equal(captureFreshInstall(detail, { ...review, ...changes }, undefined, 'fresh-conflicts'), null);
  }
  const approved = captureFreshInstall(detail, review, undefined, 'fresh-conflicts');
  assert.equal(approved.kind, 'force-install-after-cleanup');
  assert.equal(approved.replacesLoaderFiles, false);
  const withLoader = captureFreshInstall(detail, { ...review, replacements: [original,
    { path: 'doorstop_config.ini', size: 12, sha256: 'b'.repeat(64), component: 'loader' }] }, undefined, 'fresh-conflicts');
  assert.equal(withLoader.replacesLoaderFiles, true);
  assert.equal(approved.planId, review.previewId);
  assert.deepEqual(approved.replacements, [original]);
  original.path = 'different.dll';
  assert.notEqual(approved.replacements[0].path, original.path);
  assert.equal(canConfirmTranslatorMaintenance({ selected: detail.profile.id, detail }, approved), true);
  assert.equal(canConfirmTranslatorMaintenance({ selected: 'game-b', detail }, approved), false);
});

test('translator cleanup kinds use existing operation correlation and keep terminal post-state on reload', () => {
  for (const kind of ['remove-translator', 'reinstall-translator', 'force-remove-translator', 'install-after-cleanup', 'force-install-after-cleanup']) {
    const operation = createProvisionalOperation({ requestId: 'request', gameId: 'game-a', kind, planId: 'opaque' });
    const progress = reduceOperationProgress(operation, { requestId: 'request', operationId: 'job', gameId: 'game-a', kind, sequence: 1, phase: 'backup' });
    assert.equal(progress.kind, kind);
    const completed = reduceOperationOutcome(progress, { requestId: 'request', operationId: 'job', gameId: 'game-a', kind, sequence: 2, status: 'success', postState: { gameId: 'game-a' }, result: { backupDirectory: 'backup' } });
    assert.equal(completed.outcome.result.backupDirectory, 'backup');
    assert.equal(completed.planId, 'opaque');
  }
});

test('archive import requires inspected ZIP capability and never promotes filename hints to game-version evidence', () => {
  const ready = { id: 'archive', format: 'zip', status: 'ready', canImport: true, versionHint: '1.2' };
  assert.equal(archiveCandidatePresentation(ready).canImport, true);
  assert.equal(archiveCandidatePresentation(ready, true).canImport, false);
  assert.equal(archiveCandidatePresentation(ready).versionIsAuthoritative, false);
  for (const format of ['7z', 'rar']) {
    const display = archiveCandidatePresentation({ ...ready, format, status: 'recognized' });
    assert.equal(display.canImport, false);
    assert.equal(display.manualOnly, true);
  }
  assert.equal(archiveCandidatePresentation({ ...ready, status: 'invalid' }).canImport, false);
});

test('archive snapshots use main-global sequence so stale events cannot regress terminal or newer tasks', () => {
  const complete = { id: 'archive-a', sequence: 12, status: 'complete', phase: 'complete', result: { record: { id: 'copy-a' } } };
  assert.equal(reduceArchiveProgress(complete, { id: 'archive-a', sequence: 11, status: 'running', phase: 'extract' }), complete);
  assert.equal(reduceArchiveProgress(complete, { id: 'archive-old', sequence: 3, status: 'running', phase: 'inspect' }), complete);
  const next = reduceArchiveProgress(complete, { id: 'archive-b', sequence: 13, status: 'running', phase: 'inspect' });
  assert.equal(next.id, 'archive-b');
  assert.equal(isArchiveActive(next), true);
  assert.equal(isArchiveActive(complete), false);
  // Main may report detection as inspect after extracting. A newer sequence
  // still wins; presentation phase order is not transaction authority.
  const extracted = { id: 'archive-b', sequence: 14, status: 'running', phase: 'extract' };
  assert.equal(reduceArchiveProgress(extracted, { id: 'archive-b', sequence: 15, status: 'running', phase: 'inspect' }).phase, 'inspect');
});

test('a provisional import accepts current() recovery and stale list responses retain newly imported versions', () => {
  const provisional = { id: 'archive-a', sequence: -1, status: 'running', phase: 'inspect' };
  const restored = reduceArchiveProgress(provisional, { id: 'archive-a', sequence: 10, status: 'running', phase: 'extract', completedFiles: 3 });
  assert.equal(restored.completedFiles, 3);
  const copyA = { id: 'copy-a', importedAt: '2026-10-05T00:00:00Z', label: '1.2', gameId: 'game-a' };
  const copyB = { id: 'copy-b', importedAt: '2026-10-04T00:00:00Z', gameId: 'game-b' };
  assert.deepEqual(mergeArchiveRecords([copyA], [copyB]), [copyA, copyB]);
  assert.equal(archiveRecordForGame([copyA, copyB], 'game-a'), copyA);
  assert.equal(archiveRecordForGame([copyA, copyB], 'unknown'), null);
});
