import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { createLibraryScanSession, type ScanProgress } from '../src/detect/index.ts';
import { DriveQueue, driveForDirectory, scheduledVisits } from '../src/detect/scan-drive.ts';
import { loadRegistry } from '../src/registry/index.ts';

const registry = loadRegistry();

function fixture(t: TestContext): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'indiedeck-staged-scan-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}
function game(root: string, relative: string): string {
  const folder = path.join(root, relative);
  fs.mkdirSync(path.join(folder, 'js'), { recursive: true });
  fs.writeFileSync(path.join(folder, 'Game.exe'), '');
  fs.writeFileSync(path.join(folder, 'nw.dll'), '');
  fs.writeFileSync(path.join(folder, 'js/rpg_core.js'), '');
  fs.writeFileSync(path.join(folder, 'package.json'), '{}');
  return folder;
}

test('one quota for each logical drive or UNC share and one turn per drive', () => {
  const volumes = new Map<string, DriveQueue>();
  for (const directory of ['C:\\One', 'C:\\Two', 'c:\\Three', 'D:\\Last', '\\\\NAS\\Games\\One', '\\\\nas\\games\\Two']) {
    const id = driveForDirectory(directory, path.win32);
    const drive = volumes.get(id) ?? new DriveQueue(id);
    volumes.set(id, drive);
    drive.shallow.push({ directory, level: 0 });
  }
  const drives = [...volumes.values()];
  assert.equal(drives.length, 3);
  const order = [...scheduledVisits(drives, 'quick', 2)].map(({ drive }) => drive.drive);
  assert.deepEqual(order, ['c:\\', 'd:\\', '\\\\nas\\games\\', 'c:\\', '\\\\nas\\games\\']);
  assert.deepEqual([...scheduledVisits(drives, 'full', 2)], [], 'quick visits have already used these allowances');
  assert.deepEqual(drives.filter(drive => drive.hasWork()).map(drive => drive.drive), ['c:\\']);
  for (const drive of drives) drive.visited = 0;
  assert.equal([...scheduledVisits(drives, 'full', 2)].length, 1);
});

test('direct games and exact in-scope hints are available before the remaining scan', async t => {
  const root = fixture(t);
  const registered = path.join(root, 'Registered');
  const direct = game(registered, 'Direct');
  const deep = game(registered, 'A/B/C/Deep');
  const fallback = game(registered, 'X/Nested');
  const excluded = game(registered, 'node_modules/Bad');
  const embedded = game(direct, 'Embedded');
  const outside = game(root, 'Another/Outside');
  const progress: ScanProgress[] = [];
  const session = createLibraryScanSession(registry, [registered],
    { depth: 2, priorityPaths: [deep, excluded, embedded, outside], onStatus: p => progress.push(p) });
  const quick = await session.nextPage();
  assert.equal(quick.phase, 'quick'); assert.equal(quick.complete, false);
  assert.deepEqual(quick.games.map(x => x.path).sort(), [direct, deep].sort());
  const full = await session.nextPage();
  assert.equal(full.phase, 'full'); assert.equal(full.complete, true);
  assert.deepEqual(full.games.map(x => x.path).sort(), [deep, fallback, direct].sort());
  assert.equal(progress.length, new Set(progress.map(p => p.current)).size, 'quick directories are not inspected twice');
  assert.ok(progress.every(p => p.driveLimit === 20_000 && p.driveVisited === p.visited));
});

test('same-drive roots share their budget and resume with cumulative unique results', async t => {
  const root = fixture(t);
  const a = path.join(root, 'A'), b = path.join(root, 'B');
  const expected = [game(a, 'Game'), game(b, 'Game'), game(a, 'Other/Nested')].sort();
  const paths: string[] = [];
  const session = createLibraryScanSession(registry, [a, b, a],
    { maxDirectories: 3, onStatus: progress => paths.push(progress.current) });
  await session.nextPage();
  const firstFull = await session.nextPage();
  assert.equal(paths.length, 3);
  assert.deepEqual(firstFull.limitedDrives, [path.parse(root).root]);
  assert.equal(firstFull.complete, false);
  let page = firstFull;
  do {
    const before = paths.length;
    page = await session.nextPage();
    assert.ok(paths.length > before && paths.length - before <= 3);
  } while (!page.complete);
  assert.deepEqual(page.games.map(p => p.path).sort(), expected);
  assert.equal(new Set(paths).size, paths.length);
});

