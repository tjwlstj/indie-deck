/**
 * Launcher boot and wiring.
 *
 * Filesystem decisions stay in main/core. The renderer owns only correlation,
 * revision ordering and presentation of the privileged operation's snapshots.
 */

import { $, setStatus } from './dom.js';
import { applyStaticTranslations, t } from './i18n.js';
import { renderGameList as drawGameList, renderSidebar } from './panels/library.js';
import { SECTIONS } from './panels/index.js';
import { hideConfigPanel, maySelectConfigGame, resetConfigPanel } from './panels/config.js';
import { operationCard, updateOperationProgress } from './panels/detail.js';
import { freshFontOutcomeKey } from './maintenance-model.js';
import { refreshMToolStatus, syncMToolIntegrationControls } from './panels/mtool.js';
import { archiveProgressLabel, bindArchiveEvents, recoverArchiveProgress, refreshArchiveRecords } from './panels/archives.js';
import { releaseThumbnails } from './thumbnail.js';
import { bindGamingMode } from './gaming-mode.js';
import { bindGamingSettingsEvents, refreshGamingSettings, renderGamingSettings } from './panels/gaming.js';
import { isArchiveActive } from './archive-model.js';
import { canCancelScan, isScanActive, reduceScanStatus, scanPresentation, validScanDepth } from './scan-model.js';
import { bindLauncherUpdateEvents, refreshLauncherUpdateStatus, renderLauncherUpdates } from './panels/updates.js';
import { bindSecurityEvents, refreshSecurityStatus, renderSecuritySettings, getSecuritySnapshot } from './panels/security.js';
import { refreshStoreConnections } from './panels/stores.js';
import {
  populateDefaultsForm,
  populateLocaleSelect,
  populateScanSettings,
  renderAbout,
  renderRoots,
  setSettingsMutationDisabled,
} from './panels/settings.js';
import {
  api,
  applyLibraryPayload,
  emit,
  loadLocale,
  mutationBlocked,
  resolveOptions,
  state,
  subscribe,
} from './store.js';
import {
  acceptDetailResponse,
  applyOperationHandshake,
  createProvisionalOperation,
  mergePostMutationState,
  recoverRetainedOutcome,
  reduceOperationOutcome,
  reduceOperationProgress,
  restoreOperationSnapshot,
} from './state-model.js';

let bootReady = false;
let libraryBusy = false;
let savingDefaults = false;
let savingScanSettings = false;
let scanRequestToken = 0;
let detailLoadingGameId = null;
let gamingMode = null;
let settingsOpener = null;
const handledOutcomes = new Map();

/* --------------------------------------------------------------- render */

function renderGameList(onSelect) {
  drawGameList(onSelect, () => {
    detailLoadingGameId = null;
    hideConfigPanel();
    renderDetail();
  });
}

function renderDetail() {
  const panel = $('detail');
  releaseThumbnails(panel);
  panel.replaceChildren();

  if (!state.detail) {
    const empty = document.createElement('div');
    empty.className = 'empty';
    const title = document.createElement('p');
    title.className = 'empty-title';
    title.textContent = state.selected && detailLoadingGameId === state.selected
      ? t('ui.status.reading', undefined, 'Reading game folder…')
      : t('ui.detail.emptyTitle', undefined, 'Pick a game');
    const body = document.createElement('p');
    body.textContent = t(
      'ui.detail.emptyBody',
      undefined,
      'IndieDeck reads its engine, backend and version, then works out which translator build actually fits it.',
    );
    empty.append(title, body);
    if (state.selected && state.operation?.gameId === state.selected) {
      const gameId = state.selected;
      const openFolder = document.createElement('button');
      openFolder.className = 'ghost';
      openFolder.textContent = t('ui.detail.openFolder', undefined, 'Open folder');
      openFolder.addEventListener('click', async () => {
        try {
          await api.game.openFolder(gameId);
        } catch (err) {
          setStatus(err.message, 'err');
        }
      });
      empty.append(openFolder, operationCard(state.operation));
    }
    panel.append(empty);
    return;
  }

  for (const section of SECTIONS) {
    if (section.when && !section.when(state.detail)) continue;
    section.render(panel, state.detail, refreshDetail, installPlan, uninstallGame);
  }
}

function renderView() {
  document.body.dataset.view = state.view;
  $('libraryView').hidden = state.view !== 'library';
  $('settingsView').hidden = state.view !== 'settings';
  $('openSettings').hidden = state.view === 'settings';
}

