import { $, el } from '../dom.js';
import { t } from '../i18n.js';
import { api, mutationBlocked, state } from '../store.js';
import { previewServiceCheck, revokeServiceCheck } from './local-service.js';

const text = key => t('ui.managedService.' + key);
const states = new Set(['idle', 'starting', 'running', 'unverified', 'stopping']);
const reasons = new Set(['cancelled', 'provider', 'port', 'executable', 'model', 'unsupported',
  'stale', 'busy', 'occupied', 'unavailable', 'scan', 'failed', 'ownership', 'timeout']);
const reason = reply => reasons.has(reply?.reason) ? reply.reason : 'failed';
const knownProvider = id => id === 'ollama' || id === 'llama.cpp';
const portPattern = /^[1-9][0-9]{0,4}$/;
const validPort = value => portPattern.test(value) && Number(value) <= 65535;
const panel = () => $('managedServicePanel');
const inSettings = () => state.view === 'settings' && !$('settingsView').hidden;
const available = () => shown && inSettings() && panel().open && !mutationBlocked();
let bound = false;
let shown = false;
let reads = 0;
let live, request, notice, confirmation;

function release(id) {
  if (typeof id === 'string' && id) void api.managedService.release(id).catch(() => {});
}

// Preview details never enter the settings object, global messages or logs.
// Revoking a pending start only cancels preparation. It never stops a process.
function discard(message) {
  const previous = request;
  request = undefined;
  if (previous) {
    clearTimeout(previous.timer);
    release(previous.reviewId);
  }
  const plan = $('managedServicePlan');
  plan.hidden = true;
  plan.replaceChildren();
  notice = message;
}

function dismiss() {
  if (!confirmation) return;
  confirmation.close();
  confirmation.remove();
  confirmation = undefined;
}

function reset() {
  dismiss();
  discard();
  $('managedServiceProvider').value = 'ollama';
  $('managedServicePort').value = '11434';
}

function canStop() {
  return live?.state === 'running' && typeof live.sessionId === 'string' && live.sessionId &&
    knownProvider(live.provider) && live.origin && !request && available();
}

function render() {
  const owned = $('managedServiceOwned');
  const badge = $('managedServiceBadge');
  const active = live && live.state !== 'idle';
  owned.dataset.state = live?.state ?? 'loading';
  owned.hidden = badge.hidden = !active;
  badge.textContent = active ? text('badge.' + live.state) : '';
  owned.querySelector('strong').textContent = active && live.provider
    ? live.provider === 'ollama' ? 'Ollama' : 'llama.cpp' : '';
  owned.querySelector('code').textContent = active ? live.origin ?? '' : '';
  $('managedServiceStop').hidden = live?.state !== 'running' || !live.sessionId;
  $('managedServiceStop').disabled = !canStop();
  $('managedServiceInspect').hidden = $('managedServiceStop').hidden;
  $('managedServiceInspect').disabled = !canStop();
  $('managedServiceAbort').hidden = !(live?.preparing && request?.phase === 'starting');
  const ready = request?.phase === 'ready';
  const locked = !available() || live?.state !== 'idle' || request?.phase === 'starting' || request?.phase === 'stopping';
  $('managedServiceSetup').hidden = !!active;
  $('managedServiceProvider').disabled = $('managedServicePort').disabled = locked;
  $('managedServicePreview').disabled = locked || !!request || !validPort($('managedServicePort').value);
  $('managedServicePreview').hidden = ready;
  $('managedServiceStart').hidden = !ready;
  $('managedServiceStart').disabled = !ready || locked;
  $('managedServiceCancel').hidden = !(ready || request?.phase === 'picking');
  $('managedServiceRefresh').hidden = !!request || !(notice === 'unavailable' || live?.state === 'unverified' ||
    notice === 'timeout' || notice === 'ownership');
  const key = live?.state === 'unverified' ? 'unverified' : (notice ?? request?.phase ?? live?.state ?? 'loading');
  const status = $('managedServiceStatus');
  status.dataset.state = key;
  status.dataset.warning = String(reasons.has(key) && key !== 'cancelled' || key === 'unverified');
  status.textContent = text('status.' + (key === 'idle' && $('managedServiceProvider').value === 'llama.cpp' ? 'llama' : key));
  $('managedServicePort').setAttribute('aria-invalid', String(key === 'port'));
}

function validSnapshot(snapshot) {
  return states.has(snapshot?.state) && Number.isSafeInteger(snapshot.revision) && snapshot.revision >= 0 &&
    (snapshot.provider === undefined || knownProvider(snapshot.provider)) &&
    (snapshot.origin === undefined || (typeof snapshot.origin === 'string' &&
      /^http:\/\/127\.0\.0\.1:[1-9]\d{0,4}$/.test(snapshot.origin)));
}

