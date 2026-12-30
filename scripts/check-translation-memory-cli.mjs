// Only the synthetic library index exists. None of its games need to be
// installed or scanned, and no server, key or model is involved.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const cli = fileURLToPath(new URL('../packages/cli/dist/index.js', import.meta.url));
const root = await fs.mkdtemp(path.join(os.tmpdir(), 'indiedeck-memory-cli-'));
const home = path.join(root, 'profile');
const games = ['Orchid', 'Iris', 'a/Lily', 'b/Lily'].map(name => path.join(root, 'absent', name));
const env = { ...process.env, INDIEDECK_HOME: home, INDIEDECK_DISABLE_UPDATES: '1', INDIEDECK_REGISTRY: home };
const scope = { from: 'ja', to: 'ko', provider: 'manual', model: '' };
const inspect = { ...scope, action: 'inspect' };
const source = 'fixture-private-source 「雪」 "text": 12';
const translation = '설원에서\n"두 번째 줄"';
const lookup = { ...scope, action: 'lookup', source };
const term = { source: '雪', translation: '눈' };
let calls = 0;

function run(args, body, expected = 0, prefix = []) {
  const input = typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body ?? {});
  const child = spawnSync(process.execPath, [cli, ...prefix, 'memory', ...args], {
    windowsHide: true, env, input, timeout: 10000, encoding: 'utf8',
  });
  calls++;
  if (child.error) throw child.error;
  const output = child.stdout + child.stderr;
  assert.doesNotMatch(output, /fixture-private|cli\.translationMemory\.|\u202e/);
  assert.ok(!output.includes(root));
  assert.equal(child.status, expected, output);
  if (expected || args.includes('--write')) assert.doesNotMatch(output, /설원에서|雪|두 번째 줄/);
  if (!args.includes('--json')) return output;
  assert.equal(child.stderr, '');
  const reply = JSON.parse(child.stdout);
  assert.equal(reply.ok, expected === 0);
  return reply;
}
const read = (body, game = 'Orchid') => run([game, '--json'], body);
const write = (body, revision, game = 'Orchid') => run([game, '--write', '--json'], { ...body, revision });
const snapshot = async () => Promise.all((await fs.readdir(root, { recursive: true })).sort().map(async relative => {
  const f = path.join(root, relative);
  const info = await fs.lstat(f);
  return [relative, info.ino, info.mtimeMs, info.isFile() ? await fs.readFile(f) : null];
}));

