import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { loadRegistry, parseIni, type GameProfile } from '@indiedeck/core';
import { applyGameKey, importGameKey, type KeyReview } from '../../desktop/src/deepl-game.ts';
import { DeepLVault } from '../../desktop/src/deepl-vault.ts';

const registry = loadRegistry();
const sourceKey = 'mock-from-game:fx', savedKey = 'mock-from-vault';
const endpoint = 'DeepLTranslateLegitimate';
const ini = [
  '[Service]', 'Endpoint=GoogleTranslate ; keep endpoint note', 'FallbackEndpoint=BingTranslate',
  '[General]', 'Language=ko', 'FromLanguage=ja',
  '[DeepLLegitimate]', `ApiKey=${sourceKey} ; keep key note`, 'Free=True',
  '[Migrations]', 'Tag=5.6.4',
  '[ForeignPlugin]', 'UnknownOption=untouched', '; keep me', '',
].join('\r\n');

async function fixture(t: TestContext) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'indiedeck-deepl-game-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const tokens = new Map<string, string>();
  const vault = new DeepLVault(path.join(root, 'vault'), {
    isEncryptionAvailable: () => true,
    encryptString(value) {
      const token = randomUUID();
      tokens.set(token, value);
      return Buffer.from(token);
    },
    decryptString: bytes => tokens.get(bytes.toString())!,
  });
  async function createGame(name: string, text = ini) {
    const game: GameProfile = {
      name, path: path.join(root, name), engineId: 'unity', engineName: 'Unity', confidence: 1,
      alternatives: [], arch: 'x64', captures: {}, installedLoaders: [], installedFontBundles: [], notes: [],
      scannedAt: new Date().toISOString(),
      installedTranslators: [{ translatorId: 'xunity-autotranslator', variantId: 'bepinex-il2cpp',
        version: '5.6.4', markers: [] }],
    };
    const file = path.join(game.path, 'BepInEx', 'config', 'AutoTranslatorConfig.ini');
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, text);
    return { game, file };
  }
  return { root, vault, createGame, ...await createGame('Selected') };
}

const unexpected = async (): Promise<boolean> => assert.fail('Unexpected confirmation request');
const agree = async () => true;

test('DeepL import requires approval, deduplicates without changing the alias and leaves the INI alone', async t => {
  const { file, game, vault } = await fixture(t);
  const reviews: KeyReview[] = [];
  const request = (name: string, approved: boolean) =>
    importGameKey(registry, game, vault, name, async review => { reviews.push(review); return approved; });
  assert.equal(await request('취소', false), null);
  assert.deepEqual(await vault.list(), []);
  const added = await request('주 계정', true);
  assert.ok(added && !added.duplicate);
  assert.deepEqual(added.item, { id: added.item.id, name: '주 계정', isDefault: true, free: true });
  assert.deepEqual(await request('추가 계정', true), { item: added.item, duplicate: true });
  assert.deepEqual(await vault.list(), [added.item]);
  assert.equal((await vault.get(added.item.id)).key, sourceKey);
  assert.deepEqual(reviews.map(review => review.action), ['import', 'import', 'import']);
  assert.ok(reviews.every(review => review.file === file && review.free && !review.replacesKey));
  assert.ok(!JSON.stringify({ reviews, added }).includes(sourceKey));
  assert.equal(await fs.readFile(file, 'utf8'), ini);
  assert.deepEqual(await fs.readdir(game.path), ['BepInEx']);
});

test('DeepL import keeps key-shaped aliases out of the review and infers Free only when not set', async t => {
  const { file, game, vault } = await fixture(t);
  for (const name of [sourceKey, '계정 mock-from-game', randomUUID(), 'A\nB', 'A\u2028B']) {
    await assert.rejects(importGameKey(registry, game, vault, name, unexpected), { message: 'invalid' });
  }
  assert.deepEqual(await vault.list(), []);
  await fs.writeFile(file, ini.replace('Free=True\r\n', ''));
  const inferred = await importGameKey(registry, game, vault, 'A', agree);
  assert.equal(inferred?.item.free, true);
  await fs.writeFile(file, ini.replace(sourceKey, 'mock-explicit:fx').replace('Free=True', 'Free=False'));
  const explicit = await importGameKey(registry, game, vault, 'B', agree);
  assert.equal(explicit?.item.free, false);
});

