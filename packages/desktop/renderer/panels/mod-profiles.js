import { $, el, setStatus } from '../dom.js';
import { t } from '../i18n.js';
import { api, mutationBlocked, state } from '../store.js';
import { hasConfigDraft } from './config.js';
import { gameWriteBlockKey, recoveryPriorityKey } from '../maintenance-model.js';

const label = (key, params) => t('ui.modProfiles.' + key, params);
const errors = new Set(['input', 'game', 'storage', 'busy', 'stale', 'damaged', 'limit', 'exists',
  'missing', 'unsafe', 'conflict', 'unavailable', 'pending', 'saving', 'removing', 'manual', 'blocked', 'scan', 'reverted', 'draft']);
const normalized = name => name.normalize('NFC').toLowerCase();

function button(id, key, click, primary = false) {
  const node = el('button', primary ? 'primary' : 'ghost', label(key));
  node.type = 'button';
  if (id) node.id = 'modProfiles' + id;
  node.addEventListener('click', click);
  return node;
}

function savedSummary(profile) {
  const date = new Date(profile.capturedAt).toLocaleString(document.documentElement.lang, {
    dateStyle: 'medium', timeStyle: 'short',
  });
  return label('savedSummary', { date, total: profile.total, enabled: profile.enabled });
}

function row(item) {
  const node = el('li', 'mp-row');
  node.dataset.status = item.status;
  node.dataset.owner = item.owner ?? '';
  const heading = el('div', 'mp-heading');
  const stateText = value => label(value ? 'enabled' : 'disabled');
  const stateOnly = ['current', 'same'].includes(item.status);
  const badge = stateOnly ? stateText(item.enabled) : label('change.' + item.status);
  heading.append(el('strong', null, item.name), el('span', 'mp-chip', badge));
  const metadata = [];
  if (item.enabled === null) metadata.push(label('savedState', { state: stateText(item.savedEnabled) }));
  else if (item.status === 'changed' && item.savedEnabled !== item.enabled) {
    metadata.push(label('stateChange', { saved: stateText(item.savedEnabled), current: stateText(item.enabled) }));
  } else if (!stateOnly && !['enable', 'disable'].includes(item.status)) metadata.push(stateText(item.enabled));
  const owner = item.owner ?? item.savedOwner;
  const version = item.enabled === null ? item.savedVersion : item.version;
  const versionText = value => value ? label('version', { value }) : label('unknownVersion');
  if (owner) metadata.push(item.owner && item.savedOwner && item.owner !== item.savedOwner
    ? label('owner.' + item.savedOwner) + ' → ' + label('owner.' + item.owner) : label('owner.' + owner));
  metadata.push(item.status === 'changed' && item.savedVersion !== item.version
    ? versionText(item.savedVersion) + ' → ' + versionText(item.version) : versionText(version));
  node.append(heading, el('div', 'mp-location', item.loaderId + ' · ' + item.file),
    el('div', 'mp-meta', metadata.join(' · ')));
  return node;
}

function group(items, render = row, pageSize = 40, accessibleName) {
  const container = el('div', 'mp-group');
  if (accessibleName) {
    container.tabIndex = 0;
    container.setAttribute('role', 'group');
    container.setAttribute('aria-label', accessibleName);
  }
  const list = el('ul', 'mp-list');
  const more = button('', 'more', appendPage);
  container.append(list, more);
  let index = 0;
  function appendPage() {
    const next = items.slice(index, index + pageSize);
    list.append(...next.map(render));
    index += next.length;
    more.hidden = index === items.length;
    more.textContent = label('more', { count: items.length - index });
  }
  appendPage();
  return container;
}

const dependency = (key, params) => label('dependencies.' + key, params);
const transition = (key, params) => label('transition.' + key, params);
const recovery = (key, params) => label('recovery.' + key, params);

function issueRow(issue) {
  const item = el('li', 'mp-issue');
  item.dataset.issue = issue.kind;
  const title = el('div', 'mp-relationship');
  // Treat manifest identifiers as text and isolate their direction from
  // the relationship marker. Never render the manifest or its description.
  const field = value => el('bdi', null, value.replace(/[\u202a-\u202e\u2066-\u2069]/gu, ''));
  title.append(el('strong', null, dependency('issue.' + issue.kind)), field(issue.id));
  if (issue.target) title.append(' → ', field(issue.target));
  item.append(title);
  const versions = [];
  if (issue.min) versions.push(dependency('minimum', { value: issue.min }));
  if (issue.version) versions.push(dependency('detected', { value: issue.version }));
  if (versions.length) item.append(el('div', 'mp-meta', versions.join(' · ')));
  const location = el('div', 'mp-location');
  location.append(field(issue.loaderId), ' · ', field(issue.file));
  item.append(location);
  return item;
}

