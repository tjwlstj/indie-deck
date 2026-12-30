import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { test, type TestContext } from 'node:test';
import { runTranslationMemory, type MemoryReply } from '../src/translation-memory/index.ts';
import { digest } from '../src/translation-memory/store.ts';

const scope = { from: 'ja', to: 'ko', provider: 'manual', model: '' };
const otherLang = { to: 'en' };
const otherModel = { provider: 'ollama', model: 'private-model:small' };
const inspect = { action: 'inspect' };
const source = 'さくら、桜の下で！🌸';
const remember = { action: 'remember', source, translation: '사쿠라, 벚꽃 아래에서!' };
const term = { action: 'set-term', source: 'さくら', translation: '사쿠라' };
const lookup = { action: 'lookup', source };

function ok(result: MemoryReply) {
  assert.ok(result.ok, !result.ok ? result.reason : '');
  return result;
}

async function fixture(t: TestContext) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'indiedeck-memory-'));
  t.after(() => fs.rm(root, { recursive: true, force: true, maxRetries: 3 }));
  const home = path.join(root, 'profile');
  const games = ['a', 'b'].map(game => path.join(root, game, 'same title'));
  const dir = path.join(home, 'translation-memory');
  const run = (command: object, index = 0) => runTranslationMemory(games[index]!, { ...scope, ...command }, home);
  const read = async (command: object = inspect, index = 0) => ok(await run(command, index));
  const save = async (input: object, selection: object = {}, index = 0) => {
    const { revision } = await read({ ...selection, ...inspect }, index);
    return read({ ...selection, ...input, revision }, index);
  };
  const file = async () => path.join(dir, (await fs.readdir(dir)).find(name => name.endsWith('.json'))!);
  return { run, read, save, dir, home, games, root, file };
}

test('inspect, misses and bad input do not touch the game or create the profile', async t => {
  const f = await fixture(t);
  const empty = await f.read();
  assert.equal(empty.cacheCount, 0);
  assert.deepEqual(empty.terms, []);
  assert.equal((await f.read(lookup)).translation, undefined);
  for (const args of [
    { action: 'unknown' }, { ...inspect, token: 'private' }, { ...inspect, revision: empty.revision },
    { ...inspect, from: 'KO' }, { ...inspect, from: 'auto/etc' }, { ...inspect, to: 'a' },
    { ...inspect, to: 'ko\n' }, { ...inspect, provider: 'remote' }, { ...inspect, model: 'x' },
    ...['', ' ', 'http://host:1234', 'private@host', 'a\nb', 'a?key', 'X'.repeat(129)].map(model =>
      ({ ...inspect, provider: 'ollama', model })),
    ...[' ', '', '\ud800', null, {}, 'a\u0000', 'a'.repeat(8193)].map(source => ({ ...lookup, source })),
    remember, { ...remember, revision: '' }, { ...remember, revision: empty.revision, translation: '\u001b' },
    { ...term, revision: empty.revision, source: 'x'.repeat(161) },
    { ...term, revision: empty.revision, translation: 'x'.repeat(161) },
    { action: 'clear-game', revision: empty.revision, source },
  ]) assert.deepEqual(await f.run(args), { ok: false, reason: 'input' });
  assert.deepEqual(await runTranslationMemory('relative', { ...scope, ...inspect }, f.home), { ok: false, reason: 'game' });
  assert.deepEqual(await runTranslationMemory(f.root, { ...scope, ...inspect }, f.home), { ok: false, reason: 'storage' });
  assert.deepEqual(await fs.readdir(f.root), []);
});

