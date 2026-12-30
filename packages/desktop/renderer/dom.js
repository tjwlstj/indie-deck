/** Tiny DOM helpers. Deliberately not a framework. */

import { currentLocale, t } from './i18n.js';
import { createStatusMessages } from './status-model.js';

export const $ = (id) => document.getElementById(id);

export function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

export function clear(node) {
  node.replaceChildren();
  return node;
}

const messages = createStatusMessages();
let successTimer;
function toneLabel(tone) {
  return tone === 'err' ? t('ui.messages.error', undefined, 'Error')
    : tone === 'warn' ? t('ui.messages.warning', undefined, 'Warning')
    : t('ui.messages.success', undefined, 'Done');
}

function paintStatus() {
  const node = $('status');
  const current = messages.current, tone = current?.tone;
  const text = current?.text ?? (messages.sensitivity === 'important'
    ? t('ui.messages.important', undefined, 'Warnings and errors only')
    : t('ui.app.ready', undefined, 'Ready'));
  if (node.textContent !== text) node.textContent = text;
  node.title = text;
  const label = $('statusTone');
  if (label) {
    label.hidden = !tone;
    label.textContent = tone ? toneLabel(tone) : '';
    label.dataset.tone = tone ?? '';
    $('dismissStatus').hidden = tone !== 'err' && tone !== 'warn';
  }
}

function paintHistory() {
  const dialog = $('statusMessagesDialog');
  if (!dialog) return;
  const entries = messages.entries;
  const count = $('statusMessagesCount');
  count.hidden = !entries.length;
  count.textContent = String(entries.length);
  if (!dialog.open) return;
  $('statusMessagesEmpty').hidden = entries.length > 0;
  $('clearStatusMessages').disabled = !messages.hasMessages;
  const clock = new Intl.DateTimeFormat(currentLocale(), { hour: '2-digit', minute: '2-digit', second: '2-digit' });
  $('statusMessagesList').replaceChildren(...entries.map(entry => {
    const row = el('li');
    const label = el('strong', 'status-tone', toneLabel(entry.tone));
    label.dataset.tone = entry.tone;
    const time = el('time', null, clock.format(entry.time));
    time.dateTime = new Date(entry.time).toISOString();
    row.append(label, time);
    if (entry.count > 1) row.append(el('span', 'message-repeat', t('ui.messages.repeated', { count: entry.count }, '{count} times')));
    row.append(el('p', null, entry.text));
    return row;
  }));
}

/** Called after translating static controls, including on language changes. */
export function bindStatusMessages() {
  const dialog = $('statusMessagesDialog'), opener = $('openStatusMessages'), mode = $('statusSensitivity');
  mode.value = messages.sensitivity;
  mode.onchange = () => { messages.setSensitivity(mode.value); paintStatus(); paintHistory(); };
  opener.onclick = () => {
    dialog.showModal();
    paintHistory();
    $('closeStatusMessages').focus({ preventScroll: true });
  };
  $('closeStatusMessages').onclick = () => dialog.close();
  dialog.onclose = () => { if (!dialog.open) clear($('statusMessagesList')); };
  $('clearStatusMessages').onclick = () => {
    messages.clear(); paintStatus(); paintHistory();
    $('closeStatusMessages').focus();
  };
  $('dismissStatus').onclick = () => {
    messages.dismiss(); paintStatus(); opener.focus({ preventScroll: true });
  };
  if (!$('status').hasAttribute('data-i18n')) paintStatus();
  paintHistory();
}

/** Untyped status is ephemeral. New progress cannot cover an alert and a
 * timer from an earlier success cannot erase a later message. */
export function setStatus(text, tone) {
  const node = $('status');
  if (!node) return;
  node.removeAttribute('data-i18n');
  const previous = messages.current;
  const entry = messages.post(String(text ?? ''), tone);
  if (entry) paintHistory();
  if (!entry && previous && previous === messages.current) return;
  paintStatus();
  clearTimeout(successTimer);
  if (entry?.tone === 'ok' && $('statusTone')) {
    successTimer = setTimeout(() => {
      const visible = messages.current === entry;
      messages.expire(entry);
      if (visible && node.isConnected) paintStatus();
    }, 4000);
  }
}

export function severityTone(severity) {
  if (severity === 'block' || severity === 'error') return 'err';
  if (severity === 'warn') return 'warn';
  return 'info';
}

export function severityMark(severity) {
  if (severity === 'block' || severity === 'error') return '×';
  if (severity === 'warn') return '!';
  return '•';
}
