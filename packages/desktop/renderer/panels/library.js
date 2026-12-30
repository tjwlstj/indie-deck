/** Sidebar filters and the game list. */

import { $, clear, el } from '../dom.js';
import { currentLocale, t } from '../i18n.js';
import { api, emit, mutationBlocked, state, visibleGames } from '../store.js';
import { archiveRecordForGame, managedInstallationForGame } from '../archive-model.js';
import { sameWriteHold } from '../maintenance-model.js';
import { releaseThumbnails, thumbnailElement } from '../thumbnail.js';
import { storeLinksForGame } from '../store-model.js';
import { duplicateNameCounts, gameLibrarySettings, LIBRARY_PURCHASE_STORES, normaliseLibraryPreferences } from '../library-preferences.js';

const STORE_NAMES = { steam: 'Steam', epic: 'Epic Games Store', gog: 'GOG', itch: 'itch.io', booth: 'BOOTH', dlsite: 'DLsite', dmm: 'DMM GAMES', fanza: 'FANZA' };
function libraryText(key, ko, en, params) {
  return t(`ui.library.${key}`, params, currentLocale().startsWith('ko') ? ko : en);
}
function purchaseName(id) {
  return STORE_NAMES[id] ?? libraryText('purchaseOther', '기타 구매처', 'Other purchase site');
}

let preferencesStarted = false;
function loadPreferences() {
  if (preferencesStarted || state.libraryPreferencesLoaded) return;
  preferencesStarted = true;
  Promise.resolve().then(() => api.libraryPreferences.read()).then((value) => {
    state.libraryPreferences = normaliseLibraryPreferences(value);
  }).catch(() => { state.libraryPreferencesError = true; }).finally(() => {
    state.libraryPreferencesLoaded = true;
    emit('library');
  });
}
async function updatePreferences(change) {
  if (!state.libraryPreferencesLoaded || state.libraryPreferencesError || mutationBlocked()) return false;
  state.libraryPreferences = { ...state.libraryPreferences, ...change };
  const snapshot = structuredClone(state.libraryPreferences);
  emit('library');
  // Send every accepted snapshot immediately. Main owns the queue so a
  // renderer reload cannot discard the last edit behind a slower save.
  try {
    await api.libraryPreferences.save(snapshot);
    return true;
  } catch {
    state.libraryPreferencesError = true;
    emit('library');
    return false;
  }
}

/** Explicit per-copy display labels. A product link never proves purchase or
 * age classification, and these settings never alter a game's payload. */
