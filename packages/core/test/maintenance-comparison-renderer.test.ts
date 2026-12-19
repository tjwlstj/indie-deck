import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { applyCatalog } from '../../desktop/renderer/i18n.js';

class NodeStub {
  className = '';
  textContent = '';
  dataset: Record<string, string> = {};
  children: NodeStub[] = [];
  get childElementCount() { return this.children.length; }
  append(...items: NodeStub[]) { this.children.push(...items); }
  setAttribute() {}
  addEventListener() {}
  all(): NodeStub[] { return [this, ...this.children.flatMap((node) => node.all())]; }
  text() { return this.all().map((node) => node.textContent).join(' '); }
  find(name: string) { return this.all().filter((node) => node.className.split(' ').includes(name)); }
}

Object.assign(globalThis, { window: { indiedeck: {} }, document: { createElement: () => new NodeStub() } });
const { renderTranslatorMaintenance, renderOptionComparison } = await import('../../desktop/renderer/panels/maintenance.js');
const common = { category: 'basic', status: 'unmapped', currentPresent: true, targetDefault: 'en' };
const report = {
  available: true, currentVersion: { version: '5.6.1', confidence: 'verified' }, targetVersion: '5.6.1',
  rows: [{ ...common, id: 'xunity.targetLanguage', currentValue: 'ko' }, { ...common, id: 'other', currentValue: 'en' }],
};

for (const locale of ['ko', 'en']) test(`maintenance panel condenses versions and flags in ${locale}`, () => {
  const { ui } = JSON.parse(readFileSync(new URL(`../../../locales/${locale}.json`, import.meta.url), 'utf8'));
  const catalog: Record<string, string> = {};
  for (const group of ['configComparison', 'maintenance']) {
    for (const [key, value] of Object.entries(ui[group])) if (typeof value === 'string') catalog[`ui.${group}.${key}`] = value;
  }
  applyCatalog({ catalog, locale });
  const panel = new NodeStub();
  renderTranslatorMaintenance(panel, { profile: { engineId: 'unity' }, translatorMaintenance: {
    supported: true, currentVersions: ['5.6.1.0'], targetVersion: '5.6.1', optionComparison: report, blockedReason: 'blocked',
  } });
  assert.equal(panel.text().split('5.6.1').length, 2);
  assert.ok(panel.text().includes(ui.configComparison.sameVersion.replace('{version}', '5.6.1')));
  assert.ok(panel.text().includes(ui.configComparison.unmappedCount.replace('{count}', '2')));
  assert.equal(panel.find('comparison-marker').length, 0);
  assert.ok(panel.text().includes(ui.maintenance.preserve));
  assert.ok(panel.text().includes('INI'));
  assert.equal(panel.find('maintenance-remove-reason')[0].textContent, 'blocked');
  assert.equal(panel.find('comparison-matching')[0].find('comparison-row')[0].dataset.optionId, 'other');
  const language = panel.find('comparison-row').find((node) => node.dataset.optionId === 'xunity.targetLanguage')!;
  assert.equal(language.find('comparison-current')[0].textContent, 'ko');
  assert.equal(language.find('comparison-target')[0].textContent, 'en');
});

test('new options and ambiguity remain visible and mixed mapping warnings identify their rows', () => {
  applyCatalog({ locale: 'en', catalog: {} });
  const card: NodeStub = renderOptionComparison({ ...report, currentVersion: { ...report.currentVersion, ambiguous: true },
    configPathChanged: true, rows: [report.rows[0], { id: 'xunity.enableUIElements', introduced: true, status: 'new-default' }] });
  assert.match(card.text(), /Multiple versions/);
  assert.equal(card.find('comparison-path-warning').length, 1);
  assert.equal(card.find('comparison-row')[0].find('comparison-marker').length, 1);
  assert.equal(card.find('comparison-table')[0].find('comparison-row')[1].dataset.status, 'new-default');
  assert.equal(card.find('comparison-technical').flatMap((group) => group.find('comparison-row')).length, 0);
});
