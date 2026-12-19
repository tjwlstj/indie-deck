import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { applyCatalog } from '../../desktop/renderer/i18n.js';

class NodeStub {
  className = '';
  textContent = '';
  open = false;
  disabled = false;
  onclick?: () => void;
  dataset: Record<string, string> = {};
  children: NodeStub[] = [];
  get childElementCount() { return this.children.length; }
  append(...items: NodeStub[]) { this.children.push(...items); }
  setAttribute() {}
  addEventListener(name: string, handler: () => void) { if (name === 'click') this.onclick = handler; }
  click() { if (!this.disabled) this.onclick?.(); }
  focus() {}
  showModal() { this.open = true; }
  all(): NodeStub[] { return [this, ...this.children.flatMap((node) => node.all())]; }
  text() { return this.all().map((node) => node.textContent).join(' '); }
  find(name: string) { return this.all().filter((node) => node.className.split(' ').includes(name)); }
}

const body = new NodeStub();
Object.assign(globalThis, { window: { indiedeck: {} }, document: { body, getElementById: () => null, createElement: () => new NodeStub() } });
const { renderTranslatorMaintenance, renderOptionComparison } = await import('../../desktop/renderer/panels/maintenance.js');
const { renderPlans } = await import('../../desktop/renderer/panels/detail.js');
const common = { category: 'basic', status: 'unmapped', currentPresent: true, targetDefault: 'en' };
const report = {
  available: true, currentVersion: { version: '5.6.1', confidence: 'verified' }, targetVersion: '5.6.1',
  rows: [{ ...common, id: 'xunity.targetLanguage', currentValue: 'ko' }, { ...common, id: 'other', currentValue: 'en' }],
};

function useLocale(locale: string) {
  const { ui } = JSON.parse(readFileSync(new URL(`../../../locales/${locale}.json`, import.meta.url), 'utf8'));
  const catalog: Record<string, string> = {};
  for (const group of ['configComparison', 'maintenance', 'detail', 'plan']) {
    for (const [key, value] of Object.entries(ui[group])) if (typeof value === 'string') catalog[`ui.${group}.${key}`] = value;
  }
  for (const [key, value] of Object.entries(ui.maintenance.reason)) catalog['ui.maintenance.reason.' + key] = String(value);
  applyCatalog({ catalog, locale });
  return ui;
}