export function openGameLibraryOptions(game) {
  if (!state.libraryPreferencesLoaded || state.libraryPreferencesError || mutationBlocked() ||
    !state.games.some(entry => entry.id === game?.id)) return null;
  const previous = $('gameLibraryOptions');
  if (previous) { previous.close(); previous.remove(); }
  const list = $('gameList');
  const returnFocus = { id: game.id, action: '.library-options', index: lists.get(list)?.rows.get(game.id)?.index ?? 0 };
  const dialog = el('dialog', 'library-options-dialog');
  dialog.id = 'gameLibraryOptions'; dialog.dataset.gameId = game.id;
  dialog.setAttribute('aria-labelledby', 'gameLibraryOptionsTitle');
  const heading = el('h2', 'library-options-title', libraryText('optionsTitle', '라이브러리 표시·분류: {name}', 'Library display and labels: {name}', { name: game.title || game.name }));
  heading.id = 'gameLibraryOptionsTitle';
  const settings = gameLibrarySettings(state.libraryPreferences, game.id);
  const hideLabel = el('label', 'library-options-field'), hide = el('input');
  hide.id = 'gameHideListThumbnail'; hide.type = 'checkbox'; hide.checked = settings.hideThumbnail;
  hideLabel.append(hide, el('span', null, libraryText('hideListThumbnail', '이 게임의 목록 섬네일 숨기기', 'Hide this game’s list thumbnail')));
  const adultLabel = el('label', 'library-options-field'), adult = el('select');
  adult.id = 'gameAdultClassification';
  for (const [value, key, ko, en] of [
    ['unclassified', 'adultUnclassified', '미분류', 'Unclassified'],
    ['general', 'adultGeneral', '일반으로 표시', 'Label as general'],
    ['adult', 'adultMarked', '성인용으로 표시', 'Label as adult'],
  ]) { const option = el('option', null, libraryText(key, ko, en)); option.value = value; adult.append(option); }
  adult.value = settings.adult;
  adultLabel.append(el('span', null, libraryText('adultClassification', '성인용 분류 (직접 지정)', 'Adult classification (manual)')), adult);
  const stores = el('fieldset', 'library-purchase-options');
  stores.append(el('legend', null, libraryText('purchaseSites', '구매처 (직접 지정, 여러 곳 선택 가능)', 'Purchase sites (manual, multiple allowed)')));
  const purchaseInputs = [];
  for (const provider of LIBRARY_PURCHASE_STORES) {
    const label = el('label', 'library-purchase-choice'), input = el('input');
    input.type = 'checkbox'; input.name = 'gamePurchaseStore'; input.value = provider; input.checked = settings.purchaseStores.includes(provider);
    label.append(input, el('span', null, purchaseName(provider))); stores.append(label); purchaseInputs.push(input);
  }
  const hint = el('p', 'library-options-hint', libraryText('manualLabelsHint', '사용자가 직접 지정하는 표시예요. 상품 연결이나 폴더 이름으로 구매·연령 등급을 판단하지 않아요.', 'These are your own labels. Product links and folder names do not establish purchase or an age rating.'));
  const status = el('p', 'library-options-status'); status.setAttribute('role', 'status');
  const actions = el('div', 'library-options-actions');
  const save = el('button', 'primary', libraryText('optionsSave', '저장', 'Save'));
  save.id = 'saveGameLibraryOptions'; save.type = 'button';
  const cancel = el('button', 'ghost', libraryText('optionsCancel', '취소', 'Cancel'));
  cancel.id = 'cancelGameLibraryOptions'; cancel.type = 'button';
  let saving = false;
  save.addEventListener('click', () => { void (async () => {
    if (saving || mutationBlocked() || state.libraryPreferencesError || !state.games.some(entry => entry.id === game.id)) return;
    saving = true; save.disabled = true; cancel.disabled = true;
    const next = { hideThumbnail: hide.checked, adult: adult.value, purchaseStores: purchaseInputs.filter(input => input.checked).map(input => input.value) };
    const saved = await updatePreferences({ gameSettings: { ...state.libraryPreferences.gameSettings, [game.id]: next } });
    if (saved) dialog.close();
    else status.textContent = libraryText('preferencesUnavailable', '라이브러리 설정을 읽거나 저장하지 못했어요. 기존 데이터는 유지했어요.', 'Could not load or save library preferences. Existing data was kept.');
    saving = false; save.disabled = state.libraryPreferencesError; cancel.disabled = false;
  })(); });
  cancel.addEventListener('click', () => { if (!saving) dialog.close(); });
  dialog.addEventListener('cancel', event => { if (saving) event.preventDefault(); });
  dialog.addEventListener('close', () => {
    dialog.remove();
    restoreListFocus(list, returnFocus);
  });
  actions.append(save, cancel);
  dialog.append(heading, hideLabel, adultLabel, stores, hint, status, actions);
  document.body.append(dialog); dialog.showModal();
  return dialog;
}
function syncOptions(select, choices) {
  const options = select.children;
  if (options.length === choices.length && choices.every(([value, label], i) =>
    options[i].value === value && options[i].textContent === label)) return;
  select.replaceChildren(...choices.map(([value, label]) => {
    const option = el('option', null, label); option.value = value; return option;
  }));
}

