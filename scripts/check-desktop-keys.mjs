// Run with node --experimental-strip-types scripts/check-desktop-keys.mjs --all
// after building to check both Korean and English. Test DPAPI, the real
// preload and the renderer, with synthetic INIs only. No provider requests.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { setTimeout as pause } from 'node:timers/promises';

const ini = 'BepInEx/config/AutoTranslatorConfig.ini';
const synthetic = 'synthetic-only-game-A:fx';
const base = '[Service]\nEndpoint=GoogleTranslate\nFallbackEndpoint=\n[General]\nLanguage=ko\nFromLanguage=ja\n';
const original = base.replace('GoogleTranslate', 'DeepLTranslateLegitimate') + '[DeepLLegitimate]\nApiKey=' + synthetic + '\nFree=True\n';
assert.equal(process.platform, 'win32');

async function run(locale) {
  assert.ok(['en', 'ko'].includes(locale));
  const { loadRegistry, saveConfig, refreshLibrary } = await import('../packages/core/dist/index.js');
  const { cleanupFixtures, dllWithVersion, fakeExe, fixtureRoot, makeGame } = await import('../packages/core/test/fixtures.ts');
  const root = fixtureRoot(), dataDir = path.join(root, 'data');
  try {
    const plugin = 'BepInEx/plugins/XUnity.AutoTranslator/XUnity.AutoTranslator.Plugin.';
    for (const game of ['Aster', 'Birch']) {
      makeGame('games/' + game, {
        'Game.exe': fakeExe(0x8664), 'UnityPlayer.dll': 'synthetic', 'GameAssembly.dll': fakeExe(0x8664),
        'Game_Data/globalgamemanagers': '6000.0.59f2', 'Game_Data/il2cpp_data/Metadata/global-metadata.dat': 'TMPro',
        'BepInEx/core/BepInEx.Unity.IL2CPP.dll': dllWithVersion('6.0.0'),
        [ini]: game === 'Aster' ? original : base,
        [plugin + 'Core.dll']: dllWithVersion('5.6.1.0'), [plugin + 'BepInEx-IL2CPP.dll']: dllWithVersion('5.6.1.0'),
      });
    }
    await saveConfig({ roots: [path.join(root, 'games')], locale, scanDepth: 2,
      defaults: { targetLanguage: 'ko', sourceLanguage: 'ja', endpoint: 'GoogleTranslate' } }, dataDir);
    assert.equal((await refreshLibrary(loadRegistry(), { dataDir })).games.length, 2);
    fs.mkdirSync('out', { recursive: true });
    const testApp = path.join(root, 'test-app');
    fs.mkdirSync(testApp);
    const { version } = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
    fs.writeFileSync(path.join(testApp, 'package.json'), JSON.stringify({
      name: 'indiedeck-keys-smoke', version, main: fileURLToPath(import.meta.url),
    }));
    const child = spawnSync(createRequire(import.meta.url)('electron'), [testApp], {
      env: { ...process.env, INDIEDECK_HOME: dataDir, INDIEDECK_KEY_TEST_LOCALE: locale,
        INDIEDECK_DISABLE_UPDATES: '1', INDIEDECK_SMOKE: '' },
      encoding: 'utf8', windowsHide: true, timeout: 90000,
    });
    if (child.error) throw child.error;
    if (child.status !== 0 || !child.stdout.includes('[keys] passed')) {
      throw new Error((child.stderr + child.stdout).slice(-1400));
    }
    assert.ok(!child.stdout.includes(synthetic) && !child.stderr.includes(synthetic));
    assert.ok(fs.readFileSync(path.join(root, 'games/Aster', ini), 'utf8') === original);
    assert.ok(fs.readFileSync(path.join(root, 'games/Birch', ini), 'utf8').includes('ApiKey=' + synthetic));
    assert.ok(!fs.readFileSync(path.join(dataDir, 'config.json'), 'utf8').includes(synthetic));
  } finally { cleanupFixtures(); }
}

