import { $, el } from '../dom.js';
import { t } from '../i18n.js';
import { api, mutationBlocked, state } from '../store.js';

const label = (key, params) => t('ui.translationMemory.' + key, params);
const errors = new Set(['input', 'busy', 'damaged', 'storage', 'stale', 'limit', 'game']);
const pairChange = action => action === 'set-term' || action === 'remove-term';

function button(id, key, click, primary = false) {
  const node = el('button', primary ? 'primary' : 'ghost', label(key));
  node.id = id;
  node.type = 'button';
  node.addEventListener('click', click);
  return node;
}

function field(parent, id, key, tag = 'input', rows = 1) {
  const wrapper = el('label');
  const input = el(tag);
  input.id = id;
  input.autocomplete = 'off';
  input.spellcheck = false;
  if (tag === 'textarea') input.rows = rows;
  wrapper.append(el('span', null, label(key)), input);
  parent.append(wrapper);
  return input;
}

function pair(source, translation) {
  const row = el('div', 'tm-pair');
  row.append(el('span', null, source), el('span', 'tm-arrow', '→'), el('span', null, translation));
  return row;
}

export function appendTranslationMemoryButton(actions, profile) {
  if (!api?.translationMemory) return;
  const opener = button('translationMemoryButton', 'title', () => {
    if (!opener.isConnected || mutationBlocked() || state.selected !== profile.id || $('translationMemoryDialog')) return;
    openMemory(profile);
  });
  opener.disabled = mutationBlocked();
  opener.setAttribute('aria-haspopup', 'dialog');
  actions.append(opener);
}

