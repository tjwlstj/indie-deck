import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { after, test } from 'node:test';
import { inspectXUnityPaths, type XUnityPathStatus } from '../src/config/xunity-paths.ts';
import { loadConfigPreview } from '../../desktop/src/config-preview.ts';
import { cleanupFixtures, makeGame } from './fixtures.ts';

after(cleanupFixtures);
const bep = 'BepInEx/plugins/XUnity.AutoTranslator/XUnity.AutoTranslator.Plugin.BepInEx.dll';
const bepIL = 'BepInEx/plugins/XUnity.AutoTranslator/XUnity.AutoTranslator.Plugin.BepInEx-IL2CPP.dll';
const melon = 'Mods/XUnity.AutoTranslator.Plugin.MelonMod.dll';
const ipa = 'Plugins/XUnity.AutoTranslator.Plugin.IPA.dll';
const rei = 'AutoTranslator/XUnity.AutoTranslator.Plugin.Core.dll';
const b = 'BepInEx/config/AutoTranslatorConfig.ini';
const m = 'AutoTranslator/Config.ini';
const i = 'Plugins/AutoTranslatorConfig.ini';
const legacy = 'UserData/AutoTranslatorConfig.ini';
const scan = (folder: string) => inspectXUnityPaths({ path: folder, engineId: 'unity' });
const sentinel = '[DeepLLegitimate]\nApiKey=fixture-only-NEVER-export-P9Q7\n[Unmapped]\nOther=fixture-private\n';
const layout = (name: string, entries: string[]) => makeGame(name, Object.fromEntries(entries.map(file => [file, sentinel])));

const cases: [string, string[], XUnityPathStatus, string?, string?][] = [
  ['bep', [bep, b], 'matched', 'bepinex', b],
  ['il2cpp', [bepIL, 'BepInEx/plugins/XUnity.AutoTranslator/XUnity.AutoTranslator.Plugin.Core.dll', b], 'matched', 'bepinex', b],
  ['melon', [melon, m], 'matched', 'melonmod', m],
  ['ipa', [ipa, i], 'matched', 'ipa', i],
  ['rei', [rei, m], 'matched', 'reipatcher', m],
  ['legacy-melon', [melon, legacy], 'legacy', 'melonmod', m],
  ['legacy-ipa', [ipa, legacy], 'legacy', 'ipa', i],
  ['no-file', [melon], 'missing', 'melonmod', m],
  ['loader-alone', ['MelonLoader/net6/MelonLoader.dll', m], 'unknown'],
  ['orphan', [legacy], 'unknown'],
  ['removed', [b, m], 'conflict'],
  ['stale', [bep, i], 'unknown', 'bepinex', b],
  ['shared-path', [melon, rei, m], 'conflict'],
  ['both-ini', [ipa, legacy, i], 'conflict', 'ipa', i],
  ['melon-both', [melon, m, legacy], 'conflict', 'melonmod', m],
  ['wrong-host', [bep, melon, b], 'conflict'],
  ['nested', ['Plugins/' + ipa, legacy], 'unknown'],
  ['nested-mixed', ['Plugins/' + ipa, melon, m], 'conflict'],
];

for (const [name, files, status, host, expected] of cases) {
  test('XUnity path review / ' + name, async () => {
    const dir = layout(name, files);
    const result = await scan(dir);
    assert.equal(result.status, status);
    assert.equal(result.expectedPath, expected);
    assert.equal(result.matchedPath, status === 'matched' ? expected : undefined);
    if (host) assert.deepEqual(result.hosts, [host]);
    assert.equal(result.nestedIPA, name.startsWith('nested'));
    assert.equal(result.candidates.filter(file => file.path === m).length, 1);
    assert.equal(result.candidates.filter(file => file.path === legacy).length, 1);
    for (const privateValue of [dir, 'ApiKey', 'P9Q7', 'fixture-private']) assert.ok(!JSON.stringify(result).includes(privateValue));
  });
}

test('review reads metadata only, ignores cached markers and sees files appearing between inspections', async (t) => {
  const root = layout('metadata', [bep, b]);
  const profile = { path: root, engineId: 'unity', installedTranslators: [{ variantId: 'ipa' }] };
  for (const method of ['readFile', 'open', 'readdir', 'writeFile', 'mkdir', 'copyFile', 'rename', 'unlink'] as const) {
    t.mock.method(fsp, method, () => assert.fail('Unexpected IO ' + method));
  }
  assert.equal((await inspectXUnityPaths(profile)).matchedPath, b);
  fs.mkdirSync(path.dirname(path.join(root, legacy)), { recursive: true });
  fs.writeFileSync(path.join(root, legacy), sentinel);
  assert.equal((await inspectXUnityPaths(profile)).status, 'conflict');
  assert.equal((await inspectXUnityPaths({ ...profile, engineId: 'renpy' })).status, 'unsupported');
});

test('a directory, hard link, or linked ancestor never counts as an available config', async () => {
  const root = layout('links', [melon]);
  const external = layout('external', ['Config.ini']);
  const file = path.join(root, m);
  fs.mkdirSync(file, { recursive: true });
  assert.equal((await scan(root)).status, 'unsafe');
  fs.rmdirSync(file);
  fs.linkSync(path.join(external, 'Config.ini'), file);
  assert.equal((await scan(root)).status, 'unsafe');
  fs.unlinkSync(file);
  fs.rmdirSync(path.dirname(file));
  fs.symlinkSync(external, path.dirname(file), process.platform === 'win32' ? 'junction' : 'dir');
  assert.equal((await scan(root)).status, 'unsafe');
  assert.equal(fs.readFileSync(path.join(external, 'Config.ini'), 'utf8'), sentinel);
});

test('access denial is inconclusive even when a different file exists', async (t) => {
  const root = layout('denied', [melon, legacy]);
  const original = fsp.lstat;
  t.mock.method(fsp, 'lstat', async (target: string) => {
    if (target === path.join(root, 'AutoTranslator')) throw Object.assign(new Error('fixture-private'), { code: 'EACCES' });
    return original(target);
  });
  const result = await scan(root);
  assert.equal(result.status, 'unreadable');
  assert.equal(result.matchedPath, undefined);
  assert.equal(result.candidates.find(item => item.path === m)?.state, 'unreadable');
  assert.ok(!JSON.stringify(result).includes('fixture-private'));
});

test('desktop keeps the path result if an ordinary INI becomes locked and does not load unsafe targets', async () => {
  const matched = await scan(layout('locked', [bep, b]));
  const locked = async () => { throw Object.assign(new Error('fixture-private'), { code: 'EBUSY' }); };
  assert.deepEqual(await loadConfigPreview(matched, locked), { translatorConfig: null, configReadFailed: true });
  assert.equal(matched.status, 'matched');
  for (const status of ['unsafe', 'unreadable'] as const) {
    const result = await loadConfigPreview({ ...matched, status }, async () => assert.fail('must not start editor'));
    assert.equal(result.translatorConfig, null);
  }
  await assert.rejects(loadConfigPreview(undefined, locked), { code: 'EBUSY' });
  await assert.rejects(loadConfigPreview(matched, async () => { throw new TypeError('unexpected'); }), TypeError);
});