function operationLabel(operation) {
  if (!operation) return '';
  if (operation.outcome) {
    if (operation.outcome.status === 'failed') {
      return t('ui.operation.failedShort', undefined, 'Failed');
    }
    if (operation.outcome.status === 'needs-user-action') {
      return t('ui.operation.actionShort', undefined, 'Action needed');
    }
    if (operation.outcome.refreshStatus === 'failed' && operation.outcome.mutationStatus === 'committed') {
      return t('ui.operation.refreshNeededShort', undefined, 'Refresh needed');
    }
    if (operation.outcome.status === 'success' && operation.outcome.refreshStatus === 'complete') {
      return t('ui.operation.completeShort', undefined, 'Complete');
    }
    return t('ui.operation.failedShort', undefined, 'Failed');
  }
  if (operation.descriptionKey) {
    return t(operation.descriptionKey, operation.descriptionParams, operation.description ?? operation.phase);
  }
  return t(`ui.operation.phase.${operation.phase}`, operation.descriptionParams, operation.description ?? operation.phase);
}

/** Global operation chrome remains visible in both the library and settings. */
function renderTaskIndicator() {
  const operation = state.operation;
  const task = $('taskStatus');
  if (operation && !state.archiveBusy && !isArchiveActive(state.archiveProgress)) {
    task.hidden = false;
    const label = operationLabel(operation);
    if (task.textContent !== label) task.textContent = label;
    task.classList.toggle('terminal', Boolean(operation.outcome));
    task.classList.toggle('failed', Boolean(operation.outcome && operation.outcome.status === 'failed'));
    task.classList.toggle(
      'warning',
      Boolean(
        operation.outcome &&
          operation.outcome.status !== 'failed' &&
          (operation.outcome.status === 'needs-user-action' || operation.outcome.refreshStatus === 'failed'),
      ),
    );
  } else if (state.archiveProgress || state.archiveBusy) {
    task.hidden = false;
    task.textContent = (state.archiveProgress || state.archiveAction) ? archiveProgressLabel() : t('ui.archive.inspecting', undefined, 'Inspecting archive contents…');
    task.classList.toggle('terminal', Boolean(!state.archiveBusy && state.archiveProgress && !isArchiveActive(state.archiveProgress)));
    task.classList.toggle('failed', !state.archiveBusy && state.archiveProgress?.status === 'failed');
    task.classList.remove('warning');
  } else if (!libraryBusy) {
    task.hidden = true;
    task.textContent = '';
    task.classList.remove('terminal', 'failed', 'warning');
  }

  $('openInstallationLog').hidden = !operation;
  renderInstallationLog(operation);
}

function renderOperationChrome() {
  renderTaskIndicator();
  $('scan').disabled = libraryBusy || mutationBlocked();
  setSettingsMutationDisabled();
  syncMToolIntegrationControls();
  renderScanChrome();
}

function scanLabel(task) {
  let key = task?.status ?? 'running';
  if (key === 'running' && ['quick', 'full'].includes(task?.phase)) key = task.phase;
  if (key === 'partial' && !task.canResume) key = 'partialClosed';
  if (key === 'cancelled' && task.saved) key = 'cancelledSaved';
  if (key === 'failed' && task.saved) key = task.refreshFailed ? 'failedSaved' : 'stoppedSaved';
  return t(`ui.scan.${key}`, undefined, {
    running: 'Scanning folders…', cancelling: 'Stopping scan…', complete: 'Scan complete',
    cancelled: 'Scan cancelled — previous library kept', failed: 'Scan stopped — previous library kept',
    quick: 'Checking game installation locations', full: 'Scanning remaining folders',
    partial: 'Verified games saved. More folders are available to scan.', partialClosed: 'Partial scan saved.',
    failedSaved: 'Library saved — display refresh failed', cancelledSaved: 'Scan cancelled · verified games saved',
    stoppedSaved: 'Scan stopped · verified games saved',
  }[key]);
}

