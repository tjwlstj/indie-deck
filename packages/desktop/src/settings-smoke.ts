import type { BrowserWindow } from 'electron';
import { randomUUID } from 'node:crypto';
import { lstat, readFile, realpath, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

// Only the disposable fixture created by scripts/check-xunity-paths.mjs can
// exercise the actual save button. Never choose a game by row order.
export async function verifySettingsEditor(window: BrowserWindow, dataDir: string,
  gamePath: (id: string) => string, idFor: (folder: string) => string) {
  const temp = path.dirname(dataDir);
  const game = path.join(temp, 'games', 'Birch');
  const id = idFor(game);
  const ini = path.join(game, 'AutoTranslator', 'Config.ini');
  if (path.dirname(temp) !== path.resolve(tmpdir()) || !/^indiedeck-xunity-paths-[a-zA-Z0-9]+$/.test(path.basename(temp)) ||
      path.resolve(gamePath(id)) !== game || await realpath(ini) !== ini ||
      (await readFile(path.join(game, 'Mods/XUnity.AutoTranslator.Plugin.MelonMod.dll'), 'utf8')) !== 'synthetic plugin') {
    throw new Error('Unexpected settings fixture');
  }
  const before = await readFile(ini);
  const evaluate = (code: string) => window.webContents.executeJavaScript(code);
  const wait = async (condition: string, label: string) => {
    for (let n = 0; n < 150; n++) {
      if (await evaluate(condition)) return;
      await new Promise(resolve => setTimeout(resolve, 60));
    }
    throw new Error('Settings editor timeout ' + label);
  };
  for (const [name, choice] of [['Iris', 'restore'], ['Jade', 'keep']] as const) {
    const root = path.join(temp, 'games', name);
    const gameId = idFor(root);
    const marker = path.join(root, '.indiedeck/config-write.pending.json');
    if (path.resolve(gamePath(gameId)) !== root || await realpath(marker) !== marker ||
        (await readFile(path.join(root, 'Mods/XUnity.AutoTranslator.Plugin.MelonMod.dll'), 'utf8')) !== 'synthetic plugin') {
      throw new Error('Unexpected recovery fixture');
    }
    await evaluate(`document.querySelector('#gameList .game[data-game-id="${gameId}"]').click()`);
    await wait(`(async () => {
      const { state } = await import('./store.js');
      return state.detail?.profile.id === '${gameId}' && state.selected === '${gameId}' &&
        !!document.querySelector('.cfg-check-recovery:not(:disabled)');
    })()`, 'recovery fixture selection');
    await evaluate("document.querySelector('.cfg-check-recovery').click()");
    await wait(`!!document.querySelector('.cfg-recovery-result[data-availability="ready"] .cfg-recovery-${choice}')`, 'recovery plan');
    const snapshot = await readFile(marker);
    await evaluate(`document.querySelector('.cfg-recovery-${choice}').click()`);
    const consent = await evaluate(`(() => {
      const panel = document.querySelector('.cfg-recovery-confirm[data-choice="${choice}"]');
      return panel?.textContent.includes('AutoTranslator/Config.ini') &&
        !/P9Q7|fixture-private|core[.]paths/.test(panel.textContent) &&
        panel.querySelector('.cfg-recovery-cancel') === document.activeElement;
    })()`);
    if (!consent || !(await readFile(marker)).equals(snapshot)) throw new Error('Unexpected recovery confirmation');
    // A competing operation can start while a verified confirmation is open.
    // Recheck the real IPC plan and inspect the same game again after it clears.
    const priority = name === 'Iris' ? 'switch' : 'pending';
    const otherMarker = path.join(root, '.indiedeck', priority === 'switch' ? 'mod-switch.json' : 'mod-removal.pending');
    const currentIni = path.join(root, 'AutoTranslator', 'Config.ini');
    if (await realpath(currentIni) !== currentIni) throw new Error('Unexpected recovery file');
    const unchanged = await readFile(currentIni);
    const sentinel = 'private-guard-' + randomUUID();
    await writeFile(otherMarker, sentinel, { flag: 'wx' });
    const stamp = await lstat(otherMarker, { bigint: true });
    try {
      await evaluate("document.querySelector('.cfg-recovery-apply').click()");
      await wait(`!!document.querySelector('.game-write-pending[data-priority="${priority}"] .game-write-order') &&
        !!document.querySelector('.cfg-check-recovery:not(:disabled)')`, 'late guard ' + name);
      const blocked = await evaluate(`(async () => {
        const plan = await window.indiedeck.translatorConfig.checkRecovery('${gameId}');
        return plan.availability === 'busy' && plan.blockedBy === '${priority}' && !plan.choices.length && !plan.reviewId;
      })()`);
      if (!blocked) throw new Error('Recovery review issued a competing approval');
      await evaluate("document.querySelector('.cfg-check-recovery').click()");
      await wait(`!!document.querySelector('.cfg-recovery-result[data-blocked-by="${priority}"][data-availability="busy"]')`,
        'competing operation reviewed');
      if (!await evaluate(`(async () => {
        const report = document.querySelector('.cfg-recovery-result');
        const { t } = await import('./i18n.js');
        return !report.querySelector('button') && !/P9Q7|fixture-private|private-guard-|ui[.]maintenance/.test(report.textContent)
          && report.textContent.includes(t('ui.maintenance.recoveryReadOnly'));
      })()`) || !(await readFile(marker)).equals(snapshot) || !(await readFile(currentIni)).equals(unchanged)) {
        throw new Error('Competing recovery changed the fixture or exposed an action');
      }
    } finally {
      const end = await lstat(otherMarker, { bigint: true });
      if (!end.isFile() || end.nlink !== 1n || end.ino !== stamp.ino || end.dev !== stamp.dev ||
          end.mtimeNs !== stamp.mtimeNs || await realpath(otherMarker) !== otherMarker || await readFile(otherMarker, 'utf8') !== sentinel) {
        throw new Error('Unexpected competing marker change');
      }
      await unlink(otherMarker);
    }
    await evaluate("document.querySelector('.game-write-refresh').click()");
    await wait(`!!document.querySelector('.game-write-pending[data-priority="saving"]') &&
      !!document.querySelector('.cfg-check-recovery:not(:disabled)')`, 'restore priority after recheck');
    await evaluate("document.querySelector('.cfg-check-recovery').click()");
    await wait(`!!document.querySelector('.cfg-recovery-result[data-availability="ready"] .cfg-recovery-${choice}')`,
      'new recovery consent');
    await evaluate(`document.querySelector('.cfg-recovery-${choice}').click()`);
    if (!await evaluate("document.activeElement === document.querySelector('.cfg-recovery-cancel')")) {
      throw new Error('Fresh recovery does not default to cancel');
    }
    await evaluate("document.querySelector('.cfg-recovery-apply').click()");
    await wait(`(async () => {
      const { state } = await import('./store.js');
      return state.detail?.profile.id === '${gameId}' && state.detail?.xunityPaths?.status === 'matched' &&
        !document.querySelector('.cfg-check-recovery') && !!document.getElementById('configPanel');
    })()`, 'recovery refresh ' + name);
  }
  console.log('[smoke] Approved recovery restored Iris and kept Jade');
  const clover = path.join(temp, 'games', 'Clover');
  const cid = idFor(clover);
  const chosen = path.join(clover, 'AutoTranslator/Config.ini');
  const other = path.join(clover, 'BepInEx/config/AutoTranslatorConfig.ini');
  if (path.resolve(gamePath(cid)) !== clover || await realpath(chosen) !== chosen || await realpath(other) !== other ||
      await readFile(path.join(clover, 'Mods/XUnity.AutoTranslator.Plugin.MelonMod.dll'), 'utf8') !== 'synthetic plugin' ||
      !(await readFile(chosen)).equals(before)) throw new Error('Unexpected selection fixture');
  const keep = await readFile(other);
  await evaluate(`document.querySelector('#gameList .game[data-game-id="${cid}"]').click()`);
  await wait(`document.querySelectorAll('.cfg-select-host:not(:disabled)').length === 2`, 'two choices');
  const scoped = await evaluate(`(async () => {
    const { api } = await import('./store.js');
    for (const host of [undefined, 'AutoTranslator/Config.ini', { selectedHost: 'melonmod', revealSecrets: true }]) {
      try { await api.translatorConfig.selectHost('${cid}', host); return false; } catch {}
    }
    const data = await api.translatorConfig.selectHost('${cid}', 'melonmod');
    if (!data.formId || /P9Q7|fixture-private/.test(JSON.stringify(data))) return false;
    await api.translatorConfig.release(data.formId);
    try {
      await api.translatorConfig.plan('${cid}', 'xunity-autotranslator', [{ id: 'xunity.targetLanguage', value: 'en' }], data.formId);
      return false;
    } catch { return true; }
  })()`);
  if (!scoped) throw new Error('Selection accepted an invalid request or an expired form');
  const select = async (host: string, expected: string) => {
    await evaluate(`document.querySelector('.cfg-select-host[data-host="${host}"]').click()`);
    await wait(`!!document.querySelector('#configPanel[data-selected-host="${host}"] select[data-setting-id="xunity.targetLanguage"]')`,
      'open ' + host);
    const clean = await evaluate(`(async () => {
      const { state } = await import('./store.js');
      const form = document.getElementById('configPanel');
      return state.selected === '${cid}' && !state.translatorConfigs.get('${cid}') &&
        form.querySelector('select[data-setting-id="xunity.targetLanguage"]').value === '${expected}' &&
        !form.querySelector('input[type=password], [data-setting-id^="provider:"], [data-setting-id="xunity.overrideFont"]') &&
        !/P9Q7|fixture-private|core[.]paths[.]|ApiKey/.test(form.textContent);
    })()`);
    if (!clean) throw new Error('Wrong host data or unscoped editor');
  };
  await select('bepinex', 'ja');
  await evaluate("document.querySelector('.cfg-selection-close').click()");
  await wait("!document.querySelector('.cfg-selection-dialog')", 'cancel selected editor');
  await select('melonmod', 'ko');
  await evaluate(`(() => {
    const field = document.querySelector('#configPanel select[data-setting-id="xunity.targetLanguage"]');
    field.value = 'en';
    field.dispatchEvent(new Event('change'));
    if (!document.getElementById('cfgSave').disabled) throw new Error('Selected save without preview');
    document.querySelector('#cfgFooter button.ghost').click();
  })()`);
  await wait("document.getElementById('cfgLog')?.dataset.outcome === 'preview' && !document.getElementById('cfgSave').disabled", 'selection preview');
  await evaluate("document.getElementById('cfgSave').click()");
  const consent = await evaluate(`(() => {
    const dialog = document.querySelector('.cfg-selection-confirm[open]');
    return dialog?.textContent.includes('AutoTranslator/Config.ini') &&
      dialog.textContent.includes('BepInEx/config/AutoTranslatorConfig.ini') &&
      [...dialog.querySelectorAll('.cfg-selection-change bdi')].map(el => el.textContent).join('/') === 'ko/en' &&
      !/P9Q7|fixture-private|core[.]paths[.]/.test(dialog.textContent) &&
      dialog.querySelector('.cfg-selection-cancel') === document.activeElement;
  })()`);
  if (!consent) throw new Error('Selection confirmation did not identify both INIs');
  const shot = process.env['INDIEDECK_SELECTION_SHOT'];
  if (shot) {
    const bounds = await evaluate(`(async () => {
      await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
      const b = document.querySelector('.cfg-selection-confirm').getBoundingClientRect();
      return { x: Math.floor(b.x), y: Math.floor(b.y), width: Math.ceil(b.width), height: Math.ceil(b.height) };
    })()`);
    await writeFile(shot, (await window.webContents.capturePage(bounds, { stayAwake: true })).toPNG());
  }
  await evaluate("document.querySelector('.cfg-selection-cancel').click()");
  await wait("!document.querySelector('.cfg-selection-confirm') && !!document.getElementById('cfgSave')", 'selection confirmation cancellation');
  if (!(await readFile(chosen)).equals(before) || !(await readFile(other)).equals(keep)) throw new Error('Cancel wrote a file');
  await evaluate("document.getElementById('cfgSave').click(); document.querySelector('.cfg-selection-apply').click()");
  await wait(`(async () => {
    const { state } = await import('./store.js');
    return state.detail?.profile.id === '${cid}' && state.detail?.xunityPaths?.status === 'conflict' &&
      !state.translatorConfigs.get('${cid}') && !document.querySelector('.cfg-selection-dialog, #configPanel') &&
      document.querySelectorAll('.cfg-select-host:not(:disabled)').length === 2;
  })()`, 'selection ended and default stayed blocked');
  if (!(await readFile(other)).equals(keep) || !(await readFile(chosen, 'utf8')).includes('Language=en')) throw new Error('Wrong selection result');
  console.log('[smoke] Clover selection, cancellation and save passed');
  await evaluate(`document.querySelector('#gameList .game[data-game-id="${id}"]').click()`);
  await wait(`(async () => {
    const { state } = await import('./store.js');
    return state.detail?.profile.id === '${id}' &&
      state.detail?.translatorConfig?.config.location.path === 'AutoTranslator/Config.ini' &&
      !!document.querySelector('#configPanel select[data-setting-id="xunity.targetLanguage"]');
  })()`, 'MelonMod path');
  await evaluate(`(() => {
    const field = document.querySelector('#configPanel select[data-setting-id="xunity.targetLanguage"]');
    field.value = 'en';
    field.dispatchEvent(new Event('change'));
    if (!document.getElementById('cfgSave').disabled) throw new Error('Unreviewed edit enabled');
    document.querySelector('#cfgFooter button.ghost').click();
  })()`);
  await wait(`document.getElementById('cfgLog')?.dataset.outcome === 'preview' &&
    !document.getElementById('cfgSave').disabled`, 'preview');
  const ok = await evaluate(`(() => {
    const text = document.getElementById('cfgLog').textContent;
    return text.includes('AutoTranslator/Config.ini') && !/P9Q7|fixture-private/.test(text);
  })()`);
  if (!ok || !(await readFile(ini)).equals(before)) throw new Error('Unsafe configuration preview');
  await evaluate("document.getElementById('cfgSave').click()");
  await wait("document.getElementById('cfgLog')?.dataset.outcome === 'saved'", 'save');
  console.log('[smoke] Preview and approved save passed');
}