function reportBlock(panel, scope, name, { plugins, unchecked, total, issues }) {
  const block = el('section', 'mp-report');
  Object.assign(block.dataset, { scope, plugins, unchecked, total });
  const title = el('strong', null, name);
  title.id = panel.id + '-' + scope;
  block.setAttribute('aria-labelledby', title.id);
  block.append(title, el('span', 'mp-count', dependency('plugins', { count: plugins })));
  if (!total) block.append(el('p', null, dependency(plugins ? 'none' : 'noPlugins')));
  if (issues.length) {
    block.append(group(issues, issueRow, 20, dependency('count', { name, total })));
  }
  if (issues.length < total) block.append(el('p', 'mp-limit', dependency('limit', { count: issues.length, total })));
  panel.append(block);
}

function dependencyPanel({ current, proposed }) {
  const panel = el('details', 'mp-dependencies');
  panel.id = 'modProfilesDependencies';
  const heading = el('summary', null, dependency('title'));
  panel.append(heading, el('p', null, dependency('scope')));
  // An unsupported setup has no declarations to compare. Reporting "zero
  // problems" twice here would make unchecked mods look compatible.
  if (!current.plugins && !proposed?.plugins) {
    heading.append(el('span', 'mp-result', current.unchecked
      ? dependency('unchecked', { count: current.unchecked }) : dependency('noPlugins')));
    return panel;
  }
  if (proposed) panel.append(el('p', null, dependency('simulation')));
  for (const [scope, report] of [['current', current], ['proposed', proposed]]) {
    if (!report) continue;
    const { total } = report;
    const name = dependency(scope);
    const badge = el('span', 'mp-result', dependency('count', { name, total }));
    if (total) badge.classList.add('mp-attention');
    heading.append(badge);
    reportBlock(panel, scope, name, report);
  }
  if (current.unchecked) heading.append(el('span', 'mp-result', dependency('unchecked', { count: current.unchecked })));
  return panel;
}

function transitionRow(item, mod) {
  const node = el('li', 'mp-effect');
  node.dataset.row = item.row;
  const title = el('div', 'mp-heading');
  title.append(el('bdi', null, mod.name), el('span', 'mp-meta', mod.loaderId));
  node.append(title);
  if (item.reason) {
    node.dataset.reason = item.reason;
    node.append(el('div', 'mp-meta', transition('keep', { reason: transition('reason.' + item.reason) })));
  } else {
    node.dataset.strategy = item.strategy;
    node.dataset.action = mod.status;
    title.append(el('span', 'mp-chip', transition(mod.status) + ' · ' + transition(item.strategy)));
    const paths = el('div', 'mp-location');
    paths.append(el('bdi', null, item.from), ' → ', el('bdi', null, item.to));
    node.append(paths);
  }
  return node;
}

function transitionPanel({ rows, transition: { steps, excluded, dependencies, canApply } }, review) {
  const panel = el('details', 'mp-dependencies mp-transition');
  panel.id = 'modProfilesTransition';
  const { plugins, unchecked, total } = dependencies;
  const counts = { steps: steps.length, excluded: excluded.length };
  Object.assign(panel.dataset, counts, { plugins, unchecked, total, canApply });
  const heading = el('summary', null, transition('title'));
  heading.append(el('span', 'mp-result', transition('counts', counts)));
  if (plugins || total) {
    heading.append(el('span', total ? 'mp-result mp-attention' : 'mp-result', transition('issues', { total })));
  }
  if (unchecked) heading.append(el('span', 'mp-result', dependency('unchecked', { count: unchecked })));
  panel.append(heading, el('p', null, transition(steps.length ? 'scope' : 'unchanged')));
  if (steps.length || excluded.length) {
    // Indices refer to the full response, not the filtered differences list.
    panel.append(group([...steps, ...excluded], item => transitionRow(item, rows[item.row]), 20,
      transition('counts', counts)));
  }
  if (plugins || total) reportBlock(panel, 'candidate', transition('report'), dependencies);
  if (steps.length) {
    const apply = button('Switch', 'transition.review', () => review('apply'), true);
    apply.disabled = !canApply;
    panel.append(apply);
    if (!canApply) {
      const warning = el('p', 'mp-warning', transition('blocked'));
      warning.id = 'modProfilesBlocked';
      apply.setAttribute('aria-describedby', warning.id);
      panel.append(warning);
    }
  }
  return panel;
}