function accept(snapshot) {
  if (!shown || !inSettings() || !validSnapshot(snapshot) || (live && snapshot.revision <= live.revision)) return;
  if (confirmation) dismiss();
  // Preparation can return to idle without ever creating a process.
  const previousServer = ['running', 'unverified', 'stopping'].includes(live?.state);
  notice = previousServer && snapshot.state === 'idle' ? 'stopped' : undefined;
  if (live?.sessionId !== snapshot.sessionId) revokeServiceCheck(live?.sessionId);
  live = snapshot;
  if (request?.phase === 'picking' || request?.phase === 'ready') discard();
  render();
}

async function refresh() {
  const token = ++reads;
  const previous = live;
  let snapshot;
  try { snapshot = await api.managedService.status(); }
  catch { /* IPC error details can contain file paths. */ }
  if (!shown || !inSettings() || token !== reads) return;
  if (!validSnapshot(snapshot)) {
    if (live !== previous) return;
    dismiss();
    discard('unavailable');
    revokeServiceCheck(live?.sessionId);
    live = undefined;
    render();
    return;
  }
  if (snapshot.revision === live?.revision && ['timeout', 'ownership', 'unavailable'].includes(notice)) {
    notice = undefined;
    render();
  }
  accept(snapshot);
}

function validPlan(plan, chosen) {
  const path = value => typeof value === 'string' && !!value;
  return plan?.provider === chosen.provider && plan.port === Number(chosen.port) &&
    plan.origin === 'http://127.0.0.1:' + chosen.port && path(plan.executable) && path(plan.cwd) &&
    (chosen.provider === 'llama.cpp' ? path(plan.model) : plan.model === undefined) &&
    Array.isArray(plan.args) && plan.args.length && plan.args.every(path) &&
    plan.env && typeof plan.env === 'object' && !Array.isArray(plan.env) &&
    Object.values(plan.env).every(value => typeof value === 'string');
}

function showPlan(plan) {
  const node = $('managedServicePlan');
  const list = el('dl');
  function row(key, values) {
    const value = el('dd');
    value.dir = 'ltr';
    for (const item of values) value.append(el('code', null, item));
    list.append(el('dt', null, text(key)), value);
  }
  row('address', [plan.origin]);
  row('executable', [plan.executable]);
  if (plan.model) row('model', [plan.model]);
  row('directory', [plan.cwd]);
  row('arguments', plan.args);
  const env = Object.entries(plan.env).map(([name, value]) => name + '=' + value);
  row('environment', env.length ? env : [text('none')]);
  node.replaceChildren(list, el('p', 'managed-trust', text('trust')), el('p', null, text('privacy')));
  node.hidden = false;
}

function current(chosen) {
  return available() && request === chosen && live?.state === 'idle' &&
    $('managedServiceProvider').value === chosen.provider && $('managedServicePort').value === chosen.port;
}

async function preview() {
  if (!available() || request || live?.state !== 'idle') return;
  const provider = $('managedServiceProvider').value;
  const port = $('managedServicePort').value;
  if (!knownProvider(provider) || !validPort(port)) {
    discard(knownProvider(provider) ? 'port' : 'provider');
    render();
    $('managedServicePort').focus();
    return;
  }
  notice = undefined;
  const chosen = request = { phase: 'picking', provider, port };
  render();
  let reply;
  try { reply = await api.managedService.choose(provider, port); }
  catch { /* Display only known labels. */ }
  if (!current(chosen) || reply?.ok !== true || typeof reply.reviewId !== 'string' || !reply.reviewId ||
      !validPlan(reply.plan, chosen)) {
    release(reply?.reviewId);
    if (request === chosen) {
      discard(current(chosen) ? reason(reply) : 'stale');
      render();
    }
    return;
  }
  chosen.phase = 'ready';
  chosen.reviewId = reply.reviewId;
  chosen.timer = setTimeout(() => {
    if (request === chosen && chosen.phase === 'ready') {
      discard('stale');
      render();
    }
  }, 300000);
  showPlan(reply.plan);
  render();
  // Focus a non-destructive action after the native picker closes.
  $('managedServiceCancel').focus({ preventScroll: true });
  $('managedServicePlan').scrollIntoView({ block: 'nearest' });
}