test('DeepL primary approval replaces only the chosen game, preserving comments and its exact plaintext backup', async t => {
  const { game, file, vault, createGame } = await fixture(t);
  const sibling = await createGame('Untouched');
  const { item } = await vault.add('새 계정', savedKey, false);
  const reviews: KeyReview[] = [];
  const request = (approved: boolean) => applyGameKey(registry, game, vault, item.id, 'primary',
    async review => { reviews.push(review); return approved; });
  assert.equal(await request(false), null);
  assert.equal(await fs.readFile(file, 'utf8'), ini);
  assert.deepEqual(await fs.readdir(game.path), ['BepInEx']);
  const result = await request(true);
  assert.ok(result?.changed && result.backup);
  assert.equal(reviews.length, 2);
  assert.deepEqual(reviews[1], { action: 'primary', file, name: item.name, free: false, replacesKey: true });
  for (const key of [sourceKey, savedKey]) assert.ok(!JSON.stringify({ reviews, result }).includes(key));
  const backup = path.resolve(game.path, result.backup);
  assert.ok(backup.startsWith(path.join(game.path, '.indiedeck', 'backups') + path.sep));
  assert.deepEqual(await fs.readFile(backup), Buffer.from(ini));
  const expected = ini.replace('GoogleTranslate', endpoint).replace(sourceKey, savedKey).replace('Free=True', 'Free=False');
  assert.equal(await fs.readFile(file, 'utf8'), expected);
  assert.equal(await fs.readFile(sibling.file, 'utf8'), ini);
  assert.deepEqual(await fs.readdir(sibling.game.path), ['BepInEx']);
  assert.deepEqual(await applyGameKey(registry, game, vault, item.id, 'primary', unexpected), { changed: false });
});

test('DeepL fallback can create its missing section without replacing the primary or silently reusing both slots', async t => {
  const { game, file, vault } = await fixture(t);
  const bare = ini.replace(/\[DeepLLegitimate\][\s\S]*?(?=\[Migrations\])/, '');
  await fs.writeFile(file, bare);
  await assert.rejects(importGameKey(registry, game, vault, 'A', unexpected), { message: 'noKey' });
  const { item } = await vault.add('보조', sourceKey, true);
  const result = await applyGameKey(registry, game, vault, item.id, 'fallback', async review => {
    assert.deepEqual(review, { action: 'fallback', file, name: item.name, free: true, replacesKey: false });
    return true;
  });
  assert.ok(result?.changed && result.backup);
  assert.equal(await fs.readFile(path.join(game.path, result.backup), 'utf8'), bare);
  const updated = await fs.readFile(file, 'utf8');
  const config = parseIni(updated);
  assert.equal(config.Service?.Endpoint, 'GoogleTranslate');
  assert.equal(config.Service?.FallbackEndpoint, endpoint);
  assert.equal(config.DeepLLegitimate?.ApiKey, sourceKey);
  assert.equal(config.DeepLLegitimate?.Free, 'True');
  assert.equal(config.ForeignPlugin?.UnknownOption, 'untouched');
  await assert.rejects(applyGameKey(registry, game, vault, item.id, 'primary', unexpected), { message: 'otherRole' });
  assert.equal(await fs.readFile(file, 'utf8'), updated);
  const both = updated.replace('GoogleTranslate', endpoint);
  await fs.writeFile(file, both);
  for (const role of ['primary', 'fallback'] as const) {
    await assert.rejects(applyGameKey(registry, game, vault, item.id, role, unexpected), { message: 'otherRole' });
  }
  assert.equal(await fs.readFile(file, 'utf8'), both);
});

test('DeepL import and application reject intervening edits and preserve the external change', async t => {
  const { vault, file, game } = await fixture(t);
  const edit = async () => { await fs.appendFile(file, '; external edit'); return true; };
  await assert.rejects(importGameKey(registry, game, vault, 'A', edit), { message: 'stale' });
  assert.deepEqual(await vault.list(), []);
  const { item } = await vault.add('B', savedKey, false);
  await assert.rejects(applyGameKey(registry, game, vault, item.id, 'primary', edit), { message: 'stale' });
  assert.equal(await fs.readFile(file, 'utf8'), ini + '; external edit'.repeat(2));
  assert.deepEqual(await fs.readdir(game.path), ['BepInEx']);
});

