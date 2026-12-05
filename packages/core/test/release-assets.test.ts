import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { verifyReleaseAssets } from '../../../scripts/check-release-assets.mjs';

const tag = 'v0.1.23';
const setup = 'IndieDeck-Setup-0.1.23-x64.exe';
const names = [setup, setup + '.blockmap', 'IndieDeck-Portable-0.1.23-x64.exe', 'latest.yml'];
const installer = Buffer.alloc(256 * 1024, 0x61);
const sha512 = createHash('sha512').update(installer).digest('base64');
const cli = fileURLToPath(new URL('../../../scripts/check-release-assets.mjs', import.meta.url));

async function fixture(t: TestContext) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'indiedeck-assets-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const latest = { version: tag.slice(1), path: setup, sha512, files: [{ url: setup, size: installer.length, sha512 }] };
  await fs.writeFile(path.join(dir, setup), installer);
  await fs.writeFile(path.join(dir, names[1]!), 'blockmap bytes');
  await fs.writeFile(path.join(dir, names[2]!), 'portable bytes');
  await fs.writeFile(path.join(dir, 'latest.yml'), JSON.stringify(latest));
  const manifest = path.join(dir, 'SHA256SUMS.txt');
  async function writeChecksums() {
    const lines = [];
    for (const name of names) {
      const hash = createHash('sha256').update(await fs.readFile(path.join(dir, name))).digest('hex');
      lines.push(hash + '  ' + name);
    }
    await fs.writeFile(manifest, lines.join('\r\n') + '\r\n');
    return lines;
  }
  const lines = await writeChecksums();
  return { dir, latest, manifest, lines, writeChecksums };
}

test('the release assets CLI accepts a staged directory and rejects incorrect arguments', async (t) => {
  const { dir } = await fixture(t);
  await fs.mkdir(path.join(dir, 'win-unpacked'));
  const run = (...args: string[]) => spawnSync(process.execPath, [cli, ...args], { encoding: 'utf8', windowsHide: true });
  const valid = run(tag, dir);
  assert.equal(valid.status, 0, valid.stderr);
  assert.match(valid.stdout, /SHA-512/);
  assert.equal(run('--help').status, 0);
  assert.equal(run('v0.1.23-beta', dir).status, 2);
  assert.equal(run(tag).status, 2);
  assert.equal(run(tag, dir, 'extra').status, 2);
  await fs.writeFile(path.join(dir, setup), 'different installer');
  assert.equal(run(tag, dir).status, 1);
});

test('requires four unique checksums for exactly the expected fixed names', async (t) => {
  const { dir, manifest, lines } = await fixture(t);
  for (const invalid of [
    lines.slice(1), [...lines, lines[1]], [lines[0], ...lines.slice(0, 3)],
    [lines[0]!.replace(setup, '../other.exe'), ...lines.slice(1)],
    [lines[0]!.replace(/^./, 'z'), ...lines.slice(1)],
  ]) {
    await fs.writeFile(manifest, invalid.join('\n'));
    await assert.rejects(verifyReleaseAssets(tag, dir), /SHA256SUMS/);
  }
});

test('a corrupt portable, blockmap or manifest does not pass the release gate', async (t) => {
  const { dir } = await fixture(t);
  for (const name of names.slice(1)) {
    const file = path.join(dir, name);
    const original = await fs.readFile(file);
    await fs.appendFile(file, 'x');
    await assert.rejects(verifyReleaseAssets(tag, dir), /SHA-256/);
    await fs.writeFile(file, original);
  }
  await fs.unlink(path.join(dir, setup));
  await assert.rejects(verifyReleaseAssets(tag, dir), /ENOENT/);
  await fs.mkdir(path.join(dir, setup));
  await assert.rejects(verifyReleaseAssets(tag, dir), /일반 파일/);
});

test('even a consistent checksum manifest must agree with the actual updater target', async (t) => {
  const { dir, latest, writeChecksums } = await fixture(t);
  const entry = latest.files[0]!;
  const invalid = [
    'files: [', JSON.stringify({ ...latest, version: '0.1.24' }),
    JSON.stringify({ ...latest, path: names[2] }), JSON.stringify({ ...latest, sha512: 'wrong' }),
    ...[[], [entry, entry], [{ ...entry, url: '../' + setup }], [{ ...entry, size: entry.size - 1 }],
      [{ ...entry, sha512: 'wrong' }]].map(files => JSON.stringify({ ...latest, files })),
  ];
  for (const text of invalid) {
    await fs.writeFile(path.join(dir, 'latest.yml'), text);
    await writeChecksums();
    await assert.rejects(verifyReleaseAssets(tag, dir), /latest\.yml/);
  }
});

test('a linked release artifact is rejected even when its bytes match', async (t) => {
  const { dir } = await fixture(t);
  const artifact = path.join(dir, setup);
  const other = path.join(dir, 'same-bytes');
  await fs.rename(artifact, other);
  try {
    await fs.symlink(other, artifact, 'file');
  } catch (error) {
    if (process.platform === 'win32' && (error as NodeJS.ErrnoException).code === 'EPERM') {
      t.skip('Creating file symlinks needs permission on this Windows runner.');
      return;
    }
    throw error;
  }
  await assert.rejects(verifyReleaseAssets(tag, dir), /일반 파일/);
});
