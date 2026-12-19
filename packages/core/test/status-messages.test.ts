import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { createStatusMessages } from '../../desktop/renderer/status-model.js';
import { bindStatusMessages, setStatus } from '../../desktop/renderer/dom.js';
import { applyCatalog } from '../../desktop/renderer/i18n.js';

test('transient progress never obscures a warning or error, and stale timers cannot expire a newer message', () => {
  const messages = createStatusMessages();
  messages.post('Reading game folder…');
  messages.post('Ready');
  assert.deepEqual(messages.entries, []);
  const earlier = messages.post('Saved', 'ok');
  messages.post('Retry', 'warn');
  messages.post('10%');
  assert.equal(messages.current.text, 'Retry');
  messages.post('Missing file', 'err');
  messages.post('Ready');
  const newer = messages.post('Saved again', 'ok');
  messages.expire(earlier);
  assert.equal(messages.current.text, 'Missing file');
  messages.dismiss();
  assert.equal(messages.current.text, 'Saved again');
  messages.expire(newer);
  assert.equal(messages.current, null);
  assert.equal(messages.entries.length, 4);
});

test('message history is session-only, bounded, coalesced by tone and text, and filterable', () => {
  const messages = createStatusMessages();
  for (let i = 0; i < 30; i++) messages.post('Saved ' + i, 'ok');
  messages.post('Check folder', 'warn');
  messages.post('Check folder', 'err');
  messages.post('Check folder', 'err');
  assert.equal(messages.entries.length, 20);
  assert.equal(messages.entries.at(-1).text, 'Saved 12');
  assert.equal(messages.entries[0].count, 2);
  assert.equal(messages.entries[1].count, 1);
  messages.setSensitivity('important');
  messages.dismiss();
  messages.post('Copied', 'ok');
  assert.equal(messages.current, null);
  assert.deepEqual(messages.entries.map(item => item.tone), ['err', 'warn']);
  assert.equal(createStatusMessages().entries.length, 0);
  messages.clear();
  messages.setSensitivity('all');
  assert.equal(messages.hasMessages, false);
  assert.deepEqual(messages.entries, []);
  messages.post('x'.repeat(10_000), 'warn');
  assert.equal(messages.current.text.length, 1000);
});

test('the footer and message dialog use text nodes, stay translated, and preserve their controls across rebinds', () => {
  const nodes = new Map<string, any>();
  const node = () => ({
    children: [] as any[], dataset: {}, textContent: '', open: false,
    hasAttribute: () => false, removeAttribute() {},
    append(...items: any[]) { this.children.push(...items); },
    replaceChildren(...items: any[]) { this.children = items; },
    showModal() { this.open = true; }, close() { this.open = false; }, focus() {},
  });
  const html = readFileSync(new URL('../../desktop/renderer/index.html', import.meta.url), 'utf8');
  for (const [, id] of html.matchAll(/\bid="([^"]+)"/g)) nodes.set(id!, node());
  const get = (id: string) => nodes.get(id);
  (globalThis as any).document = { getElementById: get, createElement: node };
  try {
    const raw = '<img src="https://invalid.example/">';
    bindStatusMessages();
    setStatus(raw, 'err'); setStatus('Reading…'); setStatus(raw, 'err'); setStatus('Ready');
    assert.equal(get('status').textContent, raw);
    assert.equal(get('dismissStatus').hidden, false);
    get('openStatusMessages').onclick();
    const list = get('statusMessagesList');
    assert.equal(list.children.length, 1);
    assert.equal(list.children[0].children.at(-1).textContent, raw);
    assert.equal(list.children[0].children[2].textContent, '2 times');
    get('statusSensitivity').value = 'important'; get('statusSensitivity').onchange();
    applyCatalog({ locale: 'ko', catalog: { 'ui.messages.error': '오류', 'ui.messages.repeated': '{count}회' } });
    bindStatusMessages();
    assert.equal(get('statusTone').textContent, '오류');
    assert.equal(get('statusSensitivity').value, 'important');
    assert.equal(list.children[0].children[2].textContent, '2회');
    get('closeStatusMessages').onclick();
    assert.equal(get('statusMessagesDialog').open, false);
    get('dismissStatus').onclick();
    assert.equal(get('dismissStatus').hidden, true);
    get('openStatusMessages').onclick();
    get('clearStatusMessages').onclick();
    assert.equal(list.children.length, 0);
    assert.equal(get('statusMessagesEmpty').hidden, false);
    assert.equal(get('statusMessagesCount').hidden, true);
  } finally {
    applyCatalog({});
    delete (globalThis as any).document;
  }
});
