/**
 * The right-hand detail panel.
 *
 * It is assembled from a list of sections rather than one long function, so a
 * new panel is one entry in `SECTIONS` in `index.js` plus a render function
 * here - no surgery on a 300-line renderer.
 */

import { el, setStatus, severityMark, severityTone } from '../dom.js';
import { retranslate, t } from '../i18n.js';
import { api, mutationBlocked, state } from '../store.js';
import { fontChoiceKey, fontPresentation, selectedFontPlan } from '../font-options.js';
import { hasConfigDraft, reviewExistingFallback, reviewSystemFallback } from './config.js';
import { thumbnailElement } from '../thumbnail.js';
import { appendThumbnailControls } from '../thumbnail-controls.js';
import { appendTranslationFilesButton } from '../translation-files.js';
import { appendTranslationMemoryButton } from './translation-memory.js';
import { appendModProfiles } from './mod-profiles.js';
import { appendInstallationReview, heldModInstallation } from './mod-installations.js';
import { renderManagedVersions } from './archives.js';
import { renderGameStoreLinks } from './stores.js';
import { describeWriteBlock, freshInstallControls, openOptionComparisonDialog, renderTranslatorMaintenance, reviewFontUpgrade } from './maintenance.js';
import { outcomeTone } from '../state-model.js';
import { removalBatchLines, removalStoppedTitle, retainedFileReview } from '../removal-display.js';
import { canReviewCompletedCleanup, freshConflictReviewId, freshFontOutcomeKey, freshInstallBlockKey, gameWriteBlockKey, hasTranslatorMaintenance, operationBackup, sameWriteHold } from '../maintenance-model.js';

// Opaque plan ids change on every fresh detail read. Keep this presentation
// choice by game/build identity instead, so progress renders do not reset it.
const fontChoices = new Map();

function operationText(operation) {
  if (operation.phase === 'download' && operation.fromCache) return t('ui.operation.usingCache', undefined, 'Using cached file');
  if (operation.phase === 'extract' && (operation.kind === 'install-font' || operation.descriptionKey === 'core.step.copy-font')) {
    return t('ui.operation.writingFont', undefined, 'Writing font files…');
  }
  return t(`ui.operation.phase.${operation.phase}`, undefined, operation.description ?? operation.phase);
}

function terminalText(operation) {
  const outcome = operation.outcome;
  if (!outcome) return operationText(operation);
  if (operation.kind === 'uninstall' && outcome.status === 'failed' && Array.isArray(outcome.result)) {
    return removalStoppedTitle(outcome);
  }
  const fontStatus = freshFontOutcomeKey(outcome);
  if (fontStatus) return t(fontStatus);
  if (outcome.status === 'failed' && outcome.mutationStatus === 'committed') {
    return t(
      'ui.operation.failedCommitted',
      undefined,
      'Changes were applied, but the install record or final step failed. Review the error and current game state.',
    );
  }
  if (outcome.status === 'needs-user-action') {
    return t('ui.operation.needsAction', undefined, 'Automatic steps finished — more action is required.');
  }
  if (outcome.status === 'success') {
    if (outcome.refreshStatus === 'failed') {
      return t('ui.operation.refreshFailed', undefined, 'The file operation finished, but the latest state could not be loaded.');
    }
    if (operation.kind === 'force-remove-translator') return t('ui.maintenance.forceComplete', undefined, 'Manual translator cleanup complete');
    if (operation.kind === 'install-after-cleanup' || operation.kind === 'force-install-after-cleanup') return t('ui.maintenance.freshComplete');
    return operation.kind === 'remove-translator'
      ? t('ui.maintenance.removeComplete', undefined, 'Existing translator cleanup complete')
      : operation.kind === 'reinstall-translator'
        ? t('ui.maintenance.reinstallComplete', undefined, 'Translator reinstallation complete')
        : operation.kind === 'uninstall'
      ? t('ui.operation.removeComplete', undefined, 'Removal complete')
      : operation.kind === 'install-font'
        ? t('ui.operation.fontComplete', undefined, 'Recommended font setup complete')
        : t('ui.operation.installComplete', undefined, 'Installation complete');
  }
  if (outcome.mutationStatus === 'rolled-back' && outcome.rollbackStatus === 'not-run') {
    return t('ui.operation.stoppedBeforeChanges', undefined, 'The task stopped before any game files were changed.');
  }
  if (outcome.rollbackStatus === 'complete') {
    return t('ui.operation.failedRolledBack', undefined, 'The task failed. Changes were rolled back.');
  }
  return t('ui.operation.failedRollbackPartial', undefined, 'The task failed and some changes could not be restored.');
}

function formatBytes(value) {
  const bytes = Number(value ?? 0);
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1048576) return `${(bytes / 1024).toFixed(1)} KiB`;
  return `${(bytes / 1048576).toFixed(1)} MiB`;
}

// Only the current asset has a byte denominator. Backups, verification and
// the post-install refresh have no measurable fraction of the whole job.
function operationDisplay(operation) {
  const { phase, received, total, fromCache, stepIndex, stepCount } = operation;
  const transfer = phase === 'download' || phase === 'verify';
  const numbered = !['queued', 'redetect', 'audit'].includes(phase) && Number.isSafeInteger(stepIndex) &&
    Number.isSafeInteger(stepCount) && stepIndex > 0 && stepIndex <= stepCount;
  const step = numbered ? t('ui.operation.step', { current: stepIndex, total: stepCount }, 'Step {current}/{total}') : '';
  const bytes = Number.isSafeInteger(received) && received >= 0 ? received : null;
  const known = Number.isSafeInteger(total) && total > 0 && bytes !== null && bytes <= total;
  const percent = phase === 'download' && !fromCache && known ? bytes / total * 100 : null;
  let amount = '';
  if (transfer && fromCache) amount = [bytes ? formatBytes(bytes) : '', t('ui.operation.fromCache', undefined, 'from cache')].filter(Boolean).join(' · ');
  else if (phase === 'download') {
    amount = known ? `${formatBytes(bytes)} / ${formatBytes(total)}` :
      [bytes ? formatBytes(bytes) : '', t('ui.operation.unknownSize', undefined, 'Size unknown')].filter(Boolean).join(' · ');
  } else if (phase === 'verify' && bytes) amount = formatBytes(bytes);

  // Optional fields from an earlier step can remain in a reduced snapshot.
  // Never show an old asset during backup or an old plan during the final scan.
  let item = '';
  if (transfer) item = operation.assetId || operation.descriptionParams?.asset || '';
  else if (numbered && operation.descriptionKey) item = t(operation.descriptionKey, operation.descriptionParams, operation.description);
  else if (operation.kind === 'uninstall' && phase === 'backup') item = operation.description;
  return { step, percent, amount, item: item || '' };
}