/** Global progress and cancellation remain accessible even while boot awaits a queued read. */
function renderScanChrome() {
  const task = state.scanRequestPending && !isScanActive(state.scanStatus) ? null : state.scanStatus;
  const display = scanPresentation(task, state.scanRequestPending);
  const panel = $('scanTask');
  panel.hidden = !display.visible || (!display.active && task?.sequence === state.scanDismissedSequence);
  $('resumeRootScan').hidden = !display.canResume || !panel.hidden;
  $('resumeRootScan').disabled = libraryBusy || mutationBlocked();
  if (panel.hidden) return;
  panel.className = `scan-task ${display.status}`;
  const label = scanLabel(task);
  if ($('scanTaskLabel').textContent !== label) $('scanTaskLabel').textContent = label;
  $('scanTaskCount').textContent = t('ui.scan.found', display, 'Games found · {found}');
  $('scanTaskProgress').hidden = !display.indeterminate;
  // No value attribute: neither the number of folders nor the final game count is known yet.
  $('scanTaskProgress').removeAttribute('value');
  $('resumeScan').hidden = !display.canResume;
  $('resumeScan').disabled = libraryBusy || mutationBlocked();
  $('cancelScan').hidden = !display.active;
  $('cancelScan').disabled = !canCancelScan(task, task?.id, state.scanCancelPendingId === task?.id);
  $('dismissScanTask').hidden = display.active;
  if (!$('scanTaskDetails').open) return;
  $('scanTaskMetrics').textContent = t('ui.scan.metrics', display,
    'Folders {visited} · candidates {candidates} · games {found} · depth {depth}');
  const current = display.active ? String(task?.current ?? '') : '';
  $('scanTaskCurrent').hidden = !current;
  $('scanTaskCurrent').textContent = current;
  $('scanTaskCurrent').title = current;
  const notes = [];
  if (display.active && display.drive && display.driveLimit) notes.push(t('ui.scan.driveProgress', display));
  if (task?.limitedDrives?.length) notes.push(t('ui.scan.limitedDrives', { drives: task.limitedDrives.join(', ') }));
  if (display.canResume) notes.push(t('ui.scan.resumeHint'));
  for (const counter of ['depthLimited', 'unreadable', 'probeLimited']) {
    if (display[counter] > 0) notes.push(t(`ui.scan.${counter}`, { count: display[counter] }));
  }
  if (display.savedRefreshFailed) notes.push(t('ui.scan.savedRefreshFailed'));
  if (task?.error && task.status === 'failed' && task.error !== label) notes.push(task.error);
  $('scanTaskNotes').textContent = notes.join('\n');
  $('scanTaskNotes').hidden = notes.length === 0;
}

function render(scope = 'all') {
  if (scope === 'scan') {
    // Traversal progress must not rebuild focused settings or game forms.
    renderScanChrome();
    return;
  }
  if (scope === 'updates') {
    // Network check/download progress is independent of game file mutations.
    // Do not rebuild focused game/config/archive forms for each byte event.
    renderLauncherUpdates();
    if (state.appInfo.version) renderAbout();
    return;
  }
  renderOperationChrome();
  if (!bootReady) return;
  if (state.view === 'settings') return;
  if (scope === 'all' || scope === 'library' || scope === 'operation') {
    renderSidebar(selectGame);
    renderGameList(selectGame);
  }
  if (scope === 'all' || scope === 'detail' || scope === 'operation') renderDetail();
}

subscribe(render);
window.addEventListener('indiedeck:security-state', (event) => {
  const wasBusy = state.securityBusy;
  state.securityBusy = event.detail?.busy === true;
  const task = event.detail?.snapshot?.task;
  if (task?.gameId && state.detail?.profile?.id === task.gameId && task.result && task.status !== 'running') state.detail.securityResult = task.result;
  if (state.detail) state.detail.securityEngine = event.detail?.snapshot?.engine ?? null;
  renderOperationChrome();
  renderSecuritySettings();
  if (wasBusy !== state.securityBusy && bootReady && state.view === 'library') renderGameList(selectGame);
});

/* ------------------------------------------------------- selection/races */

async function selectGame(gameId, options = {}) {
  const changed = state.selected !== gameId;
  if (changed) {
    if (!maySelectConfigGame(gameId)) return;
    // Do not leave the previous game's mutating actions live while the next
    // detail request is in flight.
    state.detail = null;
  }
  state.selected = gameId;
  detailLoadingGameId = gameId;
  const selectionToken = ++state.selectionRequestToken;
  if (!options.keepScroll) $('detail').scrollTop = 0;
  renderGameList(selectGame);
  if (state.selected !== gameId) return;

  setStatus(t('ui.status.reading', undefined, 'Reading game folder…'));
  if (changed) renderDetail();
  try {
    const response = await api.game.detail(gameId, resolveOptions());
    if (!acceptDetailResponse(state, gameId, selectionToken, response)) return;
    detailLoadingGameId = null;
    setStatus(t('ui.app.ready', undefined, 'Ready'));
  } catch (err) {
    if (state.selected !== gameId || state.selectionRequestToken !== selectionToken) return;
    detailLoadingGameId = null;
    state.detail = null;
    setStatus(err.message, 'err');
  }
  renderDetail();
}

async function refreshDetail(options = {}) {
  const gameId = state.selected;
  if (!gameId) return;
  await selectGame(gameId, { keepScroll: true, ...options });
}

/* --------------------------------------------------------- maintenance */

function requestId() {
  return globalThis.crypto?.randomUUID?.() ?? `renderer-${Date.now()}-${Math.random().toString(16).slice(2)}`;
}

function showOperationState() {
  emit('operation');
}