function renderLibraryControls() {
  loadPreferences();
  const gamingEngineFilter = $('gamingEngineFilter');
  if (gamingEngineFilter) {
    syncOptions(gamingEngineFilter, [['all', t('ui.sidebar.allEngines', undefined, 'All engines')],
      ...(state.stats?.byEngine ?? []).map(value => [value.engineId, value.engineName])]);
    gamingEngineFilter.value = state.engineFilter;
    gamingEngineFilter.onchange = () => { state.engineFilter = gamingEngineFilter.value; emit('library'); };
  }
  const gamingStatusFilter = $('gamingStatusFilter');
  if (gamingStatusFilter) {
    gamingStatusFilter.value = state.statusFilter;
    gamingStatusFilter.onchange = () => { state.statusFilter = gamingStatusFilter.value; emit('library'); };
  }
  const preferences = state.libraryPreferences;
  const disabled = !state.libraryPreferencesLoaded || state.libraryPreferencesError || mutationBlocked();
  const select = $('librarySort');
  select.disabled = disabled; select.value = preferences.sort;
  select.onchange = () => updatePreferences({ sort: select.value });
  const favorite = $('libraryFavoritesOnly'), duplicate = $('libraryDuplicatesOnly');
  favorite.disabled = disabled; duplicate.disabled = disabled;
  favorite.setAttribute('aria-pressed', String(preferences.favoritesOnly));
  duplicate.setAttribute('aria-pressed', String(preferences.duplicatesOnly));
  favorite.onclick = () => updatePreferences({ favoritesOnly: !state.libraryPreferences.favoritesOnly });
  duplicate.onclick = () => updatePreferences({ duplicatesOnly: !state.libraryPreferences.duplicatesOnly });
  for (const [id, key] of [['libraryPreviewMode', 'previewMode'], ['libraryAdultFilter', 'adultFilter']]) {
    const control = $(id);
    if (control) { control.disabled = disabled; control.value = preferences[key]; control.onchange = () => { void updatePreferences({ [key]: control.value }); }; }
  }
  const purchase = $('libraryPurchaseFilter');
  if (purchase) {
    syncOptions(purchase, ['all', 'unassigned', ...LIBRARY_PURCHASE_STORES].map(value => {
      const name = value === 'all' ? libraryText('purchaseAll', '모든 구매처', 'All purchase sites')
        : value === 'unassigned' ? libraryText('purchaseUnassigned', '구매처 미지정', 'No purchase site set') : purchaseName(value);
      return [value, name];
    }));
    purchase.disabled = disabled; purchase.value = preferences.purchaseFilter;
    purchase.onchange = () => { void updatePreferences({ purchaseFilter: purchase.value }); };
  }
  const toggle = $('toggleLibraryFilters');
  if (toggle) {
    const panel = $('libraryMoreFilters');
    toggle.onclick = () => {
      panel.hidden = !panel.hidden;
      toggle.setAttribute('aria-expanded', String(!panel.hidden));
    };
    const filters = [];
    if (state.query.trim()) filters.push(state.query.trim());
    if (state.engineFilter !== 'all') filters.push(gamingEngineFilter.selectedOptions[0]?.textContent || state.engineFilter);
    if (state.statusFilter !== 'all') filters.push(gamingStatusFilter.selectedOptions[0]?.textContent || state.statusFilter);
    if (preferences.favoritesOnly) filters.push(favorite.textContent);
    if (preferences.duplicatesOnly) filters.push(duplicate.textContent);
    if (preferences.adultFilter !== 'all') filters.push($('libraryAdultFilter').selectedOptions[0]?.textContent);
    if (preferences.purchaseFilter !== 'all') filters.push(purchase.selectedOptions[0]?.textContent);
    const summary = $('libraryActiveFilters');
    summary.textContent = filters.join(' · ');
    summary.hidden = filters.length === 0;
    const clear = $('clearLibraryFilters');
    clear.hidden = summary.hidden;
    clear.disabled = disabled;
    clear.onclick = () => {
      state.query = ''; state.engineFilter = 'all'; state.statusFilter = 'all';
      $('search').value = '';
      void updatePreferences({ favoritesOnly: false, duplicatesOnly: false, adultFilter: 'all', purchaseFilter: 'all' });
    };
  }
  $('libraryPreferencesStatus').textContent = state.libraryPreferencesError
    ? t('ui.library.preferencesUnavailable', undefined, 'Could not load or save library preferences. Existing data was kept.') : '';
}

