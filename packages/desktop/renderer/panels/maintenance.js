import { el, setStatus } from '../dom.js';
import { t } from '../i18n.js';
import { api, mutationBlocked, state } from '../store.js';
import { comparisonRowGroups, comparisonValue, providerComparisonValue } from '../config-model.js';
import {
  freshInstallBlockKey,
  gameWriteBlockKey,
  canReviewCompletedCleanup,
  canConfirmTranslatorMaintenance,
  captureFreshInstall,
  captureTranslatorMaintenance,
  matchesReinstallChoice,
  reinstallChoices,
  translatorMaintenancePresentation,
} from '../maintenance-model.js';

function comparisonText(row, target = false, hiddenValueIds = []) {
  const presentation = comparisonValue(row, target, hiddenValueIds);
  const fallbacks = { empty: '(empty)', unknownValue: 'Unknown', notInFile: 'Not in file · reference: {value}',
    secretConfigured: 'Configured · value hidden', secretMissing: 'Not configured', secretReference: 'Credential value is not compared',
    'history.savedValueHidden': 'Value omitted from saved history' };
  const value = presentation.value === '' ? t('ui.configComparison.empty', undefined, '(empty)') : presentation.value;
  return presentation.key ? t(`ui.configComparison.${presentation.key}`, { value }, fallbacks[presentation.key]) : presentation.value;
}

function comparisonTable(rows, hiddenValueIds, markUnmapped, providers = []) {
  const wrap = el('div', 'comparison-table-wrap');
  const table = el('table', 'comparison-table');
  const head = el('thead');
  const heading = el('tr');
  for (const [key, fallback] of [['optionColumn', 'Option'], ['currentColumn', 'Current value'],
    ['targetColumn', 'Reference default']]) {
    const cell = el('th', null, t(`ui.configComparison.${key}`, undefined, fallback));
    cell.scope = 'col'; heading.append(cell);
  }
  head.append(heading); table.append(head);
  const body = el('tbody');
  const statuses = { relocated: 'Mapping changed · manual review', 'new-default': 'New target option · reference',
    unsupported: 'Unavailable in target schema' };
  for (const row of rows) {
    const node = el('tr', 'comparison-row');
    node.dataset.optionId = row.id; node.dataset.status = row.status;
    const label = el('th', null, t(`configSchema.xunity-autotranslator.settings.${row.id}.label`, undefined, row.label || row.id)); label.scope = 'row';
    if (row.status === 'unmapped') {
      if (markUnmapped) {
        const marker = el('span', 'pill warn comparison-marker', '?');
        marker.title = t('ui.configComparison.unmapped', undefined, 'Mapping unconfirmed');
        marker.setAttribute('role', 'img'); marker.setAttribute('aria-label', marker.title);
        label.append(marker);
      }
    } else if ([row.currentLocation, row.targetLocation].some((location) => location && (location.assumed || location.confidence !== 'verified'))) {
      label.append(el('span', 'pill warn', t('ui.config.assumed', undefined, 'assumed')));
    }
    if (statuses[row.status]) {
      const statusKey = row.status === 'new-default' ? row.introduced === false ? 'missingOption' : 'newDefault' : row.status;
      const statusText = statusKey === 'missingOption' ? 'Not in current file · default reference' : statuses[row.status];
      label.append(el('span', 'comparison-status', t(`ui.configComparison.${statusKey}`, undefined, statusText)));
    }
    node.append(label);
    for (const target of [false, true]) {
      const value = comparisonText(row, target, hiddenValueIds);
      const cell = el('td', target ? 'comparison-target' : 'comparison-current', value);
      if (row.id === 'xunity.endpoint' || row.id === 'xunity.fallbackEndpoint') {
        const provider = providers.find(entry => entry.id === value);
        if (provider?.label) {
          cell.textContent = t(`configSchema.xunity-autotranslator.providers.${provider.id}.label`, undefined, provider.label);
          cell.title = value;
        }
      }
      node.append(cell);
    }
    body.append(node);
  }
  table.append(body); wrap.append(table);
  return wrap;
}

// Match the assembly version convention used by the comparison report.
function releaseVersion(value) {
  return value?.replace(/^(\d+\.\d+\.\d+)\.0$/, '$1');
}

function versionSummary(current, target, ambiguous = false) {
  const unknown = t('ui.configComparison.unknownValue', undefined, 'Unknown');
  if (ambiguous) current = t('ui.configComparison.multipleVersions', undefined, 'Multiple versions');
  const same = current && target && !ambiguous && releaseVersion(current) === releaseVersion(target);
  return el('span', 'comparison-summary', same
    ? t('ui.configComparison.sameVersion', { version: target }, 'Same version · {version}')
    : t('ui.configComparison.versions', { current: current || unknown, target: target || unknown }, 'Current {current} → replacement {target}'));
}

/** Read-only report bound to the shown cleanup preview. Reinstall preserves
 * bytes; target defaults describe our schema rather than a simulated migration. */
