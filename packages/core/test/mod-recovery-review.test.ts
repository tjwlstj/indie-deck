import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { after, test, type TestContext } from 'node:test';
import { reviewModRemovalCopies } from '../src/install/mod-recovery-review.ts';
import { MAX_ZIP_SOURCE_BYTES, MAX_ZIP_TOTAL_BYTES } from '../src/install/unzip.ts';
import { cleanupFixtures, makeGame } from './fixtures.ts';

after(cleanupFixtures);

const folder = (n: number) => '.indiedeck/mod-recovery-12345678-9abc-4def-8000-' + String(n).padStart(12, '0');
const first = folder(1);
const second = folder(2);
type Review = Awaited<ReturnType<typeof reviewModRemovalCopies>>;

// Do not follow junctions while comparing the test data, even if the review failed.
function snapshot(file: string): unknown {
  const stat = fs.lstatSync(file, { bigint: true });
  const data = stat.isSymbolicLink() ? fs.readlinkSync(file)
    : stat.isDirectory() ? fs.readdirSync(file).sort().map(name => [name, snapshot(path.join(file, name))])
    : fs.readFileSync(file);
  return [stat.dev, stat.ino, stat.nlink, stat.mtimeNs, stat.ctimeNs, data];
}

async function inspect(root: string, scope = root) {
  const before = snapshot(scope);
  const result = await reviewModRemovalCopies(root);
  assert.deepEqual(snapshot(scope), before);
  assert.doesNotMatch(JSON.stringify(result), /fixture-private|indiedeck-fixtures-/i);
  return result;
}

function incomplete(result: Review, reason: Review['issues'][number]) {
  assert.equal(result.status, 'incomplete');
  assert.ok([...result.issues, ...result.folders.flatMap(item => item.issues)].includes(reason), JSON.stringify(result));
}

test('no recovery folders is clear, including when the game has no IndieDeck directory', async () => {
  const root = makeGame('fixture-private-clean', { 'Saves/slot': 'fixture-private' });
  const clear = { status: 'clear', folders: [], issues: [] };
  assert.deepEqual(await inspect(root), clear);
  makeGame('fixture-private-clean', {
    '.indiedeck/receipts/mod-Example.json': 'fixture-private',
    ['.indiedeck/backups/' + first + '/0.bin']: 'fixture-private',
  });
  assert.deepEqual(await inspect(root), clear);
});

test('counts sparse numbered copies and empty folders without opening files or inferring a destination', async t => {
  const root = makeGame('fixture-private-counts', {
    [first + '/0.bin']: 'fixture-private',
    [first + '/9999.bin']: 'fixture-private',
    '.indiedeck/receipts/mod-Example.json': 'fixture-private',
  });
  fs.mkdirSync(path.join(root, second));
  const open = t.mock.method(fsp, 'open', async () => { throw Error('unexpected file open'); });
  const read = t.mock.method(fsp, 'readFile', async () => { throw Error('unexpected content read'); });
  const review = await inspect(root);
  assert.equal(review.status, 'found');
  assert.deepEqual(review.issues, []);
  assert.deepEqual([...review.folders].sort((a, b) => a.path.localeCompare(b.path)), [
    { path: first, copies: 2, issues: [] }, { path: second, copies: 0, issues: [] },
  ]);
  // A replacement before review has no trusted prior digest. Report counts only.
  fs.renameSync(path.join(root, first, '0.bin'), path.join(root, 'old.saved'));
  fs.writeFileSync(path.join(root, first, '0.bin'), 'changed fixture-private', { flag: 'wx' });
  assert.deepEqual(await inspect(root), review);
  assert.equal(open.mock.callCount(), 0);
  assert.equal(read.mock.callCount(), 0);
});

test('damaged, misnamed or nested files do not inflate the copy count or expose their names', async () => {
  const root = makeGame('fixture-private-invalid', {
    [first + '/0.bin']: 'OK',
    [first + '/1.bin']: '',
    [first + '/02.bin']: 'invalid index',
    [first + '/10000.bin']: 'invalid index',
    [first + '/3.bin/fixture-private']: 'nested',
    [first + '/fixture-private.ini']: 'fixture-private',
    [second + '/2.bin']: 'OK',
  });
  const review = await inspect(root);
  incomplete(review, 'unexpected');
  const damaged = review.folders.find(item => item.path === first)!;
  assert.equal(damaged.copies, 1);
  assert.ok(damaged.issues.includes('unexpected'));
  assert.deepEqual(review.folders.find(item => item.path === second), { path: second, copies: 1, issues: [] });
});