function operationBadge(gameId) {
  const operation = state.operation;
  if (!operation || operation.gameId !== gameId) return null;
  if (!operation.outcome) {
    return el(
      'span',
      'pill operation-badge active',
      ['uninstall', 'remove-translator', 'force-remove-translator'].includes(operation.kind)
        ? t('ui.operation.removingShort', undefined, 'Removing…')
        : t('ui.operation.installingShort', undefined, 'Installing…'),
    );
  }
  if (sameWriteHold(operation.outcome, operation.outcome.postState?.detail)) {
    return el('span', 'pill operation-badge warn', t('ui.operation.heldShort'));
  }
  if (operation.outcome.status === 'failed') {
    return el('span', 'pill operation-badge err', t('ui.operation.failedShort', undefined, 'Failed'));
  }
  if (operation.outcome.status === 'needs-user-action' ||
      ['failed', 'needs-user-action'].includes(operation.outcome.result?.fontStatus)) {
    return el('span', 'pill operation-badge warn', t('ui.operation.actionShort', undefined, 'Action needed'));
  }
  if (operation.outcome.refreshStatus === 'failed' && operation.outcome.mutationStatus === 'committed') {
    return el('span', 'pill operation-badge warn', t('ui.operation.refreshNeededShort', undefined, 'Refresh needed'));
  }
  if (operation.outcome.status === 'success' && operation.outcome.refreshStatus === 'complete') {
    return el('span', 'pill operation-badge ok', t('ui.operation.completeShort', undefined, 'Complete'));
  }
  return el('span', 'pill operation-badge err', t('ui.operation.failedShort', undefined, 'Failed'));
}

function healthDot(game) {
  const audit = state.audits.get(game.id);
  if (!audit) return game.installedTranslators.length > 0 ? 'ok' : 'none';
  return audit.issues.some((i) => i.severity === 'warn' || i.severity === 'block') ? 'warn' : 'ok';
}

// Rebuilds happen after both keyboard actions and background events. Restore
// only the control that was removed, and respect an intervening focus change.
function restoreLibraryFocus(target, reveal = false) {
  if (!target || state.view !== 'library' || $('libraryView')?.hidden || document.hidden ||
      document.querySelector?.('dialog[open]')) return;
  if (document.activeElement !== target) {
    if (document.activeElement && document.activeElement !== document.body) return;
    target.focus({ preventScroll: true });
  }
  if (reveal) target.scrollIntoView({ block: 'nearest', inline: 'nearest' });
}

const rowActions = ['.favorite-toggle', '.library-options', '.thumbnail-preview-toggle'];

function captureListFocus(container) {
  const active = document.activeElement;
  if (!active || active.closest?.('#gameList') !== container) return null;
  const row = active.closest('.game');
  return {
    id: row?.dataset.gameId,
    index: lists.get(container)?.rows.get(row?.dataset.gameId)?.index ?? 0,
    action: rowActions.find(selector => active.matches(selector)),
  };
}

function restoreListFocus(container, focus) {
  if (!focus) return;
  const rows = container.children;
  const sameGame = lists.get(container)?.rows.get(focus.id)?.row;
  const action = focus.action && sameGame?.querySelector(focus.action);
  const neighbor = lists.get(container)?.rows.size ? rows[Math.min(focus.index, rows.length - 1)] : null;
  const clearFilters = $('clearLibraryFilters');
  const fallback = clearFilters && !clearFilters.hidden && !clearFilters.disabled ? clearFilters : $('search');
  const target = action && !action.disabled ? action : sameGame ?? neighbor ?? container.querySelector('button:not(:disabled)') ?? fallback;
  // A routine redraw must preserve the user's scroll position. Reveal focus
  // when a sort moved its game or a filter removed it.
  restoreLibraryFocus(target, !sameGame || sameGame !== neighbor);
}

