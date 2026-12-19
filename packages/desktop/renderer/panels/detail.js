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
import { renderManagedVersions } from './archives.js';
import { renderGameStoreLinks } from './stores.js';
import { freshInstallControls, openOptionComparisonDialog, renderTranslatorMaintenance, reviewFontUpgrade } from './maintenance.js';
import { outcomeTone } from '../state-model.js';
import { canReviewCompletedCleanup, freshConflictReviewId, freshFontOutcomeKey, freshInstallBlockKey, hasTranslatorMaintenance } from '../maintenance-model.js';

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

/** State-derived card: it survives detail re-renders, view switches and reload. */
export function operationCard(operation, context, onInstall) {
  const outcome = operation.outcome;
  const tone = outcome ? outcomeTone(outcome) : 'active';
  const card = el('section', `operation-card ${tone}`);
  card.dataset.requestId = operation.requestId;
  card.setAttribute('role', outcome ? 'status' : 'group');

  const head = el('div', 'operation-head');
  head.append(
    el(
      'strong',
      null,
      operation.kind === 'force-remove-translator' ? t('ui.maintenance.forceRemoving', undefined, 'Cleaning up manual translator files…') :
      operation.kind === 'remove-translator'
        ? t('ui.maintenance.removing', undefined, 'Cleaning up existing translator…')
        : operation.kind === 'reinstall-translator'
          ? t('ui.maintenance.reinstalling', undefined, 'Cleaning up and reinstalling translator…')
          : operation.kind === 'uninstall'
        ? t('ui.operation.removing', undefined, 'Removing translator')
        : operation.kind === 'install-font'
          ? t('ui.operation.installingFont', undefined, 'Installing recommended font')
          : t('ui.operation.installing', undefined, 'Installing translator'),
    ),
  );
  card.append(head);

  const phase = el('span', 'operation-phase', terminalText(operation));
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
  if (Array.isArray(outcome?.result)) {
    const kept = outcome.result.flatMap((entry) => entry?.keptModified ?? []);
    const missing = outcome.result.flatMap((entry) => entry?.missing ?? []);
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
  if (outcome?.result?.fontError) card.append(el('p', 'operation-error', outcome.result.fontError));
  if (['remove-translator', 'reinstall-translator', 'force-remove-translator'].includes(operation.kind) && Array.isArray(outcome?.result?.warnings)) {
    for (const warning of outcome.result.warnings) card.append(el('p', 'maintenance-safety maintenance-force-warning', warning));
  }
  const backup = outcome?.result?.backupDirectory ?? outcome?.result?.quarantine ?? outcome?.result?.backupPath ?? outcome?.result?.backup;
  if (typeof backup === 'string' && backup) {
    const label = operation.kind === 'force-install-after-cleanup' || operation.kind === 'install-after-cleanup'
      ? 'ui.maintenance.replacementBackup' : 'ui.maintenance.backupLocation';
    card.append(el('p', 'operation-backup', t(label, { path: backup })));
  }
  if (operation.kind === 'force-remove-translator' && typeof backup === 'string' && outcome.status === 'success') {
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
    for (const failure of outcome.rollbackFailures) list.append(el('li', null, `${failure.path}: ${failure.error}`));
    card.append(list);
  }

  const openLog = el('button', 'ghost operation-log-open', t('ui.operation.showLog', undefined, 'Installation log'));
  openLog.setAttribute('aria-haspopup', 'dialog');
  openLog.setAttribute('aria-controls', 'installationLogDialog');
  openLog.addEventListener('click', () => window.dispatchEvent(new Event('indiedeck:open-installation-log')));
  (outcome ? card : head).append(openLog);

  if (outcome) {
    const actions = el('div', 'operation-terminal-actions');
    if (canReviewCompletedCleanup(context, operation)) actions.append(...freshInstallControls(context));
    const conflictReviewId = freshConflictReviewId(context, operation);
    if (conflictReviewId) actions.append(...freshInstallControls(context, { conflictReviewId, previousIncludeFont: outcome.includeFont }));
    if (['failed', 'needs-user-action'].includes(outcome.result?.fontStatus) && outcome.refreshStatus === 'complete' &&
        context?.fontPlan && context.fontRecommendation?.installable && onInstall) {
      const retry = el('button', 'primary operation-retry-font', t('ui.font.retry'));
      retry.disabled = mutationBlocked();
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
    const dismiss = el('button', 'ghost', t('ui.operation.dismiss', undefined, 'Dismiss'));
    dismiss.disabled = Boolean(operation.refreshing);
    dismiss.addEventListener('click', () => window.dispatchEvent(new CustomEvent('indiedeck:dismiss-operation')));
    actions.append(dismiss);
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
export function renderHeader(panel, ctx, _refresh, onInstall) {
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

  inner.append(actions);
  if (state.operation?.gameId === profile.id) inner.append(operationCard(state.operation, ctx, onInstall));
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
    button.addEventListener('click', () => reviewSystemFallback(gameId));
    actions.append(button);
    card.append(el('p', 'font-help', label('systemHelp')));
  }
  if (health.reviewExisting && bundle) {
    const button = el('button', 'ghost font-review-existing', t('ui.font.reviewExisting'));
    button.disabled = mutationBlocked();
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
    install.addEventListener('click', () => {
      if (mutationBlocked() || !recommendation.installable || blockReason || state.detail !== ctx) return;
      if (hasConfigDraft(gameId)) { setStatus(label('draft'), 'warn'); return; }
      onInstall(ctx.profile.id, fontPlan);
    });
    actions.append(install);
    if (blockReason) card.append(el('p', 'font-block-reason', blockReason));
    card.append(el('p', 'font-help', recommendation.alreadyPresent ? t('ui.font.linkHelp') : t('ui.font.standalone')));
  } else if (recommendation.status === 'recommended' && !ctx.profile.installedTranslators.length) {
    card.append(el('p', 'font-help', t(recommendation.alreadyPresent ? 'ui.font.existingHelp' : 'ui.font.withTranslator')));
  } else if (recommendation.blockReason && health.allowInstall) {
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
    }
    reason.textContent = selected.installBlockReason ?? '';
    reason.hidden = !selected.installBlockReason;
  };

  const freshBlock = plan.afterForceCleanup && freshInstallBlockKey(context);
  if (freshBlock) {
    head.append(el('span', 'pill err install', t('ui.plan.blocked', undefined, 'blocked')));
    head.append(el('span', 'plan-sub install-block-reason', t(freshBlock)));
  } else if (plan.afterForceCleanup && plan.viable) {
    head.append(...freshInstallControls(context, { plan }));
  } else if (plan.viable) {
    install = el('button', 'primary install', t('ui.plan.install', undefined, 'Install'));
    install.addEventListener('click', () => {
      if (mutationBlocked() || selected.installBlockReason) return;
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
    checkbox.setAttribute('aria-describedby', helpId);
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
    remove.disabled = mutationBlocked();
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

export function renderMods(panel, ctx, refresh) {
  const { profile, hosts, mods } = ctx;
  panel.append(
    el(
      'h3',
      null,
      hosts.length > 0
        ? t('ui.detail.modsWithHosts', { hosts: hosts.map((h) => h.dir).join(', ') }, 'Mods · {hosts}')
        : t('ui.detail.mods', undefined, 'Mods'),
    ),
  );

  if (hosts.length === 0) {
    panel.append(el('div', 'plan-sub', t('ui.detail.noModHost', undefined, 'No mod host yet — install a loader above first.')));
    return;
  }

  const addMod = el('button', 'ghost', `+  ${t('ui.detail.addMod', undefined, 'Add mod from file')}`);
  addMod.disabled = mutationBlocked();
  addMod.addEventListener('click', async () => {
    if (mutationBlocked()) return;
    try {
      const updated = await api.mods.add(profile.id);
      if (updated) {
        ctx.mods = updated;
        await refresh({ keepScroll: true });
      }
    } catch (err) {
      setStatus(err.message, 'err');
    }
  });
  panel.append(addMod);

  if (mods.length === 0) panel.append(el('div', 'plan-sub', t('ui.detail.noMods', undefined, 'Nothing installed here yet.')));

  for (const mod of mods) {
    const row = el('div', 'mod');
    const toggle = el('button', `toggle${mod.enabled ? ' on' : ''}`);
    toggle.disabled = mutationBlocked();
    toggle.title = mod.enabled ? t('ui.plan.blocked', undefined, 'blocked') : '';
    toggle.addEventListener('click', async () => {
      try {
        if (mutationBlocked()) return;
        ctx.mods = await api.mods.toggle(profile.id, mod.id, !mod.enabled);
        await refresh({ keepScroll: true });
      } catch (err) {
        setStatus(err.message, 'err');
      }
    });
    row.append(toggle, el('span', null, mod.name), el('span', 'host', mod.loaderId));
    panel.append(row);
  }
}

export { severityTone };