function updateLabel(node, text) {
  if (node.textContent !== text) node.textContent = text;
  node.hidden = !text;
}

export function updateOperationProgress(card, operation) {
  if (!card || card.dataset.requestId !== operation.requestId || operation.outcome) return;
  const bar = card.querySelector('.operation-progress');
  if (!bar) return;
  const label = operationText(operation);
  const { step, percent, amount, item } = operationDisplay(operation);
  card.dataset.phase = operation.phase;
  updateLabel(card.querySelector('.operation-phase'), label);
  updateLabel(card.querySelector('.operation-step'), step);
  updateLabel(card.querySelector('.operation-percent'), percent === null ? '' : `${Math.floor(percent)}%`);
  if (percent === null) bar.removeAttribute('value');
  else bar.value = percent;
  bar.setAttribute('aria-label', percent === null ? label : t('ui.operation.fileProgress', undefined, 'Current file download'));
  const asset = card.querySelector('.operation-item');
  updateLabel(asset, item); asset.title = item;
  updateLabel(card.querySelector('.operation-amount'), amount);
  card.querySelector('.operation-meta').hidden = !item && !amount;
}

function logButton(operation) {
  const button = el('button', 'ghost operation-log-open', operation.kind === 'uninstall' ? t('ui.operation.removalLog')
    : t('ui.operation.showLog', undefined, 'Installation log'));
  button.setAttribute('aria-haspopup', 'dialog');
  button.setAttribute('aria-controls', 'installationLogDialog');
  button.addEventListener('click', () => window.dispatchEvent(new Event('indiedeck:open-installation-log')));
  return button;
}

function dismissButton(operation) {
  const button = el('button', 'ghost operation-dismiss', t('ui.operation.dismiss', undefined, 'Dismiss'));
  button.disabled = Boolean(operation.refreshing);
  button.addEventListener('click', () => {
    const restoreFocus = document.activeElement === button;
    window.dispatchEvent(new CustomEvent('indiedeck:dismiss-operation'));
    if (restoreFocus) document.querySelector('#detail .game-write-refresh')?.focus({ preventScroll: true });
  });
  return button;
}

// Recovery paths are plain text. Focus selects the exact path for copying,
// without granting the renderer a general-purpose shell/open-path bridge.
function reviewPath(file, cls = '') {
  const node = el('code', 'operation-path ' + cls, file);
  node.setAttribute('tabindex', '0');
  const select = () => {
    const text = node.firstChild;
    if (text) window.getSelection()?.setBaseAndExtent(text, 0, text, text.length);
  };
  node.addEventListener('focus', select);
  node.addEventListener('keydown', event => {
    if (event.key !== 'Enter' || event.isComposing) return;
    event.preventDefault();
    event.stopPropagation();
    select();
  });
  return node;
}