test('exact text, source and target language, provider, model and game each isolate a persisted result', async t => {
  const f = await fixture(t);
  const result = await f.save(remember, otherModel);
  assert.equal(result.cacheCount, 1);
  const disk = await fs.readFile(await f.file(), 'utf8');
  for (const privateValue of [source, f.games[0]!, 'same title', otherModel.model]) {
    assert.equal(disk.includes(privateValue), false);
  }
  assert.equal((await f.read({ ...lookup, ...otherModel, from: 'JA', to: 'KO' })).translation, remember.translation);
  for (const different of [{ from: 'zh-Hans' }, otherLang, { provider: 'llama.cpp' },
    { model: otherModel.model.toUpperCase() }, { source: source + ' ' }, { source: source + '\n' }, scope]) {
    assert.equal((await f.read({ ...lookup, ...otherModel, ...different })).translation, undefined);
  }
  assert.equal((await f.read({ ...lookup, ...otherModel }, 1)).translation, undefined);
  await f.save({ ...remember, translation: '다른 게임' }, otherModel, 1);
  await f.save({ ...remember, translation: '직접 번역' });
  assert.equal((await f.read(lookup)).translation, '직접 번역');
  const sameGame = await f.read({ ...lookup, ...otherModel });
  assert.equal(sameGame.translation, remember.translation);
  assert.equal(sameGame.cacheCount, 2);
  assert.equal(sameGame.scopeCount, 1);
  assert.equal((await f.read({ ...lookup, ...otherModel }, 1)).translation, '다른 게임');
  assert.deepEqual(await fs.readdir(f.root), ['profile']);
});

test('glossary edits invalidate every model of only one pair, match literal overlapping terms longest first', async t => {
  const f = await fixture(t);
  await f.save(remember);
  await f.save(remember, otherModel);
  await f.save(remember, otherLang);
  await f.save(remember, {}, 1);
  const preview = await f.read();
  assert.equal(preview.pairCacheCount, 2);
  assert.equal(preview.scopeCount, 1);
  const added = await f.save(term);
  assert.equal(added.invalidated, 2);
  assert.equal(added.pairCacheCount, 0);
  assert.equal(added.cacheCount, 1);
  assert.equal(added.scopeCount, 0);
  assert.equal((await f.read({ ...lookup, ...otherModel })).translation, undefined);
  assert.equal((await f.read(lookup, 1)).translation, remember.translation);
  assert.equal((await f.read({ ...lookup, ...otherLang })).translation, remember.translation);
  assert.deepEqual((await f.read({ ...lookup, ...otherLang })).terms, []);
  await f.save({ ...term, source: 'さくら、桜', translation: '긴 용어' });
  await f.save({ ...term, source: '.*', translation: '정규식 아님' });
  const hit = await f.read({ ...lookup, ...otherModel });
  assert.deepEqual(hit.matched?.map(i => i.translation), ['긴 용어', term.translation]);
  assert.equal(hit.translation, undefined);
  const old = await f.save(remember);
  const unchanged = await f.save(term);
  assert.equal(unchanged.revision, old.revision);
  assert.equal(unchanged.invalidated, 0);
  const updated = await f.save({ ...term, translation: '벚꽃' }, otherModel);
  assert.equal(updated.invalidated, 1);
  assert.equal(updated.termCount, 3);
  await f.save(remember);
  const removed = await f.save({ action: 'remove-term', source: term.source });
  assert.equal(removed.invalidated, 1);
  assert.equal(removed.terms.length, 2);
  await f.save(term);
  assert.equal((await f.read(lookup)).translation, undefined);
});

