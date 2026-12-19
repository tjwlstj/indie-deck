/**
 * The translation-settings form.
 *
 * The form is generated from the config schema core sends, so it never hard
 * codes a setting or an INI key: adding a setting to
 * registry/configs/*.json makes a control appear here with no change to this
 * file.
 */

import { $, el, setStatus } from '../dom.js';
import { retranslate, t } from '../i18n.js';
import { api, mutationBlocked, state } from '../store.js';
import { credentialProviderGroups, providerFieldControl } from '../config-model.js';
import { renderGameKeys } from './deepl.js';

const config = {
  data: null,
  pending: new Map(),
  open: new Set(['basic', 'credentials']),
  busy: false,
  gameId: null,
  gameRevision: -1,
  loadToken: 0,
  applyToken: 0,
  outcome: null,
  repairOpen: false,
  seenSections: new Set(),
};

export function resetConfigPanel() {
  config.loadToken += 1;
  config.applyToken += 1;
  config.data = null;
  config.pending.clear();
  config.busy = false;
  config.gameId = null;
  config.gameRevision = -1;
  config.outcome = null;
  config.repairOpen = false;
}

export function maySelectConfigGame(nextGameId) {
  if (config.gameId === nextGameId) return true;
  if (config.busy) {
    setStatus(t('ui.config.waitBeforeSwitch', undefined, 'Wait for the current translation settings request to finish.'));
    return false;
  }
  if (config.pending.size && !window.confirm(t('ui.config.discardOnSwitch', { count: config.pending.size },
    'Discard {count} unsaved translation change(s) and open the other game?'))) return false;
  resetConfigPanel();
  return true;
}

export function hideConfigPanel() {
  if (!config.pending.size) { resetConfigPanel(); return; }
  // Filtering hides the detail immediately. Retain only this active form in
  // memory so reselecting its game resumes editing without caching credentials.
  setStatus(t('ui.config.hiddenUnsaved', undefined, 'Translation edits are still open. Show this game again to resume editing.'));
}

export function hasConfigDraft(gameId) {
  return config.gameId === gameId && (config.busy || config.pending.size > 0);
}

/** The font card only stages one reviewed option. Saving still goes through
 * the same config preview, main-side checks and backup as a manual edit. */
export function reviewSystemFallback(gameId) {
  reviewFallback(gameId, config.data?.systemFallbacks?.[0], 'ui.fontHealth.staged');
}

export function reviewExistingFallback(gameId, file) {
  if (config.data?.fontBundles?.includes(file)) reviewFallback(gameId, file, 'ui.fontHealth.stagedExisting');
}

function reviewFallback(gameId, font, messageKey) {
  const id = 'xunity.fallbackFontTextMeshPro';
  const field = config.data?.config?.values.find(entry => entry.id === id);
  if (state.selected !== gameId || gameId !== config.gameId || !field || !font || mutationBlocked()) return;
  if (hasConfigDraft(gameId)) { setStatus(t('ui.fontHealth.draft'), 'warn'); return; }
  config.open.add(field.category);
  stage(id, font, field.value);
  config.outcome = { kind: 'draft', text: t(messageKey, { file: font }) };
  render();
  const control = $('cfg-setting-' + encodeURIComponent(id));
  control?.focus({ preventScroll: true });
  control?.scrollIntoView({ block: 'center' });
}

function currentValue(id, fallback) {
  return config.pending.has(id) ? config.pending.get(id) : fallback;
}

function stage(id, value, original) {
  if (value === original) config.pending.delete(id);
  else config.pending.set(id, value);
  config.outcome = null;
  const required = [...(document.getElementById('configPanel')?.querySelectorAll('.cfg-required') ?? [])]
    .find((badge) => badge.dataset.settingId === id);
  if (required) required.hidden = Boolean(value);
  renderOutcome();
  renderFooterCount();
}

/* -------------------------------------------------------------- controls */

const LANGUAGE_CODES = ['ko', 'ja', 'en', 'zh-CN', 'zh-TW', 'es', 'fr', 'de', 'ru', 'pt', 'it', 'vi', 'th', 'id'];

function select(options, value, onChange) {
  const node = el('select');
  for (const option of options) {
    const item = el('option', null, option.label);
    item.value = option.value;
    node.append(item);
  }
  if (value && ![...node.options].some((o) => o.value === value)) {
    const custom = el('option', null, t('ui.config.inFile', { value }, '{value} (in file)'));
    custom.value = value;
    node.append(custom);
  }
  node.value = value;
  node.addEventListener('change', () => onChange(node.value));
  return node;
}

