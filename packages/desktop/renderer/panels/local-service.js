import { $ } from '../dom.js';
import { t } from '../i18n.js';
import { api, mutationBlocked, state } from '../store.js';

// Keep addresses and approvals in this view only. Changing any field revokes
// the current review, including previews that have not yet returned from main.
const statuses = new Set(['compatible', 'empty', 'loading', 'auth', 'redirect', 'unexpected',
  'unreachable', 'timeout', 'cancelled', 'large', 'stale', 'busy']);
let active;
let bound = false;

function release(id) {
  if (typeof id === 'string' && id) void api.localService.release(id).catch(() => {});
}

function showStatus(key, count) {
  const node = $('localServiceStatus');
  node.dataset.state = key;
  node.textContent = t('ui.localService.' + key);
  if (key === 'compatible' && Number.isSafeInteger(count) && count >= 0) {
    node.textContent += ' ' + t('ui.localService.modelCount', { count });
  }
}

function buttons() {
  const ready = active?.phase === 'ready';
  const check = $('localServiceCheck');
  $('localServicePreview').disabled = mutationBlocked() || !!active;
  check.hidden = !ready;
  check.disabled = !ready || mutationBlocked();
  $('localServiceCancel').hidden = !active;
}

function invalidate(status = 'idle') {
  const previous = active;
  active = undefined;
  release(previous?.id);
  $('localServicePlan').hidden = true;
  $('localServicePlan').querySelector('code').textContent = '';
  $('localServicePort').setAttribute('aria-invalid', String(status === 'address'));
  buttons();
  showStatus(status);
}

export function resetLocalService() {
  if (!bound) return;
  $('localServiceProvider').value = 'ollama';
  $('localServiceHost').value = '127.0.0.1';
  $('localServicePort').value = '11434';
  invalidate();
}

export function syncLocalService() {
  if (!bound) return;
  if (active && mutationBlocked()) invalidate('busy');
  else buttons();
}

function target() {
  const provider = $('localServiceProvider').value;
  const host = $('localServiceHost').value;
  const port = $('localServicePort').value;
  if (!['ollama', 'llama.cpp'].includes(provider) || !['127.0.0.1', '[::1]', 'localhost'].includes(host) ||
      !/^[1-9][0-9]{0,4}$/.test(port) || Number(port) > 65535) return;
  return { provider, origin: 'http://' + host + ':' + port };
}

function current(request) {
  if (active !== request) return false;
  const now = target();
  if (state.view === 'settings' && !mutationBlocked() &&
      request.provider === now?.provider && request.origin === now.origin) return true;
  invalidate('stale');
  return false;
}

function verifiedPlan(plan, request) {
  const origin = request.origin.replace('localhost', '127.0.0.1');
  const path = request.provider === 'ollama' ? '/api/tags' : '/health';
  return plan?.provider === request.provider && plan.origin === origin && plan.method === 'GET' &&
    plan.path === path && plan.url === origin + path && plan.scope === 'existing-service' &&
    plan.timeoutMs === 3000 && ['sendsText', 'sendsCredentials', 'startsProcess', 'stopsProcess', 'writesConfig', 'redirects']
      .every(key => plan[key] === false);
}

// A running child can supply the address, never consent to a network request.
export function previewServiceCheck(session) {
  if (!bound || state.view !== 'settings' || mutationBlocked() || session?.state !== 'running' ||
      typeof session.sessionId !== 'string' || !session.sessionId ||
      !['ollama', 'llama.cpp'].includes(session.provider) || typeof session.origin !== 'string') return;
  const port = /^http:\/\/127\.0\.0\.1:([1-9]\d{0,4})$/.exec(session.origin)?.[1];
  if (!port || Number(port) > 65535) return;
  if (active?.phase !== 'checking') {
    invalidate();
    $('localServiceProvider').value = session.provider;
    $('localServiceHost').value = '127.0.0.1';
    $('localServicePort').value = port;
    void preview(session.sessionId);
  }
  $('localServicePanel').scrollIntoView({ block: 'nearest' });
}

export function revokeServiceCheck(id) {
  if (id && active?.sessionId === id) invalidate('stale');
}

async function preview(sessionId) {
  if (active || state.view !== 'settings' || mutationBlocked()) return;
  const address = target();
  if (!address) {
    $('localServicePort').value = '';
    invalidate('address');
    $('localServicePort').focus();
    return;
  }
  invalidate('previewing');
  const request = active = { ...address, phase: 'previewing', sessionId };
  buttons();
  try {
    const reply = await api.localService.preview(request.provider, request.origin);
    if (!current(request)) return release(reply?.reviewId);
    if (!reply?.ok || typeof reply.reviewId !== 'string' || !reply.reviewId || !verifiedPlan(reply.plan, request)) {
      release(reply?.reviewId);
      invalidate(['provider', 'address', 'busy'].includes(reply?.reason) ? reply.reason : 'unexpected');
      return;
    }
    request.id = reply.reviewId;
    request.phase = 'ready';
    const plan = $('localServicePlan');
    plan.querySelector('code').textContent = 'GET ' + reply.plan.url;
    plan.hidden = false;
    buttons();
    showStatus('ready');
  } catch {
    if (current(request)) invalidate('unexpected');
  }
}

async function check() {
  const request = active;
  if (request?.phase !== 'ready' || !current(request)) return;
  request.phase = 'checking';
  buttons();
  showStatus('checking');
  let result;
  try { result = await api.localService.check(request.id); }
  catch { /* Never display transport errors, response bodies or model names. */ }
  if (!current(request)) return;
  active = undefined;
  buttons();
  showStatus(statuses.has(result?.status) ? result.status : 'unexpected', result?.modelCount);
}

export function bindLocalService() {
  if (bound) return;
  bound = true;
  const provider = $('localServiceProvider');
  const port = $('localServicePort');
  provider.addEventListener('change', () => {
    port.value = provider.value === 'ollama' ? '11434' : '9931';
    invalidate();
  });
  $('localServiceHost').addEventListener('change', () => invalidate());
  // Reject a pasted URL or credential in full, never its first five characters.
  port.addEventListener('beforeinput', event => {
    if (event.data && !/^[0-9]{1,5}$/.test(event.data)) {
      event.preventDefault();
      port.value = '';
      invalidate('address');
    }
  });
  port.addEventListener('input', () => {
    if (/^[0-9]{0,5}$/.test(port.value)) invalidate();
    else {
      port.value = '';
      invalidate('address');
    }
  });
  $('localServicePreview').addEventListener('click', () => void preview());
  $('localServiceCheck').addEventListener('click', check);
  $('localServiceCancel').addEventListener('click', () => {
    invalidate('cancelled');
    $('localServicePreview').focus();
  });
  window.addEventListener('pagehide', resetLocalService);
  resetLocalService();
}