test('forget, clear-cache and clear-game delete only their advertised contents; an old empty revision stays expired', async t => {
  const f = await fixture(t);
  const empty = await f.read();
  await f.save(term);
  await f.save(term, otherLang);
  await f.save(remember);
  await f.save(remember, otherModel);
  await f.save(remember, otherLang);
  await f.save(term, {}, 1);
  await f.save(remember, {}, 1);
  const other = await f.read(lookup, 1);
  const removed = await f.save({ action: 'forget', source });
  assert.equal(removed.invalidated, 1);
  assert.equal(removed.cacheCount, 2);
  assert.equal((await f.read({ ...lookup, ...otherModel })).translation, remember.translation);
  const cleared = await f.save({ action: 'clear-cache' });
  assert.equal(cleared.invalidated, 2);
  assert.equal(cleared.termCount, 2);
  assert.equal(cleared.terms.length, 1);
  await f.save(remember);
  const deleted = await f.save({ action: 'clear-game' });
  assert.equal(deleted.cacheCount, 0);
  assert.equal(deleted.termCount, 0);
  assert.notEqual(deleted.revision, empty.revision);
  assert.deepEqual(await f.run({ ...remember, revision: empty.revision }), { ok: false, reason: 'stale' });
  assert.deepEqual(await f.read(lookup, 1), other);
  const files = await Promise.all((await fs.readdir(f.dir)).map(name => fs.readFile(path.join(f.dir, name), 'utf8')));
  assert.equal(files.filter(body => body.includes(term.source) || body.includes(remember.translation)).length, 1);
});

test('stale consent is rejected across scopes, games, external edits and competing writes', async t => {
  const f = await fixture(t);
  const { revision } = await f.read();
  const edit = { ...remember, revision };
  for (const change of [otherLang, otherModel]) {
    assert.deepEqual(await f.run({ ...edit, ...change }), { ok: false, reason: 'stale' });
  }
  assert.deepEqual(await f.run(edit, 1), { ok: false, reason: 'stale' });
  const results = await Promise.all(Array.from({ length: 8 }, (_, i) => f.run({ ...edit, translation: '승자' + i })));
  const winners = results.filter(r => r.ok);
  assert.equal(winners.length, 1);
  assert.ok(results.every(r => r.ok || r.reason === 'stale' || r.reason === 'busy'));
  assert.equal((await fs.readdir(f.dir)).length, 1);
  assert.equal((await f.read(lookup)).translation, '승자' + results.findIndex(r => r.ok));
  const next = await f.read();
  await f.save(remember, otherModel);
  assert.deepEqual(await f.run({ action: 'clear-game', revision: next.revision }), { ok: false, reason: 'stale' });
  assert.equal((await f.read()).cacheCount, 2);
});

test('concurrent pending save or abandoned stage never gets taken over or erased', async t => {
  const f = await fixture(t);
  const { revision } = await f.save(remember);
  const file = await f.file();
  const data = await fs.readFile(file);
  await fs.writeFile(file + '.pending', 'already pending');
  assert.deepEqual(await f.run({ ...term, revision }), { ok: false, reason: 'busy' });
  assert.deepEqual(await f.run({ ...remember, revision }), { ok: false, reason: 'busy' });
  assert.equal(await fs.readFile(file + '.pending', 'utf8'), 'already pending');
  assert.deepEqual(await fs.readFile(file), data);
  assert.equal((await f.read(lookup)).translation, remember.translation);
  await fs.unlink(file);
  const empty = await f.read();
  assert.equal(empty.cacheCount, 0);
  assert.deepEqual(await f.run({ action: 'clear-game', revision: empty.revision }), { ok: false, reason: 'busy' });
  assert.equal(await fs.readFile(file + '.pending', 'utf8'), 'already pending');
});

test('a profile nested below a junction is rejected before creating any new folder', async t => {
  const f = await fixture(t);
  const game = f.games[0]!;
  const linked = path.join(f.root, 'redirect');
  await fs.mkdir(game, { recursive: true });
  await fs.symlink(game, linked, process.platform === 'win32' ? 'junction' : 'dir');
  const home = path.join(linked, 'new', 'profile');
  const { revision } = await f.read();
  for (const command of [inspect, { ...remember, revision }]) {
    assert.deepEqual(await runTranslationMemory(game, { ...scope, ...command }, home), { ok: false, reason: 'storage' });
  }
  assert.deepEqual(await fs.readdir(game), []);
});