export function renderSidebar(onSelectGame) {
  const list = $('engineFilters');
  const active = document.activeElement;
  const focusedEngine = active?.closest?.('#engineFilters') === list ? active.dataset.engineId : null;
  clear(list);

  const rows = [{ id: 'all', name: t('ui.sidebar.allEngines', undefined, 'All engines'), count: state.games.length }];
  for (const entry of state.stats?.byEngine ?? []) {
    rows.push({ id: entry.engineId, name: entry.engineName, count: entry.count });
  }

  for (const row of rows) {
    const li = el('li');
    const button = el('button');
    button.dataset.engineId = row.id;
    button.setAttribute('aria-pressed', String(state.engineFilter === row.id));
    button.classList.toggle('active', state.engineFilter === row.id);
    button.append(el('span', null, row.name), el('span', 'count', String(row.count)));
    button.addEventListener('click', () => {
      state.engineFilter = row.id;
      emit('library');
    });
    li.append(button);
    list.append(li);
  }

  if (focusedEngine) {
    const buttons = [...list.querySelectorAll('button')];
    restoreLibraryFocus(buttons.find(button => button.dataset.engineId === focusedEngine) || buttons[0]);
  }

  for (const button of document.querySelectorAll('#statusFilters button')) {
    button.setAttribute('aria-pressed', String(button.dataset.status === state.statusFilter));
    button.classList.toggle('active', button.dataset.status === state.statusFilter);
    button.onclick = () => {
      state.statusFilter = button.dataset.status;
      emit('library');
    };
  }
  $('issueCount').textContent = String(state.audits.size);

  // Roots are managed (and listed) exclusively in the settings view now; the
  // sidebar carries only filters, per §7.2 of the UX contract.

  void onSelectGame;
}

// Only visible rows are retained. Selection can skip filtering and sorting
// when the renderer still holds the same immutable library snapshots.
const lists = new WeakMap();
function listInputs() {
  return [state.games, state.audits, state.stats, state.libraryPreferences, state.libraryPreferencesLoaded,
    state.libraryPreferencesError, state.engineFilter, state.statusFilter, state.query, currentLocale(),
    state.operation, mutationBlocked(), state.archiveRecords, state.archiveCatalog, state.storeConnections?.snapshot];
}

export function syncGameSelection() {
  const container = $('gameList');
  const list = lists.get(container);
  if (!list || !list.rows.size || listInputs().some((value, i) => value !== list.inputs[i])) return false;
  const next = list.rows.get(state.selected);
  if (state.selected && next?.row.parentNode !== container) return false;
  if (state.selected !== list.selected) {
    const previous = list.rows.get(list.selected);
    if (previous) { previous.row.classList.toggle('selected', false); previous.selected = false; }
    if (next) { next.row.classList.toggle('selected', true); next.selected = true; }
    list.selected = state.selected;
  }
  return true;
}

function createRow(game, displayName, showThumbnail) {
  const id = game.id;
  const row = el('div', 'game');
  row.tabIndex = 0;
  row.setAttribute('role', 'button');
  row.setAttribute('aria-label', displayName);
  row.dataset.gameId = game.id;
  row.addEventListener('keydown', (event) => {
    if (event.target !== row || !['Enter', ' '].includes(event.key)) return;
    event.preventDefault();
    if (!event.repeat) entry.select(id);
  });

  if (showThumbnail) row.append(thumbnailElement(game));
  else {
    // Do not create an image or register an observer while preferences are
    // unknown/failed or the game explicitly hides its list artwork.
    const hidden = el('span', 'thumbnail thumbnail-list thumbnail-list-hidden', '▧');
    hidden.setAttribute('aria-label', libraryText('listThumbnailHidden', '목록 섬네일 숨김', 'List thumbnail hidden'));
    row.append(hidden);
  }

  row.append(el('div', 'name', displayName));
  const dot = el('span');

  const favorite = el('button', 'favorite-toggle'); favorite.type = 'button';
  favorite.addEventListener('click', event => {
    event.stopPropagation();
    const existing = state.libraryPreferences.favorites;
    updatePreferences({ favorites: existing.includes(id) ? existing.filter(value => value !== id) : [...existing, id] });
  });
  const options = el('button', 'library-options', '⋯'); options.type = 'button';
  options.title = libraryText('options', '표시·분류 설정', 'Display and labels');
  options.setAttribute('aria-label', `${options.title}: ${game.title || game.name}`);
  options.addEventListener('click', event => { event.stopPropagation(); openGameLibraryOptions(entry.game); });
  const meta = el('div', 'meta');
  row.append(dot, favorite, options, meta);
  const entry = { row, dot, favorite, options, meta, displayName, showThumbnail };
  row.addEventListener('click', () => entry.select(id));
  return entry;
}

