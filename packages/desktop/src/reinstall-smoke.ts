import type { BrowserWindow } from 'electron';
import { mkdir, readFile, realpath, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

/** Disposable dual-host fixture for scripts/check-desktop-flow.mjs only. */
export async function verifyReinstallChoices(window: BrowserWindow, root: string,
  evaluate: <T>(source: string) => Promise<T>, waitFor: (source: string, label: string) => Promise<void>) {
  const temp = path.dirname(path.dirname(root));
  const ini = path.join(root, 'BepInEx/config/AutoTranslatorConfig.ini');
  const settings = await readFile(ini);
  if (path.dirname(temp) !== path.resolve(tmpdir()) || !/^indiedeck-desktop-flow-[a-zA-Z0-9]+$/.test(path.basename(temp)) ||
      root !== path.join(temp, 'games', 'Aster Test Game') || await realpath(root) !== root ||
      settings.toString() !== '[General]\nLanguage=ko\n[Service]\nEndpoint=GoogleTranslate\n') throw new Error('Unexpected dual-host fixture');
  const host = 'MelonLoader/net35/MelonLoader.dll';
  const bep = 'BepInEx/plugins/XUnity.AutoTranslator/XUnity.AutoTranslator.Plugin.Core.dll';
  const melon = 'Mods/XUnity.AutoTranslator.Plugin.MelonMod.dll';
  const bytes = Buffer.from('ProductVersion5.4.0\0', 'utf16le');
  const loader = Buffer.from('ProductVersion0.7.0\0', 'utf16le');
  for (const rel of [host, bep, melon]) {
    const file = path.join(root, rel);
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, rel === host ? loader : bytes, { flag: 'wx' });
  }
  const refresh = "window.dispatchEvent(new CustomEvent('indiedeck:refresh-detail'))";
  const dialog = '#translatorMaintenanceConfirm[open]';
  const button = (variant: string) => `#detail .translator-reinstall-choice[data-variant-id="${variant}"]:not(:disabled)`;
  await evaluate(refresh);
  await waitFor(`!!document.querySelector('${button('bepinex')}') && !!document.querySelector('${button('melonmod')}')`, 'two compatible reinstall choices');
  if (!await evaluate<boolean>(`document.querySelector('#detail .operation-card.ok .operation-head')
    ?.matches(':has(> strong.operation-phase:only-child)')`)) throw new Error('Completed cleanup still shows a progress title');
  const rejected = await evaluate<boolean>(`(async () => {
    const { api, state } = await import('./store.js');
    const id = state.detail.translatorMaintenance.previewId;
    for (const invalid of [{ variantId: 'bepinex' }, 'ipa', '../Mods']) {
      try { await api.maintenance.previewReinstall(state.selected, id, invalid); return false; } catch {}
    }
    return true;
  })()`);
  if (!rejected) throw new Error('Invalid reinstall choice accepted');
  const shot = process.env['INDIEDECK_REINSTALL_SCREENSHOT'];
  if (shot) {
    await evaluate(`(async () => {
      document.querySelector('.maintenance-reinstall-choices').scrollIntoView({ block: 'center' });
      await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    })()`);
    await writeFile(shot, (await window.webContents.capturePage()).toPNG());
  }
  for (const [variant, target] of [['melonmod', 'MelonLoader'], ['bepinex', 'BepInEx']] as const) {
    await evaluate(`document.querySelector('${button(variant)}').click()`);
    await waitFor(`document.querySelector('${dialog} .maintenance-loader')?.textContent.includes('${target}') &&
      !!document.querySelector('${dialog} .translator-confirm:not(:disabled)')`, 'explicit reinstall review ' + variant);
    if (variant === 'melonmod') {
      await evaluate(`document.querySelector('${dialog} .maintenance-actions button.ghost').click()`);
      for (const rel of [bep, melon]) if (!(await readFile(path.join(root, rel))).equals(bytes)) throw new Error('Cancelled review changed a plugin');
    }
  }
  await evaluate(`document.querySelector('${dialog} .translator-confirm').click()`);
  await waitFor(`(async () => {
    const { state } = await import('./store.js');
    return state.operation?.kind === 'reinstall-translator' && state.operation.outcome?.status === 'success' &&
      state.detail?.translatorMaintenance?.variantId === 'bepinex' && document.querySelector('#detail .translator-remove:not(:disabled)');
  })()`, 'selected BepInEx installation');
  const backup = await evaluate<string>(`(async () => (await import('./store.js')).state.operation.outcome.result.backupDirectory)()`);
  for (const rel of [bep, melon]) if (!(await readFile(path.join(backup, 'files', rel))).equals(bytes)) throw new Error('Missing pre-reinstall plugin backup');
  const receipt = JSON.parse(await readFile(path.join(root, '.indiedeck/receipts/translator-xunity-autotranslator.json'), 'utf8'));
  if (receipt.variantId !== 'bepinex' || !(await readFile(ini)).equals(settings) ||
      !(await readFile(path.join(root, host))).equals(loader)) throw new Error('Reinstall changed the wrong target');
  await evaluate(`document.querySelector('#detail .translator-remove').click()`);
  await evaluate(`document.querySelector('${dialog} .translator-confirm').click()`);
  await waitFor(`(async () => {
    const { state } = await import('./store.js');
    return state.operation?.kind === 'remove-translator' && state.operation.outcome?.status === 'success' &&
      state.detail.profile.installedTranslators.length === 0 && state.stats.withTranslator === 0;
  })()`, 'remove reinstalled plugin');
  if (!(await readFile(ini)).equals(settings) || !(await readFile(path.join(root, host))).equals(loader)) throw new Error('Cleanup changed user files');
  await unlink(path.join(root, host));
  await evaluate(refresh);
  await waitFor(`(async () => (await import('./store.js')).state.detail?.profile.installedLoaders.length === 1)()`, 'restore single-loader fixture');
  console.log('[smoke] manual dual-loader reinstall → cancel MelonLoader → select BepInEx → backup and removal passed');
}