test('known temporary and browser cache paths are skipped only during general traversal', async t => {
  const root = fixture(t);
  const ignored = game(root, 'Local/Temp/Unpacked');
  const cache = game(root, 'Local/Google/Chrome/User Data/Default/Code Cache/Unpacked');
  const ordinary = game(root, 'Games/Temp/Windows');
  const previous = process.env['LOCALAPPDATA'];
  process.env['LOCALAPPDATA'] = path.join(root, 'Local');
  try {
    const session = createLibraryScanSession(registry, [root], { depth: 12, priorityPaths: [ignored, cache] });
    const exclusions: string[] = [], inaccessible: string[] = [];
    const controls = { onExcluded: (dir: string) => exclusions.push(dir), onUnreadable: (dir: string) => inaccessible.push(dir) };
    await session.nextPage(controls);
    assert.deepEqual((await session.nextPage(controls)).games.map(p => p.path), [ordinary]);
    assert.deepEqual(exclusions.sort(), [path.dirname(ignored), path.dirname(cache)].sort());
    assert.deepEqual(inaccessible, [], 'a deliberate cache exclusion is not a read failure');
    const explicit = createLibraryScanSession(registry, [ignored]);
    assert.deepEqual((await explicit.nextPage()).games.map(p => p.path), [ignored]);
  } finally {
    if (previous === undefined) delete process.env['LOCALAPPDATA']; else process.env['LOCALAPPDATA'] = previous;
  }
});

test('a drive removed after the quick checkpoint protects its whole root and drains dead work', async t => {
  const temporary = fixture(t), registered = path.join(temporary, 'Library');
  for (const name of ['A', 'B', 'C']) game(registered, name + '/Nested');
  const session = createLibraryScanSession(registry, [registered], { maxDirectories: 2 });
  await session.nextPage();
  fs.renameSync(registered, path.join(temporary, 'offline'));
  assert.equal((await session.nextPage()).complete, false, 'the first full page shares the quick budget');
  const protectedPaths: string[] = [];
  const next = await session.nextPage({ onUnreadable: directory => protectedPaths.push(directory) });
  assert.equal(next.complete, true, 'remaining stale tasks are discarded when their root goes offline');
  assert.deepEqual(protectedPaths, [registered]);
  assert.deepEqual(next.games, []);
});

test('a queued ancestor replaced with a junction is never followed on resume', async t => {
  const temporary = fixture(t), registered = path.join(temporary, 'Library');
  const category = path.join(registered, 'Category');
  fs.mkdirSync(path.join(category, 'Old'), { recursive: true });
  const target = path.join(temporary, 'Outside');
  game(target, 'Old');
  const session = createLibraryScanSession(registry, [registered]);
  await session.nextPage();
  fs.renameSync(category, path.join(temporary, 'retained-category'));
  fs.symlinkSync(target, category, process.platform === 'win32' ? 'junction' : 'dir');
  const protectedPaths: string[] = [];
  const page = await session.nextPage({ onUnreadable: p => protectedPaths.push(p) });
  assert.deepEqual(protectedPaths, [category]);
  assert.deepEqual(page.games, []);
  assert.equal(page.complete, true);
});

test('the public session gives two simulated Windows drives independent allowances',
  { skip: process.platform !== 'win32' }, async t => {
    // Intercept all directory reads and stats. No drive mappings or real drive
    // letters are touched; each virtual drive uses an isolated local fixture.
    const temp = fixture(t);
    for (const entry of ['one/A/child/deep', 'one/B/child/deep', 'two/Light/child']) {
      fs.mkdirSync(path.join(temp, entry), { recursive: true });
    }
    const first = 'S:\\', second = 'T:\\';
    function mapPath(value: fs.PathLike): string {
      const input = String(value), root = path.parse(input).root;
      assert.ok(root === first || root === second, 'unexpected virtual filesystem access');
      return path.join(temp, root === first ? 'one' : 'two', path.relative(root, input));
    }
    const stat = fs.lstatSync, read = fs.readdirSync, realpath = fs.realpathSync.native;
    const protectedPaths: string[] = [], seen: string[] = [];
    fs.lstatSync = ((p, opts) => stat(mapPath(p), opts)) as typeof fs.lstatSync;
    fs.readdirSync = ((p: fs.PathLike, opts: unknown) => Reflect.apply(read, fs, [mapPath(p), opts])) as typeof fs.readdirSync;
    fs.realpathSync.native = ((p: fs.PathLike) => { realpath(mapPath(p)); return String(p); }) as typeof realpath;
    try {
      const session = createLibraryScanSession(registry, ['S:\\A', 'S:\\B', 'T:\\Light'], {
        maxDirectories: 2, onStatus: p => seen.push(p.current), onUnreadable: p => protectedPaths.push(p),
      });
      await session.nextPage();
      assert.equal(seen.length, 4);
      assert.equal(seen.filter(p => p.startsWith(first)).length, 2);
      assert.equal(seen.filter(p => p.startsWith(second)).length, 2);
      const limited = await session.nextPage();
      assert.deepEqual(limited.limitedDrives, [first], 'both roots on the first drive shared two visits');
      let page = limited;
      while (!page.complete) page = await session.nextPage();
      assert.equal(seen.length, 8);
      assert.equal(seen.length, new Set(seen).size);
      assert.deepEqual(protectedPaths, []);
    } finally { fs.lstatSync = stat; fs.readdirSync = read; fs.realpathSync.native = realpath; }
  });