export function renderOptionComparison(report, info = {}) {
  const card = el('section', 'maintenance-option-comparison');
  const heading = el('div', 'comparison-heading');
  heading.append(el('h4', null, t('ui.configComparison.title', undefined, 'Option comparison')));
  card.append(heading);
  if (!report?.available) {
    card.append(el('p', 'maintenance-help', report?.reasonKey ? t(report.reasonKey)
      : t('ui.configComparison.unavailable', undefined, 'Option comparison is unavailable. Existing settings are still preserved.')));
    return card;
  }
  if (!info.versionShown) heading.append(versionSummary(report.currentVersion?.version, report.targetVersion, report.currentVersion?.ambiguous));
  card.append(el('p', 'maintenance-help', t('ui.configComparison.scope', undefined,
    'Reinstall keeps the INI. Schema defaults are for reference only. Plugin migration is not simulated.')));
  if (report.currentVersion?.ambiguous) card.append(el('p', 'maintenance-safety', t('ui.configComparison.ambiguousVersion', undefined,
    'Multiple translator versions were detected, so the current option mapping cannot be confirmed.')));
  if (report.currentVersion?.source === 'config-tag' || report.currentVersion?.confidence !== 'verified') {
    card.append(el('p', 'maintenance-safety comparison-version-hint', t('ui.configComparison.versionHint', undefined,
      'The current version is a hint rather than verified assembly evidence. Version-dependent mappings need review.')));
  }
  const currentFile = report.configFile?.path;
  const targetFile = report.targetConfigFile?.path || report.configFile?.targetPath;
  if (report.configPathChanged || report.configFile?.pathChanged) {
    card.append(el('p', 'maintenance-safety comparison-path-warning', t('ui.configComparison.pathChanged',
      { current: currentFile || '?', target: targetFile || '?' },
      'Settings location differs: {current} → {target}. Reinstall does not move the existing file automatically.')));
  }
  if (report.configFile?.exists === false) card.append(el('p', 'maintenance-help', t('ui.configComparison.configMissing', undefined,
    'The settings file has not been generated. Current values shown here are schema references.')));
  const groups = comparisonRowGroups(report, info.hiddenValueIds);
  const rows = [...groups.main, ...groups.matching, ...groups.advanced];
  const unmapped = rows.filter((row) => row.status === 'unmapped').length;
  const markUnmapped = unmapped > 0 && unmapped < rows.length;
  if (unmapped) {
    const warning = el('p', 'maintenance-safety comparison-unmapped');
    if (markUnmapped) warning.append(el('span', 'pill warn comparison-marker', '?'));
    warning.append(el('span', null, t('ui.configComparison.unmappedCount', { count: unmapped },
      'Unconfirmed mappings ({count}) · review key locations.')));
    card.append(warning);
  }
  if (groups.main.length) card.append(comparisonTable(groups.main, info.hiddenValueIds, markUnmapped, report.providers));
  if (groups.matching.length) {
    const matching = el('details', 'comparison-technical comparison-matching');
    matching.append(el('summary', null, t('ui.configComparison.matching', { count: groups.matching.length },
      'Values matching the reference default ({count})')), comparisonTable(groups.matching, info.hiddenValueIds, markUnmapped, report.providers));
    card.append(matching);
  }
  const advanced = el('details', 'comparison-technical');
  advanced.append(el('summary', null, groups.advanced.length
    ? t('ui.configComparison.advanced', { count: groups.advanced.length }, 'More options and mapping details ({count})')
    : t('ui.configComparison.mappingDetails', undefined, 'Mapping details and files')));
  if (groups.advanced.length) advanced.append(comparisonTable(groups.advanced, info.hiddenValueIds, markUnmapped, report.providers));
  for (const row of rows) {
    if (!row.currentLocation && !row.targetLocation) continue;
    const original = row.currentLocation ? `[${row.currentLocation.section}] ${row.currentLocation.key}` : '?';
    const target = row.targetLocation ? `[${row.targetLocation.section}] ${row.targetLocation.key}` : '?';
    const evidence = t('ui.configComparison.mappingEvidence', {
      current: row.currentLocation?.confidence || '?', target: row.targetLocation?.confidence || '?',
    }, 'mapping evidence: {current} → {target}');
    const label = t(`configSchema.xunity-autotranslator.settings.${row.id}.label`, undefined, row.label || row.id);
    advanced.append(el('p', 'plan-sub', `${label}: ${original} → ${target} · ${evidence}`));
  }
  if (currentFile) advanced.append(el('p', 'plan-sub', t('ui.configComparison.sourceFile', { path: currentFile }, 'Current file: {path}')));
  if (targetFile) advanced.append(el('p', 'plan-sub', t('ui.configComparison.targetFile', { path: targetFile }, 'Target file: {path}')));
  if (report.coverage) advanced.append(el('p', 'plan-sub', t('ui.configComparison.coverage', {
    described: report.coverage.described, total: report.coverage.total, mapped: report.coverage.targetMapped,
  }, '{described}/{total} existing keys described; {mapped} target mappings known')));
  if (advanced.childElementCount > 1) card.append(advanced);
  const providers = (Array.isArray(report.providers) ? report.providers : []).filter((provider) => provider.selected);
  if (providers.length) {
    const credentials = el('details', 'comparison-technical');
    credentials.append(el('summary', null, t('ui.configComparison.credentials', undefined, 'Credential settings kept')),
      el('p', 'maintenance-help', t('ui.configComparison.credentialsNote', undefined, 'Credential values stay hidden; only configured status is shown. Boolean and numeric options show their current value.')));
    for (const provider of providers) {
      credentials.append(el('strong', null, t(`configSchema.xunity-autotranslator.providers.${provider.id}.label`, undefined, provider.label || provider.id)));
      if (provider.roles?.length) credentials.append(el('p', 'plan-sub', provider.roles.map((role) =>
        t(`ui.configComparison.role.${role}`, undefined, role)).join(' · ')));
      if (provider.versionRequirement) {
        const condition = provider.versionRequirement;
        const match = (value) => t(`ui.configComparison.requirement.${value === true ? 'met' : value === false ? 'unmet' : 'unknown'}`);
        credentials.append(el('p', 'maintenance-help comparison-provider-requirement', t('ui.configComparison.providerRequirement', {
          min: condition.min || '—', max: condition.max || '—',
          current: match(provider.currentMeetsRequirement), target: match(provider.targetMeetsRequirement),
        }, 'Registered version requirement {min}…{max} · current: {current} · replacement: {target}')));
        if (condition.reason) credentials.append(el('p', 'maintenance-help', t(`configSchema.xunity-autotranslator.providers.${provider.id}.requiresTranslatorVersion.reason`, undefined, condition.reason)));
        credentials.append(el('p', 'maintenance-help', t('ui.configComparison.requirementScope', undefined,
          'This checks registered version metadata, not API login or translation success.')));
      }
      for (const field of provider.fields ?? []) {
        const value = providerComparisonValue(field);
        const label = t(`configSchema.xunity-autotranslator.providers.${provider.id}.fields.${field.key}.label`, undefined, field.label || field.key);
        credentials.append(el('p', 'plan-sub', `${label}: ${value !== undefined ? value : field.configured
          ? t('ui.configComparison.configured', undefined, 'Configured') : t('ui.configComparison.missing', undefined, 'Not configured')}`));
      }
    }
    card.append(credentials);
  }
  if (report.unknownKeys?.length) {
    const unknown = el('details', 'comparison-technical comparison-unknown');
    unknown.append(el('summary', null, t('ui.configComparison.unknownKeys', { count: report.unknownKeyCount ?? report.unknownKeys.length }, 'Other keys kept ({count})')),
      el('p', 'maintenance-help', t('ui.configComparison.unknownNote', undefined, 'Unrecognized settings are preserved. Their values are not displayed in this report.')));
    const list = el('ul');
    for (const key of report.unknownKeys) list.append(el('li', null, `[${key.section}] ${key.key}`));
    if (report.unknownKeysTruncated) unknown.append(el('p', 'maintenance-help', t('ui.configComparison.truncated', { count: report.unknownKeys.length }, 'Showing the first {count} names; all keys remain preserved.')));
    unknown.append(list); card.append(unknown);
  }
  return card;
}