/** State-derived card: it survives detail re-renders, view switches and reload. */
export function operationCard(operation, context, onInstall) {
  const outcome = operation.outcome;
  const tone = outcome ? outcomeTone(outcome) : 'active';
  const card = el('section', `operation-card ${tone}`);
  const stopped = operation.kind === 'uninstall' && outcome?.status === 'failed' && Array.isArray(outcome.result);
  const modFailure = stopped && (!outcome.removalStop || outcome.removalStop.item.kind === 'mod');
  if (stopped) card.dataset.removalStopped = 'true';
  if (modFailure) card.dataset.modRecovery = 'true';
  card.dataset.requestId = operation.requestId;
  card.setAttribute('role', outcome ? 'status' : 'group');

  const head = el('div', 'operation-head');
  if (!outcome) head.append(
    el(
      'strong',
      null,
      operation.kind === 'force-remove-translator' ? t('ui.maintenance.forceRemoving', undefined, 'Cleaning up manual translator files…') :
      operation.kind === 'remove-translator'
        ? t('ui.maintenance.removing', undefined, 'Cleaning up existing translator…')
        : operation.kind === 'reinstall-translator'
          ? t('ui.maintenance.reinstalling', undefined, 'Cleaning up and reinstalling translator…')
          : operation.kind === 'uninstall'
        ? t('ui.operation.removing', undefined, 'Removing installed components')
        : operation.kind === 'install-font'
          ? t('ui.operation.installingFont', undefined, 'Installing recommended font')
          : t('ui.operation.installing', undefined, 'Installing translator'),
    ),
  );
  card.append(head);

  const previous = sameWriteHold(outcome, outcome?.postState?.detail);
  const phase = el(outcome ? 'strong' : 'span', 'operation-phase', previous ? t('ui.operation.previousStop') : terminalText(operation));
  if (outcome) head.append(phase);
  else {
    head.append(el('span', 'operation-step'));
    const stage = el('div', 'operation-stage');
    phase.setAttribute('role', 'status');
    stage.append(phase, el('strong', 'operation-percent'));
    const bar = document.createElement('progress');
    bar.className = 'operation-progress';
    bar.max = 100;
    const meta = el('div', 'operation-meta');
    meta.append(el('span', 'operation-item'), el('span', 'operation-amount'));
    card.append(stage, bar, meta);
    updateOperationProgress(card, operation);
    card.append(el('div', 'operation-folder-note', t('ui.operation.folderNote', undefined, 'Folder view stays available; avoid editing files until this task finishes.')));
  }

  const pending = [...(outcome?.result?.pendingUserActions ?? [])];
  if (outcome?.removalStop) {
    const summary = el('div', 'removal-batch');
    summary.dataset.phase = outcome.removalStop.phase;
    summary.dataset.reason = outcome.removalStop.reason;
    for (const [category, text] of Object.entries(removalBatchLines(outcome))) {
      summary.append(el('div', 'removal-' + category, text));
    }
    card.append(summary);
  } else if (Array.isArray(outcome?.result)) {
    // An interrupted removal has specific recovery paths below. It does not
    // establish that those files were edited or missing before the operation.
    const ordinary = outcome.result.filter((entry) => !entry?.recoveryFiles?.length);
    const kept = ordinary.flatMap((entry) => entry?.keptModified ?? []);
    const missing = ordinary.flatMap((entry) => entry?.missing ?? []);
    if (kept.length > 0) {
      pending.push(
        t(
          'ui.operation.keptModified',
          { count: kept.length },
          '{count} hand-edited file(s) were kept and need review.',
        ),
      );
    }
    if (missing.length > 0) {
      pending.push(
        t('ui.operation.missingFiles', { count: missing.length }, '{count} managed file(s) were already missing.'),
      );
    }
  }
  if (pending.length > 0) {
    const list = el('ul', 'operation-actions-needed');
    for (const action of pending) list.append(el('li', null, action));
    card.append(list);
  }

  if (outcome?.error) card.append(el('div', 'operation-error', outcome.error));
  const review = retainedFileReview(outcome);
  if (review) {
    const files = el('div', 'removal-files');
    if (review.partial) files.append(el('strong', 'removal-retained', review.partial));
    for (const { name, label, preview } of review.groups) {
      const group = el('div', 'removal-file-' + name);
      group.append(el('span', null, label));
      for (const file of preview) group.append(reviewPath(file));
      files.append(group);
    }
    if (review.overflow) files.append(el('span', 'removal-more', review.overflow));
    card.append(files);
  }
  if (outcome?.result?.fontError && outcome.result.fontError !== outcome.error) card.append(el('p', 'operation-error', outcome.result.fontError));
  if (['remove-translator', 'reinstall-translator', 'force-remove-translator'].includes(operation.kind) && Array.isArray(outcome?.result?.warnings)) {
    for (const warning of outcome.result.warnings) card.append(el('p', 'maintenance-safety maintenance-force-warning', warning));
  }
  const backup = operationBackup(outcome);
  if (backup) {
    const paths = el('details', 'operation-backup');
    paths.open = outcome.status !== 'success';
    paths.append(el('summary', null, t('ui.operation.backupPath')), reviewPath(backup.path));
    card.append(paths);
  }
  if (operation.kind === 'force-remove-translator' && backup && outcome.status === 'success') {
    card.append(el('p', 'maintenance-help operation-restore-note', t('ui.maintenance.forceRestore', undefined, 'To restore, close the game and copy the files from the backup’s files folder to the same paths in the game folder.')));
  }
  if (operation.kind === 'reinstall-translator' && outcome?.result?.optionComparison) {
    const comparison = outcome.result.optionComparison;
    const review = el('button', 'ghost operation-comparison-open', t('ui.configComparison.reviewPrevious', undefined, 'Review pre-reinstall options'));
    review.addEventListener('click', () => openOptionComparisonDialog(comparison));
    card.append(review);
  }
  if (outcome?.refreshError) card.append(el('div', 'operation-error', outcome.refreshError));
  if ((outcome?.rollbackFailures ?? []).length > 0) {
    const list = el('ul', 'operation-errors');
    for (const failure of outcome.rollbackFailures) {
      if (!modFailure) {
        const row = el('li');
        row.append(reviewPath(failure.path), el('span', null, ' · ' + failure.error));
        if (failure.backup) row.append(el('div', null, t('ui.operation.backupPath')), reviewPath(failure.backup));
        if (failure.reviewPath) row.append(el('div', null, t('ui.operation.modRecoveryReview')), reviewPath(failure.reviewPath));
        list.append(row);
        continue;
      }
      const row = el('li', 'mod-recovery-paths');
      row.append(el('span', null, t('ui.operation.modRecoveryTarget')), reviewPath(failure.path, 'mod-recovery-target'),
        el('span', null, t('ui.operation.modRecoveryCopy')), failure.backup
          ? reviewPath(failure.backup, 'mod-recovery-copy')
          : el('strong', 'mod-recovery-unknown', failure.error));
      if (failure.reviewPath) row.append(el('span', null, t('ui.operation.modRecoveryReview')),
        reviewPath(failure.reviewPath, 'mod-recovery-review'));
      list.append(row);
    }
    card.append(list);
  }

  const openLog = logButton(operation);
  if (!stopped) (outcome ? card : head).append(openLog);

  if (outcome) {
    const actions = el('div', 'operation-terminal-actions');
    if (stopped) actions.append(openLog);
    if (canReviewCompletedCleanup(context, operation)) actions.append(...freshInstallControls(context));
    const conflictReviewId = freshConflictReviewId(context, operation);
    if (conflictReviewId) actions.append(...freshInstallControls(context, { conflictReviewId, previousIncludeFont: outcome.includeFont }));
    if (['failed', 'needs-user-action'].includes(outcome.result?.fontStatus) && outcome.refreshStatus === 'complete' &&
        context?.fontPlan && context.fontRecommendation?.installable && onInstall) {
      const retry = el('button', 'primary operation-retry-font', t('ui.font.retry'));
      retry.disabled = mutationBlocked();
      describeWriteBlock(retry, context);
      retry.addEventListener('click', () => {
        if (!mutationBlocked() && state.detail === context) onInstall(context.profile.id, context.fontPlan);
      });
      actions.append(retry);
    }
    if (outcome.refreshStatus === 'failed') {
      const retry = el(
        'button',
        'ghost',
        operation.refreshing
          ? t('ui.operation.refreshingState', undefined, 'Refreshing game state…')
          : t('ui.operation.refreshState', undefined, 'Refresh state'),
      );
      retry.disabled = Boolean(operation.refreshing);
      retry.addEventListener('click', () => window.dispatchEvent(new CustomEvent('indiedeck:refresh-operation-state')));
      actions.append(retry);
    }
    actions.append(dismissButton(operation));
    card.append(actions);
  }

  return card;
}

/* --------------------------------------------------------------- header */

/**
 * Title, path and frequently used actions live in a position:sticky
 * wrapper, so Play / Open folder stay visible at any scroll depth (§9). The
 * uninstall action is deliberately NOT here: the fixed bar carries only safe,
 * frequently used controls.
 */
