/** Presentation only. Main owns cleanup scope, fingerprints and plan authority. */
export function hasTranslatorMaintenance(context) {
  return context?.profile?.engineId === 'unity' && context?.translatorMaintenance?.supported === true;
}

function inspectionBlocked(preview) {
  return ['receipt', 'linkedPath', 'busyFile', 'readDenied']
    .some((reason) => preview?.blockReasonKey === 'ui.maintenance.reason.' + reason);
}

export function freshInstallBlockKey(context) {
  if (!hasTranslatorMaintenance(context) || !context.translatorMaintenance.previewId) return 'ui.maintenance.reason.stale';
  const preview = context.translatorMaintenance;
  if (inspectionBlocked(preview) || preview.blockReasonKey === 'ui.maintenance.reason.host') return preview.blockReasonKey;
  if (context.receipts?.some((item) => item.kind === 'translator' && item.componentId === 'xunity-autotranslator')) {
    return 'ui.maintenance.reason.freshManaged';
  }
  if (context.profile.installedTranslators?.some((item) => item.translatorId === 'xunity-autotranslator')) {
    return 'ui.maintenance.reason.freshActive';
  }
  return null;
}

export function canReviewCompletedCleanup(context, operation) {
  return !freshInstallBlockKey(context) && operation?.gameId === context.profile.id &&
    ['remove-translator', 'force-remove-translator'].includes(operation.kind) && operation.outcome?.status === 'success' &&
    operation.outcome.mutationStatus === 'committed' && operation.outcome.refreshStatus === 'complete';
}

export function freshConflictReviewId(context, operation) {
  const outcome = operation?.outcome;
  const id = outcome?.result?.conflictReviewId;
  return !freshInstallBlockKey(context) && operation?.gameId === context.profile.id &&
    operation.kind === 'install-after-cleanup' && outcome?.status === 'failed' &&
    outcome.mutationStatus === 'rolled-back' && outcome.refreshStatus === 'complete' &&
    typeof id === 'string' && id.length > 0 ? id : null;
}

export function freshFontOutcomeKey(outcome) {
  if (!['install-after-cleanup', 'force-install-after-cleanup'].includes(outcome?.kind) ||
      outcome.mutationStatus !== 'committed' || outcome.refreshStatus === 'failed') return null;
  if (outcome.result?.fontStatus === 'installed' && outcome.status === 'success') return 'ui.font.translatorAndFontComplete';
  if (['failed', 'needs-user-action'].includes(outcome.result?.fontStatus)) return 'ui.font.translatorInstalledFontPending';
  return null;
}

export function captureFreshInstall(context, preview, requestedPlan, scope = 'fresh') {
  if (freshInstallBlockKey(context) ||
      !['fresh', 'fresh-conflicts'].includes(scope) || preview?.scope !== scope || !preview.supported || !preview.canInstallFresh ||
      !preview.previewId || !preview.targetVersion || !preview.variantId) return null;
  if (requestedPlan && (requestedPlan.variantId !== preview.variantId || requestedPlan.version !== preview.targetVersion)) return null;
  if (!Array.isArray(preview.replacements) || preview.replacements.some((file) => !file || typeof file.path !== 'string' ||
      !file.path || !Number.isSafeInteger(file.size) || file.size < 0 || !/^[a-f\d]{64}$/i.test(file.sha256))) return null;
  const force = scope === 'fresh-conflicts';
  if (force && !preview.replacements.length) return null;
  const font = preview.fontRecommendation;
  return {
    gameId: context.profile.id, kind: force ? 'force-install-after-cleanup' : 'install-after-cleanup', planId: preview.previewId,
    includeFont: font?.installable === true && font.status === 'recommended' && Boolean(font.bundle?.file) && !font.blockReasonKey && !font.blockReason,
    detailPreviewId: context.translatorMaintenance.previewId,
    targetVersion: preview.targetVersion, variantId: preview.variantId,
    replacesLoaderFiles: force && preview.replacements.some((file) => file.component === 'loader'),
    replacements: preview.replacements.map(({ path, size, sha256 }) => ({ path, size, sha256 })),
  };
}