function recoveryRow(item) {
  const node = el('li', 'mp-effect');
  node.dataset.state = item.state;
  const title = el('div', 'mp-heading');
  title.append(el('bdi', null, item.name), el('span', 'mp-meta', item.loaderId),
    el('span', 'mp-chip', recovery('state.' + item.state)));
  node.append(title);
  return node;
}

function recoveryPanel({ items, canRecover, total, moved }, review) {
  const panel = el('section', 'mp-recovery mp-dependencies');
  panel.id = 'modProfilesRecovery';
  Object.assign(panel.dataset, { canRecover, total, moved });
  const title = el('strong', null, recovery('title'));
  title.id = 'modProfilesRecoveryTitle';
  panel.setAttribute('aria-labelledby', title.id);
  panel.append(title, el('span', 'mp-result', recovery('counts', { total, moved })));
  if (items.length) panel.append(group(items, recoveryRow, 20, recovery('title')));
  const info = el('p', canRecover ? 'mp-note' : 'mp-warning',
    recovery(canRecover ? (moved ? 'scope' : 'original') : 'manual'));
  info.id = 'modProfilesRecoveryNote';
  const restore = button('Recover', 'recovery.review', () => review('recover'), true);
  restore.disabled = !canRecover;
  restore.setAttribute('aria-describedby', info.id);
  panel.append(info, restore);
  return panel;
}

function displayRows(reply, comparison, summary, list, review) {
  const current = reply.rows.filter(item => item.enabled !== null);
  const enabled = current.filter(item => item.enabled).length;
  const different = comparison ? reply.rows.filter(item => item.status !== 'same') : [];
  const same = comparison ? reply.rows.filter(item => item.status === 'same') : [];
  Object.assign(summary.dataset, { total: current.length, enabled, differences: different.length,
    same: same.length, canSave: reply.canSave === true });
  const counts = label('current', { total: current.length, enabled, disabled: current.length - enabled });
  summary.append(el('strong', null, counts));
  if (comparison) summary.append(el('span', 'mp-chip', label('differences', { count: different.length })));
  if (!reply.canSave) summary.append(el('span', 'mp-warning', label('blocked')));
  if (reply.dependencies?.current) list.append(dependencyPanel(reply.dependencies));
  if (comparison && reply.transition) list.append(transitionPanel(reply, review));
  if (!reply.rows.length) list.append(el('p', 'mp-note', label('empty')));
  else if (!comparison) list.append(group(reply.rows));
  else {
    if (different.length) list.append(group(different));
    if (same.length) {
      const folded = el('details', 'mp-same');
      folded.append(el('summary', null, label('same', { count: same.length })), group(same));
      list.append(folded);
    }
  }
}