export function renderHeader(panel, ctx, refresh, onInstall) {
  const { profile } = ctx;

  const sticky = el('div', 'detail-sticky');
  const inner = el('div', 'detail-sticky-inner');

  inner.append(el('h1', null, profile.title && profile.title !== profile.name ? profile.title : profile.name));
  inner.append(el('div', 'path', profile.path));

  const actions = el('div', 'actions');
  if ((ctx.launchChoice || profile.executable) && !ctx.launchChoiceUnreadable) {
    const play = el('button', 'primary', `▶  ${t('ui.detail.play', undefined, 'Play')}`);
    play.disabled = mutationBlocked();
    if (mutationBlocked()) {
      // A disabled button cannot take focus or show its own title; give screen
      // readers an adjacent explanation instead (§9.2).
      play.setAttribute('aria-disabled', 'true');
      actions.append(
        Object.assign(el('span', 'plan-sub', t('ui.detail.playBlocked', undefined, 'finish the running task first')), {
          id: 'playBlockedNote',
        }),
      );
      play.setAttribute('aria-describedby', 'playBlockedNote');
    }
    play.addEventListener('click', async () => {
      if (mutationBlocked()) return;
      try {
        await api.game.launch(profile.id);
      } catch (err) {
        setStatus(err.message, 'err');
      }
    });
    actions.append(play);
  }

  const openFolder = el('button', 'ghost', t('ui.detail.openFolder', undefined, 'Open folder'));
  openFolder.addEventListener('click', async () => {
    try {
      await api.game.openFolder(profile.id);
    } catch (err) {
      setStatus(err.message, 'err');
    }
  });
  actions.append(openFolder);
  appendTranslationFilesButton(actions, ctx);
  appendTranslationMemoryButton(actions, profile);

  inner.append(actions);
  const pendingKey = gameWriteBlockKey(ctx);
  const operation = state.operation?.gameId === profile.id ? state.operation : null;
  const mergeStop = sameWriteHold(operation?.outcome, ctx);
  if (pendingKey) {
    const notice = el('div', 'game-write-pending');
    notice.dataset.reason = pendingKey.split('.').at(-1);
    if (ctx.recoveryPriority) notice.dataset.priority = ctx.recoveryPriority;
    const reason = el('span', 'game-write-reason', t(pendingKey));
    reason.id = 'gameWritePendingReason';
    reason.setAttribute('role', 'status');
    if ((ctx.pendingOperationKey && ctx.pendingOperationKey !== pendingKey) ||
        (ctx.recoveryPriority === 'switch' && ctx.modRemovalReview?.progress)) {
      reason.append(el('span', 'game-write-order', t('ui.maintenance.recoveryOrder')));
    }
    const recheck = el('button', 'ghost game-write-refresh', t('ui.maintenance.checkAgain'));
    recheck.disabled = mutationBlocked();
    recheck.setAttribute('aria-describedby', reason.id);
    recheck.addEventListener('click', async () => {
      if (state.detail !== ctx || mutationBlocked() || recheck.disabled || recheck.hasAttribute('aria-busy')) return;
      if (hasConfigDraft(profile.id)) { setStatus(t('ui.fontHealth.draft'), 'warn'); return; }
      const restoreFocus = document.activeElement === recheck;
      // A disabled button immediately loses focus. Keep the live button
      // focused during the read, while refusing repeat requests.
      recheck.setAttribute('aria-busy', 'true');
      recheck.setAttribute('aria-disabled', 'true');
      try { await refresh({ background: true }); }
      finally {
        if (recheck.isConnected) {
          recheck.removeAttribute('aria-busy');
          recheck.removeAttribute('aria-disabled');
          recheck.disabled = mutationBlocked();
        }
        if (restoreFocus && state.selected === profile.id && document.activeElement === document.body) {
          document.querySelector('#detail .game-write-refresh, #detail .operation-log-open')?.focus({ preventScroll: true });
        }
      }
    });
    notice.append(reason);
    if (mergeStop) {
      notice.dataset.held = 'true';
      const controls = el('div', 'game-write-actions');
      controls.append(recheck, logButton(operation), dismissButton(operation));
      notice.append(controls);
    } else notice.append(recheck);
    inner.append(notice);
  }
  if (operation && !mergeStop) inner.append(operationCard(operation, ctx, onInstall));
  sticky.append(inner);
  panel.append(sticky);

  renderLaunchChoice(panel, ctx);
  renderManagedVersions(panel, profile);
  renderGameStoreLinks(panel, profile);

  const coverSection = el('section', 'game-cover-section');
  const cover = thumbnailElement(profile, true);
  coverSection.append(cover);
  appendThumbnailControls(coverSection, profile, cover);
  panel.append(coverSection);
}

function renderLaunchChoice(panel, { profile, launchChoice, launchChoiceUnreadable }) {
  const details = el('details', 'launch-choice');
  details.open = Boolean(launchChoiceUnreadable || (!launchChoice && !profile.executable));
  details.append(el('summary', null, t('ui.gaming.launchExecutable', undefined, 'Launch executable')));
  const target = launchChoice || profile.executable;
  const label = launchChoiceUnreadable
    ? t('ui.gaming.error.unreadableExecutableChoice', undefined, 'Reset your saved choice to pick a new file.')
    : target ? t(launchChoice ? 'ui.gaming.selectedExecutable' : 'ui.gaming.automaticExecutable',
      { file: target }, launchChoice ? 'Selected file: {file}' : 'Detected file: {file}')
      : t('ui.gaming.noExecutable', undefined, 'No executable detected.');
  details.append(el('p', 'plan-sub', label));
  const actions = el('div', 'actions');
  const pick = el('button', 'ghost', t('ui.gaming.pickExecutable', undefined, 'Choose executable'));
  const reset = el('button', 'ghost', t('ui.gaming.resetExecutable', undefined, 'Use automatic detection'));
  let pending = false;
  const sync = () => {
    pick.disabled = pending || mutationBlocked() || launchChoiceUnreadable;
    reset.disabled = pending || mutationBlocked();
  };
  const apply = async (request) => {
    if (pending || mutationBlocked() || profile.id !== state.selected) return;
    pending = true;
    sync();
    try {
      const changed = await request(profile.id);
      if (changed && profile.id === state.selected) window.dispatchEvent(new CustomEvent('indiedeck:refresh-detail'));
    } catch (err) { setStatus(err.message, 'err'); }
    finally { pending = false; sync(); }
  };
  pick.addEventListener('click', () => void apply(api.game.pickExecutable));
  reset.addEventListener('click', () => void apply(api.game.resetExecutable));
  sync();
  actions.append(pick);
  if (launchChoice || launchChoiceUnreadable) actions.append(reset);
  details.append(actions);
  panel.append(details);
}

/* ---------------------------------------------------------------- facts */

export function renderFacts(panel, ctx) {
  const { profile } = ctx;
  const facts = el('dl', 'facts');
  const add = (label, value) => {
    if (!value) return;
    facts.append(el('dt', null, label), el('dd', null, value));
  };

  add(
    t('ui.detail.engine', undefined, 'Engine'),
    t('ui.detail.engineValue', { name: profile.engineName, confidence: profile.confidence }, '{name} ({confidence}% confidence)'),
  );

  if (profile.unity) {
    add(t('ui.detail.backend', undefined, 'Backend'), profile.unity.backend);
    add(
      t('ui.detail.unity', undefined, 'Unity'),
      `${profile.unity.version ?? t('ui.detail.unknownVersion', undefined, 'unknown version')}${profile.unity.versionSource ? `  · ${profile.unity.versionSource}` : ''}`,
    );
    const yes = t('ui.detail.yes', undefined, 'yes');
    const no = t('ui.detail.no', undefined, 'no');
    const traits = [];
    if (profile.unity.usesTextMeshPro !== undefined) {
      traits.push(t('ui.detail.traitTmp', { value: profile.unity.usesTextMeshPro ? yes : no }, 'TextMeshPro: {value}'));
    }
    if (profile.unity.usesNewInputSystem !== undefined) {
      traits.push(
        t('ui.detail.traitInput', { value: profile.unity.usesNewInputSystem ? yes : no }, 'new Input System: {value}'),
      );
    }
    add(t('ui.detail.traits', undefined, 'Traits'), traits.join('  ·  '));
  } else if (profile.engineVersion) {
    add(t('ui.detail.version', undefined, 'Version'), profile.engineVersion);
  }

  add(
    t('ui.detail.executable', undefined, 'Executable'),
    ctx.launchChoice || (profile.executable ? `${profile.executable}  (${profile.arch})` : undefined),
  );
  add(
    t('ui.detail.loaders', undefined, 'Loaders'),
    profile.installedLoaders.map((l) => `${l.loaderId}${l.version ? ` ${l.version}` : ''}`).join(', '),
  );
  add(
    t('ui.detail.translators', undefined, 'Translators'),
    profile.installedTranslators.map((x) => `${x.translatorId}${x.version ? ` ${x.version}` : ''}`).join(', '),
  );
  add(t('ui.detail.fontBundles', undefined, 'Font bundles'), profile.installedFontBundles.join(', '));

  panel.append(facts);
}