function comparisonHistoryInfo(info) {
  const host = el('div', 'comparison-history-info');
  if (info.recordedAt) {
    const date = new Date(info.recordedAt);
    const display = Number.isFinite(date.getTime()) ? new Intl.DateTimeFormat(document.documentElement.lang || 'en', {
      dateStyle: 'medium', timeStyle: 'short',
    }).format(date) : t('ui.configComparison.history.timeUnknown', undefined, 'Time unavailable');
    const time = el('time', 'comparison-history-time comparison-history-recorded-at', display);
    if (Number.isFinite(date.getTime())) time.dateTime = date.toISOString();
    host.append(el('span', null, t('ui.configComparison.history.recordedAt', undefined, 'Recorded: ')), time);
  }
  host.append(el('p', 'maintenance-help', t('ui.configComparison.history.snapshotNote', undefined,
    'This is a pre-reinstall snapshot, not a fresh reading of the game.')));
  if (typeof info.persistent === 'boolean') host.append(el('p', `maintenance-help${info.persistent ? '' : ' comparison-history-warning'}`,
    t(`ui.configComparison.history.${info.persistent ? 'persistent' : 'sessionOnly'}`, undefined,
      info.persistent ? 'Saved in the launcher; available after restarting the app.' : 'Available only during this app session; saving the history failed.')));
  if (info.hiddenValueIds?.length) host.append(el('p', 'maintenance-help comparison-history-redaction', t('ui.configComparison.history.hiddenNote', undefined,
    'Private paths and free-form values are omitted from saved history. Hidden values cannot be restored from this report.')));
  return host;
}

export function openOptionComparisonDialog(report, info = {}) {
  document.getElementById('translatorOptionsComparisonDialog')?.remove();
  const dialog = el('dialog', 'maintenance-confirm option-comparison-dialog');
  dialog.id = 'translatorOptionsComparisonDialog';
  const title = el('h2', null, t('ui.configComparison.reviewPrevious', undefined, 'Review pre-reinstall options'));
  title.id = 'translatorOptionsComparisonTitle'; dialog.setAttribute('aria-labelledby', title.id);
  const close = el('button', 'ghost', t('ui.operation.dismiss', undefined, 'Close'));
  close.addEventListener('click', () => dialog.close());
  dialog.append(title);
  if (info.recordedAt || info.persistent !== undefined || info.hiddenValueIds?.length) dialog.append(comparisonHistoryInfo(info));
  dialog.append(renderOptionComparison(report, info), close);
  dialog.addEventListener('close', () => dialog.remove(), { once: true });
  document.body.append(dialog); dialog.showModal(); close.focus({ preventScroll: true }); dialog.scrollTop = 0;
}

const clearingHistory = new Set();