for (const locale of ['ko', 'en']) test(`maintenance panel condenses versions and flags in ${locale}`, () => {
  const ui = useLocale(locale);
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

const profile = { id: 'fixture', engineId: 'unity', installedTranslators: [] };
const receipt = { kind: 'translator', componentId: 'xunity-autotranslator' };
const translatorRecord = '.indiedeck/receipts/translator-xunity-autotranslator.json';
const loaderRecord = '.indiedeck/receipts/loader-melonloader.json';
const base = { scope: 'standard', supported: true, previewId: 'fixture:preview', canRemove: true };

for (const locale of ['ko', 'en']) {
  test(`one Unity card shows scope, loader and both records before approval in ${locale}`, () => {
    const { maintenance: m } = useLocale(locale);
    const panel = new NodeStub();
    const translatorMaintenance = {
      ...base, canReinstall: true, currentVersions: ['5.4.0'], targetVersion: '5.6.1', loaderName: 'BepInEx', variantId: 'bepinex',
      files: [{ path: 'BepInEx/plugins/translator.dll', managed: true }, { path: 'Mods/translator.dll', managed: false }],
      warningKeys: ['ui.maintenance.stackedLoaders', 'ui.maintenance.mixedCopies', 'ui.maintenance.staleLoaderRecords'],
      warnings: [m.stackedLoaders, m.mixedCopies, m.staleLoaderRecords], retiredRecords: [translatorRecord, loaderRecord],
    };
    const plan = { id: 'fixture:plan', translatorId: receipt.componentId, version: '5.6.1', variantId: 'bepinex',
      translatorName: 'XUnity', variantName: 'BepInEx', viable: true, installBlockReason: 'already installed', findings: [] };
    renderPlans(panel, { profile, translatorMaintenance, plans: [plan], receipts: [receipt] });
    const card = panel.find('translator-maintenance')[0];
    assert.equal(card.find('maintenance-stacked')[0].textContent, m.stackedBadge);
    assert.equal(card.find('maintenance-duplicate')[0].textContent, m.duplicateBadge);
    assert.equal(card.find('maintenance-counts')[0].textContent, m.counts.replace('{managed}', '1').replace('{manual}', '1'));
    assert.equal(card.find('maintenance-loader')[0].textContent, m.loaderTarget.replace('{loader}', 'BepInEx'));
    assert.match(card.text(), /5\.4\.0.*5\.6\.1/);
    assert.equal(card.find('maintenance-install-options')[0].open, false);
    assert.equal(card.find('install')[0].disabled, true);
    assert.ok(card.find('maintenance-uninstall')[0].text().includes(m.wholeUninstall));
    assert.equal(card.find('maintenance-manual')[0].find('translator-force-remove')[0].disabled, false);
    assert.ok(card.find('maintenance-manual')[0].text().includes(m.manualOnly));
    for (const name of ['translator-remove', 'translator-reinstall']) {
      const button = card.find(name)[0];
      assert.equal(button.disabled, false);
      button.click();
      const dialog = body.children.at(-1)!;
      assert.equal(dialog.open, true);
      assert.ok(dialog.text().includes(m.mixedCopies));
      const records = dialog.find('maintenance-records')[0].text();
      assert.ok(records.includes(translatorRecord) && records.includes(loaderRecord));
      if (name === 'translator-remove') assert.equal(records.split(m.archiveRecord).length, 3);
      else assert.ok(records.includes(m.replaceRecord) && records.includes(m.keepRecord));
    }
  });

  test(`record-only recovery and blocked operations in ${locale}`, () => {
    const { maintenance: m } = useLocale(locale);
    for (const translator of [true, false]) {
      const panel = new NodeStub();
      const warning = translator ? 'recoverReceipt' : 'staleLoaderRecords';
      const path = translator ? translatorRecord : loaderRecord;
      renderTranslatorMaintenance(panel, { profile, translatorMaintenance: {
        ...base, canReinstall: false, files: [], retiredRecords: [path], warnings: [m[warning]],
        warningKeys: ['ui.maintenance.' + warning], reinstallBlockedReason: m.reason.loaderChoice,
      } });
      assert.equal(panel.find('translator-reinstall')[0].disabled, true);
      assert.ok(panel.text().includes(m.reason.loaderChoice));
      const remove = panel.find('translator-remove')[0];
      assert.equal(remove.textContent, translator ? m.removeReceipt : m.removeLoaderRecords);
      remove.click();
      const dialog = body.children.at(-1)!;
      assert.ok(dialog.text().includes(m.confirmReceipt) && dialog.text().includes(path));
      assert.ok(!dialog.text().includes(m.confirmScope.replace('{count}', '0')));
      assert.equal(dialog.find('translator-confirm')[0].textContent, remove.textContent);
    }
    for (const reason of ['host', 'absent', 'readDenied', 'busyFile', 'receipt']) {
      const panel = new NodeStub();
      renderTranslatorMaintenance(panel, { profile, translatorMaintenance: {
        ...base, canRemove: false, canReinstall: false, blockReasonKey: 'ui.maintenance.reason.' + reason, blockedReason: m.reason[reason],
      } });
      assert.ok(panel.text().includes(m.reason[reason]));
      assert.equal(panel.find('translator-remove')[0].disabled, true);
      assert.equal(panel.find('translator-reinstall')[0].disabled, true);
      assert.equal(panel.find('translator-force-remove')[0].disabled, !['host', 'absent'].includes(reason));
    }
  });
}

test('saved cleanup never bypasses active XUnity, its receipt or an incompatible host', () => {
  useLocale('en');
  const plan = { id: 'p', viable: true, afterForceCleanup: true, translatorId: receipt.componentId, findings: [] };
  for (const state of ['clean', 'active', 'managed', 'host']) {
    const panel = new NodeStub();
    renderPlans(panel, {
      profile: { ...profile, installedTranslators: state === 'active' ? [{ translatorId: receipt.componentId }] : [] },
      translatorMaintenance: { ...base, canRemove: false, blockReasonKey: 'ui.maintenance.reason.' + (state === 'host' ? 'host' : 'absent') },
      hasForceCleanup: true, receipts: state === 'managed' ? [receipt] : [], plans: [plan],
    });
    assert.equal(panel.find('translator-fresh-plan').length, state === 'clean' ? 1 : 0);
    assert.equal(panel.find('translator-fresh-install').length, state === 'clean' ? 1 : 0);
    assert.equal(panel.find('maintenance-install-options')[0].open, state === 'clean');
  }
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