function renderMetadata(meta, game, display, duplicates) {
  clear(meta);
  meta.append(el('span', `badge engine-${game.engineId}`, game.engineName));
  if (display.adult === 'adult') meta.append(el('span', 'pill warn library-adult-badge', libraryText('adultBadge', '성인용 (직접 지정)', 'Adult (manual label)')));
  for (const provider of display.purchaseStores) meta.append(el('span', 'pill library-purchase-badge', libraryText('purchaseBadge', '구매처: {site}', 'Purchased at: {site}', { site: purchaseName(provider) })));
  const connected = new Set(storeLinksForGame(state.archiveCatalog, state.archiveRecords, state.storeConnections?.snapshot, game.id)
    .map(link => link.provider).filter(provider => Object.hasOwn(STORE_NAMES, provider)));
  for (const provider of connected) {
    const badge = el('span', 'pill library-linked-store-badge', libraryText('linkedStoreBadge', '연결: {site}', 'Linked: {site}', { site: purchaseName(provider) }));
    badge.title = libraryText('linkedStoreHint', '상품 페이지 연결이에요. 구매 여부를 확인한 것은 아니에요.', 'A linked product page; purchase ownership has not been verified.');
    meta.append(badge);
  }
  if (duplicates.has(game.id)) {
    const badge = el('span', 'pill warn', t('ui.library.duplicateCount', { count: duplicates.get(game.id) }, 'Same-name candidates: {count}'));
    badge.title = t('ui.library.duplicateHint', undefined, 'Names match; these may be different games or versions. No files are changed.');
    meta.append(badge);
    if (game.path) { const location = el('span', 'duplicate-path', game.path); location.title = game.path; meta.append(location); }
  }
  const runtime = [
    game.unity?.backend && game.unity.backend !== 'unknown' ? game.unity.backend : '',
    game.unity?.version ?? game.engineVersion ?? '',
  ]
    .filter(Boolean)
    .join(' ');
  if (runtime) meta.append(el('span', null, runtime));
  if (game.arch !== 'unknown') meta.append(el('span', null, game.arch));
  const versionRecord = archiveRecordForGame(state.archiveRecords, game.id);
  if (versionRecord) {
    const versionLabel = versionRecord.label
      ? t('ui.archive.listLabel', { label: versionRecord.label }, 'Copy: {label}')
      : versionRecord.versionHint
        ? t('ui.archive.listHint', { version: versionRecord.versionHint }, 'Filename: {version} (?)')
        : t('ui.archive.importedCopy', undefined, 'Imported copy');
    const badge = el('span', 'pill archive-version-label', versionLabel);
    badge.title = versionRecord.archiveName;
    meta.append(badge);
    const managed = managedInstallationForGame(state.archiveCatalog, state.archiveRecords, game.id);
    if (managed) meta.append(el('span', `pill ${managed.active ? 'ok' : 'archive-inactive'}`, managed.active
      ? t('ui.archive.active', undefined, 'Active version')
      : t('ui.archive.inactive', undefined, 'Retained version')));
  }
  const task = operationBadge(game.id);
  if (task) meta.append(task);
  for (const translator of game.installedTranslators) {
    meta.append(
      el(
        'span',
        'pill ok',
        `${translator.translatorId.replace('xunity-autotranslator', 'XUAT')}${translator.version ? ` ${translator.version}` : ''}`,
      ),
    );
  }
}

function updateRow(entry, game, display, duplicates, isFavorite, disabled, recordsChanged) {
  const { row, dot, favorite, options, meta } = entry;
  const selected = state.selected === game.id;
  if (entry.selected !== selected) {
    row.classList.toggle('selected', selected);
    entry.selected = selected;
  }
  const health = healthDot(game);
  if (entry.health !== health) { dot.className = `dot ${health}`; entry.health = health; }
  if (entry.isFavorite !== isFavorite) {
    const label = isFavorite ? t('ui.library.favoriteRemove', undefined, 'Remove from favorites') : t('ui.library.favoriteAdd', undefined, 'Add to favorites');
    favorite.textContent = isFavorite ? '★' : '☆';
    favorite.title = label;
    favorite.setAttribute('aria-label', `${label}: ${game.title || game.name}`);
    favorite.setAttribute('aria-pressed', String(isFavorite));
    entry.isFavorite = isFavorite;
  }
  if (favorite.disabled !== disabled) favorite.disabled = options.disabled = disabled;

  // A rescan returns new game objects, even for unchanged rows. Compare only
  // fields rendered in the metadata strip, never the complete game profiles.
  const operation = state.operation?.gameId === game.id ? state.operation : null;
  const key = JSON.stringify([game.engineId, game.engineName, game.arch, game.unity?.backend,
    game.unity?.version ?? game.engineVersion, duplicates.get(game.id), duplicates.has(game.id) && game.path,
    display.adult, display.purchaseStores, game.installedTranslators.map(t => [t.translatorId, t.version]),
    operation?.kind, operation?.outcome?.status, operation?.outcome?.refreshStatus, operation?.outcome?.mutationStatus,
    operation?.outcome?.result?.fontStatus]);
  if (recordsChanged || key !== entry.metaKey) {
    renderMetadata(meta, game, display, duplicates);
    entry.metaKey = key;
  }
}