/* ---------------------------------------------------------------- audit */

export function renderAudit(panel, ctx) {
  panel.append(el('h3', null, t('ui.detail.needsAttention', undefined, 'Needs attention')));
  for (const issue of ctx.audit.issues) {
    const row = el('div', `issue ${issue.severity}`);
    const body = el('div');
    body.append(document.createTextNode(retranslate(issue)));
    const fix = issue.fixKey ? t(issue.fixKey, issue.fixParams, issue.fix) : issue.fix;
    if (fix) body.append(el('span', 'fix', fix));
    row.append(body);
    panel.append(row);
  }
}

/* ---------------------------------------------------------------- plans */

function fontRangeText(range) {
  if (!range) return '';
  const min = range.min ?? '…';
  const max = range.max ?? '…';
  return t('ui.font.unityRange', { min, max }, 'Unity {min}–{max}');
}

/** An evidence-labelled recommendation, not a promise of runtime rendering. */
export function renderFontRecommendation(panel, ctx, refresh, onInstall) {
  const health = fontPresentation(ctx);
  if (!health) return;
  const d = ctx.fontDiagnostics;
  const recommendation = ctx.fontRecommendation;
  const gameId = ctx.profile.id;
  const label = (key) => t('ui.fontHealth.' + key);
  const heading = el('div', 'font-heading');
  const check = el('button', 'ghost font-recheck', label('check'));
  check.disabled = mutationBlocked();
  check.addEventListener('click', async () => {
    if (state.selected !== gameId || check.disabled || mutationBlocked()) return;
    if (hasConfigDraft(gameId)) { setStatus(label('draft'), 'warn'); return; }
    check.disabled = true;
    check.textContent = label('checking');
    try { await refresh({ background: true }); }
    finally {
      check.textContent = label('check');
      check.disabled = mutationBlocked();
      if (state.selected === gameId) panel.querySelector('.font-recheck')?.focus({ preventScroll: true });
    }
  });
  heading.append(el('h3', null, label('title')), check);
  const card = el('section', 'font-recommendation ' + (health.readOnly ? 'readonly' : recommendation.status));
  card.dataset.tone = health.tone;
  card.dataset.runtime = d.runtime;
  const facts = el('dl', 'font-stages');
  const add = (key, value, tone = '') => {
    const stage = el('div', tone);
    stage.append(el('dt', null, label(key)), el('dd', null, label(value)));
    facts.append(stage);
  };
  if (health.readOnly) {
    add('files', d.hasFontFiles ? 'found' : 'unknown');
    if (d.engine !== 'unreal') add('config', d.hasFontConfig ? 'found' : 'unknown');
    card.append(facts, el('p', 'font-description', label(d.engine)), el('p', 'font-help', label('readOnly')));
    if (d.limited) card.append(el('p', 'font-help', label('limited')));
    panel.append(heading, card);
    return;
  }
  if (!recommendation || ![...ctx.plans, ...ctx.profile.installedTranslators].some(entry =>
    entry.translatorId === 'xunity-autotranslator')) return;
  const { bundle } = recommendation;
  if (bundle || d.hasFontConfig) {
    if (bundle) add('bundle', d.integrity, health.unsafe ? 'warn' : '');
    add('fallback', health.activeSystem ? 'system' : d.fallback);
    add('runtime', d.runtime, health.failed ? 'warn' : d.runtime === 'loaded' ? 'ok' : '');
    card.append(facts);
    if (health.failed) card.append(el('p', 'font-alert', label(d.runtime === 'unity6-interop' ? 'interopHelp' : 'failedHelp')));
    if (health.unsafe) card.append(el('p', 'font-alert', label('unsafeHelp')));
    if (health.custom) card.append(el('p', 'font-description', label(d.override ? 'overrideHelp' : 'customHelp')));
    if (!health.failed && !health.unsafe && (d.hasFontConfig || recommendation.configured)) {
      card.append(el('p', 'font-description', label(d.runtime === 'loaded' ? 'loadedHelp' : 'unknownHelp')));
    }
    if (d.limited) card.append(el('p', 'font-help', label('limited')));
  }

  const more = el('details', 'font-more');
  more.append(el('summary', null, bundle ? label('range') + ' · ' + bundle.file : label('range')));
  if (bundle) {
    const head = el('div', 'font-head');
    head.append(el('strong', 'font-file', bundle.file));
    const inferred = bundle.confidence !== 'verified';
    head.append(
      el(
        'span',
        `pill ${inferred ? 'warn' : 'ok'}`,
        inferred
          ? t('ui.font.inferred', undefined, 'Community / inferred range')
          : t('ui.font.registeredRange', undefined, 'Registered compatibility range'),
      ),
    );
    more.append(head);
    const range = fontRangeText(bundle.unityRange);
    if (range) more.append(el('div', 'plan-sub', range));
  }

  (bundle ? more : card).append(
    el(
      'p',
      'font-description',
      recommendation.reasonKey
        ? t(recommendation.reasonKey, recommendation.reasonParams, recommendation.reason)
        : recommendation.reason,
    ),
  );

  const actions = el('div', 'font-actions');
  if (bundle && recommendation.sourceUrl) {
    const source = el('a', null, t('ui.font.source', undefined, 'Font bundle source'));
    source.href = '#';
    source.addEventListener('click', (event) => {
      event.preventDefault();
      void api.open.url(recommendation.sourceUrl).catch((err) => setStatus(err.message, 'err'));
    });
    more.append(source);
  }
  if (bundle) card.append(more);
  if (ctx.canReviewFontUpgrade && ctx.translatorMaintenance?.canReinstall) {
    const button = el('button', 'ghost font-upgrade', label('upgrade'));
    button.setAttribute('aria-haspopup', 'dialog');
    button.disabled = mutationBlocked();
    describeWriteBlock(button, ctx);
    button.addEventListener('click', () => {
      if (hasConfigDraft(gameId)) { setStatus(label('draft'), 'warn'); return; }
      void reviewFontUpgrade(ctx, button);
    });
    actions.append(button);
    card.append(el('p', 'font-help', label('upgradeHelp')));
  }
  if (health.canStage) {
    const button = el('button', 'ghost font-system', label('trySystem'));
    button.disabled = mutationBlocked();
    describeWriteBlock(button, ctx);
    button.addEventListener('click', () => reviewSystemFallback(gameId));
    actions.append(button);
    card.append(el('p', 'font-help', label('systemHelp')));
  }
  if (health.reviewExisting && bundle) {
    const button = el('button', 'ghost font-review-existing', t('ui.font.reviewExisting'));
    button.disabled = mutationBlocked();
    describeWriteBlock(button, ctx);
    button.addEventListener('click', () => {
      if (state.detail === ctx) reviewExistingFallback(gameId, bundle.file);
    });
    actions.append(button);
    card.append(el('p', 'font-help', t('ui.font.reviewExistingHelp', { file: bundle.file })));
  } else if (ctx.fontPlan && health.allowInstall) {
    const fontPlan = ctx.fontPlan;
    const install = el(
      'button',
      'primary install-font',
      recommendation.alreadyPresent
        ? t('ui.font.linkFallback', undefined, 'Link recommended TMP fallback')
        : t('ui.font.install', undefined, 'Add recommended font'),
    );
    const blockReason = fontPlan.installBlockReason ?? recommendation.blockReason;
    install.disabled = mutationBlocked() || !recommendation.installable || Boolean(blockReason);
    describeWriteBlock(install, ctx);
    install.addEventListener('click', () => {
      if (mutationBlocked() || !recommendation.installable || blockReason || state.detail !== ctx) return;
      if (hasConfigDraft(gameId)) { setStatus(label('draft'), 'warn'); return; }
      onInstall(ctx.profile.id, fontPlan);
    });
    actions.append(install);
    if (blockReason && !gameWriteBlockKey(ctx)) card.append(el('p', 'font-block-reason', blockReason));
    card.append(el('p', 'font-help', recommendation.alreadyPresent ? t('ui.font.linkHelp') : t('ui.font.standalone')));
  } else if (recommendation.status === 'recommended' && !ctx.profile.installedTranslators.length) {
    card.append(el('p', 'font-help', t(recommendation.alreadyPresent ? 'ui.font.existingHelp' : 'ui.font.withTranslator')));
  } else if (recommendation.blockReason && health.allowInstall && !gameWriteBlockKey(ctx)) {
    card.append(
      el(
        'p',
        'font-block-reason',
        recommendation.blockReasonKey
          ? t(recommendation.blockReasonKey, undefined, recommendation.blockReason)
          : recommendation.blockReason,
      ),
    );
  }
  if (actions.childNodes.length > 0) card.append(actions);
  panel.append(heading, card);
}