test('a lookalike recovery folder is reported without publishing its name or inspecting it', async t => {
  const root = makeGame('fixture-private-lookalike', {
    '.indiedeck/mod-recovery-fixture-private/0.bin': 'fixture-private',
    [first.replace('-4def-', '-1def-') + '/0.bin']: 'fixture-private',
  });
  const opened = t.mock.method(fsp, 'opendir');
  const review = await inspect(root);
  incomplete(review, 'unexpected');
  assert.deepEqual(review.folders, []);
  assert.ok(opened.mock.calls.every(call => !path.basename(String(call.arguments[0])).startsWith('mod-recovery-')));
});

test('relative, escaping and alternate stream paths are rejected before any inspection', async t => {
  const root = makeGame('fixture-private-root', { 'Saves/slot': 'fixture-private' });
  const stat = t.mock.method(fsp, 'lstat');
  for (const candidate of ['fixture-private-root', root + '/../fixture-private-root', root + ':fixture-private']) {
    const result = await reviewModRemovalCopies(candidate);
    incomplete(result, 'unsafe');
    assert.doesNotMatch(JSON.stringify(result), /fixture-private/);
  }
  assert.equal(stat.mock.callCount(), 0);
});

test('a missing game root is unreadable even though missing recovery data is normal', async () => {
  const root = makeGame('fixture-private-missing', { 'Saves/slot': 'fixture-private' });
  incomplete(await inspect(path.join(root, 'missing'), root), 'unreadable');
});

for (const [name, directory] of [['metadata', '.indiedeck'], ['copies', first]] as const) {
  test('a denied ' + name + ' directory cannot be treated as empty or disclose the OS error', async t => {
    const root = makeGame('fixture-private-denied-' + name, { [first + '/0.bin']: 'fixture-private' });
    const open = fsp.opendir;
    let denied = false;
    t.mock.method(fsp, 'opendir', async (...args: Parameters<typeof open>) => {
      if (args[0] !== path.join(root, directory)) return open(...args);
      denied = true;
      throw Object.assign(Error('fixture-private ' + root), { code: 'EACCES' });
    });
    const result = await inspect(root);
    assert.ok(denied);
    incomplete(result, 'unreadable');
  });
}

for (const [name, location] of [
  ['root', 'game'], ['metadata', 'game/.indiedeck'], ['recovery', 'game/' + first], ['file', 'game/' + first + '/0.bin'],
] as const) {
  test('a junction in the ' + name + ' position is never followed', async t => {
    const scope = makeGame('fixture-private-link-' + name, { 'outside/0.bin': 'fixture-private' });
    const link = path.join(scope, location);
    fs.mkdirSync(path.dirname(link), { recursive: true });
    fs.symlinkSync(path.join(scope, 'outside'), link, process.platform === 'win32' ? 'junction' : 'dir');
    const opened = t.mock.method(fsp, 'opendir');
    const review = await inspect(path.join(scope, 'game'), scope);
    incomplete(review, 'link');
    assert.ok(review.folders.every(item => item.copies === 0));
    for (const call of opened.mock.calls) {
      const openedPath = String(call.arguments[0]);
      assert.ok(openedPath !== link && !openedPath.startsWith(link + path.sep));
      assert.ok(!openedPath.startsWith(path.join(scope, 'outside')));
    }
  });
}

test('a hard-linked file cannot be counted as a private recovery copy', async () => {
  const root = makeGame('fixture-private-hardlink', { 'Saves/slot': 'fixture-private', [first + '/1.bin']: 'OK' });
  fs.linkSync(path.join(root, 'Saves/slot'), path.join(root, first, '0.bin'));
  const review = await inspect(root);
  incomplete(review, 'link');
  assert.equal(review.folders[0]?.copies, 1);
});

test('the folder limit is inclusive and excess folders are not silently dropped', async () => {
  const root = makeGame('fixture-private-maximum', { 'Saves/slot': 'fixture-private' });
  for (let i = 0; i < 32; i++) fs.mkdirSync(path.join(root, folder(i)), { recursive: true });
  const atLimit = await inspect(root);
  assert.equal(atLimit.status, 'found');
  assert.equal(atLimit.folders.length, 32);
  fs.mkdirSync(path.join(root, folder(32)));
  const overflow = await inspect(root);
  incomplete(overflow, 'limit');
  assert.ok(overflow.folders.length <= 32);
});