export function renderGameList(onSelectGame, onHiddenSelection) {
  renderLibraryControls();
  const container = $('gameList');
  const focus = captureListFocus(container);
  if (focus && state.view !== 'library') document.activeElement.blur();
  const previous = lists.get(container);
  const duplicates = previous?.games === state.games ? previous.duplicates : duplicateNameCounts(state.games);
  const games = visibleGames(duplicates);
  if (state.selected && !games.some(game => game.id === state.selected)) {
    state.selected = null;
    state.detail = null;
    state.selectionRequestToken += 1;
    onHiddenSelection?.();
  }
  const rows = new Map();
  const list = { rows, selected: state.selected, inputs: listInputs(), games: state.games, duplicates, locale: currentLocale(),
    records: state.archiveRecords, catalog: state.archiveCatalog, links: state.storeConnections?.snapshot };
  const recordsChanged = previous?.records !== list.records || previous?.catalog !== list.catalog || previous?.links !== list.links;
  lists.set(container, list);
  if (!previous?.rows.size) clear(container);
  const ready = state.libraryPreferencesLoaded && !state.libraryPreferencesError;
  const disabled = !ready || mutationBlocked();
  const favorites = new Set(state.libraryPreferences.favorites);
  for (const game of games) {
    const display = gameLibrarySettings(state.libraryPreferences, game.id);
    const showThumbnail = ready && !display.hideThumbnail;
    const displayName = game.title && game.title !== game.name ? `${game.title} — ${game.name}` : game.name;
    let entry = previous?.rows.get(game.id);
    if (!entry || entry.displayName !== displayName || entry.showThumbnail !== showThumbnail ||
        previous.locale !== list.locale || entry.game.path !== game.path) {
      entry = createRow(game, displayName, showThumbnail);
    }
    entry.game = game;
    entry.select = onSelectGame;
    entry.index = rows.size;
    updateRow(entry, game, display, duplicates, favorites.has(game.id), disabled, recordsChanged);
    rows.set(game.id, entry);
  }

  // Release only obsolete bindings. Kept rows retain their loaded image,
  // pending observer, open preview and focused action across redraws.
  for (const [id, entry] of previous?.rows ?? []) {
    if (rows.get(id) === entry) continue;
    releaseThumbnails(entry.row);
    entry.row.remove();
  }
  for (const { row, index } of rows.values()) {
    if (index === container.children.length) { container.append(row); continue; }
    const before = container.children[index];
    if (before === row) continue;
    if (row.parentNode === container && container.moveBefore) container.moveBefore(row, before);
    else container.insertBefore(row, before);
  }

  if (state.games.length === 0) {
    const emptyCard = el('div', 'empty-library');
    emptyCard.append(el('p', null, t('ui.status.emptyLibrary', undefined, 'No games yet — add a folder and scan.')));
    const add = el('button', 'ghost', t('ui.app.addFolder', undefined, 'Add folder'));
    add.disabled = mutationBlocked();
    add.addEventListener('click', () => window.dispatchEvent(new CustomEvent('indiedeck:add-root')));
    emptyCard.append(add);
    container.append(emptyCard);
    $('counts').textContent = '';
    restoreListFocus(container, focus);
    return;
  }

  if (games.length === 0) container.append(el('p', 'empty-library', t('ui.library.noMatches', undefined, 'No games match these filters.')));
  restoreListFocus(container, focus);
  $('counts').textContent = t('ui.app.counts', { shown: games.length, total: state.games.length }, '{shown} of {total} games');
}