function finding(node, item) {
  const row = el('div', `finding ${item.severity}`);
  row.append(el('span', 'icon', severityMark(item.severity)));

  const body = el('span');
  body.append(document.createTextNode(retranslate(item)));
  for (const source of item.sources ?? []) {
    body.append(document.createTextNode(' '));
    const link = el('a', null, 'source');
    link.href = '#';
    link.addEventListener('click', (event) => {
      event.preventDefault();
      void api.open.url(source);
    });
    body.append(link);
  }
  body.append(el('span', 'plan-sub', ` [${item.confidence}]`));
  row.append(body);
  node.append(row);
}

function planCard(plan, context, onInstall) {
  const gameId = context.profile.id;
  const pending = gameWriteBlockKey(context);
  const card = el('div', `plan${plan.viable ? '' : ' blocked'}`);
  const head = el('div', 'plan-head');
  head.append(el('span', 'plan-title', `${plan.translatorName} ${plan.version}`));
  head.append(el('span', 'plan-sub', plan.variantName));

  const choiceKey = fontChoiceKey(gameId, plan);
  let includeFont = fontChoices.get(choiceKey) ?? true;
  let selected = selectedFontPlan(plan, includeFont);
  let install;
  const reasonId = `install-block-${String(plan.id).replace(/[^a-zA-Z0-9_-]/g, '-')}`;
  const reason = el('span', 'plan-sub install-block-reason');
  reason.id = reasonId;
  const updateSelection = () => {
    selected = selectedFontPlan(plan, includeFont);
    if (install) {
      install.disabled = mutationBlocked() || Boolean(selected.installBlockReason);
      install.setAttribute('aria-describedby', reasonId);
      describeWriteBlock(install, context);
    }
    reason.textContent = selected.installBlockReason ?? '';
    reason.hidden = Boolean(pending) || !selected.installBlockReason;
  };

  const freshBlock = plan.afterForceCleanup && freshInstallBlockKey(context);
  if (freshBlock && !pending) {
    head.append(el('span', 'pill err install', t('ui.plan.blocked', undefined, 'blocked')));
    head.append(el('span', 'plan-sub install-block-reason', t(freshBlock)));
  } else if (plan.afterForceCleanup && plan.viable) {
    head.append(...freshInstallControls(context, { plan }));
  } else if (plan.viable) {
    install = el('button', 'primary install', t('ui.plan.install', undefined, 'Install'));
    install.addEventListener('click', () => {
      if (mutationBlocked() || pending || selected.installBlockReason) return;
      onInstall(selected);
    });
    head.append(install);
  } else {
    head.append(el('span', 'pill err install', t('ui.plan.blocked', undefined, 'blocked')));
  }
  if (!plan.afterForceCleanup) {
    head.append(reason);
    updateSelection();
  }
  card.append(head);

  const details = [];
  if (plan.loader) {
    let line = t('ui.plan.viaLoader', { loader: plan.loader.name, version: plan.loader.version }, 'via {loader} {version}');
    if (plan.loader.alreadyInstalled) line += ` (${t('ui.plan.alreadyInstalled', undefined, 'already installed')})`;
    if (plan.loader.channel !== 'stable') line += ` · ${plan.loader.channel}`;
    details.push(line);
  } else {
    details.push(t('ui.plan.noLoaderNeeded', undefined, 'no loader needed'));
  }
  card.append(el('div', 'plan-sub', details.join('  ·  ')));

  if (plan.preservedFontFile && !plan.afterForceCleanup && !plan.installBlockReason) {
    card.append(el('p', 'plan-sub font-preserved', t('ui.font.preserve', { file: plan.preservedFontFile })));
  } else if (plan.fontBundle && !plan.afterForceCleanup) {
    const label = el('label', 'font-choice');
    const checkbox = document.createElement('input');
    checkbox.type = 'checkbox';
    checkbox.className = 'include-font';
    checkbox.checked = includeFont;
    checkbox.disabled = mutationBlocked() || !plan.viable || !plan.withoutFontPlanId;
    describeWriteBlock(checkbox, context);
    checkbox.addEventListener('change', () => {
      if (mutationBlocked()) {
        checkbox.checked = includeFont;
        return;
      }
      includeFont = checkbox.checked;
      fontChoices.set(choiceKey, includeFont);
      updateSelection();
    });
    label.append(checkbox, el('span', null, t('ui.font.include', undefined, 'Install recommended TMP font too')));
    const help = el(
      'span',
      'font-choice-help',
      t('ui.font.choiceHelp', { file: plan.fontBundle.file }, '{file} · TMP fallback; original game font stays unchanged'),
    );
    const helpId = `font-choice-${String(plan.id).replace(/[^a-zA-Z0-9_-]/g, '-')}`;
    help.id = helpId;
    if (!pending) checkbox.setAttribute('aria-describedby', helpId);
    card.append(label, help);
  }

  if (plan.translatorId === 'xunity-autotranslator' && plan.version === '5.6.4' && !plan.fontBundle) {
    card.append(el('p', 'font-description', t('ui.fontHealth.optIn')));
  }
  for (const item of plan.findings) {
    if (item.ruleId === 'cjk-needs-tmp-font' && context.fontDiagnostics?.engine === 'unity' && item.severity !== 'block') continue;
    finding(card, item);
  }
  return card;
}