function confirmClearComparisonHistory(context, history, button) {
  const gameId = context.profile.id;
  if (mutationBlocked() || clearingHistory.has(gameId) || history.state !== 'ready') return;
  document.getElementById('comparisonHistoryClearDialog')?.remove();
  const dialog = el('dialog', 'maintenance-confirm comparison-history-clear-dialog');
  dialog.id = 'comparisonHistoryClearDialog';
  const title = el('h2', null, t('ui.configComparison.history.clearTitle', undefined, 'Delete this game’s comparison history?'));
  title.id = 'translatorComparisonHistoryClearTitle'; dialog.setAttribute('aria-labelledby', title.id);
  dialog.append(title, el('p', 'maintenance-help', t('ui.configComparison.history.clearNote', undefined,
    'Only the launcher’s saved comparison is deleted. The game, translator, settings and backups stay unchanged.')));
  const actions = el('div', 'maintenance-actions');
  const cancel = el('button', 'ghost', t('ui.maintenance.cancel', undefined, 'Cancel'));
  cancel.addEventListener('click', () => dialog.close());
  const confirm = el('button', 'primary comparison-history-confirm-clear', t('ui.configComparison.history.clear', undefined, 'Delete saved comparison'));
  confirm.addEventListener('click', async () => {
    if (mutationBlocked() || clearingHistory.has(gameId) || state.selected !== gameId ||
      state.detail?.comparisonHistory?.state !== 'ready' || state.detail.comparisonHistory.record?.recordedAt !== history.record.recordedAt) {
      dialog.close(); return;
    }
    dialog.close();
    clearingHistory.add(gameId); button.disabled = true;
    button.textContent = t('ui.configComparison.history.clearing', undefined, 'Deleting comparison…');
    try {
      await api.translatorConfig.clearHistory(gameId);
      setStatus(t('ui.configComparison.history.cleared', undefined, 'Saved comparison deleted. Game settings are unchanged.'), 'ok');
      if (state.operation?.gameId === gameId && state.operation.outcome && !mutationBlocked()) {
        window.dispatchEvent(new CustomEvent('indiedeck:dismiss-operation'));
      }
    } catch {
      setStatus(t('ui.configComparison.history.clearFailed', undefined, 'The comparison could not be deleted. Refresh and try again.'), 'err');
    } finally {
      clearingHistory.delete(gameId);
      button.disabled = mutationBlocked() || history.state !== 'ready';
      button.textContent = t('ui.configComparison.history.clear', undefined, 'Delete saved comparison');
      if (state.selected === gameId) window.dispatchEvent(new CustomEvent('indiedeck:refresh-detail'));
    }
  });
  actions.append(cancel, confirm); dialog.append(actions);
  dialog.addEventListener('close', () => dialog.remove(), { once: true });
  document.body.append(dialog); dialog.showModal(); cancel.focus({ preventScroll: true }); dialog.scrollTop = 0;
}

/** Saved metadata stays available even when no translator maintenance preview exists. */
export function renderComparisonHistory(panel, context) {
  const history = context.comparisonHistory;
  if (!history?.record && history?.state !== 'unavailable') return;
  panel.append(el('h3', null, t('ui.configComparison.history.title', undefined, 'Last translator comparison')));
  const card = el('section', 'comparison-history comparison-history-card');
  card.dataset.historyState = history.state;
  if (history.state === 'unavailable') {
    const warning = el('p', 'comparison-history-warning comparison-history-unavailable', t('ui.configComparison.history.unavailable', undefined,
      'Saved history could not be read safely. The existing file is preserved; history changes are blocked. Game operations remain available.'));
    warning.setAttribute('role', 'alert'); card.append(warning);
  }
  if (history.record) {
    const record = history.record;
    card.append(comparisonHistoryInfo(record));
    const actions = el('div', 'comparison-history-actions');
    const review = el('button', 'ghost last-option-comparison', t('ui.configComparison.reviewPrevious', undefined, 'Review pre-reinstall options'));
    review.addEventListener('click', () => openOptionComparisonDialog(record.report, record));
    const clear = el('button', 'ghost comparison-history-clear', clearingHistory.has(context.profile.id)
      ? t('ui.configComparison.history.clearing', undefined, 'Deleting comparison…')
      : t('ui.configComparison.history.clear', undefined, 'Delete saved comparison'));
    clear.disabled = history.state !== 'ready' || mutationBlocked() || clearingHistory.has(context.profile.id);
    clear.addEventListener('click', () => confirmClearComparisonHistory(context, history, clear));
    actions.append(review, clear); card.append(actions);
  } else if (history.state === 'unavailable') {
    const clear = el('button', 'ghost comparison-history-clear', t('ui.configComparison.history.clear', undefined, 'Delete saved comparison'));
    clear.disabled = true;
    card.append(clear);
  }
  panel.append(card);
}

function fileList(files) {
  const list = el('ul', 'maintenance-files');
  for (const file of files) {
    const row = el('li');
    row.append(el('code', null, file.path), el('span', 'muted-text', ` · ${file.size} B`));
    row.title = `SHA-256: ${file.sha256}`;
    list.append(row);
  }
  return list;
}

// Show only registered settings found during this exact review. The broad
// protection list also contains possible paths which need not exist.
function appendSettingsFiles(dialog, { settingsFiles, settingsTarget }) {
  if (!settingsFiles.length && !settingsTarget) return;
  const group = el('section', 'maintenance-settings');
  const list = el('ul', 'cfg-path-files');
  const add = (path, action) => {
    const row = el('li');
    row.dataset.action = action;
    row.append(el('code', null, path), el('span', null, t('ui.maintenance.settings.' + action)));
    list.append(row);
  };
  if (settingsTarget) add(settingsTarget, settingsFiles.includes(settingsTarget) ? 'reuse' : 'create');
  for (const file of settingsFiles) if (file !== settingsTarget) add(file, 'keep');
  group.append(el('strong', null, t('ui.maintenance.settings.title')), list);
  dialog.append(group);
}

function recordList(paths, kind) {
  const group = el('div', 'maintenance-records');
  group.append(el('p', 'maintenance-help', t('ui.maintenance.records')));
  const list = el('ul', 'maintenance-files');
  for (const path of paths) {
    const row = el('li');
    const translator = /(?:^|[\\/])translator-xunity-autotranslator\.json$/i.test(path);
    const action = kind === 'remove-translator' ? 'ui.maintenance.archiveRecord'
      : kind === 'reinstall-translator' ? (translator ? 'ui.maintenance.replaceRecord' : 'ui.maintenance.keepRecord')
      : translator ? 'ui.maintenance.translatorRecord' : 'ui.maintenance.loaderRecord';
    row.append(el('code', null, path), el('span', 'muted-text', ' · ' + t(action)));
    list.append(row);
  }
  group.append(list);
  return group;
}

function targetLoader(preview) {
  const loader = preview.loaderName || preview.variantId;
  return el('p', 'maintenance-loader', t('ui.maintenance.loaderTarget', { loader }));
}