function control(id, type, value, original, options = {}) {
  if (type === 'boolean') {
    const button = el('button', `toggle${String(value).toLowerCase() === 'true' ? ' on' : ''}`);
    button.setAttribute('aria-pressed', String(String(value).toLowerCase() === 'true'));
    button.disabled = config.busy || mutationBlocked();
    button.addEventListener('click', () => {
      const next = String(currentValue(id, value)).toLowerCase() === 'true' ? 'False' : 'True';
      stage(id, next, original);
      button.classList.toggle('on', next === 'True');
      button.setAttribute('aria-pressed', String(next === 'True'));
    });
    return button;
  }

  if (type === 'provider-select') {
    const entries = config.data.config.providers.map((p) => ({
      value: p.provider.id,
      label: `${p.provider.label}  ·  ${p.provider.tier.join('/')}`,
    }));
    if (options.allowEmpty) entries.unshift({ value: '', label: t('ui.config.none', undefined, '(none)') });
    const node = select(entries, value, (next) => {
      stage(id, next, original);
      render();
    });
    node.disabled = config.busy || mutationBlocked();
    return node;
  }

  if (type === 'language') {
    const node = select(
      LANGUAGE_CODES.map((code) => ({ value: code, label: code })),
      value,
      (next) => stage(id, next, original),
    );
    node.disabled = config.busy || mutationBlocked();
    return node;
  }

  if (type === 'font-bundle') {
    const entries = [{ value: '', label: t('ui.config.none', undefined, '(none)') }];
    for (const bundle of config.data.fontBundles ?? []) entries.push({ value: bundle, label: bundle });
    if (id === 'xunity.fallbackFontTextMeshPro') {
      for (const name of config.data.systemFallbacks ?? []) entries.push({ value: name, label: t('ui.fontHealth.systemName', { name }) });
    }
    if (value && !entries.some(option => option.value === value)) {
      entries.push({ value, label: t('ui.config.inFileNotInFolder', { value }, '{value} (in file, not in folder)') });
    }
    const node = select(entries, value, (next) => stage(id, next, original));
    node.disabled = config.busy || mutationBlocked();
    return node;
  }

  const input = el('input');
  input.type = type === 'secret' ? 'password' : type === 'integer' || type === 'number' ? 'number' : 'text';
  input.value = value;
  if (options.placeholder) input.placeholder = options.placeholder;
  if (type === 'secret') input.autocomplete = 'off';
  input.disabled = config.busy || mutationBlocked();
  input.addEventListener('input', () => stage(id, input.value, original));
  return input;
}

function settingRow(setting) {
  const row = el('div', 'cfg-row');
  row.dataset.settingId = setting.id;
  const label = el('label', 'cfg-label');
  label.append(el('span', null, setting.label));
  if (setting.deprecated) label.append(el('span', 'pill warn', t('ui.config.deprecated', undefined, 'deprecated')));
  // When the version itself is unknown every mapping is assumed and the panel
  // header already says so - only flag a row when it is the exception.
  if (setting.assumed && config.data?.config.detected.version) {
    label.append(el('span', 'pill warn', t('ui.config.assumed', undefined, 'assumed')));
  }
  row.append(label);
  const input = control(setting.id, setting.type, currentValue(setting.id, setting.value), setting.value, setting.ui);
  input.id = `cfg-setting-${encodeURIComponent(setting.id)}`;
  input.dataset.settingId = setting.id;
  label.htmlFor = input.id;
  row.append(input);
  if (setting.help) row.append(el('div', 'cfg-help', setting.help));
  return row;
}

/* --------------------------------------------------------------- render */

function renderFooterCount() {
  syncGameKeys();
  const footer = $('cfgFooter');
  if (!footer) return;
  const count = config.pending.size;
  for (const button of document.querySelectorAll('#cfgRepair button')) {
    button.disabled = config.busy || mutationBlocked() || count > 0;
  }
  const draftHint = $('cfgRepairDraft');
  if (draftHint) draftHint.hidden = count === 0;
  footer.hidden = count === 0;
  const label = $('cfgCount');
  if (label) {
    label.textContent =
      count === 1
        ? t('ui.config.unsavedOne', undefined, '1 unsaved change')
        : t('ui.config.unsavedMany', { count }, '{count} unsaved changes');
  }
}