export function renderPlans(panel, ctx, refresh, onInstall, onUninstall) {
  const maintenance = hasTranslatorMaintenance(ctx) ? renderTranslatorMaintenance(panel, ctx) : null;
  const options = maintenance ? el('details', 'maintenance-install-options') : panel;
  if (maintenance) {
    options.open = ctx.plans.some((plan) => plan.viable && (plan.afterForceCleanup ? !freshInstallBlockKey(ctx)
      : !plan.installBlockReason || (plan.withoutFontPlanId && !plan.withoutFontInstallBlockReason)));
    maintenance.append(options);
  }
  options.append(el(maintenance ? 'summary' : 'h3', null, t('ui.detail.translatorOptions', undefined, 'Translator options')));
  if (ctx.plans.length === 0) {
    options.append(el('div', 'plan-sub', t('ui.detail.noTranslator', undefined, 'No translator in the registry targets this engine.')));
  } else {
    for (const plan of ctx.plans) {
      const gameId = ctx.profile.id;
      options.append(planCard(plan, ctx, (selectedPlan) => onInstall(gameId, selectedPlan)));
    }
  }

  // Maintenance actions stay out of the sticky bar (§9.1): removal touches
  // every managed file, so it lives with the translator plans it undoes.
  if (ctx.receipts?.length > 0) {
    const remove = el('button', 'ghost uninstall', t('ui.detail.uninstall', undefined, 'Uninstall IndieDeck changes'));
    const savePending = ctx.xunityPaths?.status === 'interrupted';
    const review = ctx.modInstallationReview;
    const held = review?.status === 'unsafe' || review?.items.some(item => ctx.receipts.some(receipt =>
      receipt.kind === 'mod' && receipt.componentId === item.name));
    remove.disabled = mutationBlocked() || savePending || Boolean(held);
    if (savePending) remove.title = t('core.paths.interrupted');
    else if (held) remove.title = t('ui.mods.installPending');
    remove.addEventListener('click', () => onUninstall(ctx.profile.id));
    if (maintenance) {
      const whole = el('div', 'maintenance-actions maintenance-uninstall');
      const help = el('span', 'maintenance-help', t('ui.maintenance.wholeUninstall'));
      help.id = 'maintenanceUninstallHelp';
      remove.setAttribute('aria-describedby', help.id);
      whole.append(remove, help);
      maintenance.append(whole);
    } else panel.append(remove);
  }
}

/* ----------------------------------------------------------------- mods */

function appendRemovalPreview(card, preview) {
  const label = (key, params) => t('ui.modRemovalReview.preview.' + key, params);
  card.dataset.action = preview.action;
  const block = el('div', 'mod-review-preview');
  block.append(el('strong', 'mod-review-action', label('action.' + preview.action)));
  if (preview.action === 'hold') {
    card.dataset.reason = preview.reason;
    block.append(el('div', 'mod-review-reason', label('reason.' + preview.reason)));
  } else {
    block.append(el('div', 'mod-review-counts', label('counts', { copies: preview.copies, retained: preview.retained })));
    function appendFile(operation, path) {
      const row = el('div', 'mod-review-file');
      row.dataset.operation = operation;
      row.append(el('span', null, label('file.' + operation)), el('code', null, path));
      block.append(row);
    }
    for (const file of preview.files) {
      if (!file.alreadyRestored) appendFile(file.replace ? 'replace' : 'restore', file.path);
      if (file.remove) appendFile('remove', file.remove);
      for (const directory of file.directories ?? []) appendFile('directory', directory);
    }
  }
  card.append(block);
}