try {
  await fs.mkdir(home);
  // An unrelated broken registry or launcher setting must not prevent a
  // memory lookup or be exposed in the CLI's exception handling.
  await fs.writeFile(path.join(home, 'engines.json'), 'fixture-private-registry');
  await fs.writeFile(path.join(home, 'config.json'), 'fixture-private-settings');
  const index = JSON.stringify({
    revision: 1, scannedAt: '', roots: [path.join(root, 'absent')],
    games: games.map(file => ({ path: file, name: path.basename(file), title: 'fixture-private-title' })),
  });
  const library = path.join(home, 'library.json');
  await fs.writeFile(library, index);
  const before = await snapshot();
  for (const locale of ['ko', 'en']) {
    assert.match(run(['--help', '--locale', locale]), /--write/);
    assert.match(run(['Orchid', '--locale', locale], inspect), locale === 'ko' ? /게임 전체/ : /Game totals/);
  }
  const first = read(inspect);
  assert.match(first.revision, /^[0-9a-f]{64}$/);
  assert.equal(first.cacheCount, 0);
  assert.deepEqual(first.terms, []);
  assert.equal(read(inspect, games[0]).revision, first.revision);
  assert.notEqual(read(inspect, games[2]).revision, read(inspect, games[3]).revision);
  for (const name of ['Orch', 'Lily', 'fixture-private-title', path.join(root, 'elsewhere')]) {
    assert.equal(run([name, '--json'], inspect, 2).reason, 'game');
  }
  const remember = { ...scope, action: 'remember', source, translation };
  const initial = { ...remember, revision: first.revision };
  assert.equal(run(['Orchid', '--json'], initial, 2).reason, 'approval');
  assert.equal(run(['Orchid', '--write', '--json'], remember, 2).reason, 'approval');
  assert.equal(run(['Orchid', '--write', '--json'], inspect, 2).reason, 'approval');
  for (const extra of [['--write'], ['--dry-run'], ['--write=false'], ['--yes'], ['--trace'], ['--check'],
    ['-j'], ['--locale'], ['--locale=en', '--locale=ko'], ['--text=fixture-private'], ['fixture-private']]) {
    assert.equal(run(['Orchid', '--write', '--json', ...extra], initial, 2).reason, 'arguments');
  }
  assert.equal(run(['fixture-private', '--json'], initial, 2, ['--writ']).reason, 'arguments');
  for (const body of ['{"fixture-private"', '[]', '', Buffer.from([255]), 'x'.repeat(128 * 1024 + 1),
    '{"action":"clear-game",' + JSON.stringify(initial).slice(1), { ...initial, extra: 'fixture-private' },
    { ...initial, source: ' ' }, { ...initial, model: 'http://fixture-private' }]) {
    assert.equal(run(['Orchid', '--write', '--json'], body, 2).reason, 'input');
  }
  assert.deepEqual(await snapshot(), before);

  const saved = write(remember, first.revision);
  assert.equal(saved.scopeCount, 1);
  assert.equal(saved.pairCacheCount, 1);
  assert.equal(saved.terms, undefined);
  assert.equal(read(lookup).translation, translation);
  assert.equal(read(lookup, 'Iris').translation, undefined);
  const model = { ...lookup, provider: 'ollama', model: 'test:small' };
  assert.equal(read(model).translation, undefined);
  const cached = await snapshot();
  for (const [game, body] of [['Orchid', initial], ['Iris', { ...initial, revision: saved.revision }],
    ['Orchid', { ...initial, provider: 'ollama', model: 'test:small', revision: saved.revision }]]) {
    assert.equal(run([game, '--write', '--json'], body, 1).reason, 'stale');
  }
  assert.deepEqual(await snapshot(), cached);
  const updated = write({ ...scope, action: 'set-term', ...term }, saved.revision);
  assert.equal(updated.invalidated, 1);
  assert.equal(updated.pairCacheCount, 0);
  const miss = read(lookup);
  assert.equal(miss.translation, undefined);
  assert.deepEqual(miss.matched, [term]);
  assert.deepEqual(read(inspect).terms, [term]);
  assert.deepEqual(read({ ...inspect, to: 'en' }).terms, []);
  const stored = write(remember, updated.revision);
  const forgotten = write({ ...scope, action: 'forget', source }, stored.revision);
  assert.equal(forgotten.cacheCount, 0);
  const another = write(remember, forgotten.revision);
  const cleared = write({ ...scope, action: 'clear-cache' }, another.revision);
  assert.equal(cleared.termCount, 1);
  assert.equal(cleared.cacheCount, 0);
  const removed = write({ ...scope, action: 'remove-term', source: term.source }, cleared.revision);
  assert.equal(removed.termCount, 0);
  const finalTerm = write({ ...scope, action: 'set-term', ...term }, removed.revision);
  const last = write({ ...remember, translation: 'A\u202eB' }, finalTerm.revision);
  assert.equal(read(lookup).translation, 'A\u202eB');
  assert.match(run(['Orchid', '--locale', 'en'], lookup), /A\\u202eB/);
  const empty = write({ ...scope, action: 'clear-game' }, last.revision);
  assert.equal(empty.termCount + empty.cacheCount, 0);
  assert.equal(await fs.readFile(library, 'utf8'), index);
  assert.deepEqual(await fs.readdir(root), ['profile']);
  console.log('[memory] Passed ' + calls + ' built CLI runs with an isolated index, no installed games and no external services.');
} finally {
  await fs.rm(root, { recursive: true, force: true });
}