function renderOutcome() {
  const log = $('cfgLog');
  if (!log) return;
  log.hidden = !config.outcome;
  log.textContent = config.outcome?.text ?? '';
  log.dataset.outcome = config.outcome?.kind ?? '';
  const repairLog = $('cfgRepairOutcome');
  if (repairLog) {
    repairLog.textContent = config.outcome?.repairFeedback ?? '';
    repairLog.hidden = !repairLog.textContent;
  }
}

function syncGameKeys() {
  const fields = $('deeplGameFields');
  if (fields) fields.disabled = config.busy || mutationBlocked() || config.pending.size > 0;
  const hint = $('deeplDraftHint');
  if (hint) hint.hidden = config.pending.size === 0;
}

async function useGameKey(gameId, action) {
  if (config.gameId !== gameId || state.selected !== gameId || hasConfigDraft(gameId) || mutationBlocked()) return;
  const token = ++config.applyToken;
  config.busy = true;
  syncMutationControls();
  try {
    const result = await action();
    if (result?.changed) {
      state.translatorConfigs.delete(gameId);
      if (config.applyToken === token && config.gameId === gameId && state.selected === gameId) {
        const lines = [t('ui.deepl.applied')];
        if (result.backup) lines.push(t('ui.config.backedUp', { path: result.backup }));
        config.outcome = { kind: 'saved', text: lines.join('\n') };
        setStatus(lines[0], 'ok');
        await load(true);
        window.dispatchEvent(new CustomEvent('indiedeck:refresh-detail'));
      }
    }
    return result;
  } finally {
    if (config.applyToken === token) {
      config.busy = false;
      syncMutationControls();
      renderFooterCount();
    }
  }
}

function syncMutationControls() {
  syncGameKeys();
  const host = $('configPanel');
  if (!host) return;
  const disabled = config.busy || mutationBlocked();
  for (const node of host.querySelectorAll('input, select, button.toggle, .cfg-footer button')) {
    node.disabled = disabled;
  }
  for (const node of host.querySelectorAll('#cfgRepair button')) node.disabled = disabled || config.pending.size > 0;
}

function renderRepair(host, current) {
  if (current.translatorId !== 'xunity-autotranslator') return;
  const repair = current.repair;
  const card = el('details', 'cfg-technical');
  card.id = 'cfgRepair';
  card.open = config.repairOpen;
  card.addEventListener('toggle', () => { if (card.isConnected) config.repairOpen = card.open; });
  const count = repair?.changes.length ?? 0;
  card.append(el('summary', null, count ? t('ui.config.repairCount', { count }) : t('ui.config.repairTitle')));
  if (count) {
    const list = el('ul', 'cfg-repair-list');
    for (const change of repair.changes) {
      const label = current.values.find((setting) => setting.id === change.id)?.label ?? change.key;
      const item = el('li');
      item.append(el('strong', null, label), el('div', 'plan-sub', retranslate(change.reason, 'key', 'params', 'text')),
        el('code', null, `[${change.section}] ${change.key} · ${change.from || t('ui.config.none')} → ${change.to}`));
      list.append(item);
    }
    card.append(el('p', 'plan-sub', current.location.path), list, el('p', 'cfg-help', t('ui.config.repairBackup')));
    const fix = el('button', 'primary', t('ui.config.repairApply', { count }));
    fix.addEventListener('click', () => apply(false, repair.reviewId));
    card.append(fix);
  } else card.append(el('p', 'cfg-help', t(repair ? 'ui.config.repairClear' : 'ui.config.repairUnavailable')));
  const check = el('button', 'ghost', t('ui.config.repairCheck'));
  check.addEventListener('click', async () => {
    if (config.busy || config.pending.size || mutationBlocked()) return;
    config.busy = true;
    config.repairOpen = true;
    const token = ++config.applyToken;
    syncMutationControls();
    try { await load(true); }
    finally {
      if (config.applyToken === token) { config.busy = false; syncMutationControls(); }
    }
  });
  card.append(check);
  const hint = el('p', 'cfg-help', t('ui.config.repairPending'));
  hint.id = 'cfgRepairDraft';
  const result = el('p', 'cfg-help');
  result.id = 'cfgRepairOutcome';
  card.append(hint, result);
  host.append(card);
}

