import { createHash } from 'node:crypto';
import { lstat, open } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import yaml from 'js-yaml';

const stableTag = /^v(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
const usage = 'node scripts/check-release-assets.mjs vX.Y.Z <배포 파일 폴더>';

// Hash large binaries in one pass. Capture text only for the two manifests.
async function readAsset(file, { installer = false, textLimit = 0 } = {}) {
  const listed = await lstat(file);
  if (!listed.isFile()) throw new Error(path.basename(file) + ': 일반 파일이 필요합니다.');
  const handle = await open(file, 'r');
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.dev !== listed.dev || stat.ino !== listed.ino || !stat.size) {
      throw new Error(path.basename(file) + ': 파일이 비었거나 검사 중 교체되었습니다.');
    }
    const sha256 = createHash('sha256');
    const sha512 = installer ? createHash('sha512') : undefined;
    const chunks = [];
    let size = 0;
    for await (const chunk of handle.createReadStream({ autoClose: false })) {
      size += chunk.length;
      if (textLimit && size > textLimit) throw new Error(path.basename(file) + ': 메타데이터가 너무 큽니다.');
      sha256.update(chunk);
      sha512?.update(chunk);
      if (textLimit) chunks.push(chunk);
    }
    if (size !== stat.size) throw new Error(path.basename(file) + ': 검사 중 크기가 변경되었습니다.');
    return { size, sha256: sha256.digest('hex'), sha512: sha512?.digest('base64'),
      text: textLimit ? Buffer.concat(chunks).toString('utf8') : undefined };
  } finally {
    await handle.close();
  }
}

export function assertInstallerMetadata(latest, version, installerName, size, sha512) {
  const entry = latest?.files?.[0];
  if (latest?.version !== version || latest.path !== installerName || latest.sha512 !== sha512 ||
      !Array.isArray(latest.files) || latest.files.length !== 1 ||
      entry?.url !== installerName || entry.size !== size || entry.sha512 !== sha512) {
    throw new Error('latest.yml: NSIS 설치 파일의 버전, 이름, 크기 또는 SHA-512가 일치하지 않습니다.');
  }
}

function parseChecksums(text, expected) {
  const hashes = new Map();
  const lines = text.replace(/\r?\n$/, '').split(/\r?\n/);
  for (const line of lines) {
    const match = /^([a-f\d]{64})  (.+)$/i.exec(line);
    if (!match || !expected.includes(match[2]) || hashes.has(match[2])) {
      throw new Error('SHA256SUMS.txt: 잘못된 줄, 예상하지 않은 파일 또는 중복 파일명이 있습니다.');
    }
    hashes.set(match[2], match[1].toLowerCase());
  }
  for (const name of expected) {
    if (!hashes.has(name)) throw new Error('SHA256SUMS.txt: 항목이 누락되었습니다 (' + name + ').');
  }
  return hashes;
}

export async function verifyReleaseAssets(tag, directory) {
  if (!stableTag.test(tag) || !directory) throw new Error('사용법: ' + usage);
  if (!(await lstat(directory)).isDirectory()) throw new Error('실제 배포 파일 폴더를 선택하세요.');
  const version = tag.slice(1);
  const setup = 'IndieDeck-Setup-' + version + '-x64.exe';
  const names = [setup, setup + '.blockmap', 'IndieDeck-Portable-' + version + '-x64.exe', 'latest.yml'];
  const manifest = await readAsset(path.join(directory, 'SHA256SUMS.txt'), { textLimit: 64 * 1024 });
  const expected = parseChecksums(manifest.text, names);
  let installer, latest;
  for (const name of names) {
    const asset = await readAsset(path.join(directory, name), { installer: name === setup,
      textLimit: name === 'latest.yml' ? 4 * 1024 * 1024 : 0 });
    if (expected.get(name) !== asset.sha256) throw new Error(name + ': SHA256SUMS.txt와 SHA-256이 일치하지 않습니다.');
    if (name === setup) installer = asset;
    if (name === 'latest.yml') {
      try { latest = yaml.load(asset.text); }
      catch { throw new Error('latest.yml: YAML 형식을 읽을 수 없습니다.'); }
    }
  }
  assertInstallerMetadata(latest, version, setup, installer.size, installer.sha512);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [tag, directory, ...extra] = process.argv.slice(2);
  if (tag === '--help' && !directory) {
    console.log('사용법: ' + usage);
  } else if (extra.length || !stableTag.test(tag) || !directory) {
    console.error('사용법: ' + usage);
    process.exitCode = 2;
  } else {
    try {
      await verifyReleaseAssets(tag, directory);
      console.log('[release:assets] ' + tag + ' 파일 5개 확인. SHA-256 4개 및 자동 업데이트용 설치 파일 SHA-512와 크기가 일치합니다.');
    } catch (error) {
      console.error('[release:assets] ' + error.message);
      process.exitCode = 1;
    }
  }
}