function appendRemovalReview(panel, ctx, refresh) {
  const { modRemovalReview: review, modRemovalRevision, profile } = ctx;
  if (!review || review.status === 'clear') return;
  const label = (key, params) => t('ui.modRemovalReview.' + key, params);
  const card = el('details', 'mod-removal-review');
  card.dataset.status = review.status;
  const summary = el('summary');
  summary.append(el('strong', null, label(review.progress ? 'progressTitle' : 'title')));
  if (review.status === 'incomplete' || review.folders.length) {
    summary.append(el('span', null, review.status === 'incomplete' ? label('partial') : label('folders', { count: review.folders.length })));
  }
  card.append(summary);
  if (review.progress) {
    card.dataset.phase = review.progress.phase;
    card.append(el('p', 'mod-review-progress', label('progress.' + review.progress.phase)));
  }
  if (review.preview) appendRemovalPreview(card, review.preview);
  const { preview } = review;
  const eligible = ctx.recoveryPriority !== 'switch' && Number.isSafeInteger(modRemovalRevision) && review.status === 'found';
  const canClean = eligible && ['keep', 'cleanup'].includes(preview?.action);
  const mixed = preview?.action === 'restore' && preview.includesOriginals === true;
  const canRestore = eligible && preview?.action === 'restore' && preview.canRestore === true &&
    preview.files.length > 0 && (mixed || preview.files.every(file =>
      !file.replace && file.remove === undefined && !file.alreadyRestored && !file.directories?.length));
  const action = canRestore ? 'restore' : canClean ? 'cleanup' : undefined;
  const note = action ? action + (mixed ? '.originalsScope' : '.scope') : preview?.action === 'restore' ? 'restore.unavailable'
    : review.progress ? 'progressNote' : 'disclaimer';
  card.append(el('p', null, label(note)));
  function issues(parent, codes) {
    for (const code of codes) parent.append(el('div', 'mod-review-issue', label('issue.' + code)));
  }
  issues(card, review.issues);
  for (const folder of review.folders) {
    const row = el('div', 'mod-review-folder');
    row.append(el('code', null, folder.path));
    if (folder.copies) row.append(el('span', null, label('count', { count: folder.copies })));
    else if (!folder.issues.length) row.append(el('span', null, label('empty')));
    issues(row, folder.issues);
    card.append(row);
  }
  if (action) {
    const button = el('button', 'ghost mod-review-' + action, label(action + (mixed ? '.originalsButton' : '.button')));
    if (mixed) button.dataset.originals = 'true';
    button.type = 'button';
    button.disabled = mutationBlocked();
    button.addEventListener('click', async () => {
      if (button.disabled || !button.isConnected || mutationBlocked() || state.selected !== profile.id) return;
      button.disabled = true;
      let message, tone;
      try {
        const result = await api.mods[action](profile.id, modRemovalRevision);
        message = result.cancelled ? label(action + '.cancelled') : label(action + (mixed ? '.originalsDone' : '.done'), result);
        tone = result.cancelled ? undefined : 'ok';
      } catch (error) {
        message = error.message;
        tone = 'err';
      }
      // Even cancellation consumes this review. Never re-enable the old button.
      if (state.selected !== profile.id) return;
      await refresh({ keepScroll: true });
      if (state.selected === profile.id) setStatus(message, tone);
    });
    card.append(button);
  }
  panel.append(card);
}

export function renderMods(panel, ctx, refresh) {
  const { profile, hosts, mods } = ctx;
  panel.append(
    el(
      'h3',
      null,
      hosts.length === 1
        ? t('ui.detail.modsWithHosts', { hosts: hosts[0].name + ' · ' + hosts[0].dir }, 'Mods · {hosts}')
        : t('ui.detail.mods', undefined, 'Mods'),
    ),
  );

  appendRemovalReview(panel, ctx, refresh);
  appendInstallationReview(panel, ctx, refresh, reviewPath);
  appendModProfiles(panel, profile, refresh);
  if (hosts.length === 0) {
    panel.append(el('div', 'plan-sub', t('ui.detail.noModHost', undefined, 'No mod host yet — install a loader above first.')));
    return;
  }

  const install = el('div', 'mod-install');
  const unsafeInstall = ctx.modInstallationReview?.status === 'unsafe';
  const select = el('select');
  select.id = 'modInstallHost';
  const folder = host => host.dir.replace(/\\/g, '/').toLowerCase();
  const shared = host => hosts.some(other => other !== host && folder(other) === folder(host));
  if (hosts.length > 1) {
    const label = el('label', null, t('ui.mods.installHost'));
    label.htmlFor = select.id;
    const empty = el('option', null, t('ui.mods.selectHost'));
    empty.value = '';
    select.append(empty);
    for (const host of hosts) {
      const option = el('option', null, host.name + ' · ' + host.dir);
      option.value = host.loaderId;
      option.disabled = shared(host);
      select.append(option);
    }
    install.append(label, select);
  }
  const selectedHost = () => hosts.length === 1 ? hosts[0] : hosts.find(host => host.loaderId === select.value);
  const addMod = el('button', 'ghost', `+  ${t('ui.detail.addMod', undefined, 'Add mod from file')}`);
  addMod.id = 'modAdd';
  addMod.type = 'button';
  let adding = false;
  function syncInstall() {
    const host = selectedHost();
    select.disabled = adding || mutationBlocked() || unsafeInstall;
    select.title = host ? host.name + ' · ' + host.dir : t('ui.mods.selectHost');
    addMod.disabled = select.disabled || !host || shared(host);
    if (unsafeInstall) addMod.title = t('ui.mods.installPending');
    describeWriteBlock(addMod, ctx);
  }
  select.addEventListener('change', syncInstall);
  syncInstall();
  addMod.addEventListener('click', async () => {
    const host = selectedHost();
    if (adding || !addMod.isConnected || state.selected !== profile.id || mutationBlocked() || unsafeInstall || gameWriteBlockKey(ctx) || !host || shared(host)) return;
    adding = true;
    syncInstall();
    try {
      const updated = await api.mods.add(profile.id, { loaderId: host.loaderId, dir: host.dir });
      if (updated && state.selected === profile.id) {
        select.value = '';
        ctx.mods = updated;
        await refresh({ keepScroll: true });
      }
    } catch (err) {
      select.value = '';
      if (state.selected === profile.id) setStatus(err.message, 'err');
    } finally {
      adding = false;
      if (addMod.isConnected) syncInstall();
    }
  });
  install.append(addMod);
  if (hosts.some(shared)) install.append(el('div', 'mod-install-warning', t('ui.mods.sharedHost')));
  panel.append(install);

  if (mods.length === 0) panel.append(el('div', 'plan-sub', t('ui.detail.noMods', undefined, 'Nothing installed here yet.')));

  for (const mod of mods) {
    const row = el('div', 'mod');
    const toggle = el('button', `toggle${mod.enabled ? ' on' : ''}`);
    const pending = heldModInstallation(ctx, mod);
    toggle.disabled = mutationBlocked() || Boolean(pending);
    toggle.title = pending ? t('ui.mods.installPending') : t(mod.enabled ? 'ui.mods.disable' : 'ui.mods.enable', { name: mod.name, loader: mod.loaderId });
    toggle.setAttribute('aria-label', toggle.title);
    toggle.setAttribute('aria-pressed', String(mod.enabled));
    describeWriteBlock(toggle, ctx);
    toggle.addEventListener('click', async () => {
      try {
        if (pending || mutationBlocked() || gameWriteBlockKey(ctx) || !toggle.isConnected || state.selected !== profile.id) return;
        toggle.disabled = true;
        ctx.mods = await api.mods.toggle(profile.id, mod.id, !mod.enabled, { loaderId: mod.loaderId, file: mod.file });
        await refresh({ keepScroll: true });
      } catch (err) {
        setStatus(err.message, 'err');
      } finally {
        if (toggle.isConnected) toggle.disabled = mutationBlocked() || Boolean(gameWriteBlockKey(ctx));
      }
    });
    row.append(toggle, el('span', null, mod.name), el('span', 'host', mod.loaderId));
    panel.append(row);
  }
}

export { severityTone };