export function translatorMaintenancePresentation(context, blocked = false) {
  const preview = context?.translatorMaintenance;
  const supported = hasTranslatorMaintenance(context);
  const hasPreview = typeof preview?.previewId === 'string' && preview.previewId.length > 0;
  const ready = supported && hasPreview && (!preview.scope || preview.scope === 'standard') && !blocked;
  const files = Array.isArray(preview?.files) ? preview.files : [];
  const retiredRecords = Array.isArray(preview?.retiredRecords) ? preview.retiredRecords : [];
  const warnings = new Set(preview?.warningKeys ?? []);
  const issues = new Set(context?.audit?.issues?.map((issue) => issue.code));
  const recordsOnly = !files.length && retiredRecords.length > 0;
  return {
    supported,
    canRemove: ready && preview.canRemove === true,
    canReinstall: ready && preview.canReinstall === true,
    canReviewManual: ready && !inspectionBlocked(preview),
    recordsOnly,
    removeKey: !recordsOnly ? 'ui.maintenance.remove'
      : !warnings.has('ui.maintenance.recoverReceipt') ? 'ui.maintenance.removeLoaderRecords'
      : retiredRecords.length === 1 ? 'ui.maintenance.removeReceipt' : 'ui.maintenance.removeRecords',
    stacked: warnings.has('ui.maintenance.stackedLoaders') || issues.has('loaders-stacked'),
    duplicate: warnings.has('ui.maintenance.mixedCopies') || issues.has('translator-duplicate-install') || issues.has('translator-multi-version'),
    managed: files.filter((file) => file.managed === true).length,
    manual: files.filter((file) => file.managed === false).length,
    files,
    retiredRecords,
    preservedPaths: Array.isArray(preview?.preservedPaths) ? preview.preservedPaths : [],
  };
}

/** Capture the shown authority before opening confirmation; never rebuild it from DOM paths. */
export function captureTranslatorMaintenance(context, kind, blocked = false, forcePreview) {
  if (kind === 'force-remove-translator') {
    if (!translatorMaintenancePresentation(context, blocked).canReviewManual ||
        forcePreview?.scope !== 'force' || !forcePreview.supported || !forcePreview.canRemove ||
        !forcePreview.previewId || !Array.isArray(forcePreview.files) || !forcePreview.files.length) return null;
    return {
      gameId: context.profile.id,
      kind,
      planId: forcePreview.previewId,
      detailPreviewId: context.translatorMaintenance.previewId,
      files: forcePreview.files.map((file) => ({ ...file })),
      preservedPaths: [...(forcePreview.preservedPaths ?? [])],
      warnings: [...(forcePreview.warnings ?? [])],
    };
  }
  const presentation = translatorMaintenancePresentation(context, blocked);
  if (kind !== 'remove-translator' && kind !== 'reinstall-translator') return null;
  if (!(kind === 'remove-translator' ? presentation.canRemove : presentation.canReinstall)) return null;
  return {
    gameId: context.profile.id,
    kind,
    planId: context.translatorMaintenance.previewId,
    files: presentation.files.map((file) => ({ ...file })),
    retiredRecords: [...presentation.retiredRecords],
    warnings: [...(context.translatorMaintenance.warnings ?? [])],
    recordsOnly: presentation.recordsOnly,
    removeKey: presentation.removeKey,
    preservedPaths: [...presentation.preservedPaths],
    targetVersion: context.translatorMaintenance.targetVersion,
  };
}

export function canConfirmTranslatorMaintenance(state, captured) {
  return Boolean(captured && state.selected === captured.gameId &&
    state.detail?.profile?.id === captured.gameId &&
    state.detail?.translatorMaintenance?.previewId === (captured.detailPreviewId ?? captured.planId));
}