async function check(electron) {
  const { app, dialog, safeStorage } = electron;
  const locale = process.env.INDIEDECK_KEY_TEST_LOCALE;
  const data = process.env.INDIEDECK_HOME;
  const root = path.dirname(data);
  assert.equal(path.dirname(root), path.resolve(os.tmpdir()));
  assert.ok(path.basename(root).startsWith('indiedeck-fixtures-') && path.basename(data) === 'data');
  const target = path.join(root, 'games/Birch', ini);
  assert.ok(fs.readFileSync(target, 'utf8') === base && fs.readFileSync(path.join(root, 'games/Aster', ini), 'utf8') === original);
  const profile = path.join(data, 'electron-profile');
  fs.mkdirSync(profile);
  app.setPath('userData', profile);
  app.commandLine.appendSwitch('disable-background-timer-throttling');
  app.commandLine.appendSwitch('disable-renderer-backgrounding');
  const decisions = [1, 0, 1, 1];
  let prompts = 0;
  dialog.showMessageBox = async (_owner, options) => {
    assert.equal(options.defaultId, 0);
    assert.equal(options.cancelId, 0);
    assert.ok(!JSON.stringify(options).includes(synthetic));
    if (prompts < 3) assert.ok(options.detail.includes(path.join(root, prompts ? 'games/Birch' : 'games/Aster', ini)));
    return { response: decisions[prompts++] ?? 0 };
  };
  globalThis.fetch = async () => { throw new Error('No network in the key fixture'); };
  const created = new Promise(resolve => app.once('browser-window-created', (_, window) => {
    window.webContents.once('did-finish-load', () => resolve(window));
  }));
  await import('../packages/desktop/dist/main.js');
  const win = await created;
  const run = code => win.webContents.executeJavaScript('(async () => {const $=s=>document.querySelector(s);' + code + '})()');
  const wait = async expression => {
    for (let i = 0; i < 175; i++) {
      if (await run('return ' + expression)) return;
      await pause(80);
    }
    throw new Error('Timed out waiting for ' + expression + ' ' + await run("return $('.deepl-feedback.error')?.textContent ?? ''"));
  };
  const click = async selector => {
    await wait("!!$('" + selector + ":not(:disabled)')");
    await run("$('" + selector + "').click()");
  };
  const capture = async name => {
    await pause(350);
    fs.writeFileSync('out/keys-' + name + '-' + locale + '.png', (await win.webContents.capturePage()).toPNG());
  };
  win.setSize(1260, 800);
  await wait("document.querySelectorAll('#gameList .game').length===2");
  assert.equal(await run('return document.documentElement.lang'), locale);
  await run("document.querySelectorAll('#gameList .game')[0].click()");
  await wait("!!$('.deepl-import')");
  await run("$('.deepl-game').open=true;$('.deepl-import').open=true;$('#deeplImportName').value='Aster API'");
  await click('.deepl-import-button');
  await wait("!!$('#deeplGameKey')");
  const blob = fs.readFileSync(path.join(data, 'deepl-vault.bin'));
  assert.ok(!blob.includes(synthetic) && !blob.includes('Aster API') && safeStorage.decryptString(blob).includes(synthetic));
  assert.ok(await run("return !(JSON.stringify(await window.indiedeck.deepl.list()).includes('" + synthetic + "'))"));
  await click('.deepl-manage');
  await wait("!!$('.deepl-entry')");
  await run("$('.deepl-add').open=true;$('#deeplNewName').value='Birch API';$('#deeplNewKey').value='synthetic-standalone-B'");
  await click('.deepl-save');
  await wait("document.querySelectorAll('.deepl-entry').length===2");
  assert.ok(await run("return $('#deeplNewKey').value===''"));
  await run("$('#deeplSettings').scrollIntoView({block:'center'})");
  await capture('library');
  await click('#closeSettings');
  await run("const row=document.querySelectorAll('#gameList .game')[1];row.focus();row.click()");
  await wait("!!$('.deepl-game') && !$('.deepl-import')");
  await run("$('.deepl-game').open=true");
  await wait("!!$('.deepl-apply')");
  await run("$('.deepl-game').scrollIntoView({block:'center'})");
  await capture('game');
  await click('.deepl-apply');
  await wait("!!$('.deepl-apply:not(:disabled)')");
  assert.equal(prompts, 2);
  assert.ok(fs.readFileSync(target, 'utf8') === base);
  await click('.deepl-apply');
  await wait("!!$('.deepl-import')");
  assert.ok(fs.readFileSync(target, 'utf8').includes('ApiKey=' + synthetic));
  await wait("!!$('#detail .maintenance-option-comparison .comparison-table')");
  await wait("$('#detail .comparison-row[data-option-id=\"xunity.endpoint\"] .comparison-current')?.textContent==='DeepL API'");
  await run("$('#detail .maintenance-option-comparison').scrollIntoView({block:'start'})");
  await capture('comparison');
  // Applying the key rebuilt the panels. Expand the new controls and both
  // folded option groups before measuring so hidden 0 x 0 boxes cannot pass.
  await run(`
    for (const panel of document.querySelectorAll('#detail .maintenance-option-comparison details, #detail .deepl-game, #detail .deepl-import')) {
      panel.open = true;
    }
  `);
  await wait("!!$('#detail .deepl-game[open] .deepl-apply')");
  for (const width of [1260, 1024]) {
    win.setSize(width, 780);
    await pause(250);
    const problems = await run(`
      const issues = [];
      for (const selector of ['.maintenance-option-comparison', '.maintenance-option-comparison > .comparison-table-wrap',
        '.comparison-matching[open] .comparison-table-wrap', '.comparison-technical[open]:not(.comparison-matching) .comparison-table-wrap',
        '.deepl-game[open]', '.deepl-picker', '.deepl-import[open]']) {
        const nodes = document.querySelectorAll('#detail ' + selector);
        if (!nodes.length) issues.push(selector + ' missing');
        for (const n of nodes) {
          if (!n.clientWidth || !n.clientHeight || n.scrollWidth > n.clientWidth + 1) {
            issues.push(selector + ' scroll=' + n.scrollWidth + ' client=' + n.clientWidth + 'x' + n.clientHeight);
          }
        }
      }
      return issues;
    `);
    assert.deepEqual(problems, [], locale + ' layout at ' + width + 'px: ' + problems.join(', '));
  }
  await click('.deepl-manage');
  await click('.deepl-default-action');
  await wait("$('.deepl-default')?.parentElement.querySelector('strong').textContent==='Birch API'");
  await click('.deepl-remove');
  await wait("document.querySelectorAll('.deepl-entry').length===1");
  assert.equal(prompts, 4);
  console.log('[keys] passed');
}

if (process.versions.electron) {
  const electron = (await import('electron')).default;
  // Electron dispatches app.ready only after the entry module finishes loading.
  void check(electron).then(() => electron.app.exit(0), error => {
    console.error(error);
    electron.app.exit(1);
  });
} else {
  const locales = process.argv.includes('--all') ? ['ko', 'en'] : [process.env.INDIEDECK_KEY_TEST_LOCALE || 'ko'];
  for (const locale of locales) {
    const started = performance.now();
    await run(locale);
    console.log('[keys] ' + locale + ' encrypted storage, review, cancellation, apply, layout and removal passed (' +
      ((performance.now() - started) / 1000).toFixed(2) + 's)');
  }
}
