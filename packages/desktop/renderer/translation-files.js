import { el } from './dom.js';
import { t } from './i18n.js';
import { api, state } from './store.js';

export function appendTranslationFilesButton(actions, { profile, translationFiles }) {
  if (!translationFiles || translationFiles.reason === 'unsupported') return;
  const button = el('button', 'ghost', t('ui.translationFiles.title'));
  button.id = 'translationFilesButton';
  button.setAttribute('aria-haspopup', 'dialog');
  button.addEventListener('click', () => openTranslationFilesDialog(profile.id));
  actions.append(button);
}

function openTranslationFilesDialog(gameId) {
  if (gameId !== state.selected) return;
  document.getElementById('translationFilesDialog')?.remove();
  const dialog = el('dialog', 'maintenance-confirm translation-files-dialog');
  dialog.id = 'translationFilesDialog';
  const title = el('h2', null, t('ui.translationFiles.title'));
  title.id = 'translationFilesTitle';
  dialog.setAttribute('aria-labelledby', title.id);
  const body = el('div');
  const actions = el('div', 'actions');
  const status = el('p', 'file-status');
  status.setAttribute('role', 'status');
  const refresh = el('button', 'ghost', t('ui.translationFiles.refresh'));
  refresh.addEventListener('click', () => void reload());
  const close = el('button', 'ghost', t('ui.operation.dismiss', undefined, 'Close'));
  close.addEventListener('click', () => dialog.close());
  dialog.append(title, body, status, actions);
  dialog.addEventListener('close', () => dialog.remove(), { once: true });
  document.body.append(dialog);
  dialog.showModal();

  function addAction(target, label) {
    const button = el('button', actions.childElementCount ? 'ghost' : 'primary', t(label));
    button.dataset.translationTarget = target;
    button.addEventListener('click', async () => {
      if (gameId !== state.selected || button.disabled) return;
      for (const action of actions.children) action.disabled = action !== close;
      try {
        await api.game.openTranslationFiles(gameId, target);
        if (dialog.open) dialog.close();
      } catch (err) {
        if (dialog.open) await reload(err?.message || t('ui.translationFiles.unavailable'));
      }
    });
    actions.append(button);
  }

  function renderInfo(info) {
    if (info.reason) {
      const reasonKey = info.reason === 'unsafe' || info.reason === 'ambiguous' ? info.reason : 'unavailable';
      body.append(el('p', 'file-status', t('ui.translationFiles.' + reasonKey)));
      return;
    }
    if (info.outputFile) {
      body.append(el('p', 'file-location', t('ui.translationFiles.location', { file: info.outputFile })));
    }
    if (info.generatedAvailable) addAction('generated', 'ui.translationFiles.generated');
    else if (info.outputFile) body.append(el('p', null, t('ui.translationFiles.missing')));

    if (info.folderAvailable) {
      if (!info.directoryExists && info.openFolder) {
        body.append(el('p', 'file-location', t('ui.translationFiles.parentLocation', { folder: info.openFolder })));
      }
      addAction('folder', info.directoryExists ? 'ui.translationFiles.folder' : 'ui.translationFiles.parent');
    }
    if (info.languageRoot && info.languageRoot !== info.openFolder) addAction('languages', 'ui.translationFiles.languages');
    if (info.outputFile) {
      const guidance = /\.txt$/i.test(info.outputFile) ? 'ui.translationFiles.recover' : 'ui.translationFiles.customOutput';
      body.append(el('p', null, t(guidance)));
    }
  }

  async function reload(message = '') {
    body.replaceChildren();
    actions.replaceChildren(close);
    status.textContent = t('ui.translationFiles.reading');
    status.hidden = false;
    try {
      const info = await api.game.translationFiles(gameId);
      if (!dialog.open) return;
      if (gameId !== state.selected) { dialog.close(); return; }
      actions.replaceChildren();
      renderInfo(info);
      if (!info.generatedAvailable || message) actions.append(refresh);
    } catch (err) {
      if (!dialog.open) return;
      message = err?.message || t('ui.translationFiles.unavailable');
      actions.replaceChildren(refresh);
    }
    refresh.disabled = false;
    actions.append(close);
    status.textContent = message;
    status.hidden = !message;
  }
  void reload();
}
