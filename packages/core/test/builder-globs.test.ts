import assert from 'node:assert/strict';
import { closeSync } from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import test from 'node:test';

const require = createRequire(import.meta.url);
const { FileMatcher } = require('app-builder-lib/out/fileMatcher');
const { hasMagic } = require('app-builder-lib/out/util/filter');

test('electron-builder packs files which its checker, Universal and Squirrel can read', async (t) => {
  const { AsarPackager } = require('app-builder-lib/out/asar/asarUtil');
  const { checkFileInArchive } = require('app-builder-lib/out/asar/asarFileChecker');
  const universal = createRequire(require.resolve('@electron/universal'));
  const { generateAsarIntegrity } = universal('./asar-utils.js');
  const squirrel = createRequire(require.resolve('electron-winstaller'));
  const asar = squirrel('@electron/asar');

  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'indiedeck-asar-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const src = path.join(root, 'src');
  const assets = path.join(src, 'assets');
  await fs.mkdir(assets, { recursive: true });
  const pkg = path.join(src, 'package.json');
  const content = '{"name":"archive-fixture"}';
  const resource = path.join(assets, 'sample.txt');
  await fs.writeFile(pkg, content);
  await fs.writeFile(resource, 'unpacked text');
  const packager = new AsarPackager({ info: { getWorkspaceRoot: () => root } }, {
    defaultDestination: src, resourcePath: root, options: { smartUnpack: false },
    unpackPattern: (file: string) => file === resource,
  });
  await packager.pack([{ src, destination: src, files: [pkg, resource],
    metadata: new Map([[pkg, await fs.stat(pkg)], [resource, await fs.stat(resource)]]) }]);
  const archive = path.join(root, 'app.asar');
  assert.equal((await checkFileInArchive(archive, 'package.json', 'fixture')).size, content.length);
  assert.equal(asar.extractFile(archive, 'package.json').toString(), content);
  assert.equal(await fs.readFile(path.join(archive + '.unpacked', 'assets', 'sample.txt'), 'utf8'), 'unpacked text');
  assert.match(generateAsarIntegrity(archive).hash, /^[a-f0-9]{64}$/);
});

test('Squirrel temp cleanup removes only its tracked files and directories in both modes', async (t) => {
  const squirrel = createRequire(require.resolve('electron-winstaller'));
  const temp = squirrel('temp').track();
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'indiedeck-temp-cleanup-'));
  t.after(async () => {
    temp.track(false);
    await fs.rm(root, { recursive: true, force: true });
  });
  const sibling = path.join(root, 'keep.txt');
  await fs.writeFile(sibling, 'preserve');
  for (const mode of ['sync', 'async']) {
    const directory = temp.mkdirSync({ dir: root, prefix: 'tracked-dir-' });
    const file = temp.openSync({ dir: root, prefix: 'tracked-file-' });
    closeSync(file.fd);
    await fs.writeFile(path.join(directory, 'nested.txt'), 'temporary');
    const counts = mode === 'sync' ? temp.cleanupSync() : await temp.cleanup();
    assert.deepEqual(counts, { files: 1, dirs: 1 });
    assert.deepEqual(await fs.readdir(root), ['keep.txt']);
  }
});

test('electron-builder file filtering preserves inclusion, exclusion and partial directory matching', () => {
  const root = path.join(os.tmpdir(), 'indiedeck-builder-pattern-fixture');
  const matcher = new FileMatcher(root, root, (value: string) => value,
    ['**/*', '!**/*.map', '!secrets/**', '!**/*.test.js']);
  const filter = matcher.createFilter();
  const accepted = (name: string, directory = false) =>
    filter(path.join(root, ...name.split('/')), { isDirectory: () => directory });
  assert.equal(accepted('app/main.js'), true);
  assert.equal(accepted('app/.settings'), true, 'builder uses dot: true');
  assert.equal(accepted('app/main.js.map'), false);
  assert.equal(accepted('app/main.test.js'), false);
  assert.equal(accepted('secrets/key.txt'), false);
  assert.equal(accepted('node_modules', true), false, 'root dependencies are handled separately');

  // FileMatcher converts Windows-style pattern separators even on POSIX hosts.
  const selected = new FileMatcher(root, root, (value: string) => value, ['assets\\sprites']);
  const selectedFilter = selected.createFilter();
  const selectedEntry = (name: string, directory = false) =>
    selectedFilter(path.join(root, ...name.split('/')), { isDirectory: () => directory });
  assert.equal(selectedEntry('assets', true), true, 'parent directory must be traversable');
  assert.equal(selectedEntry('assets/sprites/avatar.png'), true);
  assert.equal(selectedEntry('assets/other/avatar.png'), false);
  const parsed: unknown[] = [];
  selected.computeParsedPatterns(parsed);
  assert.ok(parsed.some((pattern: any) => hasMagic(pattern)), 'directory pattern includes descendants');
});

test('electron universal matcher keeps basename and allowlist behavior', () => {
  const universalRequire = createRequire(require.resolve('@electron/universal'));
  const { minimatch } = universalRequire('minimatch');
  assert.equal(minimatch('assets/arm-only.node', '*.node', { matchBase: true }), true);
  assert.equal(minimatch('assets/arm-only.dll', '*.node', { matchBase: true }), false);
  assert.equal(minimatch('assets/.private.node', '*.node', { matchBase: true }), false);
  assert.equal(minimatch('assets/arm-only.node', '!*.node', { matchBase: true }), false);
});

test('electron universal ASAR merger honors its single-architecture allowlist', {
  skip: process.platform === 'win32' ? 'Upstream merger expects POSIX archive paths; exercised on Linux CI.' : false,
}, async () => {
  const universalEntry = require.resolve('@electron/universal');
  const universalRequire = createRequire(universalEntry);
  const asar = universalRequire('@electron/asar');
  const { mergeASARs } = universalRequire('./asar-utils.js');
  const tempRoot = path.resolve(os.tmpdir());
  const fixture = await fs.mkdtemp(path.join(tempRoot, 'indiedeck-builder-compat-'));
  try {
    const x64Dir = path.join(fixture, 'x64'), armDir = path.join(fixture, 'arm64');
    for (const directory of [x64Dir, armDir]) {
      await fs.mkdir(path.join(directory, 'assets'), { recursive: true });
      await fs.writeFile(path.join(directory, 'assets', 'common.txt'), 'same harmless content');
    }
    await fs.writeFile(path.join(armDir, 'assets', 'arm-only.node'), 'synthetic unique file');
    const x64 = path.join(fixture, 'x64.asar'), arm = path.join(fixture, 'arm.asar');
    await asar.createPackage(x64Dir, x64);
    await asar.createPackage(armDir, arm);
    const output = path.join(fixture, 'merged.asar');
    await assert.rejects(() => mergeASARs({ x64AsarPath: x64, arm64AsarPath: arm,
      outputAsarPath: output, singleArchFiles: '*.dll' }), /not covered by/);
    await mergeASARs({ x64AsarPath: x64, arm64AsarPath: arm,
      outputAsarPath: output, singleArchFiles: '*.node' });
    assert.equal(asar.extractFile(output, 'assets/arm-only.node').toString(), 'synthetic unique file');
    assert.equal(asar.extractFile(output, 'assets/common.txt').toString(), 'same harmless content');
  } finally {
    assert.equal(path.dirname(path.resolve(fixture)), tempRoot);
    assert.ok(path.basename(fixture).startsWith('indiedeck-builder-compat-'));
    await fs.rm(fixture, { recursive: true, force: true });
  }
});