// A dialog owns one game's drafts and responses. Never append source text,
// models or replies to the launcher's notifications or shared renderer state.
function openMemory(profile) {
  const dialog = el('dialog', 'tm-dialog');
  dialog.id = 'translationMemoryDialog';
  dialog.setAttribute('aria-labelledby', 'tmTitle');
  const head = el('header');
  const title = el('h2', null, label('title'));
  title.id = 'tmTitle';
  head.append(title, el('strong', null, profile.title || profile.name),
    button('tmClose', 'close', () => dialog.close()));
  const body = el('fieldset');
  const scope = el('div', 'tm-scope');
  const from = field(scope, 'tmFrom', 'from');
  const to = field(scope, 'tmTo', 'to');
  from.value = 'ja';
  to.value = 'ko';
  const provider = field(scope, 'tmProvider', 'provider', 'select');
  for (const [id, name] of [['manual', label('manual')], ['ollama', 'Ollama'], ['llama.cpp', 'llama.cpp']]) {
    const option = el('option', null, name);
    option.value = id;
    provider.append(option);
  }
  const model = field(scope, 'tmModel', 'model');
  model.parentElement.hidden = true;
  scope.append(button('tmInspect', 'inspect', () => run({ action: 'inspect' })));
  const summary = el('p', 'tm-summary');
  summary.id = 'tmSummary';
  const draftNotice = el('div', 'tm-actions tm-draft-notice');
  draftNotice.append(el('span', 'tm-warning', label('scopeChanged')),
    button('tmUseDraft', 'useDraft', () => {
      if (!selected() || pending || !snapshot || !sameContext(snapshot.scope)) return;
      translationScope = undefined;
      termPair = undefined;
      sync();
      feedback('editing');
    }));
  const status = el('p', 'tm-status');
  status.id = 'tmStatus';
  status.setAttribute('role', 'status');
  status.setAttribute('aria-atomic', 'true');
  const columns = el('div', 'tm-columns');
  const cache = el('section');
  cache.append(el('h3', null, label('cache')));
  const source = field(cache, 'tmSource', 'source', 'textarea', 3);
  const find = button('tmLookup', 'lookup', () => run({ action: 'lookup', source: source.value }));
  const forget = button('tmForget', 'forget', () => review({ action: 'forget', source: source.value }));
  const search = el('div', 'tm-actions');
  search.append(find, forget);
  const hit = el('div', 'tm-hit');
  hit.id = 'tmHit';
  const hitRow = el('div', 'tm-hit-row');
  const editHit = button('tmEdit', 'edit', () => {
    if (!snapshot || hitSource !== source.value || snapshot.translation === undefined) return;
    edit([[translation, snapshot.translation]]);
  });
  hitRow.append(hit, editHit);
  const matched = el('ul', 'tm-matches');
  matched.id = 'tmMatched';
  matched.setAttribute('aria-label', label('matched'));
  cache.append(search, hitRow, matched);
  const translation = field(cache, 'tmTranslation', 'translation', 'textarea', 3);
  const remember = button('tmRemember', 'remember', () => saveTranslation(), true);
  cache.append(remember);

  const glossary = el('section');
  glossary.append(el('h3', null, label('glossary')), el('p', 'tm-note', label('termScope')));
  const term = field(glossary, 'tmTermSource', 'term', 'textarea');
  const meaning = field(glossary, 'tmTermTranslation', 'meaning', 'textarea');
  const setTerm = button('tmSetTerm', 'setTerm', () => review({
    action: 'set-term', source: term.value, translation: meaning.value,
  }));
  const terms = el('ul', 'tm-terms');
  terms.id = 'tmTerms';
  glossary.append(setTerm, terms);
  columns.append(cache, glossary);
  const cleanup = el('div', 'tm-actions tm-cleanup');
  const clearCache = button('tmClearCache', 'clearCache', () => review({ action: 'clear-cache' }));
  const clearGame = button('tmClearGame', 'clearGame', () => review({ action: 'clear-game' }));
  cleanup.append(el('span', null, label('wholeGame')), clearCache, clearGame);
  body.append(scope, summary, draftNotice, columns, cleanup);
  dialog.append(head, el('p', 'tm-note', label('scope')), body, status);

  let snapshot, hitSource, pending, translationScope, termPair;
  const selected = () => dialog.open && state.view === 'library' && profile.id === state.selected;
  const context = () => ({ from: from.value.trim(), to: to.value.trim(), provider: provider.value,
    model: provider.value === 'manual' ? '' : model.value.trim() });
  const sameContext = data => JSON.stringify(context()) === JSON.stringify(data);
  const pairKey = () => [from.value.trim(), to.value.trim()].join('/').toLowerCase();

  function feedback(key, params) {
    status.dataset.state = key;
    status.dataset.tone = errors.has(key) ? 'warn' : 'normal';
    status.textContent = label('status.' + key, params);
  }

  function sync() {
    // A changed language or model never silently redirects an existing draft.
    // Glossary entries are shared by every provider for their language pair.
    if (translation.value) translationScope ??= context();
    else translationScope = undefined;
    if (term.value || meaning.value) termPair ??= pairKey();
    else termPair = undefined;
    const movedTranslation = translationScope && !sameContext(translationScope);
    const movedTerm = termPair && pairKey() !== termPair;
    const ready = Boolean(snapshot && sameContext(snapshot.scope));
    draftNotice.hidden = !ready || !(movedTranslation || movedTerm);
    find.disabled = !ready || !source.value.trim();
    remember.disabled = find.disabled || !translation.value.trim() || Boolean(movedTranslation);
    forget.disabled = find.disabled || hitSource !== source.value;
    setTerm.disabled = !ready || !term.value.trim() || !meaning.value.trim() || Boolean(movedTerm);
    clearCache.disabled = !ready || !snapshot.cacheCount;
    clearGame.disabled = !ready || !(snapshot.cacheCount || snapshot.termCount);
  }

  function edit(fields) {
    if (!selected() || pending || !snapshot || !sameContext(snapshot.scope)) return;
    if (fields.some(([field, value]) => field.value && field.value !== value)) {
      feedback('draft');
      return;
    }
    for (const [field, value] of fields) field.value = value;
    sync();
    feedback('editing');
    fields.at(-1)[0].focus();
  }

  function resetHit() {
    hitSource = undefined;
    hitRow.hidden = hit.hidden = true;
    hit.textContent = '';
    matched.replaceChildren();
  }

  function resetScope(key) {
    snapshot = undefined;
    resetHit();
    summary.textContent = '';
    for (const name of ['cacheCount', 'scopeCount', 'termCount']) delete summary.dataset[name];
    terms.replaceChildren();
    feedback(key);
    sync();
  }

  function display(scope, command, reply) {
    snapshot = { scope, revision: reply.revision, cacheCount: reply.cacheCount, termCount: reply.termCount,
      terms: reply.terms, translation: reply.translation, pairCacheCount: reply.pairCacheCount };
    for (const name of ['cacheCount', 'scopeCount', 'termCount']) summary.dataset[name] = String(reply[name]);
    summary.textContent = label('counts', { ...snapshot, scopeCount: reply.scopeCount, pairCount: reply.terms.length });
    resetHit();
    if (command.action === 'remember' && translation.value === command.translation) translation.value = '';
    if (command.action === 'set-term' && term.value === command.source && meaning.value === command.translation) {
      term.value = meaning.value = '';
    }
    if (command.action === 'lookup') {
      if (reply.translation !== undefined) {
        hitSource = command.source;
        hit.textContent = reply.translation;
        hitRow.hidden = hit.hidden = false;
      }
      for (const entry of reply.matched ?? []) {
        const row = el('li');
        row.append(pair(entry.source, entry.translation));
        matched.append(row);
      }
    }
    terms.replaceChildren();
    for (const [index, entry] of reply.terms.entries()) {
      const row = el('li');
      const item = pair(entry.source, entry.translation);
      item.id = 'tmTerm-' + index;
      const change = button('tmEditTerm-' + index, 'edit', () => edit([[term, entry.source], [meaning, entry.translation]]));
      change.classList.add('tm-edit-term');
      change.setAttribute('aria-describedby', item.id);
      const remove = button('tmRemove-' + index, 'remove', () => review({ action: 'remove-term', source: entry.source }));
      remove.classList.add('tm-remove-term');
      remove.setAttribute('aria-describedby', item.id);
      row.append(item, change, remove);
      terms.append(row);
    }
    if (!reply.terms.length) terms.append(el('li', 'tm-note', label('empty')));
    const count = reply.invalidated;
    feedback(command.action, { count });
    if (command.action === 'lookup') {
      status.textContent = label(hit.hidden ? 'miss' : 'hit', { count: matched.childElementCount });
    }
  }

  async function run(command) {
    if (!selected() || pending) return;
    if (mutationBlocked()) { feedback('busy'); return; }
    const scope = context();
    if (command.action !== 'inspect' && (!snapshot || !sameContext(snapshot.scope) ||
        (command.revision && command.revision !== snapshot.revision))) {
      resetScope('stale');
      return;
    }
    pending = true;
    body.disabled = true;
    feedback('loading');
    try {
      const reply = await api.translationMemory.run(profile.id, { ...scope, ...command });
      if (!selected()) return;
      if (!sameContext(scope)) { resetScope('stale'); return; }
      if (!reply?.ok) {
        const reason = errors.has(reply?.reason) ? reply.reason : 'storage';
        if (reason === 'input' || reason === 'busy' || reason === 'limit') feedback(reason);
        else resetScope(reason);
        return;
      }
      if (command.action === 'lookup' && source.value !== command.source) { resetScope('stale'); return; }
      display(scope, command, reply);
      return reply;
    } catch {
      if (selected()) resetScope('storage');
    } finally {
      pending = false;
      body.disabled = false;
      if (selected()) sync();
    }
  }

  async function saveTranslation() {
    if (!snapshot || pending || remember.disabled) return;
    const previous = snapshot.revision;
    const command = { action: 'remember', source: source.value, translation: translation.value };
    if (command.translation.length > 8192) { feedback('input'); return; }
    // Absence is checked against the reviewed revision. Never turn a newly
    // discovered hit into an implicit overwrite.
    const lookup = await run({ action: 'lookup', source: command.source });
    if (!lookup || !selected()) return;
    if (previous !== lookup.revision || translation.value !== command.translation) { resetScope('stale'); return; }
    if (lookup.translation === command.translation) feedback('unchanged');
    else if (lookup.translation !== undefined) review(command);
    else await run({ ...command, revision: previous });
  }

  function review(command) {
    if (!selected() || pending || !snapshot || $('tmConfirm')) return;
    const approved = snapshot;
    if (command.action === 'set-term') {
      if (setTerm.disabled) return;
      if (command.source.length > 160 || command.translation.length > 160) { feedback('input'); return; }
      if (approved.terms.some(item => item.source === command.source && item.translation === command.translation)) {
        feedback('unchanged');
        return;
      }
    }
    const modal = el('dialog', 'tm-confirm');
    modal.id = 'tmConfirm';
    modal.setAttribute('aria-labelledby', 'tmConfirmHeading');
    const heading = el('h2', null, label('confirm.' + command.action));
    heading.id = 'tmConfirmHeading';
    modal.append(heading, el('strong', null, profile.title || profile.name));
    if (command.source) {
      const current = pairChange(command.action)
        ? approved.terms.find(item => item.source === command.source)?.translation
        : approved.translation;
      modal.append(el('span', 'tm-note', label(pairChange(command.action) ? 'term' : 'source')),
        el('p', 'tm-example', command.source));
      if (current !== undefined) {
        modal.append(el('span', 'tm-note', label('current')), el('p', 'tm-example', current));
      }
      if (command.translation) {
        modal.append(el('span', 'tm-note', label('next')), el('p', 'tm-example', command.translation));
      }
    }
    if (pairChange(command.action)) {
      if (!Number.isSafeInteger(approved.pairCacheCount)) { resetScope('stale'); return; }
      modal.dataset.invalidated = String(approved.pairCacheCount);
      modal.append(el('p', 'tm-warning', label('invalidatePair', { ...approved.scope, count: approved.pairCacheCount })));
    } else if (command.action.startsWith('clear-')) {
      modal.append(el('p', 'tm-warning', label(command.action === 'clear-cache' ? 'cacheImpact' : 'gameImpact', approved)));
    }
    const actions = el('div', 'tm-actions');
    const dismiss = () => { modal.close(); modal.remove(); };
    const cancel = button('tmCancel', 'cancel', dismiss);
    const apply = button('tmApply', command.translation ? 'save' : 'remove', () => {
      if (!modal.open || !selected()) return;
      dismiss();
      if (approved !== snapshot || !sameContext(approved.scope)) { resetScope('stale'); return; }
      void run({ ...command, revision: approved.revision });
    }, true);
    actions.append(cancel, apply);
    modal.append(actions);
    modal.addEventListener('close', () => modal.remove(), { once: true });
    dialog.append(modal);
    modal.showModal();
    cancel.focus({ preventScroll: true });
  }

  for (const input of [from, to, model]) input.addEventListener('input', () => resetScope('choose'));
  provider.addEventListener('change', () => {
    model.value = '';
    model.parentElement.hidden = provider.value === 'manual';
    resetScope('choose');
  });
  source.addEventListener('input', () => {
    resetHit();
    if (status.dataset.state === 'lookup') feedback('inspect');
    sync();
  });
  for (const input of [term, meaning, translation]) input.addEventListener('input', sync);

  const observer = new MutationObserver(() => {
    if (dialog.open && !selected()) dialog.close();
  });
  observer.observe($('detail'), { childList: true });
  observer.observe($('libraryView'), { attributes: true, attributeFilter: ['hidden'] });
  dialog.addEventListener('close', () => {
    observer.disconnect();
    dialog.querySelector('#tmConfirm[open]')?.close();
    dialog.remove();
  }, { once: true });
  document.body.append(dialog);
  dialog.showModal();
  resetScope('loading');
  void run({ action: 'inspect' });
}