test('a directory replaced between inspection and opening cannot contribute copies', async t => {
  const root = makeGame('fixture-private-race', { [first + '/0.bin']: 'original' });
  const dir = path.join(root, first);
  const open = fsp.opendir;
  let replaced: unknown;
  t.mock.method(fsp, 'opendir', async (...args: Parameters<typeof open>) => {
    if (args[0] === dir && !replaced) {
      fs.renameSync(dir, path.join(root, 'original'));
      fs.mkdirSync(dir);
      fs.writeFileSync(path.join(dir, '0.bin'), 'fixture-private', { flag: 'wx' });
      replaced = snapshot(root);
    }
    return open(...args);
  });
  const result = await reviewModRemovalCopies(root);
  assert.ok(replaced);
  assert.deepEqual(snapshot(root), replaced);
  incomplete(result, 'changed');
  assert.ok(result.folders.every(item => item.copies === 0));
});

// Simulate excess unrelated entries without writing thousands of files.
// A single lookahead is enough to distinguish an exact limit from overflow.
function largeListings(t: TestContext, sizes: Map<string, number>) {
  const reads = new Map<string, number>();
  const closed = new Set<string>();
  const open = fsp.opendir;
  t.mock.method(fsp, 'opendir', async (...args: Parameters<typeof open>) => {
    const dir = String(args[0]), count = sizes.get(dir);
    if (count === undefined) return open(...args);
    let index = 0;
    return {
      async read() {
        reads.set(dir, ++index);
        return index <= count ? { name: 'fixture-private-' + index } : null;
      },
      async close() { closed.add(dir); },
    };
  });
  return { reads, closed };
}

test('a truncated metadata listing cannot be reported as clear', async t => {
  const root = makeGame('fixture-private-top-limit', { '.indiedeck/other': 'fixture-private' });
  const dir = path.join(root, '.indiedeck');
  const { reads, closed } = largeListings(t, new Map([[dir, 600]]));
  incomplete(await inspect(root), 'limit');
  assert.equal(reads.get(dir), 513);
  assert.ok(closed.has(dir));
});

test('the 2048 child budget is shared by folders and includes unexpected entries', async t => {
  const root = makeGame('fixture-private-group-limit', { [first + '/0.bin']: 'one', [second + '/0.bin']: 'two' });
  const dirs = [first, second].map(item => path.join(root, item));
  const { reads, closed } = largeListings(t, new Map(dirs.map(dir => [dir, 1200])));
  const result = await inspect(root);
  incomplete(result, 'limit');
  incomplete(result, 'unexpected');
  assert.equal([...reads.values()].reduce((sum, n) => sum + n, 0), 2048 + dirs.length);
  assert.deepEqual(closed, new Set(dirs));
});

test('a listing interrupted after 1800 entries cannot reset the global child budget', async t => {
  const root = makeGame('fixture-private-interrupted', { [first + '/0.bin']: 'one', [second + '/0.bin']: 'two' });
  const open = fsp.opendir;
  const dirs = [first, second].map(item => path.join(root, item));
  let reads = 0;
  t.mock.method(fsp, 'opendir', async (...args: Parameters<typeof open>) => {
    const dir = String(args[0]);
    if (!dirs.includes(dir)) return open(...args);
    let index = 0;
    return {
      async read() {
        reads++;
        if (dir === dirs[0] && index === 1800) throw Object.assign(Error('fixture-private'), { code: 'EACCES' });
        return { name: 'fixture-private-' + index++ };
      },
      async close() {},
    };
  });
  const result = await inspect(root);
  incomplete(result, 'limit');
  incomplete(result, 'unreadable');
  assert.equal(reads, 2048 + 2);
});

test('metadata limits reject an oversized copy and flag an excessive total without loading any payload', async t => {
  const root = makeGame('fixture-private-sizes', {
    [first + '/0.bin']: 'a', [first + '/1.bin']: 'b', [first + '/2.bin']: 'c', [first + '/3.bin']: 'd',
    [first + '/4.bin']: 'e', [second + '/0.bin']: 'f',
  });
  const stat = fsp.lstat;
  const max = BigInt(MAX_ZIP_SOURCE_BYTES);
  assert.equal(max * 4n, BigInt(MAX_ZIP_TOTAL_BYTES));
  t.mock.method(fsp, 'lstat', async (...args: Parameters<typeof stat>) => {
    const info = await stat(...args);
    const file = String(args[0]);
    if (file.endsWith('.bin') && !file.endsWith('4.bin')) {
      Object.assign(info, { size: path.dirname(file) === path.join(root, second) ? max + 1n : max });
    }
    return info;
  });
  const result = await inspect(root);
  incomplete(result, 'limit');
  assert.equal(result.folders.length, 2);
  assert.ok(result.folders.every(item => item.issues.includes('limit')));
  assert.equal(result.folders.find(item => item.path === second)?.copies, 0);
});
