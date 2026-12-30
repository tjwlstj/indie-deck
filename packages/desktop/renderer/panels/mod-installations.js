import { el, setStatus } from '../dom.js';
import { t } from '../i18n.js';
import { api, mutationBlocked, state } from '../store.js';
import { hasConfigDraft } from './config.js';
import { gameWriteBlockKey } from '../maintenance-model.js';

const label = key => t('ui.modInstallationReview.' + key);
const actionLabel = (item, action) => action === 'finalize' && item.state === 'dll-linked' ? 'dllFinalize'
  : action === 'close' && item.state === 'vacant' ? 'vacantClose' : action;
const target = file => file.replace(/\\/g, '/').normalize('NFC').toUpperCase().replace(/\.DISABLED$/, '');

// A mod being visible in a loader directory does not establish ownership.
// Keep unrelated mods available unless the scope itself could not be read.
export function heldModInstallation(ctx, mod) {
  const review = ctx.modInstallationReview;
  return review?.status === 'unsafe' || review?.items.some(item => target(item.file) === target(mod.file));
}

export function appendInstallationReview(panel, ctx, refresh, reviewPath) {
  const { modInstallationReview: review, profile } = ctx;
  if (!review || review.status === 'clear') return;
  const card = el('section', 'mod-installation-review');
  card.setAttribute('aria-labelledby', 'modInstallationHeading');
  card.dataset.status = review.status;
  const header = el('div', 'mod-installation-header');
  const heading = el('strong', null, label('title'));
  heading.id = 'modInstallationHeading';
  const check = el('button', 'ghost', label('check'));
  check.type = 'button';
  check.disabled = mutationBlocked();
  header.append(heading, check);
  card.append(header);

  async function run(button, item, action) {
    if (button.disabled || !card.isConnected || mutationBlocked() || state.detail !== ctx || state.selected !== profile.id) return;
    if (hasConfigDraft(profile.id)) { setStatus(t('ui.fontHealth.draft'), 'warn'); return; }
    const restoreFocus = document.activeElement === button;
    for (const control of card.querySelectorAll('button')) control.disabled = true;
    let message, tone;
    if (item) {
      try {
        const result = await api.mods.resolveInstallation(profile.id, item.token, action);
        message = label(result.cancelled ? 'cancelled' : actionLabel(item, action) + '.done');
        if (!result.cancelled) tone = 'ok';
      } catch (error) {
        message = error.message;
        tone = 'err';
      }
    }
    // The main process consumes the token even after a cancellation.
    if (state.selected !== profile.id) return;
    await refresh({ keepScroll: true });
    if (state.selected !== profile.id) return;
    if (message) setStatus(message, tone);
    if (restoreFocus && document.activeElement === document.body) {
      document.querySelector('#detail .mod-installation-header button, #detail #modInstallHost, #detail #modAdd')?.focus({ preventScroll: true });
    }
  }

  check.addEventListener('click', () => run(check));
  if (review.status === 'unsafe') card.append(el('div', 'mod-review-issue', label('unsafe')));
  for (const item of review.items) {
    const row = el('div', 'mod-installation-item');
    row.dataset.state = item.state;
    const title = el('div', 'mod-installation-header');
    const host = ctx.hosts.find(host => host.loaderId === item.loaderId);
    const prefix = item.firstInstall ? label('firstInstall') + ' · ' : '';
    title.append(el('strong', null, prefix + item.name + ' · ' + (host?.name ?? item.loaderId)),
      el('span', 'mod-installation-receipt', label('receipt.' + item.receipt)));
    row.append(title, el('div', null, label(item.waitingForPublication ? 'waitingForPublication' : 'state.' + item.state)));
    const files = [['target', item.file]];
    if (!item.firstInstall && item.backup) files.push([item.backupVerified ? 'verified' : 'unverified', item.backup]);
    if ((item.state === 'linked' || item.state === 'dll-linked') && item.temporary) files.push(['temporary', item.temporary]);
    for (const [key, file] of files) {
      const line = el('div', 'mod-review-file');
      line.append(el('span', null, label(key)));
      if (file) line.append(reviewPath(file));
      row.append(line);
    }
    if (review.status === 'found' && item.token && item.actions.length && !gameWriteBlockKey(ctx)) {
      const actions = el('div', 'actions');
      for (const action of item.actions) {
        const copy = actionLabel(item, action);
        const button = el('button', 'ghost', label(copy + '.button'));
        button.type = 'button';
        button.dataset.action = action;
        button.title = label(copy + '.scope');
        button.disabled = mutationBlocked();
        button.addEventListener('click', () => run(button, item, action));
        actions.append(button);
      }
      row.append(actions);
    }
    card.append(row);
  }
  panel.append(card);
}