async function startMaintenance(kind, gameId, planId, includeFont) {
  if (mutationBlocked()) return;
  const id = requestId();
  const request = { requestId: id, gameId, kind, ...(planId ? { planId } : {}),
    ...(typeof includeFont === 'boolean' ? { includeFont } : {}) };
  state.operation = createProvisionalOperation(request);
  setStatus(
    kind === 'force-remove-translator' ? t('ui.maintenance.forceRemoving', undefined, 'Cleaning up manual translator files…') :
    kind === 'remove-translator'
      ? t('ui.maintenance.removing', undefined, 'Cleaning up existing translator…')
      : kind === 'reinstall-translator'
        ? t('ui.maintenance.reinstalling', undefined, 'Cleaning up and reinstalling translator…')
        : kind === 'uninstall'
      ? t('ui.status.removing', undefined, 'Removing…')
      : kind === 'install-font'
        ? t('ui.operation.installingFont', undefined, 'Installing recommended font')
        : t('ui.status.installingShort', undefined, 'Installing…'),
  );
  // Render before awaiting IPC so the loading state is visible in this frame.
  showOperationState();

  try {
    const handshake = await api.maintenance.start(request);
    state.operation = applyOperationHandshake(state.operation, handshake);
    showOperationState();
  } catch (err) {
    if (state.operation?.requestId === id && !state.operation.operationId) state.operation = null;
    setStatus(err.message, 'err');
    showOperationState();
  }
}

function installPlan(gameId, plan) {
  if (!gameId || state.selected !== gameId) return;
  void startMaintenance(plan.purpose === 'font' ? 'install-font' : 'install', gameId, plan.id);
}

function uninstallGame(gameId) {
  if (!gameId || state.selected !== gameId) return;
  void startMaintenance('uninstall', gameId);
}