export function appendModProfiles(panel, profile, refreshDetail) {
  if (!api?.modProfiles) return;
  const root = el('details', 'mp-panel');
  root.id = 'modProfilesPanel';
  const heading = el('summary', null, label('title'));
  const count = el('span', 'mp-count');
  heading.append(count);
  const controls = el('div', 'mp-toolbar');
  const inspect = button('Inspect', 'inspect', () => run({ action: 'preview' }));
  const refresh = button('Refresh', 'refresh', () => run({ action: 'list' }));
  controls.append(inspect, refresh);
  const catalog = el('div', 'mp-catalog');
  const select = el('select');
  select.id = 'modProfilesSelect';
  const title = el('label', null, label('select'));
  title.htmlFor = select.id;
  const actions = el('div', 'mp-toolbar');
  const compare = button('Compare', 'compare', () => run({ action: 'compare', name: select.value }));
  const remove = button('Delete', 'remove', () => review('delete'));
  actions.append(select, compare, remove);
  const info = el('p', 'mp-note');
  catalog.append(title, actions, info);
  const status = el('p', 'mp-status');
  status.id = 'modProfilesStatus';
  status.setAttribute('role', 'status');
  status.setAttribute('aria-atomic', 'true');
  const summary = el('div', 'mp-summary');
  summary.id = 'modProfilesSummary';
  const rows = el('div');
  rows.id = 'modProfilesRows';
  const saveBox = el('div', 'mp-create');
  const name = el('input');
  name.id = 'modProfilesName';
  name.type = 'text';
  name.autocomplete = 'off';
  name.spellcheck = false;
  const nameLabel = el('label', null, label('name'));
  nameLabel.htmlFor = name.id;
  const saveActions = el('div', 'mp-toolbar');
  const save = button('Save', 'save', () => run({
    action: 'save', name: name.value.normalize('NFC'), revision: observation.revision,
  }), true);
  saveActions.append(name, save);
  const hint = el('p', 'mp-note', label('nameHint'));
  hint.id = 'modProfilesHint';
  name.setAttribute('aria-describedby', hint.id + ' ' + status.id);
  saveBox.append(nameLabel, saveActions, hint);
  const update = button('Update', 'update', () => review('replace'));
  root.append(heading, el('p', 'mp-note', label('scope')), controls, catalog, status, summary, saveBox, rows, update);
  panel.append(root);

  let snapshot, observation, pending, dialog;
  const current = () => root.isConnected && root.open && state.view === 'library' && state.selected === profile.id;
  const selected = () => snapshot?.profiles.find(item => item.name === select.value);

  function nameError() {
    const value = name.value.normalize('NFC');
    if (!/^[\p{L}\p{N} _().-]{1,48}$/u.test(value) || !/[\p{L}\p{N}]/u.test(value) ||
        value.trim() !== value || value.endsWith('.')) return 'input';
    return snapshot?.profiles.some(item => normalized(item.name) === normalized(value)) ? 'exists' : undefined;
  }

  function message(key, params) {
    status.dataset.state = key;
    status.dataset.warning = String(errors.has(key));
    const priority = key === 'saving' ? 'saving' : key === 'removing' ? 'pending' : null;
    const value = priority ? t(recoveryPriorityKey(priority)) : key === 'list' && snapshot?.recovery ? ''
      : key ? label('status.' + (key === 'list' && !snapshot?.profiles.length ? 'noProfiles' : key), params) : '';
    if (status.textContent !== value) status.textContent = value;
  }

  function sync() {
    const locked = !!pending || mutationBlocked();
    const interrupted = !!snapshot?.recovery;
    refresh.disabled = locked;
    inspect.disabled = locked || interrupted;
    const restore = root.querySelector('#modProfilesRecover');
    if (restore) restore.disabled = locked || !snapshot.recovery.canRecover;
    const apply = root.querySelector('#modProfilesSwitch');
    if (apply) {
      const blocked = gameWriteBlockKey(state.detail);
      apply.disabled = locked || interrupted || Boolean(blocked) || !snapshot.transition.canApply;
      if (blocked) apply.setAttribute('aria-describedby', 'gameWritePendingReason');
    }
    const entry = selected();
    catalog.hidden = interrupted || !snapshot?.profiles.length;
    select.disabled = locked || catalog.hidden;
    compare.disabled = remove.disabled = locked || interrupted || !entry;
    info.hidden = !entry;
    info.textContent = entry ? savedSummary(entry) : '';
    saveBox.hidden = interrupted || observation?.action !== 'preview' || !snapshot?.canSave;
    name.disabled = locked || saveBox.hidden;
    save.disabled = name.disabled || !!nameError();
    update.hidden = interrupted || observation?.action !== 'compare' || !entry || observation.name !== entry.name || !snapshot?.canSave;
    update.disabled = locked || update.hidden;
    summary.hidden = rows.hidden = !observation;
  }

  function dismiss() {
    if (!dialog) return;
    dialog.close();
    dialog.remove();
    dialog = undefined;
  }

  function clearObservation() {
    dismiss();
    observation = undefined;
    summary.replaceChildren();
    for (const key of Object.keys(summary.dataset)) delete summary.dataset[key];
    rows.replaceChildren();
  }

  function clearCatalog() {
    clearObservation();
    root.querySelector('#modProfilesRecovery')?.remove();
    snapshot = undefined;
    select.replaceChildren();
    count.textContent = '';
  }

  function show(command, reply) {
    clearCatalog();
    snapshot = reply;
    count.textContent = reply.catalogUnavailable ? '' : label('saved', { count: reply.profiles.length });
    const empty = el('option', null, label('choose'));
    empty.value = '';
    select.append(empty);
    for (const entry of reply.profiles) {
      const option = el('option', null, entry.name);
      option.value = entry.name;
      select.append(option);
      if (command.action !== 'delete' && command.name && normalized(command.name) === normalized(entry.name)) {
        select.value = entry.name;
      }
    }
    if (reply.recovery) status.after(recoveryPanel(reply.recovery, review));
    else if (reply.rows) {
      observation = { action: command.action, name: command.name, revision: reply.revision };
      displayRows(reply, command.action === 'compare', summary, rows, review);
    }
    if (command.action === 'save') name.value = '';
    message(command.action, { count: reply.affected });
    if (command.action === 'preview' && !reply.canSave) status.textContent = '';
    if (command.action === 'preview' && reply.canSave && name.value) {
      const error = nameError();
      name.setAttribute('aria-invalid', String(!!error));
      if (error) message(error);
    }
  }

  async function run(command, notice) {
    if (!current() || pending) return;
    if (mutationBlocked()) { message('busy'); return; }
    if (snapshot?.recovery && !['list', 'recover'].includes(command.action)) return;
    const switchFiles = command.action === 'apply' || command.action === 'recover';
    if (command.action === 'apply' && gameWriteBlockKey(state.detail)) return;
    if (switchFiles && hasConfigDraft(profile.id)) { message('draft'); return; }
    if (command.action === 'save' && (save.disabled || nameError())) return;
    if (command.action === 'compare' && !selected()) return;
    const token = pending = {};
    message(switchFiles ? 'switching' : 'loading');
    sync();
    let reply;
    try { reply = await api.modProfiles.run(profile.id, command); }
    catch { /* Never forward filesystem messages or arbitrary IPC data. */ }
    // A file operation may finish after the user collapses this section.
    // Refresh only the same game and never replace an unsaved settings draft.
    if (switchFiles && reply?.ok) {
      const reopen = pending === token && current();
      if (reopen) {
        show(command, reply);
        pending = undefined;
        sync();
      }
      if (state.selected !== profile.id || state.view !== 'library') return;
      setStatus(label('status.' + command.action, { count: reply.affected }), 'ok');
      if (hasConfigDraft(profile.id) || !root.isConnected) return;
      await refreshDetail({ keepScroll: true, background: true });
      if (reopen && !root.isConnected && state.selected === profile.id && state.view === 'library') {
        const next = $('modProfilesPanel');
        if (next && !next.open) next.open = true;
      }
      return;
    }
    if (pending !== token || !current()) return;
    pending = undefined;
    if (reply?.ok) {
      show(command, reply);
      if (notice) message(notice);
    } else {
      const error = errors.has(reply?.reason) || reply?.reason === 'cancelled' ? reply.reason : 'storage';
      if (['manual', 'pending'].includes(error) && command.action !== 'list') {
        clearCatalog();
        return run({ action: 'list' }, error);
      }
      if (['stale', 'damaged', 'storage', 'game', 'missing'].includes(error)) clearCatalog();
      else if (!['exists', 'input', 'limit', 'busy'].includes(error)) clearObservation();
      message(error);
    }
    sync();
  }

  async function review(action) {
    const entry = selected();
    const replace = action === 'replace';
    const switching = action === 'apply';
    const restoring = action === 'recover';
    if (!current() || pending || dialog || mutationBlocked()) return;
    if (switching && gameWriteBlockKey(state.detail)) return;
    if (restoring ? !snapshot?.recovery?.canRecover : (!entry || snapshot?.recovery)) return;
    if (replace && update.disabled) return;
    if (switching && (!snapshot?.transition?.canApply || observation?.action !== 'compare' ||
        entry.name !== observation.name)) return;
    if ((switching || restoring) && hasConfigDraft(profile.id)) {
      message('draft');
      setStatus(status.textContent, 'warn');
      return;
    }
    const approved = snapshot;
    const revision = restoring ? approved.recovery.revision : switching ? approved.transition.revision
      : replace ? observation.revision : approved.catalogRevision;
    if (switching || restoring) {
      // A details panel can stay open while another client changes the game.
      // Never present the old list for approval, or silently approve a new one.
      const token = pending = {};
      message('loading');
      sync();
      let latest;
      try {
        latest = await api.modProfiles.run(profile.id, restoring
          ? { action: 'list' } : { action: 'compare', name: entry.name });
      } catch { /* A failed read cannot authorize a switch. */ }
      if (pending !== token || !current()) return;
      pending = undefined;
      const proof = restoring ? latest?.recovery : latest?.transition;
      if (!latest?.ok || snapshot !== approved || proof?.revision !== revision ||
          !(restoring ? proof.canRecover : proof.canApply)) {
        clearCatalog();
        return run({ action: 'list' }, errors.has(latest?.reason) ? latest.reason : 'stale');
      }
      message(restoring ? 'list' : 'compare');
      sync();
      if (mutationBlocked() || hasConfigDraft(profile.id)) return;
    }
    const modal = dialog = el('dialog', 'mp-confirm');
    modal.id = 'modProfilesConfirm';
    modal.dataset.action = action;
    const title = el('h2', null, label({
      apply: 'transition.confirm', recover: 'recovery.confirm', replace: 'confirmUpdate', delete: 'confirmDelete',
    }[action]));
    title.id = 'modProfilesHeading';
    modal.setAttribute('aria-labelledby', title.id);
    modal.append(title, el('p', 'mp-note', profile.title || profile.name));
    if (!restoring) modal.append(el('strong', null, entry.name), el('p', 'mp-note', savedSummary(entry)));
    if (switching) {
      const { steps, excluded, dependencies } = approved.transition;
      modal.append(el('strong', null, transition('counts', { steps: steps.length, excluded: excluded.length })),
        group([...steps, ...excluded], item => transitionRow(item, approved.rows[item.row]), 20, transition('title')));
      if (dependencies.unchecked) modal.append(el('p', 'mp-warning',
        transition('unchecked', { count: dependencies.unchecked })));
      modal.append(el('p', 'mp-note', transition('impact')));
    } else if (restoring) {
      const { total, moved, items } = approved.recovery;
      modal.append(el('strong', null, recovery('counts', { total, moved })), group(items, recoveryRow, 20, recovery('title')),
        el('p', 'mp-note', recovery(moved ? 'scope' : 'original')));
    } else {
      if (replace) {
        const reviewed = summary.cloneNode(true);
        reviewed.removeAttribute('id');
        modal.append(reviewed);
      }
      modal.append(el('p', 'mp-warning', label(replace ? 'updateImpact' : 'deleteImpact')));
    }
    const buttons = el('div', 'mp-toolbar');
    const cancel = button('Cancel', 'cancel', dismiss);
    cancel.autofocus = true;
    const apply = button('Apply', action, () => {
      if (!modal.open || dialog !== modal || !current() || pending || mutationBlocked()) return;
      dismiss();
      if (snapshot !== approved || (!restoring && entry !== selected()) ||
          ((switching || replace) && observation?.name !== entry.name) || (replace && observation?.revision !== revision)) {
        clearCatalog();
        message('stale');
        sync();
        return;
      }
      void run(restoring ? { action, revision } : { action, name: entry.name, revision });
    }, true);
    buttons.append(cancel, apply);
    modal.append(buttons);
    modal.addEventListener('close', () => {
      if (dialog === modal) dialog = undefined;
      modal.remove();
    }, { once: true });
    root.append(modal);
    modal.showModal();
    cancel.focus();
  }

  name.addEventListener('input', () => {
    if (name.disabled) return;
    const error = name.value ? nameError() : undefined;
    name.setAttribute('aria-invalid', String(!!error));
    message(error ?? 'preview');
    sync();
  });
  select.addEventListener('change', () => {
    pending = undefined;
    clearObservation();
    message('list');
    sync();
  });

  // Opening the panel checks the catalog and any interrupted switch.
  // General inventory and switching still require separate user actions.
  const observer = new MutationObserver(changes => {
    // A rapid close and reopen can coalesce into one toggle event.
    const closed = changes.some(change => change.target === root && change.oldValue !== null);
    if (current() && !closed) return;
    observer.disconnect();
    pending = undefined;
    if (!current()) root.open = false;
    clearCatalog();
    message('');
    sync();
  });
  root.addEventListener('toggle', () => {
    if (!current()) return;
    observer.observe(panel, { childList: true });
    observer.observe($('libraryView'), { attributes: true, attributeFilter: ['hidden'] });
    observer.observe(root, { attributes: true, attributeFilter: ['open'], attributeOldValue: true });
    void run({ action: 'list' });
  });
  sync();
}