function section(host, id, label, settings, extra, initiallyOpen = false) {
  if (!config.seenSections.has(id)) {
    config.seenSections.add(id);
    if (initiallyOpen) config.open.add(id);
  }
  const node = el('section', 'cfg-section');
  const header = el('button', 'cfg-head');
  const isOpen = config.open.has(id);
  header.append(el('span', 'chev', isOpen ? '▾' : '▸'), el('span', null, label));
  header.setAttribute('aria-expanded', String(isOpen));
  header.addEventListener('click', () => {
    if (config.open.has(id)) config.open.delete(id);
    else config.open.add(id);
    render();
  });
  node.append(header);

  if (isOpen) {
    const body = el('div', 'cfg-body');
    for (const setting of settings ?? []) body.append(settingRow(setting));
    if (extra) extra(body);
    node.append(body);
  }
  host.append(node);
}

function render() {
  const host = $('configPanel');
  if (!host || !config.data) return;
  host.replaceChildren();

  const data = config.data;
  const current = data.config;

  host.append(el('p', 'cfg-scope', t('ui.config.gameScope', undefined, 'These settings apply only to this game. Translation defaults affect new installations.')));
  renderRepair(host, current);
  const technical = el('details', 'cfg-technical');
  technical.append(el('summary', null, t('ui.config.technicalDetails', undefined, 'Version, file and schema details')));

  const meta = el('div', 'cfg-meta');
  meta.append(
    el('span', null, `${current.translatorName}  ${current.detected.version ?? t('ui.detail.unknownVersion', undefined, 'unknown version')}`),
    el(
      'span',
      'plan-sub',
      t('ui.config.versionFrom', { source: current.detected.source, confidence: current.detected.confidence }, 'from {source} · {confidence}'),
    ),
  );
  technical.append(meta);
  technical.append(
    el(
      'div',
      'plan-sub',
      current.location.path + (current.location.exists ? '' : `  (${t('ui.config.createdOnLaunch', undefined, 'created on first launch')})`),
    ),
  );
  technical.append(
    el(
      'div',
      'plan-sub',
      t(
        'ui.config.coverage',
        { described: current.coverage.described, total: current.coverage.total },
        'schema describes {described} of {total} keys; the rest are preserved untouched',
      ),
    ),
  );
  host.append(technical);
  if (current.translatorId === 'xunity-autotranslator' && current.location.exists && api.deepl) {
    host.append(renderGameKeys(current, config.gameId, useGameKey));
  }

  for (const warning of current.warnings) {
    const row = el('div', 'issue');
    row.append(el('div', null, retranslate(warning, 'key', 'params', 'text')));
    host.append(row);
  }

  const byCategory = new Map();
  for (const value of current.values) {
    if (!byCategory.has(value.category)) byCategory.set(value.category, []);
    byCategory.get(value.category).push(value);
  }

  for (const category of data.categories) {
    if (category.id === 'credentials') continue;
    const settings = byCategory.get(category.id);
    if (!settings || settings.length === 0) continue;
    section(host, category.id, category.label, settings);
  }

  // Credentials follow whichever engine is selected right now, staged edits
  // included, so switching engine immediately shows the right fields.
  for (const selected of credentialProviderGroups(current, config.pending)) {
    const roleKey = selected.roles.length > 1 ? 'primaryAndFallbackCredentials'
      : selected.roles[0] === 'fallback' ? 'fallbackCredentials' : 'primaryCredentials';
    const roleLabel = selected.roles.length > 1 ? 'Primary and fallback: {provider}'
      : selected.roles[0] === 'fallback' ? 'Fallback engine: {provider}' : 'Primary engine: {provider}';
    section(host, `credentials:${selected.provider.id}`, t(`ui.config.${roleKey}`, { provider: selected.provider.label }, roleLabel), [], (body) => {
      if (selected.fields.length === 0) {
        body.append(el('div', 'cfg-help', t('ui.config.noCredentials', undefined, 'This engine needs no credentials.')));
      }
      for (const field of selected.fields) {
        const id = `provider:${selected.provider.id}:${field.key}`;
        const row = el('div', 'cfg-row');
        row.dataset.settingId = id;
        const label = el('label', 'cfg-label');
        label.append(el('span', null, field.label));
        const presentation = providerFieldControl(field, id, config.pending);
        const hasEffectiveValue = config.pending.has(id) ? Boolean(config.pending.get(id)) : presentation.configured;
        if (field.required) {
          const required = el('span', 'pill err cfg-required', t('ui.config.required', undefined, 'required'));
          required.dataset.settingId = id;
          required.hidden = hasEffectiveValue;
          label.append(required);
        }
        row.append(label);
        const input = control(id, field.type, presentation.value, presentation.original, { placeholder: presentation.placeholder });
        input.id = `cfg-setting-${encodeURIComponent(id)}`;
        input.dataset.settingId = id;
        label.htmlFor = input.id;
        row.append(input);
        if (field.isSecret) {
          row.append(
            el('div', 'cfg-help', t('ui.config.plaintextWarning', undefined, 'Stored in the game config as plain text - that is how the plugin reads it.')),
          );
        }
        body.append(row);
      }
      if (selected.provider.note) body.append(el('div', 'cfg-help', selected.provider.note));
      if (selected.provider.languages) {
        body.append(
          el(
            'div',
            'cfg-help',
            t(
              'ui.config.supports',
              { source: selected.provider.languages.source.join(', '), target: selected.provider.languages.target.join(', ') },
              'Supports {source} → {target}',
            ),
          ),
        );
      }
    }, true);
  }

  if (current.unknown.length > 0) {
    section(host, 'expert', t('ui.config.undescribed', { count: current.unknown.length }, 'Keys IndieDeck does not describe ({count})'), [], (body) => {
      body.append(el('div', 'cfg-help', t('ui.config.undescribedNote', undefined, 'Never modified. Listed so nothing looks lost.')));
      const list = el('div', 'log');
      list.textContent = current.unknown.map((u) => `[${u.section}] ${u.key}=${u.value}`).join('\n');
      body.append(list);
    });
  }

  const footer = el('div', 'cfg-footer');
  footer.id = 'cfgFooter';
  footer.hidden = config.pending.size === 0;
  const count = el('span', 'cfg-count');
  count.id = 'cfgCount';
  footer.append(count);

  const preview = el('button', 'ghost', t('ui.config.preview', undefined, 'Preview'));
  preview.disabled = config.busy || mutationBlocked();
  preview.addEventListener('click', () => apply(true));
  const save = el('button', 'primary', t('ui.config.save', undefined, 'Save'));
  save.disabled = config.busy || mutationBlocked();
  save.addEventListener('click', () => apply(false));
  const discard = el('button', 'ghost', t('ui.config.discard', undefined, 'Discard'));
  discard.disabled = config.busy || mutationBlocked();
  discard.addEventListener('click', () => {
    config.pending.clear();
    config.outcome = null;
    render();
  });
  footer.append(preview, save, discard);
  host.append(footer);

  const log = el('div', 'log');
  log.id = 'cfgLog';
  log.setAttribute('role', 'status');
  log.setAttribute('aria-live', 'polite');
  host.append(log);
  renderFooterCount();
  renderOutcome();
}