export async function reviewFontUpgrade(context, button) {
  if (button.disabled || mutationBlocked() || state.detail !== context) return;
  button.disabled = true;
  button.textContent = t('ui.fontHealth.checking');
  try {
    const preview = await api.maintenance.previewFontUpgrade(context.profile.id);
    if (!button.isConnected || state.detail !== context || state.view !== 'library' || mutationBlocked()) return;
    if (preview?.scope !== 'standard' || !preview.canReinstall || preview.targetVersion !== '5.6.4' ||
        preview.variantId !== 'bepinex-il2cpp') throw new Error(t('ui.maintenance.reason.stale'));
    confirmMaintenance(context, 'reinstall-translator', undefined, button, { replacement: preview, fontUpgrade: true });
  } catch (err) {
    if (state.detail === context) setStatus(err.message, 'err');
  } finally {
    button.disabled = mutationBlocked();
    button.textContent = t('ui.fontHealth.upgrade');
  }
}

function confirmMaintenance(context, kind, forcePreview, opener, { replacement, fontUpgrade } = {}) {
  if (mutationBlocked()) return;
  const reviewed = replacement ? { ...context, translatorMaintenance: replacement } : context;
  const captured = captureTranslatorMaintenance(reviewed, kind, false, forcePreview);
  if (!captured) return;
  if (replacement) captured.detailPreviewId = context.translatorMaintenance.previewId;
  const force = kind === 'force-remove-translator';
  document.getElementById('translatorMaintenanceConfirm')?.remove();
  const dialog = el('dialog', 'maintenance-confirm');
  dialog.id = 'translatorMaintenanceConfirm';
  const heading = el('h2', null, force
    ? t('ui.maintenance.confirmForce', undefined, 'Remove the listed manual XUnity.AutoTranslator files?')
    : kind === 'remove-translator' && captured.recordsOnly
    ? t('ui.maintenance.confirmReceipt')
    : kind === 'remove-translator'
    ? t('ui.maintenance.confirmRemove', undefined, 'Remove existing translator files?')
    : t('ui.maintenance.confirmReinstall', undefined, 'Clean up and reinstall the translator?'));
  heading.id = 'translatorMaintenanceConfirmTitle';
  dialog.setAttribute('aria-labelledby', heading.id);
  dialog.append(heading);
  if (fontUpgrade) dialog.append(el('p', 'maintenance-safety', t('ui.fontHealth.upgradeHelp')));
  for (const warning of captured.warnings ?? []) dialog.append(el('p', 'maintenance-safety maintenance-force-warning', warning));
  appendSettingsFiles(dialog, captured);
  if (kind === 'reinstall-translator') {
    if (reviewed.translatorMaintenance.loaderName || reviewed.translatorMaintenance.variantId) {
      dialog.append(targetLoader(reviewed.translatorMaintenance));
    }
    dialog.append(el('p', null,
      t('ui.maintenance.reinstallScope', { version: captured.targetVersion ?? '?' }, 'After cleanup, install the compatible registered translator build {version}. Existing settings are retained.')),
      renderOptionComparison(structuredClone(reviewed.translatorMaintenance.optionComparison)));
  }
  if (captured.files.length) {
    dialog.append(el('p', null, t('ui.maintenance.confirmScope', { count: captured.files.length }, 'Only these {count} recognized translator files will be backed up and removed.')));
    if (kind === 'reinstall-translator') {
      const candidates = el('details', 'maintenance-cleanup-files');
      candidates.append(el('summary', null, t('ui.maintenance.files', { count: captured.files.length }, '{count} cleanup candidate file(s)')), fileList(captured.files));
      dialog.append(candidates);
    } else dialog.append(fileList(captured.files));
  }
  if (captured.retiredRecords?.length) dialog.append(recordList(captured.retiredRecords, kind));
  if (force) {
    dialog.append(el('p', 'maintenance-safety', t('ui.maintenance.forcePreserve', undefined, 'The loader, other mods, fonts, settings and saved translations stay in the game folder.')));
    const otherPaths = captured.preservedPaths.filter(path => !captured.settingsFiles.includes(path));
    if (otherPaths.length) {
      const details = el('details', 'maintenance-preserved-paths');
      const list = el('ul', 'maintenance-files');
      for (const path of otherPaths) {
        const row = el('li');
        row.append(el('code', null, path)); list.append(row);
      }
      details.append(el('summary', null, t('ui.maintenance.protectedPaths', undefined, 'Paths protected during cleanup')), list);
      dialog.append(details);
    }
    dialog.append(el('p', 'maintenance-help', t('ui.maintenance.forceBackup', undefined, 'The backup is saved under .indiedeck/backups in this game folder.')));
  } else {
    dialog.append(el('p', 'maintenance-safety', t('ui.maintenance.preserve', undefined, 'Game files, loaders, unrelated mods, fonts, translation settings and saved translations are kept. Unknown or unsafe files block automatic cleanup.')));
  }
  dialog.append(el('p', 'maintenance-safety', t('ui.maintenance.closeGame', undefined, 'Close the game and external translation tools first. Keep the backup until you have checked the game.')));
  const confirm = el('button', 'primary translator-confirm', force
    ? t('ui.maintenance.forceConfirmAction', { count: captured.files.length }, 'Back up and remove {count} file(s)')
    : kind === 'remove-translator'
    ? t(captured.removeKey)
    : t('ui.maintenance.reinstall', undefined, 'Clean up and reinstall'));
  showMaintenanceConfirmation(dialog, captured, confirm, opener);
}