function outcomeStatus(outcome) {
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
    if (outcome.kind === 'force-remove-translator') return t('ui.maintenance.forceComplete', undefined, 'Manual translator cleanup complete');
    if (outcome.kind === 'install-after-cleanup' || outcome.kind === 'force-install-after-cleanup') return t('ui.maintenance.freshComplete');
    return outcome.kind === 'remove-translator'
      ? t('ui.maintenance.removeComplete', undefined, 'Existing translator cleanup complete')
      : outcome.kind === 'reinstall-translator'
        ? t('ui.maintenance.reinstallComplete', undefined, 'Translator reinstallation complete')
        : outcome.kind === 'uninstall'
      ? t('ui.operation.removeComplete', undefined, 'Removal complete')
      : outcome.kind === 'install-font'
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

let progressFrame = 0;
let shownLog;
let shownOutcome;

function renderInstallationLog(operation) {
  const dialog = $('installationLogDialog');
  if (!dialog.open) return;
  if (!operation) {
    dialog.close();
    return;
  }
  const status = $('installationLogStatus');
  const label = operation.outcome ? outcomeStatus(operation.outcome) : operationLabel(operation);
  if (status.textContent !== label) status.textContent = label;
  if (shownLog === operation.log && shownOutcome === operation.outcome) return;
  shownLog = operation.log;
  shownOutcome = operation.outcome;
  const area = $('installationLogText');
  const follow = area.scrollHeight - area.clientHeight - area.scrollTop <= 4;
  const lines = [...operation.log];
  if (operation.outcome?.error) lines.push(operation.outcome.error);
  if (operation.outcome?.refreshError) lines.push(operation.outcome.refreshError);
  for (const failure of operation.outcome?.rollbackFailures ?? []) lines.push(failure.path + ': ' + failure.error);
  area.textContent = lines.join('\n') || t('ui.operation.waitingForLog', undefined, 'Waiting for the first log entry…');
  if (follow) area.scrollTop = area.scrollHeight;
}

function openInstallationLog() {
  if (!state.operation || $('installationLogDialog').open) return;
  shownLog = undefined;
  $('installationLogDialog').showModal();
  renderInstallationLog(state.operation);
  $('installationLogText').scrollTop = $('installationLogText').scrollHeight;
}

function onMaintenanceProgress(progress) {
  const next = reduceOperationProgress(state.operation, progress);
  if (next === state.operation) return;
  const entering = !state.operation;
  state.operation = next;
  if (entering) showOperationState();
  if (progressFrame) return;
  // Reduce every event immediately. Paint the newest active snapshot once per frame.
  progressFrame = requestAnimationFrame(() => {
    progressFrame = 0;
    const operation = state.operation;
    if (!operation || operation.outcome) return;
    const label = operationLabel(operation);
    if ($('status').textContent !== label) setStatus(label);
    renderTaskIndicator();
    updateOperationProgress($('detail').querySelector('.operation-card.active'), operation);
  });
}

async function onMaintenanceOutcome(outcome, { present = true } = {}) {
  const previous = handledOutcomes.get(outcome.operationId) ?? -1;
  if (Number(outcome.sequence) <= previous) return;
  handledOutcomes.set(outcome.operationId, Number(outcome.sequence));

  const merged = outcome.postState
    ? mergePostMutationState(state, outcome.postState)
    : { library: false, detail: false, translatorConfig: false };
  if (state.selected === outcome.gameId && (merged.detail || merged.translatorConfig)) resetConfigPanel();

  const current = state.operation;
  const belongsToCurrent =
    !current ||
    (current.requestId === outcome.requestId && (!current.operationId || current.operationId === outcome.operationId));
  if (present) {
    const next = reduceOperationOutcome(current, outcome);
    if (next !== current) state.operation = next;
  }

  if (present && belongsToCurrent) {
    const tone =
      outcome.status === 'success' && outcome.refreshStatus === 'complete'
        ? 'ok'
        : outcome.status === 'failed' && outcome.rollbackStatus !== 'complete' && outcome.mutationStatus !== 'rolled-back'
          ? 'err'
          : undefined;
    setStatus(outcomeStatus(outcome), tone);
  }
  emit('all');

  // Main keeps terminal outcomes until the renderer has merged the postState.
  // ACK happens after the render commit, never merely because the event arrived.
  try {
    await api.maintenance.acknowledge(outcome.operationId);
  } catch (err) {
    console.warn(`Could not acknowledge operation ${outcome.operationId}: ${err.message}`);
  }
}

function bindMaintenanceEvents() {
  // Exactly one subscription for the lifetime of this renderer document.
  $('openInstallationLog').addEventListener('click', openInstallationLog);
  window.addEventListener('indiedeck:open-installation-log', openInstallationLog);
  $('installationLogDialog').addEventListener('close', () => {
    // Completion can replace the detail button that originally opened the log.
    if (document.activeElement === document.body && !$('openInstallationLog').hidden) $('openInstallationLog').focus();
    shownLog = undefined;
    shownOutcome = undefined;
  });
  $('closeInstallationLog').addEventListener('click', () => $('installationLogDialog').close());
  api.on.maintenanceProgress(onMaintenanceProgress);
  api.on.maintenanceOutcome((outcome) => void onMaintenanceOutcome(outcome));
}

async function recoverMaintenance() {
  const snapshot = await api.maintenance.current();
  state.operation = restoreOperationSnapshot(state.operation, snapshot.active);
  const outcomes = snapshot.outcomes ?? [];
  if (state.operation && !state.operation.outcome) {
    for (const outcome of outcomes) await onMaintenanceOutcome(outcome);
  } else {
    // Merge and ACK every retained post-state without allowing the oldest
    // result to become the only visible card. Feature the newest after all
    // results have been consumed.
    const recovered = recoverRetainedOutcome(state.operation, outcomes);
    for (const outcome of outcomes) await onMaintenanceOutcome(outcome, { present: false });
    if (recovered?.outcome) {
      state.operation = recovered;
      setStatus(outcomeStatus(recovered.outcome), recovered.outcome.status === 'failed' ? 'err' : undefined);
    }
  }
  showOperationState();
}

async function retryOperationRefresh() {
  const operation = state.operation;
  if (!operation?.outcome || operation.outcome.refreshStatus !== 'failed' || operation.refreshing) return;
  const operationId = operation.operationId;
  state.operation = { ...operation, refreshing: true };
  setStatus(t('ui.operation.refreshingState', undefined, 'Refreshing game state…'));
  emit('operation');
  try {
    const postState = await api.game.refresh(operation.gameId);
    if (state.operation?.operationId !== operationId) return;
    if (state.selected === operation.gameId) resetConfigPanel();
    mergePostMutationState(state, postState);
    state.operation = {
      ...operation,
      refreshing: false,
      refreshStatus: 'complete',
      postState,
      outcome: { ...operation.outcome, refreshStatus: 'complete', refreshError: undefined, postState },
    };
    setStatus(t('ui.operation.stateRefreshed', undefined, 'Game state refreshed'), 'ok');
    emit('all');
  } catch (err) {
    if (state.operation?.operationId === operationId) {
      state.operation = { ...operation, refreshing: false };
      emit('operation');
    }
    setStatus(err.message, 'err');
  }
}

/* --------------------------------------------------------- library load */

function mergeScannedLibrary(payload) {
  const applied = applyLibraryPayload(payload);
  if (applied && state.selected && !state.games.some((game) => game.id === state.selected)) {
    state.selected = null;
    state.detail = null;
    detailLoadingGameId = null;
    state.selectionRequestToken += 1;
    resetConfigPanel();
  }
  return applied;
}

function acceptScanStatus(incoming) {
  const previous = state.scanStatus;
  const next = reduceScanStatus(previous, incoming);
  if (next === previous) {
    // A progress event may overtake the reload snapshot. Its smaller payload
    // omits the saved library, so accept that library under normal revision
    // ordering while keeping the newer status.
    if (previous?.id === incoming?.id && isScanActive(previous) && isScanActive(incoming) &&
        incoming?.result && mergeScannedLibrary(incoming.result)) emit('library');
    return;
  }
  const wasActive = isScanActive(previous) || state.scanRequestPending;
  if (previous?.id !== next.id) $('scanTaskDetails').open = false;
  state.scanStatus = next;
  state.scanRequestPending = false;
  if (!isScanActive(next) || next.id !== state.scanCancelPendingId) state.scanCancelPendingId = null;
  const applied = next.result && mergeScannedLibrary(next.result);
  if (applied && bootReady) document.body.dataset.libraryState = 'ready';
  if (wasActive !== isScanActive(next) || !isScanActive(next)) emit('all');
  else emit(applied ? 'library' : 'scan');
}

async function recoverScanStatus() {
  const snapshot = await api.library.scanCurrent();
  if (snapshot) acceptScanStatus(snapshot);
}

async function cancelScan() {
  const capturedId = state.scanStatus?.id;
  // This deliberately does not consult mutationBlocked(): the running scan is the blocker.
  if (!canCancelScan(state.scanStatus, capturedId, state.scanCancelPendingId === capturedId)) return;
  state.scanCancelPendingId = capturedId;
  renderScanChrome();
  try {
    await api.library.cancelScan(capturedId);
    await recoverScanStatus();
  } catch (err) {
    setStatus(err.message, 'err');
  } finally {
    if (state.scanCancelPendingId === capturedId) state.scanCancelPendingId = null;
    renderScanChrome();
  }
}

function bindScanEvents() {
  api.on.scanStatus(acceptScanStatus);
  // Bind before any queued reads: after reload, cancellation must not wait for scan completion.
  $('cancelScan').addEventListener('click', () => void cancelScan());
  $('scanTaskDetails').addEventListener('toggle', renderScanChrome);
  for (const id of ['resumeScan', 'resumeRootScan']) {
    $(id).addEventListener('click', () => {
      if (state.scanStatus?.canResume) void refreshLibraryView(true, true);
    });
  }
  $('dismissScanTask').addEventListener('click', () => {
    if (isScanActive(state.scanStatus) || state.scanRequestPending) return;
    state.scanDismissedSequence = state.scanStatus?.sequence ?? -1;
    renderScanChrome();
  });
}

async function refreshLibraryView(rescan, resume = false) {
  if (rescan && mutationBlocked()) return;
  const token = rescan ? ++scanRequestToken : null;
  if (rescan) state.scanRequestPending = true;
  libraryBusy = true;
  renderOperationChrome();
  try {
    if (rescan) setStatus('');
    const payload = rescan ? await api.library.scan(resume ? { resume: true } : {}) : await api.library.load();
    if (rescan) await recoverScanStatus();
    const applied = payload ? mergeScannedLibrary(payload) : false;
    if (applied) {
      if (!rescan && !isScanActive(state.scanStatus)) setStatus(
        payload.index.games.length === 0
          ? t('ui.status.emptyLibrary', undefined, 'No games yet — add a folder and scan.')
          : t('ui.app.ready', undefined, 'Ready'),
        'ok',
      );
    }
  } catch (err) {
    if (rescan) await recoverScanStatus().catch(() => {});
    if (!rescan || !['cancelled', 'failed'].includes(state.scanStatus?.status)) setStatus(err.message, 'err');
  } finally {
    if (rescan && token === scanRequestToken) state.scanRequestPending = false;
    libraryBusy = false;
    document.body.dataset.libraryState = 'ready';
    emit('all');
  }
}

/* ------------------------------------------------------------- settings */

async function changeLocale(locale) {
  if (mutationBlocked()) return;
  state.config = await api.config.set({ ...state.config, locale });
  await loadLocale();
  applyStaticTranslations();
  gamingMode?.render();
  renderGamingSettings();
  populateLocaleSelect();
  const depthDraft = $('scanDepth').value;
  populateScanSettings();
  if (depthDraft !== '' && validScanDepth(Number(depthDraft))) $('scanDepth').value = depthDraft;
  await refreshLibraryView(false);
  if (state.selected) await refreshDetail();
}

function jumpToSettingsSection(id) {
  const section = typeof id === 'string' ? $(id) : null;
  if (!section?.matches('#settingsView .settings-section')) return false;
  $('settingsSectionJump').value = id;
  section.scrollIntoView({ block: 'start' });
  const heading = section.querySelector('h2');
  // A stable heading survives async panel refreshes. Keep it in the gamepad
  // navigation set only while focused; Tab then reaches the section controls.
  if (document.activeElement !== heading) {
    heading.tabIndex = 0;
    heading.addEventListener('blur', () => heading.removeAttribute('tabindex'), { once: true });
    heading.focus({ preventScroll: true });
  }
  return true;
}

function populateSettingsForms() {
  renderAbout();
  renderRoots();
  populateLocaleSelect();
  populateScanSettings();
  populateDefaultsForm(state.registry.translators.find((x) => x.id === 'xunity-autotranslator')?.endpoints ?? []);
}

function openSettings(sectionId, opener = document.activeElement) {
  if (state.view === 'settings') {
    jumpToSettingsSection(sectionId);
    return;
  }
  settingsOpener = opener;
  state.view = 'settings';
  populateSettingsForms();
  renderView();
  renderOperationChrome();
  renderGamingSettings();
  void refreshGamingSettings();
  void refreshMToolStatus().catch((err) => setStatus(err.message, 'err'));
  void refreshArchiveRecords().catch((err) => setStatus(err.message, 'err'));
  void refreshStoreConnections();
  void refreshLauncherUpdateStatus();
  if (!jumpToSettingsSection(sectionId)) $('closeSettings').focus({ preventScroll: true });
}

function closeSettings() {
  if (state.view !== 'settings') return;
  state.view = 'library';
  renderView();
  emit('all');
  const opener = settingsOpener;
  settingsOpener = null;
  const target = opener && opener !== document.body && opener.isConnected && !opener.disabled && opener.getClientRects().length
    ? opener : document.querySelector('#gameList .game.selected') ?? $('openSettings');
  target.focus({ preventScroll: true });
}

async function saveDefaults() {
  if (savingDefaults || mutationBlocked()) return;
  savingDefaults = true;
  const saveButton = $('saveDefaults');
  saveButton.disabled = true;
  $('defaultsSaved').textContent = t('ui.settings.saving', undefined, 'Saving…');
  try {
    state.config = await api.config.set({
      ...state.config,
      defaults: {
        targetLanguage: $('targetLanguage').value,
        sourceLanguage: $('sourceLanguage').value,
        endpoint: $('endpoint').value,
      },
    });
    $('defaultsSaved').textContent = t('ui.settings.saved', undefined, 'Saved');
    if (state.selected) await refreshDetail();
  } catch (err) {
    $('defaultsSaved').textContent = err.message;
  } finally {
    savingDefaults = false;
    setSettingsMutationDisabled();
  }
}

async function saveScanSettings() {
  if (savingScanSettings || mutationBlocked()) return;
  const depth = Number($('scanDepth').value);
  if (!validScanDepth(depth)) return;
  savingScanSettings = true;
  $('saveScanSettings').disabled = true;
  $('scanSettingsSaved').textContent = t('ui.settings.saving', undefined, 'Saving…');
  try {
    state.config = await api.config.set({ ...state.config, scanDepth: depth });
    populateScanSettings();
    $('scanSettingsSaved').textContent = t('ui.scan.saved', undefined, 'Saved — run a full rescan to apply this depth.');
  } catch (err) {
    $('scanSettingsSaved').textContent = err.message;
  } finally {
    savingScanSettings = false;
    setSettingsMutationDisabled();
  }
}

async function pickRootAndScan() {
  if (mutationBlocked()) return;
  try {
    const picked = await api.roots.pick();
    if (!picked) return;
    state.config = await api.config.get();
    renderRoots();
    await refreshLibraryView(true);
  } catch (err) {
    setStatus(err.message, 'err');
  }
}

/* ------------------------------------------------------------------ boot */

async function boot() {
  // Subscribe before asking for a snapshot so no progress/outcome can fall in
  // the gap between renderer creation and reload recovery.
  bindMaintenanceEvents();
  bindArchiveEvents();
  bindLauncherUpdateEvents();
  bindSecurityEvents();
  bindGamingSettingsEvents();
  api.gaming?.onEntryError?.((value) => {
    const key = value?.errorKey;
    if (key === 'ui.gaming.error.invalidArguments') setStatus(t(key, undefined, 'The launcher entry options were invalid. Open a game from the library or recreate its shortcut.'), 'err');
    else if (key === 'ui.gaming.error.launchFailed') setStatus(t(key, undefined, 'The game could not start. Review its library entry and security status.'), 'err');
  });
  bindScanEvents();
  const scanRecovery = recoverScanStatus().catch((err) => setStatus(err.message, 'err'));
  const updateRecovery = refreshLauncherUpdateStatus();
  void refreshSecurityStatus().then(() => {
    if (getSecuritySnapshot()?.task?.status !== 'running') return;
    state.view = 'settings'; renderView();
    jumpToSettingsSection('securitySettings');
  });
  const recovery = recoverMaintenance().catch((err) => setStatus(err.message, 'err'));
  // current() does not wait for main's mutation queue, so a reload during an
  // import can display its progress while the library read is still waiting.
  const archiveRecovery = recoverArchiveProgress().then(() => {
    if (!isArchiveActive(state.archiveProgress)) return;
    state.view = 'settings';
    renderView();
    jumpToSettingsSection('archiveSettings');
  }).catch((err) => setStatus(err.message, 'err'));

  await loadLocale();
  // Re-render recovered progress in the saved locale before any queued
  // filesystem read can hold the rest of boot behind an active import.
  applyStaticTranslations();
  renderOperationChrome();
  state.appInfo = await api.app.info();
  state.registry = await api.registry();
  state.config = await api.config.get();
  void refreshStoreConnections();
  // An optional tool may live on a sleeping external disk.
  void refreshMToolStatus().catch(() => {});

  applyStaticTranslations();
  if (state.view === 'settings') populateSettingsForms();
  else { renderAbout(); populateLocaleSelect(); }

  gamingMode = bindGamingMode({ api: api.gaming, onError: () => setStatus(t('ui.gaming.failed', undefined, 'Could not change gaming mode.'), 'err'),
    onBack: (exitMode) => {
      if (state.view === 'settings') { closeSettings(); return; }
      if (document.activeElement?.closest?.('#detail')) {
        document.querySelector('.game.selected')?.focus(); return;
      }
      exitMode();
    } });

  $('openSettings').addEventListener('click', (event) => openSettings(undefined, event.currentTarget));
  $('goToSettingsSection').addEventListener('click', () => jumpToSettingsSection($('settingsSectionJump').value));
  $('closeSettings').addEventListener('click', closeSettings);
  $('taskStatus').addEventListener('click', () => {
    if (state.archiveBusy || isArchiveActive(state.archiveProgress) || (!state.operation && state.archiveProgress)) {
      openSettings('archiveSettings', $('taskStatus'));
      return;
    }
    const gameId = state.operation?.gameId;
    if (!gameId || !state.games.some((game) => game.id === gameId)) return;
    state.view = 'library';
    renderView();
    void selectGame(gameId, { keepScroll: true });
  });

  $('uiLocale').addEventListener('change', (event) => void changeLocale(event.target.value));
  $('targetLanguage').addEventListener('change', () => ($('defaultsSaved').textContent = ''));
  $('sourceLanguage').addEventListener('change', () => ($('defaultsSaved').textContent = ''));
  $('endpoint').addEventListener('change', () => ($('defaultsSaved').textContent = ''));
  $('saveDefaults').addEventListener('click', () => void saveDefaults());
  $('scanDepth').addEventListener('change', () => ($('scanSettingsSaved').textContent = ''));
  $('saveScanSettings').addEventListener('click', () => void saveScanSettings());

  window.addEventListener('indiedeck:add-root', () => void pickRootAndScan());
  window.addEventListener('indiedeck:open-settings', (event) => openSettings(event.detail?.section));
  $('importArchive').addEventListener('click', (event) => openSettings('archiveSettings', event.currentTarget));
  window.addEventListener('indiedeck:select-game', (event) => {
    const gameId = event.detail?.gameId;
    if (!gameId || !state.games.some((game) => game.id === gameId)) return;
    closeSettings();
    void selectGame(gameId);
  });
  window.addEventListener('indiedeck:translator-maintenance', (event) => {
    const { gameId, kind, planId, includeFont } = event.detail ?? {};
    if (state.selected !== gameId || !['remove-translator', 'reinstall-translator', 'force-remove-translator', 'install-after-cleanup', 'force-install-after-cleanup'].includes(kind)) return;
    void startMaintenance(kind, gameId, planId,
      kind === 'install-after-cleanup' || kind === 'force-install-after-cleanup' ? includeFont : undefined);
  });
  window.addEventListener('indiedeck:refresh-detail', () => void refreshDetail());
  window.addEventListener('indiedeck:dismiss-operation', () => {
    if (!state.operation?.outcome) return;
    state.operation = null;
    emit('operation');
  });
  window.addEventListener('indiedeck:refresh-operation-state', () => void retryOperationRefresh());

  $('search').addEventListener('input', (event) => {
    state.query = event.target.value;
    renderGameList(selectGame);
  });
  $('scan').addEventListener('click', () => void refreshLibraryView(true));
  $('rescanRoots').addEventListener('click', () => void refreshLibraryView(true));
  $('addRoot').addEventListener('click', () => void pickRootAndScan());

  await recovery;
  await archiveRecovery;
  await updateRecovery;
  await scanRecovery;
  bootReady = true;
  // A reload can recover a verified quick result while library:load is still
  // queued behind the broad traversal. Render the recovered list at once.
  if (state.libraryRevision > 0 && isScanActive(state.scanStatus)) {
    document.body.dataset.libraryState = 'ready';
    emit('all');
  }
  await refreshLibraryView(false);
  // Records need the loaded library's opaque game ids. A normal restart also
  // restores version labels, without waiting for the user to open settings.
  await refreshArchiveRecords();
}

boot().catch((err) => setStatus(err.message, 'err'));