async function perform(operation) {
  render();
  let result;
  try {
    result = operation.phase === 'starting'
      ? await api.managedService.launch(operation.reviewId)
      : await api.managedService.stop(operation.sessionId);
  } catch { /* Errors are mapped below. */ }
  if (request !== operation) return;
  await refresh();
  if (request !== operation) return;
  request = undefined;
  if (!result?.ok) {
    // A busy IPC gate may reject before main consumes the single-use review.
    release(operation.reviewId);
    notice = reason(result);
  }
  render();
}

function start() {
  if (request?.phase !== 'ready') return;
  if (!current(request)) { discard('stale'); render(); return; }
  clearTimeout(request.timer);
  request.phase = 'starting';
  $('managedServicePlan').hidden = true;
  $('managedServicePlan').replaceChildren();
  void perform(request);
}

function confirmStop() {
  if (!canStop() || confirmation) return;
  const target = live;
  const dialog = confirmation = el('dialog', 'managed-service-confirm');
  dialog.id = 'managedServiceConfirm';
  const heading = el('h2', null, text('stopTitle'));
  heading.id = 'managedServiceHeading';
  dialog.setAttribute('aria-labelledby', heading.id);
  const keep = el('button', 'ghost', text('keep'));
  keep.id = 'managedServiceKeep';
  keep.addEventListener('click', dismiss);
  const apply = el('button', 'primary', text('apply'));
  apply.id = 'managedServiceApply';
  apply.addEventListener('click', () => {
    if (!dialog.open || confirmation !== dialog || live !== target || !canStop()) return;
    dismiss();
    notice = undefined;
    request = { phase: 'stopping', sessionId: target.sessionId };
    void perform(request);
  });
  const actions = el('div', 'settings-save');
  actions.append(keep, apply);
  dialog.append(heading, el('code', null, target.provider + ' · ' + target.origin),
    el('p', null, text('stopImpact')), actions);
  dialog.addEventListener('close', () => {
    if (confirmation === dialog) confirmation = undefined;
    dialog.remove();
  }, { once: true });
  document.body.append(dialog);
  dialog.showModal();
  keep.focus();
}

function leave() {
  shown = false;
  ++reads;
  live = undefined;
  reset();
  panel().open = false;
  render();
}

function bind() {
  bound = true;
  panel().hidden = false;
  panel().addEventListener('toggle', () => {
    if (!panel().open) reset();
    else if (shown) void refresh();
    render();
  });
  $('managedServiceProvider').addEventListener('change', event => {
    $('managedServicePort').value = event.target.value === 'ollama' ? '11434' : '9931';
    discard();
    render();
  });
  const port = $('managedServicePort');
  port.addEventListener('input', () => {
    if (!/^\d{0,5}$/.test(port.value)) port.value = '';
    discard(validPort(port.value) ? undefined : 'port');
    render();
  });
  $('managedServicePreview').addEventListener('click', preview);
  $('managedServiceStart').addEventListener('click', start);
  $('managedServiceCancel').addEventListener('click', () => {
    if (!['ready', 'picking'].includes(request?.phase)) return;
    discard('cancelled');
    render();
    $('managedServicePreview').focus();
  });
  $('managedServiceStop').addEventListener('click', confirmStop);
  $('managedServiceInspect').addEventListener('click', () => {
    if (canStop()) previewServiceCheck(live);
  });
  $('managedServiceAbort').addEventListener('click', () => {
    if (live?.preparing && request?.phase === 'starting') release(request.reviewId);
  });
  $('managedServiceRefresh').addEventListener('click', () => void refresh());
  const unsubscribe = api.managedService.onStatus(accept);
  window.addEventListener('pagehide', () => { leave(); unsubscribe(); }, { once: true });
  const observer = new MutationObserver(changes => {
    if (changes.some(change => change.attributeName === 'lang')) {
      dismiss();
      if (request?.phase === 'ready' || request?.phase === 'picking') discard();
    }
    syncManagedService();
  });
  observer.observe($('settingsView'), { attributes: true, attributeFilter: ['hidden'] });
  observer.observe(document.documentElement, { attributes: true, attributeFilter: ['lang'] });
}

export function syncManagedService() {
  if (!api?.managedService || !panel()) return;
  if (!bound) bind();
  if (!inSettings()) {
    if (shown) leave();
    return;
  }
  if (!shown) {
    shown = true;
    void refresh();
  }
  if (mutationBlocked()) {
    dismiss();
    // The approved start can itself trigger a Defender scan. Locks prevent
    // new approvals without revoking the operation that caused the lock.
    if (request?.phase === 'ready' || request?.phase === 'picking') discard('busy');
  }
  render();
}