function showMaintenanceConfirmation(dialog, captured, confirm, opener) {
  // An older loader or manual-file request cannot replace this confirmation.
  const request = ++lastPreviewRequest;
  const actions = el('div', 'maintenance-actions');
  const cancel = el('button', 'ghost', t('ui.maintenance.cancel', undefined, 'Cancel'));
  cancel.addEventListener('click', () => dialog.close());
  confirm.addEventListener('click', () => {
    if (!dialog.open || !dialog.isConnected) return;
    if (request !== lastPreviewRequest || state.view !== 'library' || mutationBlocked() || !canConfirmTranslatorMaintenance(state, captured)) {
      setStatus(t('ui.maintenance.reason.stale', undefined, 'The game or cleanup preview changed. Refresh and review a new preview.'), 'err');
      dialog.close();
      return;
    }
    dialog.close();
    window.dispatchEvent(new CustomEvent('indiedeck:translator-maintenance', { detail: {
      gameId: captured.gameId, kind: captured.kind, planId: captured.planId,
      ...(typeof captured.includeFont === 'boolean' ? { includeFont: captured.includeFont } : {}),
    } }));
  });
  actions.append(cancel, confirm);
  dialog.append(actions);
  dialog.addEventListener('close', () => {
    dialog.remove();
    if (opener?.isConnected && !opener.disabled) opener.focus({ preventScroll: true });
  }, { once: true });
  document.body.append(dialog);
  dialog.showModal();
  cancel.focus({ preventScroll: true }); dialog.scrollTop = 0;
}

let lastPreviewRequest = 0;

function beginPreview(context) {
  const request = ++lastPreviewRequest;
  const id = context.translatorMaintenance?.previewId;
  // A repaint replaces the button even when the selected detail and the
  // main-issued authority are unchanged. A newer request or detail invalidates it.
  return () => request === lastPreviewRequest && state.view === 'library' &&
    state.selected === context.profile.id && state.detail === context &&
    id && state.detail.translatorMaintenance?.previewId === id && !mutationBlocked();
}

function renderReinstallChoices(context, choices) {
  const group = el('fieldset', 'maintenance-reinstall-choices');
  group.append(el('legend', null, t('ui.maintenance.chooseReinstallLoader')));
  const status = el('p', 'maintenance-reinstall-status');
  status.setAttribute('role', 'status');
  const cancel = el('button', 'ghost translator-reinstall-cancel', t('ui.maintenance.cancel'));
  cancel.hidden = true;
  let active;
  const endReview = () => {
    if (active) active.button.disabled = mutationBlocked();
    active = undefined;
    cancel.hidden = true;
    status.textContent = '';
  };
  cancel.addEventListener('click', () => {
    const opener = active?.button;
    endReview();
    opener?.focus();
  });
  for (const choice of choices) {
    const button = el('button', 'ghost translator-reinstall-choice', t('ui.maintenance.reviewReinstallLoader',
      { loader: choice.loaderName, version: choice.version }));
    button.dataset.variantId = choice.variantId;
    button.setAttribute('aria-haspopup', 'dialog');
    const disabled = choice.blockedReasonKey !== undefined;
    button.disabled = disabled || mutationBlocked();
    group.append(button);
    if (disabled) {
      const reason = el('p', 'maintenance-safety maintenance-reinstall-blocked', t(choice.blockedReasonKey));
      reason.id = 'maintenanceReinstallBlocked-' + choice.variantId;
      button.setAttribute('aria-describedby', reason.id);
      group.append(reason);
      continue;
    }
    button.addEventListener('click', async () => {
      if (button.disabled || !button.isConnected || mutationBlocked() || state.detail !== context) return;
      endReview();
      const current = beginPreview(context);
      active = { button, current };
      cancel.hidden = false;
      button.disabled = true;
      status.textContent = t('ui.maintenance.checkLoader', { loader: choice.loaderName });
      try {
        // The chosen object comes from the displayed main-issued list, never
        // from an editable value, data attribute, or game-relative path.
        const reviewed = await api.maintenance.previewReinstall(context.profile.id,
          context.translatorMaintenance.previewId, choice.variantId);
        if (active?.current !== current || !current()) return;
        if (!matchesReinstallChoice(context, choice, reviewed)) throw new Error(t('ui.maintenance.reason.stale'));
        endReview();
        confirmMaintenance(context, 'reinstall-translator', undefined, button, { replacement: reviewed });
      } catch (error) {
        if (active?.current === current && current()) {
          endReview();
          status.textContent = error.message;
          if (!status.isConnected) setStatus(error.message, 'err');
        }
      } finally {
        if (active?.current === current) endReview();
      }
    });
  }
  group.append(status, cancel);
  return group;
}

// All affected cards point to a single explanation in the sticky header.
export function describeWriteBlock(button, context) {
  const key = gameWriteBlockKey(context);
  if (!key) return;
  button.disabled = true;
  button.setAttribute('aria-describedby', 'gameWritePendingReason');
  button.title = t(key);
}

