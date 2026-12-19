import assert from 'node:assert/strict';
import test from 'node:test';
import { applyCatalog } from '../../desktop/renderer/i18n.js';
import { readFileSync } from 'node:fs';

class Element {
  className = ''; dataset: Record<string, string> = {}; children: Element[] = [];
  textContent = ''; hidden = false; value?: number;
  attributes = new Map<string, string>();
  append(...items: Element[]) { this.children.push(...items); }
  addEventListener() {}
  setAttribute(key: string, value: string) { this.attributes.set(key, value); }
  removeAttribute(key: string) { if (key === 'value') delete this.value; }
  querySelector(selector: string): Element | undefined {
    if (this.className.split(' ').includes(selector.slice(1))) return this;
    for (const child of this.children) {
      const match = child.querySelector(selector);
      if (match) return match;
    }
  }
}

test('installation card reports only measured file progress and drops obsolete asset labels on phase changes', async () => {
  (globalThis as any).window = { indiedeck: {} };
  (globalThis as any).document = { createElement: () => new Element() };
  try {
    const { operationCard, updateOperationProgress } = await import('../../desktop/renderer/panels/detail.js');
    for (const locale of ['en', 'ko']) {
      const strings = JSON.parse(readFileSync(new URL('../../../locales/' + locale + '.json', import.meta.url), 'utf8')).ui.operation;
      const catalog = Object.fromEntries(Object.entries(strings).map(([key, value]) => ['ui.operation.' + key, value]));
      for (const [key, value] of Object.entries(strings.phase)) catalog['ui.operation.phase.' + key] = value;
      applyCatalog({ locale, catalog });
      const op = { requestId: 'r1', kind: 'install', phase: 'download', stepIndex: 2, stepCount: 5,
        assetId: 'Translator.zip', total: 1000, received: 999 };
      const card = operationCard(op);
      const find = (name: string) => card.querySelector('.operation-' + name);
      const update = (change: object) => updateOperationProgress(card, { ...op, ...change });
      const progress = find('progress'), log = find('log-open');
      assert.equal(progress.value, 99.9);
      assert.equal(find('percent').textContent, '99%');
      assert.equal(find('item').textContent, 'Translator.zip');
      assert.equal(find('phase').textContent, strings.phase.download);
      update({ requestId: 'older', received: 5 });
      assert.equal(progress.value, 99.9);
      update({ received: 2048, total: 0, assetId: 'Fonts.7z' });
      assert.equal(find('amount').textContent, '2.0 KiB · ' + strings.unknownSize);
      assert.equal(find('item').textContent, 'Fonts.7z');
      assert.equal(progress.value, undefined);
      assert.equal(find('percent').hidden, true);
      update({ fromCache: true });
      assert.equal(find('phase').textContent, strings.usingCache);
      assert.equal(progress.value, undefined);
      update({ phase: 'verify' });
      assert.equal(find('phase').textContent, strings.phase.verify);
      assert.equal(progress.value, undefined);
      update({ phase: 'backup' });
      assert.equal(find('phase').textContent, strings.phase.backup);
      assert.equal(find('meta').hidden, true);
      assert.equal(find('item').textContent, '');
      update({ phase: 'extract', kind: 'install-font' });
      assert.equal(find('phase').textContent, strings.writingFont);
      update({ phase: 'audit' });
      assert.equal(find('step').hidden, true);
      assert.equal(find('progress'), progress);
      assert.equal(find('log-open'), log);
    }
  } finally {
    delete (globalThis as any).window;
    delete (globalThis as any).document;
    applyCatalog({});
  }
});
