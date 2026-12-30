import { el } from '../dom.js';
import { currentLocale, t } from '../i18n.js';
import { api, mutationBlocked, state } from '../store.js';

const text = (key, params) => t('ui.ocr.' + key, params);
const tools = new Map([['mort', 'MORT'], ['lunatranslator', 'LunaTranslator']]);
const phases = new Set(['idle', 'starting', 'running', 'unverified', 'stopping']);
const failures = new Set(['busy', 'cancelled', 'stale', 'failed', 'scan', 'executable', 'provider',
  'unsupported', 'unavailable', 'ownership', 'timeout', 'storage', 'unlinked']);
const reason = reply => failures.has(reply?.reason) ? reply.reason : 'failed';
const nonempty = value => typeof value === 'string' && value.length > 0;
const validLink = link => tools.has(link?.provider) && nonempty(link.executable);

function validReview(reply, expected) {
  const plan = reply?.plan;
  return reply?.ok === true && nonempty(reply.reviewId) && validLink(plan) &&
    plan.scope === 'indiedeck' && plan.externalAccess === 'independent' && plan.recognition === 'unverified' &&
    plan.provider === expected && nonempty(plan.cwd) && Array.isArray(plan.args) && !plan.args.length &&
    ['screen', 'clipboard', 'network'].every(key => plan.capabilities?.[key] === false);
}

// Paths stay inside this detail view. Never propagate raw IPC errors to the
// global notification history or treat a renderer-supplied path as authority.
function release(id) {
  if (nonempty(id)) void api.ocr.release(id).catch(() => {});
}

function button(id, label, click, primary = false) {
  const node = el('button', primary ? 'primary' : 'ghost', text(label));
  node.id = 'ocr' + id;
  node.addEventListener('click', click);
  return node;
}

function pathLabel(value) {
  const node = el('code', null, value);
  node.dir = 'ltr';
  return node;
}

let mounted;

export function resetOcrPanel() {
  mounted?.dispose();
  mounted = undefined;
}

export function syncOcrControls() {
  mounted?.sync();
}

export function renderOcrPanel(panel, ctx) {
  if (!api?.ocr || state.view !== 'library') return;
  const gameId = ctx.profile.id;
  if (mounted?.gameId !== gameId || mounted?.locale !== currentLocale()) resetOcrPanel();
  mounted ??= createPanel(gameId);
  // Same-game redraws (including scanner events) should not hide a running
  // process or throw away the cancellation button during preparation.
  panel.append(mounted.root);
  mounted.sync();
}