/* ---------------------------------------------------------------- apply */

function planText(plan) {
  const lines = plan.changes.map(
    (change) =>
      `[${change.section}] ${change.key}: ${change.from || t('ui.config.none', undefined, '(none)')} -> ${change.to || t('ui.config.none', undefined, '(none)')}`,
  );
  for (const issue of plan.issues) {
    const mark = issue.severity === 'error' ? '×' : issue.severity === 'warn' ? '!' : '•';
    lines.push(`${mark} ${retranslate(issue)}`);
  }
  return lines.join('\n');
}

async function apply(previewOnly, repairReviewId) {
  if (config.busy || mutationBlocked()) return;
  const gameId = config.gameId;
  const translatorId = config.data?.config.translatorId;
  if (!gameId || !translatorId || state.selected !== gameId) return;
  const changes = [...config.pending.entries()].map(([id, value]) => ({ id, value }));
  if (repairReviewId ? changes.length > 0 : changes.length === 0) return;
  if (repairReviewId) config.repairOpen = true;

  config.busy = true;
  const applyToken = ++config.applyToken;
  syncMutationControls();
  const log = $('cfgLog');
  if (!log) {
    config.busy = false;
    syncMutationControls();
    return;
  }
  log.hidden = false;
  config.outcome = { kind: 'checking', text: t('ui.config.checking', undefined, 'Checking…') };
  renderOutcome();

  try {
    if (previewOnly) {
      const plan = await api.translatorConfig.plan(gameId, translatorId, changes);
      if (applyToken === config.applyToken && state.selected === gameId && config.gameId === gameId && $('cfgLog')) {
        config.outcome = { kind: 'preview', text: planText(plan) };
        renderOutcome();
      }
      return;
    }

    const { plan, result } = repairReviewId
      ? await api.translatorConfig.repair(gameId, repairReviewId)
      : await api.translatorConfig.write(gameId, translatorId, changes);
    if (applyToken !== config.applyToken || config.gameId !== gameId) return;
    if (state.selected !== gameId || !$('cfgLog')) {
      if (result) {
        state.translatorConfigs.delete(gameId);
        resetConfigPanel();
      }
      return;
    }
    config.outcome = { kind: 'error', text: planText(plan) };
    renderOutcome();
    if (!result) {
      setStatus(t('ui.config.notWritten', undefined, 'Nothing written - fix the errors above.'), 'err');
      return;
    }
    config.outcome = { kind: 'saved', text: planText(plan) + `\n\n${t('ui.config.written', { count: result.changed, path: result.path }, '{count} setting(s) written to {path}')}` };
    if (result.backup) config.outcome.text += `\n${t('ui.config.backedUp', { path: result.backup }, 'original backed up to {path}')}`;
    if (repairReviewId && result.backup) {
      config.outcome.repairFeedback = t('ui.config.repairSaved', { count: result.changed, path: result.backup });
    }
    config.outcome.text += `\n${t('ui.config.restartNotice', undefined, 'Restart the game to use saved settings.')}`;
    renderOutcome();
    config.pending.clear();
    state.translatorConfigs.delete(gameId);
    setStatus(t('ui.config.saved', { count: result.changed }, '{count} setting(s) saved'), 'ok');
    await load(true);
    window.dispatchEvent(new CustomEvent('indiedeck:refresh-detail'));
  } catch (err) {
    if (applyToken === config.applyToken && state.selected === gameId && config.gameId === gameId && $('cfgLog')) {
      config.outcome = { kind: 'error', text: err.message };
      if (repairReviewId) config.outcome.repairFeedback = err.message;
      renderOutcome();
      setStatus(err.message, 'err');
      if (repairReviewId) await load(true);
    }
  } finally {
    if (applyToken === config.applyToken) {
      config.busy = false;
      renderFooterCount();
      syncMutationControls();
    }
  }
}