export function freshInstallControls(context, { plan: requestedPlan, conflictReviewId, previousIncludeFont } = {}) {
  const force = Boolean(conflictReviewId);
  const button = force
    ? el('button', 'primary translator-review-conflicts', t('ui.maintenance.freshReviewConflicts'))
    : el('button', requestedPlan ? 'primary install translator-fresh-plan' : 'primary translator-fresh-install',
      t('ui.maintenance.freshReview', undefined, 'Install a new translator…'));
  button.setAttribute('aria-haspopup', 'dialog');
  button.disabled = mutationBlocked();
  describeWriteBlock(button, context);
  const status = el('span', 'maintenance-help translator-fresh-status');
  status.hidden = true;
  status.setAttribute('role', 'status');
  button.addEventListener('click', async () => {
    if (button.disabled || mutationBlocked()) return;
    const current = beginPreview(context);
    button.disabled = true;
    status.textContent = t(force ? 'ui.maintenance.freshCheckingConflicts' : 'ui.maintenance.freshChecking');
    status.hidden = false;
    try {
      const preview = force
        ? await api.maintenance.previewFreshConflicts(context.profile.id, conflictReviewId)
        : await api.maintenance.previewFresh(context.profile.id, requestedPlan?.id);
      if (!current()) return;
      const captured = captureFreshInstall(context, preview, requestedPlan, force ? 'fresh-conflicts' : 'fresh');
      if (!captured) {
        status.textContent = preview?.freshBlockedReason || t(preview?.canInstallFresh ? 'ui.maintenance.reason.stale' : 'ui.maintenance.reason.freshHost');
        if (!status.isConnected) setStatus(status.textContent, 'err');
        return;
      }
      status.hidden = true;
      document.getElementById('translatorFreshInstallConfirm')?.remove();
      const dialog = el('dialog', 'maintenance-confirm');
      dialog.id = 'translatorFreshInstallConfirm';
      const heading = el('h2', null, t(force ? 'ui.maintenance.freshForceTitle' : 'ui.maintenance.freshTitle'));
      heading.id = 'translatorFreshInstallTitle';
      dialog.setAttribute('aria-labelledby', heading.id);
      const plan = requestedPlan ?? context.plans?.find((item) => item.translatorId === 'xunity-autotranslator' &&
        item.variantId === captured.variantId && item.version === captured.targetVersion);
      dialog.append(heading, el('p', 'fresh-build', `XUnity.AutoTranslator ${captured.targetVersion} · ${plan?.variantName ?? captured.variantId}`));
      appendSettingsFiles(dialog, captured);
      const loader = preview.loaderName ?? plan?.loader?.name;
      if (loader && (preview.installsLoader ?? plan?.loader?.alreadyInstalled === false)) {
        dialog.append(el('p', 'maintenance-help', t('ui.maintenance.freshAddLoader', { loader })));
      }
      const count = captured.replacements.length;
      if (count) {
        const replacements = el('section', 'fresh-replacements');
        replacements.append(el('h3', null, t(force ? 'ui.maintenance.freshConflictFiles' : 'ui.maintenance.freshReplaceFiles', { count })),
          fileList(captured.replacements), el('p', 'maintenance-safety', t('ui.maintenance.freshReplaceShared')),
          el('p', 'maintenance-help', t('ui.maintenance.freshReplaceRestore')));
        if (captured.replacesLoaderFiles) replacements.append(el('p', 'maintenance-safety fresh-loader-conflicts', t('ui.maintenance.freshLoaderConflicts')));
        if (force) replacements.append(el('p', 'maintenance-help', t('ui.maintenance.forceBackup')));
        dialog.append(replacements);
      }
      dialog.append(el('p', 'maintenance-help', t('ui.maintenance.freshPreserve')));
      const font = preview.fontRecommendation;
      if (captured.includeFont) {
        const label = el('label', 'font-choice');
        const checkbox = el('input', 'include-font fresh-include-font');
        checkbox.type = 'checkbox';
        captured.includeFont = previousIncludeFont ?? preview.targetVersion !== '5.6.4';
        checkbox.checked = captured.includeFont;
        checkbox.addEventListener('change', () => { captured.includeFont = checkbox.checked; });
        const help = el('p', 'font-choice-help', t('ui.font.choiceHelp', { file: font.bundle.file }));
        help.id = 'freshFontChoiceHelp';
        checkbox.setAttribute('aria-describedby', help.id);
        label.append(checkbox, el('span', null, t('ui.font.include')));
        dialog.append(label, help);
      } else if (font) {
        const reason = font.blockReasonKey ? t(font.blockReasonKey, undefined, font.blockReason)
          : font.blockReason || t(font.reasonKey, font.reasonParams, font.reason);
        dialog.append(el('p', 'maintenance-help fresh-font-reason', reason));
      }
      dialog.append(el('p', 'maintenance-safety', t('ui.maintenance.closeGame')));
      const confirm = force ? el('button', 'primary translator-force-install-confirm', t('ui.maintenance.freshForceConfirm', { count }))
        : el('button', 'primary translator-fresh-confirm', count
        ? t('ui.maintenance.freshReplaceConfirm', { count })
        : t('ui.plan.install', undefined, 'Install'));
      showMaintenanceConfirmation(dialog, captured, confirm, button);
    } catch (error) {
      if (current()) {
        status.textContent = error.message;
        if (!status.isConnected) setStatus(error.message, 'err');
      }
    } finally {
      button.disabled = mutationBlocked();
    }
  });
  return [button, status];
}

async function reviewForceCleanup(context, button, status) {
  if (mutationBlocked() || button.disabled) return;
  const current = beginPreview(context);
  button.disabled = true;
  status.hidden = false;
  status.textContent = t('ui.maintenance.forceChecking', undefined, 'Looking for manually installed translator files…');
  try {
    const preview = await api.maintenance.previewForce(context.profile.id);
    if (!current()) return;
    if (!preview?.canRemove || !preview.files?.length) {
      status.textContent = preview?.blockedReason || t('ui.maintenance.reason.forceAbsent', undefined, 'No manually installed XUnity.AutoTranslator files were found for cleanup.');
      for (const warning of preview?.warnings ?? []) status.append(el('p', 'maintenance-safety maintenance-force-warning', warning));
      if (!status.isConnected) setStatus(status.textContent, 'err');
      return;
    }
    status.hidden = true;
    confirmMaintenance(context, 'force-remove-translator', preview, button);
  } catch (err) {
    if (!current()) return;
    status.textContent = err.message;
    if (!status.isConnected) setStatus(err.message, 'err');
  } finally {
    button.disabled = mutationBlocked();
  }
}