function createPanel(gameId) {
  const root = el('details', 'ocr-panel');
  root.id = 'ocrPanel';
  const summary = el('summary', null, text('title'));
  const badge = el('span', 'ocr-badge', text('optional'));
  summary.append(badge);
  const body = el('div', 'ocr-body');
  const status = el('p');
  status.id = 'ocrStatus';
  status.setAttribute('role', 'status');
  status.setAttribute('aria-atomic', 'true');

  const manual = el('details');
  manual.id = 'ocrManual';
  const steps = el('ol');
  for (const step of ['open', 'privacy', 'region', 'check']) steps.append(el('li', null, text('manual.' + step)));
  manual.append(el('summary', null, text('manual.title')), steps);

  const saved = el('section', 'ocr-surface');
  saved.id = 'ocrLink';
  const linkTitle = el('strong');
  const linkPath = pathLabel('');
  const linkActions = el('div', 'ocr-row');
  const preview = button('Preview', 'preview', () => inspect(true), true);
  const clear = button('Clear', 'clear', () => confirm('clear'));
  linkActions.append(preview, clear);
  saved.append(linkTitle, linkPath, linkActions);
  const setup = el('div', 'ocr-row');
  const provider = el('select');
  provider.id = 'ocrProvider';
  const caption = el('label', null, text('provider'));
  caption.htmlFor = provider.id;
  for (const [id, name] of tools) provider.add(new Option(name, id));
  const choose = button('Choose', 'choose', () => inspect(false));
  setup.append(caption, provider, choose);

  const plan = el('section', 'ocr-surface');
  plan.id = 'ocrPlan';
  const actions = el('div', 'ocr-row ocr-actions');
  const cancel = button('Cancel', 'cancel', () => {
    if (request?.phase !== 'ready' && request?.phase !== 'picking') return;
    const previous = request.saved ? preview : choose;
    discard('cancelled');
    sync();
    previous.focus();
  });
  const save = button('Save', 'save', () => approve('save'));
  const launch = button('Launch', 'launch', () => approve('launch'), true);
  actions.append(cancel, save, launch);
  const owned = el('section', 'ocr-row ocr-surface');
  owned.id = 'ocrOwned';
  const ownerName = el('strong');
  const stop = button('Stop', 'stop', () => confirm('stop'));
  const abort = button('Abort', 'abort', () => {
    if (current() && live?.preparing && request?.phase === 'starting') release(request.reviewId);
  });
  owned.append(ownerName, abort, stop);
  const refresh = button('Refresh', 'refresh', () => read());
  body.append(status, saved, setup, plan, actions, owned, refresh, manual);
  root.append(summary, body);

  let binding, live, request, dialog, notice, unsubscribe;
  const current = () => mounted?.root === root && root.isConnected && root.open &&
    state.view === 'library' && state.selected === gameId && state.detail?.profile?.id === gameId;
  const available = () => current() && !mutationBlocked();
  const idle = () => available() && live?.state === 'idle' && !!binding;
  const canStop = () => available() && !request && live?.state === 'running' &&
    live.gameId === gameId && nonempty(live.sessionId);

  function dismiss() {
    if (!dialog) return;
    const previous = dialog;
    dialog = undefined;
    previous.close();
    previous.remove();
  }

  function discard(message) {
    dismiss();
    clearTimeout(request?.timer);
    release(request?.reviewId);
    request = undefined;
    notice = message;
    plan.replaceChildren();
  }

  function updateBadge() {
    const active = live && live.state !== 'idle';
    const label = active ? text('badge.' + live.state) : tools.get(binding?.link?.provider) ?? text('optional');
    if (badge.textContent !== label) badge.textContent = label;
    badge.dataset.state = active ? live.state : 'idle';
  }

  function sync() {
    if (!current()) return;
    if (mutationBlocked()) {
      dismiss();
      if (['picking', 'ready'].includes(request?.phase)) discard('busy');
    }
    const active = live && live.state !== 'idle';
    const other = active && live.gameId !== gameId;
    const linked = binding?.link;
    const ready = request?.phase === 'ready';
    const picking = request?.phase === 'picking';
    const locked = !idle() || !!request;
    saved.hidden = !linked || active || ready || picking;
    preview.disabled = clear.disabled = locked || saved.hidden;
    setup.hidden = !!active || ready || picking;
    choose.disabled = provider.disabled = locked;
    plan.hidden = !ready;
    actions.hidden = !ready && !picking;
    save.hidden = !ready || request.saved;
    launch.hidden = !ready;
    save.disabled = launch.disabled = !ready || !idle();
    owned.hidden = !active;
    ownerName.textContent = active ? tools.get(live.provider) : '';
    stop.hidden = other || live?.state !== 'running' || !live.sessionId;
    stop.disabled = !canStop();
    abort.hidden = other || !live?.preparing || request?.phase !== 'starting';
    const key = other ? 'other' : notice ?? (active ? live.state : request?.phase ?? 'idle');
    if (status.dataset.state !== key) {
      status.dataset.state = key;
      status.dataset.warning = String((failures.has(key) && key !== 'cancelled') || key === 'unverified');
      status.textContent = text('status.' + key);
    }
    updateBadge();
    refresh.hidden = !!request || !(failures.has(key) && key !== 'cancelled' || key === 'unverified');
    refresh.disabled = !available();
  }

  function accept(snapshot) {
    if (mounted?.root !== root || !phases.has(snapshot?.state) || !Number.isSafeInteger(snapshot.revision) ||
        snapshot.revision < 0 || (live && snapshot.revision <= live.revision) ||
        (snapshot.state !== 'idle' && (!tools.has(snapshot.provider) || !nonempty(snapshot.gameId)))) return;
    // A collapsed summary can still show the tool's lifecycle. It must never
    // keep a stale running indicator or reopen a dismissed review.
    if (!current()) {
      live = snapshot;
      updateBadge();
      return;
    }
    dismiss();
    if (['ready', 'picking'].includes(request?.phase)) discard();
    const ended = live?.gameId === gameId && ['running', 'stopping', 'unverified'].includes(live.state);
    notice = snapshot.state === 'idle'
      ? (!binding && !request ? 'storage' : ended ? 'stopped' : undefined) : undefined;
    live = snapshot;
    sync();
  }

  async function read(message) {
    if (!current() || request) return;
    binding = notice = undefined;
    linkPath.textContent = linkTitle.textContent = '';
    const reading = request = { phase: 'loading' };
    const previous = live;
    sync();
    const [reply, snapshot] = await Promise.all([
      api.ocr.link(gameId).catch(() => undefined), api.ocr.status().catch(() => undefined),
    ]);
    if (!current() || request !== reading) return;
    accept(snapshot);
    request = undefined;
    if (!snapshot && live === previous) live = undefined;
    if (reply?.ok && nonempty(reply.revision) && (reply.link === null || validLink(reply.link))) {
      binding = reply;
      if (reply.link) {
        provider.value = reply.link.provider;
        linkTitle.textContent = text('linked', { tool: tools.get(reply.link.provider) });
        linkPath.textContent = reply.link.executable;
      }
    }
    notice = !live ? 'unavailable' : !binding ? reason(reply) : message ?? notice;
    sync();
  }

  async function inspect(useSaved) {
    if (!idle() || request || (useSaved && !binding.link)) return;
    const expected = useSaved ? binding.link.provider : provider.value;
    const pending = request = { phase: 'picking', saved: useSaved };
    notice = undefined;
    sync();
    let reply;
    try {
      reply = useSaved ? await api.ocr.preview(gameId, binding.revision)
        : await api.ocr.choose(gameId, expected, binding.revision);
    } catch { /* Generic local failure below. */ }
    if (request !== pending || !idle() || !validReview(reply, expected) || reply.saved !== useSaved ||
        (useSaved && reply.plan.executable !== binding.link.executable)) {
      release(reply?.reviewId);
      if (request === pending) {
        discard(!idle() || reply?.ok ? 'stale' : reason(reply));
        sync();
      }
      return;
    }
    pending.reviewId = reply.reviewId;
    pending.phase = 'ready';
    pending.timer = setTimeout(() => {
      if (request === pending) { discard('stale'); sync(); }
    }, 300000);
    const info = el('dl');
    for (const key of ['executable', 'cwd']) {
      const value = el('dd');
      value.append(pathLabel(reply.plan[key]));
      info.append(el('dt', null, text(key)), value);
    }
    plan.replaceChildren(el('strong', null, text('review', { tool: tools.get(expected) })), info,
      el('p', null, text('privacy')), el('p', 'ocr-warning', text('external')));
    if (!useSaved) plan.append(el('p', null, text(binding.link ? 'replaceHint' : 'saveHint')));
    sync();
    cancel.focus({ preventScroll: true });
    actions.scrollIntoView({ block: 'nearest' });
  }

  function approve(action) {
    if (request?.phase !== 'ready' || !idle() || action === 'save' && request.saved) return;
    clearTimeout(request.timer);
    request.phase = action === 'save' ? 'saving' : 'starting';
    plan.replaceChildren();
    void perform(action, request);
  }

  async function perform(action, pending) {
    notice = undefined;
    sync();
    let result;
    try {
      if (action === 'stop') result = await api.ocr.stop(pending.sessionId);
      else if (action === 'clear') result = await api.ocr.clear(gameId, pending.revision);
      else result = await api.ocr[action](gameId, pending.reviewId);
    } catch { /* A rejected IPC call must not leak a raw exception. */ }
    if (request !== pending || !current()) return;
    if (!result?.ok) release(pending.reviewId);
    request = undefined;
    const outcome = { save: 'saved', clear: 'cleared', stop: 'stopped', launch: undefined };
    await read(result?.ok ? outcome[action] : reason(result));
  }

  function confirm(action) {
    const stopping = action === 'stop';
    const allowed = () => stopping ? canStop() : idle() && !request && !!binding.link;
    if (dialog || !allowed()) return;
    const target = stopping ? live : binding;
    const modal = dialog = el('dialog', 'ocr-confirm');
    modal.id = 'ocrConfirm';
    const title = el('h2', null, text(action + 'Title', {
      tool: tools.get(stopping ? target.provider : target.link.provider),
    }));
    title.id = 'ocrConfirmTitle';
    modal.setAttribute('aria-labelledby', title.id);
    const row = el('div', 'ocr-row ocr-actions');
    const keep = button('Keep', 'cancel', dismiss);
    keep.autofocus = true;
    row.append(keep, button('Apply', action + 'Apply', () => {
      if (!modal.open || dialog !== modal || !allowed() || (stopping ? live : binding) !== target) return;
      dismiss();
      request = stopping ? { phase: 'stopping', sessionId: target.sessionId }
        : { phase: 'clearing', revision: target.revision };
      void perform(action, request);
    }, true));
    modal.append(title, el('p', null, text(action + 'Impact')), row);
    modal.addEventListener('close', () => {
      if (dialog === modal) dialog = undefined;
      modal.remove();
    }, { once: true });
    document.body.append(modal);
    modal.showModal();
    keep.focus();
  }

  function collapse() {
    discard();
    binding = undefined;
    linkTitle.textContent = linkPath.textContent = '';
    provider.value = 'mort';
    updateBadge();
  }

  function leave() {
    unsubscribe?.();
    unsubscribe = undefined;
    live = undefined;
    collapse();
  }

  // A quick close and reopen can coalesce into a single toggle. Always
  // discard the first review before accepting results for the second view.
  const observer = new MutationObserver(() => {
    collapse();
    if (current()) {
      unsubscribe ??= api.ocr.onStatus(accept);
      void read();
    }
  });
  observer.observe(root, { attributes: true, attributeFilter: ['open'] });
  window.addEventListener('pagehide', leave);
  return {
    gameId, root, locale: currentLocale(), sync,
    dispose() {
      observer.disconnect();
      window.removeEventListener('pagehide', leave);
      leave();
    },
  };
}