function bindData(gameId, data) {
  const incomingRevision = Number.isSafeInteger(data?.gameRevision) ? data.gameRevision : 0;
  const translatorChanged = config.data?.config?.translatorId !== data?.config?.translatorId;
  if (config.gameId !== gameId || translatorChanged || incomingRevision > config.gameRevision) config.pending.clear();
  config.gameId = gameId;
  config.gameRevision = incomingRevision;
  config.data = data;
}

async function load(force = false) {
  const host = $('configPanel');
  if (!host || !state.selected) return;
  const gameId = state.selected;
  const token = ++config.loadToken;

  if (!force) {
    const cached = state.translatorConfigs.get(gameId);
    if (cached) {
      bindData(gameId, cached);
      render();
      return;
    }
    if (config.gameId === gameId && config.data) {
      render();
      return;
    }
  }

  try {
    const requestedTranslator = config.gameId === gameId ? config.data?.config.translatorId : undefined;
    const data = await api.translatorConfig.read(gameId, requestedTranslator);
    if (token !== config.loadToken || state.selected !== gameId || !$('configPanel')) return;
    const knownRevision = state.gameRevisions.get(gameId) ?? 0;
    const incomingRevision = Number.isSafeInteger(data?.gameRevision) ? data.gameRevision : 0;
    if (incomingRevision < knownRevision) return;
    state.gameRevisions.set(gameId, incomingRevision);
    state.translatorConfigs.set(gameId, data);
    bindData(gameId, data);
    render();
  } catch (err) {
    if (token === config.loadToken && state.selected === gameId && $('configPanel')) {
      $('configPanel').replaceChildren(el('div', 'cfg-help', err.message));
    }
  }
}

/** Mounts the panel into the detail column. */
export function renderConfigSection(panel) {
  panel.append(el('h3', null, t('ui.config.title', undefined, 'Translation settings')));
  const host = el('div', 'cfg');
  host.id = 'configPanel';
  panel.append(host);
  void load();
}