export function renderTranslatorMaintenance(panel, context) {
  const preview = context.translatorMaintenance;
  const pending = gameWriteBlockKey(context);
  const presentation = translatorMaintenancePresentation(context, mutationBlocked());
  const choices = reinstallChoices(context);
  panel.append(el('h3', null, t('ui.maintenance.title', undefined, 'Unity translator management')));
  const card = el('section', 'translator-maintenance');
  const header = el('div', 'maintenance-overview');
  header.append(el('strong', null, 'XUnity.AutoTranslator'));
  if (presentation.stacked) header.append(el('span', 'pill warn maintenance-stacked', t('ui.maintenance.stackedBadge')));
  if (presentation.duplicate) header.append(el('span', 'pill warn maintenance-duplicate', t('ui.maintenance.duplicateBadge')));
  card.append(header);
  const versions = (preview.currentVersions ?? []).join(', ');
  const comparison = preview.optionComparison;
  if (comparison?.available) {
    header.append(versionSummary(comparison.currentVersion?.version, comparison.targetVersion, comparison.currentVersion?.ambiguous));
  }
  if (versions && !comparison?.available && preview.targetVersion) {
    header.append(versionSummary(versions, preview.targetVersion));
  } else if (versions && (comparison?.currentVersion?.ambiguous || releaseVersion(versions) !== releaseVersion(comparison?.currentVersion?.version))) {
    card.append(el('p', 'plan-sub', t('ui.maintenance.detected', { versions }, 'Detected files · {versions}')));
  } else if (!versions && !comparison?.available && preview.canReinstall && preview.targetVersion) {
    header.append(el('span', 'comparison-summary', t('ui.maintenance.target', { version: preview.targetVersion })));
  }
  if (preview.canReinstall && (preview.loaderName || preview.variantId)) card.append(targetLoader(preview));
  for (const warning of preview.warnings ?? []) {
    if (warning !== preview.blockedReason && warning !== preview.reinstallBlockedReason && (!pending || warning !== t(pending))) {
      card.append(el('p', 'maintenance-safety maintenance-warning', warning));
    }
  }
  if (presentation.files.length) {
    if (preview.canRemove) card.append(el('p', 'maintenance-description', t('ui.maintenance.description')));
    const details = el('details', 'maintenance-preview');
    const summary = el('summary', null, t('ui.maintenance.files', { count: presentation.files.length }, '{count} cleanup candidate file(s)'));
    summary.append(el('span', 'maintenance-counts', t('ui.maintenance.counts', { managed: presentation.managed, manual: presentation.manual })));
    details.append(summary, fileList(presentation.files));
    card.append(details);
  }
  if (presentation.retiredRecords.length && (preview.canRemove || preview.canReinstall)) {
    card.append(recordList(presentation.retiredRecords, preview.canReinstall || choices.length ? undefined : 'remove-translator'));
  }
  const actions = el('div', 'maintenance-actions');
  const remove = el('button', 'ghost translator-remove', t(presentation.removeKey));
  const reinstall = el('button', 'primary translator-reinstall', t('ui.maintenance.reinstall', undefined, 'Clean up and reinstall'));
  for (const [button, kind, enabled] of [[remove, 'remove-translator', presentation.canRemove], [reinstall, 'reinstall-translator', presentation.canReinstall]]) {
    if (button === reinstall && choices.length) continue;
    button.disabled = !enabled;
    describeWriteBlock(button, context);
    button.setAttribute('aria-haspopup', 'dialog');
    button.addEventListener('click', () => confirmMaintenance(context, kind, undefined, button));
    actions.append(button);
  }
  if (context.hasForceCleanup && (pending || !freshInstallBlockKey(context)) && !canReviewCompletedCleanup(context, state.operation)) {
    actions.append(...freshInstallControls(context));
  }
  card.append(actions);
  if (choices.length) card.append(renderReinstallChoices(context, choices));
  if (!pending && preview.blockedReason) {
    const reason = el('p', preview.blockReasonKey === 'ui.maintenance.reason.absent'
      ? 'maintenance-help maintenance-remove-reason' : 'maintenance-safety maintenance-remove-reason', preview.blockedReason);
    reason.id = 'maintenanceRemoveReason';
    remove.setAttribute('aria-describedby', reason.id);
    if (!preview.canReinstall) reinstall.setAttribute('aria-describedby', reason.id);
    card.append(reason);
  }
  if (!pending && !choices.length && preview.reinstallBlockedReason && preview.reinstallBlockedReason !== preview.blockedReason) {
    const reason = el('p', 'maintenance-safety maintenance-reinstall-reason', preview.reinstallBlockedReason);
    reason.id = 'maintenanceReinstallReason';
    reinstall.setAttribute('aria-describedby', reason.id);
    card.append(reason);
  }
  if (presentation.files.length || presentation.recordsOnly || comparison || preview.canRemove) {
    card.append(el('p', 'maintenance-help', t('ui.maintenance.preserve')));
  }
  const manual = el('div', 'maintenance-actions maintenance-manual');
  const force = el('button', 'ghost translator-force-remove', t('ui.maintenance.forceReview', undefined, 'Review manual XUnity files…'));
  force.disabled = !presentation.canReviewManual;
  force.setAttribute('aria-haspopup', 'dialog');
  const help = el('span', 'maintenance-help', t('ui.maintenance.manualOnly'));
  help.id = 'maintenanceManualHelp';
  force.setAttribute('aria-describedby', force.disabled && preview.blockedReason ? 'maintenanceRemoveReason ' + help.id : help.id);
  describeWriteBlock(force, context);
  const status = el('div', 'maintenance-help maintenance-force-status');
  status.hidden = true;
  status.setAttribute('role', 'status');
  force.addEventListener('click', () => void reviewForceCleanup(context, force, status));
  manual.append(force, help);
  card.append(manual, status);
  if (preview.canReinstall || comparison) card.append(renderOptionComparison(comparison, { versionShown: true }));
  panel.append(card);
  return card;
}