test('oversized, truncated, foreign, invalid UTF-8 or invalid schema files stay untouched, including by clear-game', async t => {
  const f = await fixture(t);
  const { revision } = await f.save(remember);
  const file = await f.file();
  const { body } = JSON.parse(await fs.readFile(file, 'utf8'));
  const wrap = (change: object) => {
    const edited = { ...body, ...change };
    return JSON.stringify({ checksum: digest(edited), body: edited });
  };
  for (const bad of ['', '{}', 'null', '{', Buffer.from([0xfe, 0xff]), Buffer.alloc(4 * 1024 * 1024 + 1),
    JSON.stringify({ checksum: 'wrong', body }), wrap({ game: 'a'.repeat(64) }), wrap({ version: 2 }),
    wrap({ extra: 'secret' }), wrap({ entries: [...body.entries, ...body.entries] }),
    wrap({ terms: [{ pair: 'ko/ko', source: 'x', translation: 'y' }] }),
    wrap({ entries: [{ ...body.entries[0], translation: '\0' }] })]) {
    await fs.writeFile(file, bad);
    for (const command of [inspect, lookup, { action: 'clear-game', revision }]) {
      assert.deepEqual(await f.run(command), { ok: false, reason: 'damaged' });
    }
    assert.ok((await fs.readFile(file)).equals(Buffer.from(bad)));
  }
});

test('junctions and multiply linked cache files cannot redirect read or save', async t => {
  const f = await fixture(t);
  const { revision } = await f.save(remember);
  const file = await f.file();
  const linked = path.join(f.root, 'outside');
  await fs.link(file, linked);
  assert.deepEqual(await f.run(lookup), { ok: false, reason: 'storage' });
  assert.deepEqual(await f.run({ ...term, revision }), { ok: false, reason: 'storage' });
  await fs.unlink(linked);
  await fs.rename(f.dir, linked);
  await fs.symlink(linked, f.dir, process.platform === 'win32' ? 'junction' : 'dir');
  assert.deepEqual(await f.run(lookup), { ok: false, reason: 'storage' });
  assert.deepEqual(await f.run({ ...term, revision }), { ok: false, reason: 'storage' });
  assert.equal((await fs.readdir(linked)).length, 1);
});

test('overwriting and forgetting respect the exact original, including line ends and spaces', async t => {
  const f = await fixture(t);
  const original = '  雨\r\n☂\uFE0F\t';
  const saved = await f.save({ ...remember, source: original });
  const unchanged = await f.save({ ...remember, source: original });
  assert.equal(unchanged.revision, saved.revision);
  const second = await f.save({ ...remember, source: original, translation: '비' });
  assert.equal(second.cacheCount, 1);
  assert.equal(second.invalidated, 0);
  assert.equal((await f.read({ ...lookup, source: original })).translation, '비');
  for (const different of [original.trim(), original.replace('\r\n', '\n')]) {
    assert.equal((await f.read({ ...lookup, source: different })).translation, undefined);
    assert.equal((await f.save({ action: 'forget', source: different })).invalidated, 0);
  }
});

test('capacity limits fail without silently evicting unrelated terms or entries', async t => {
  const f = await fixture(t);
  const prior = await f.save(remember);
  const file = await f.file();
  const { body } = JSON.parse(await fs.readFile(file, 'utf8'));
  body.entries = Array.from({ length: 4096 }, (_, i) => ({ ...body.entries[0], key: digest(i) }));
  body.terms = Array.from({ length: 512 }, (_, i) => ({ source: String(i), translation: 'x', pair: 'es/en' }));
  const raw = JSON.stringify({ checksum: digest(body), body });
  await fs.writeFile(file, raw);
  assert.deepEqual(await f.run({ action: 'clear-game', revision: prior.revision }), { ok: false, reason: 'stale' });
  const { revision } = await f.read();
  for (const edit of [term, remember]) {
    assert.deepEqual(await f.run({ ...edit, revision }), { ok: false, reason: 'limit' });
  }
  assert.ok((await fs.readFile(file, 'utf8')) === raw);
});
