import { $, el } from '../dom.js';
import { t } from '../i18n.js';
import { api, mutationBlocked } from '../store.js';

const label = (key, params) => t('ui.deepl.' + key, params);
const server = item => label(item.free ? 'free' : 'standard');
const note = key => el('p', 'deepl-note', label(key));

function button(key, cls, fn) {
  const node = el('button', cls, label(key));
  node.type = 'button';
  node.addEventListener('click', fn);
  return node;
}
function field(key, node) {
  const group = el('label', 'deepl-field');
  group.append(el('span', null, label(key)), node);
  return group;
}
function input(id, type = 'text') {
  const node = el('input');
  node.id = id;
  node.type = type;
  node.maxLength = type === 'text' ? 64 : 259;
  node.autocomplete = 'off';
  node.spellcheck = false;
  return node;
}
function choices(id, values, value) {
  const select = el('select');
  select.id = id;
  for (const [id, text] of values) {
    const option = el('option', null, text);
    option.value = id;
    select.append(option);
  }
  select.value = value;
  return select;
}
function live() {
  const node = el('p', 'deepl-feedback');
  node.setAttribute('role', 'status');
  return (text, error = false) => {
    node.textContent = text;
    node.classList.toggle('error', error);
    return node;
  };
}

export function closeKeyLibrary() {
  const key = $('deeplNewKey');
  if (key) key.value = '';
  $('deeplLibrary')?.replaceChildren();
}

export function openKeyLibrary() {
  closeKeyLibrary();
  const host = $('deeplLibrary');
  if (!host || !api.deepl) return;
  const controls = el('fieldset');
  controls.disabled = mutationBlocked();
  const list = el('div', 'deepl-list');
  const add = el('details', 'deepl-add');
  const summary = el('summary', null, label('new'));
  const name = input('deeplNewName');
  const key = input('deeplNewKey', 'password');
  const service = choices('deeplServer', [['auto', label('auto')], ['free', label('free')], ['standard', label('standard')]], 'auto');
  const feedback = live();
  const submit = button('save', 'primary deepl-save', () => {
    if (!name.value.trim() || !key.value.trim()) { feedback(label('errors.invalid'), true); return; }
    const free = service.value === 'auto' ? key.value.trim().endsWith(':fx') : service.value === 'free';
    void run(async () => {
      const pending = api.deepl.add(name.value.trim(), key.value.trim(), free);
      key.value = '';
      const added = await pending;
      name.value = '';
      service.value = 'auto';
      add.open = false;
      summary.focus();
      return label(added.duplicate ? 'duplicate' : 'saved', { name: added.item.name });
    });
  });
  add.addEventListener('toggle', () => { if (!add.open) key.value = ''; });
  add.append(summary, field('name', name), field('key', key), field('server', service), submit);
  controls.append(list, add);
  host.append(note('intro'), controls, feedback(''), note('where'));
  let serial = 0;
  async function refresh() {
    const ticket = ++serial;
    try {
      const items = await api.deepl.list();
      if (!controls.isConnected || ticket !== serial) return;
      list.replaceChildren();
      if (!items.length) list.append(note('empty'));
      for (const item of items) {
        const row = el('div', 'deepl-entry');
        const meta = el('div', 'deepl-meta');
        meta.append(el('strong', null, item.name), el('span', null, server(item)));
        row.append(meta);
        if (item.isDefault) row.append(el('span', 'deepl-default', label('default')));
        else row.append(button('makeDefault', 'ghost deepl-default-action', () => run(async () => {
          await api.deepl.setDefault(item.id);
          return label('newDefault', { name: item.name });
        })));
        row.append(button('remove', 'ghost deepl-remove', () => run(async () =>
          (await api.deepl.remove(item.id)) ? label('removed') : '')));
        list.append(row);
      }
    } catch (err) {
      list.replaceChildren();
      add.hidden = true;
      feedback(err.message, true);
    }
  }
  async function run(task) {
    if (controls.disabled || mutationBlocked()) return;
    controls.disabled = true;
    controls.setAttribute('aria-busy', 'true');
    feedback('');
    try {
      feedback(await task());
      await refresh();
    } catch (err) {
      feedback(err.message, true);
    } finally {
      controls.removeAttribute('aria-busy');
      controls.disabled = mutationBlocked();
    }
  }
  void refresh();
}

// Read only public aliases, and only when a user expands the game's key panel.
export function renderGameKeys(current, gameId, perform, blockedBy) {
  const panel = el('details', 'deepl-panel deepl-game');
  const summary = el('summary', null, label('title'));
  const use = el('fieldset');
  use.id = 'deeplGameFields';
  const draft = note('draft');
  draft.id = 'deeplDraftHint';
  const keyField = current.providers.find(p => p.provider.id === 'DeepLTranslateLegitimate')?.fields.find(f => f.key === 'ApiKey');
  const configured = Boolean(keyField?.value);
  const fallback = current.values.some(v => v.id === 'xunity.fallbackEndpoint' && v.value === 'DeepLTranslateLegitimate');
  const feedback = live();
  const picker = el('div', 'deepl-picker');
  const manage = button('manage', 'ghost deepl-manage', () =>
    window.dispatchEvent(new CustomEvent('indiedeck:open-settings', { detail: { section: 'deeplSettings' } })));
  use.append(picker);
  if (configured) {
    const box = el('details', 'deepl-import');
    const alias = input('deeplImportName');
    const save = button('import', 'ghost deepl-import-button', async () => {
      if (!alias.value.trim()) { feedback(label('needName'), true); return; }
      try {
        const result = await perform(gameId, () => api.deepl.importGame(gameId, alias.value.trim()));
        if (!result) return;
        alias.value = '';
        box.open = false;
        feedback(label(result.duplicate ? 'duplicate' : 'saved', { name: result.item.name }));
        await refresh(result.item.id);
      } catch (err) { feedback(err.message, true); }
    });
    box.append(el('summary', null, label('fromGame')), field('name', alias), save);
    use.append(box);
  }
  use.append(manage);
  panel.append(summary, draft, use, feedback(''));
  let serial = 0;
  async function refresh(preferred) {
    const ticket = ++serial;
    try {
      const items = await api.deepl.list();
      if (!panel.isConnected || ticket !== serial) return;
      if (!items.length) { picker.replaceChildren(note(configured ? 'canImport' : 'empty')); return; }
      const key = choices('deeplGameKey', items.map(item => [item.id, item.name + (item.isDefault ? ' · ' + label('default') : '')]),
        preferred ?? items.find(item => item.isDefault)?.id ?? items[0].id);
      const role = choices('deeplRole', [['primary', label('primary')], ['fallback', label('fallback')]], fallback ? 'fallback' : 'primary');
      const row = el('div', 'deepl-row');
      const apply = button('apply', 'primary deepl-apply', async () => {
        try {
          feedback('');
          const result = await perform(gameId, () => api.deepl.apply(gameId, key.value, role.value));
          if (result && !result.changed) feedback(label('unchanged'));
        } catch (err) { feedback(err.message, true); }
      });
      if (blockedBy) {
        apply.disabled = true;
        apply.setAttribute('aria-describedby', 'gameWritePendingReason');
      }
      row.append(field('select', key), field('role', role));
      picker.replaceChildren(row, note('plaintext'), apply);
    } catch (err) { feedback(err.message, true); }
  }
  panel.addEventListener('toggle', () => { if (panel.open) void refresh(); });
  return panel;
}