test('DeepL does not write a vault key removed during the review', async t => {
  const { vault, file, game } = await fixture(t);
  const { item } = await vault.add('A', savedKey, false);
  await assert.rejects(applyGameKey(registry, game, vault, item.id, 'primary', async () => {
    await vault.remove(item.id);
    return true;
  }), { message: 'missing' });
  assert.equal(await fs.readFile(file, 'utf8'), ini);
  assert.deepEqual(await fs.readdir(game.path), ['BepInEx']);
});

test('DeepL refuses ambiguous translator installs, mismatched variants, unsupported versions, unknown IDs and roles', async t => {
  const { vault, file, game } = await fixture(t);
  const { item } = await vault.add('A', savedKey, false);
  const installed = game.installedTranslators[0]!;
  for (const profile of [
    { ...game, engineId: 'unrelated' }, { ...game, installedTranslators: [] },
    { ...game, installedTranslators: [installed, { ...installed, variantId: 'melonmod' }] },
    { ...game, installedTranslators: [{ ...installed, variantId: 'melonmod' }] },
  ]) {
    await assert.rejects(importGameKey(registry, profile, vault, 'B', unexpected), { message: 'game' });
    await assert.rejects(applyGameKey(registry, profile, vault, item.id, 'primary', unexpected), { message: 'game' });
  }
  await assert.rejects(applyGameKey(registry, game, vault, randomUUID(), 'primary', unexpected), { message: 'missing' });
  await assert.rejects(applyGameKey(registry, game, vault, item.id, 'unknown' as 'primary', unexpected), { message: 'invalid' });
  const legacy = { ...game, installedTranslators: [{ ...installed, version: '5.5.1' }] };
  await assert.rejects(applyGameKey(registry, legacy, vault, item.id, 'primary', unexpected), { message: 'version' });
  for (const tag of ['5.5.1', '', 'unknown']) {
    const text = ini.replace('Tag=5.6.4', 'Tag=' + tag);
    await fs.writeFile(file, text);
    await assert.rejects(applyGameKey(registry, game, vault, item.id, 'primary', unexpected), { message: 'version' });
    assert.equal(await fs.readFile(file, 'utf8'), text);
  }
});

test('DeepL rejects duplicate or differently cased fields and invalid free mode before confirmation', async t => {
  const { vault, file, game } = await fixture(t);
  const { item } = await vault.add('A', savedKey, false);
  for (const text of [
    ini.replace('Free=True', 'Free=True\r\nApiKey=mock-duplicate'),
    ini.replace('ApiKey=', 'apikey='), ini.replace('DeepLLegitimate', 'deepLLegitimate'),
    ini.replace('Free=True', 'Free=maybe'), ini.replace('[General]', 'Endpoint=BingTranslate\r\n[General]'),
  ]) {
    await fs.writeFile(file, text);
    await assert.rejects(importGameKey(registry, game, vault, 'B', unexpected), { message: 'ambiguous' });
    await assert.rejects(applyGameKey(registry, game, vault, item.id, 'primary', unexpected), { message: 'ambiguous' });
    assert.equal(await fs.readFile(file, 'utf8'), text);
  }
  assert.deepEqual(await vault.list(), [item]);
});

test('DeepL blocks linked INIs, redirected config directories and redirected plaintext backups', async t => {
  const { vault, file, root, game } = await fixture(t);
  const { item } = await vault.add('A', savedKey, false);
  const outside = path.join(root, 'outside');
  const linkType = process.platform === 'win32' ? 'junction' : 'dir';
  await fs.mkdir(outside);
  const target = path.join(outside, path.basename(file));
  await fs.writeFile(target, ini);
  const apply = () => applyGameKey(registry, game, vault, item.id, 'primary', agree);
  await fs.symlink(outside, path.join(game.path, '.indiedeck'), linkType);
  await assert.rejects(apply);
  assert.equal(await fs.readFile(file, 'utf8'), ini);
  assert.deepEqual(await fs.readdir(outside), [path.basename(file)]);
  await fs.unlink(path.join(game.path, '.indiedeck'));
  await fs.unlink(file);
  await fs.link(target, file);
  const checkLinked = async () => {
    await assert.rejects(importGameKey(registry, game, vault, 'B', agree));
    await assert.rejects(apply);
    assert.deepEqual(await vault.list(), [item]);
    assert.equal(await fs.readFile(target, 'utf8'), ini);
  };
  await checkLinked();
  await fs.unlink(file);
  await fs.rmdir(path.dirname(file));
  await fs.symlink(outside, path.dirname(file), linkType);
  await checkLinked();
});
