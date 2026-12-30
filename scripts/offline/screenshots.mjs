// Standalone checks keep their existing output folder. The integrated runner
// supplies a directory token instead of accepting arbitrary output paths.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { validId } from './plan.mjs';

const out = fileURLToPath(new URL('../../out', import.meta.url));
export function screenshotDirectory(token, base = out) {
  if (token === undefined) return base;
  const [id, stage, ...rest] = token.split('/');
  if (!validId(id) || !/^[a-z0-9-]+(?:\.[a-z0-9-]+)*\.(ko|en)$/.test(stage) || rest.length) {
    throw Error('invalid-screenshot-target');
  }
  const folder = path.join(base, 'offline', id, stage + '.screens');
  const stat = fs.lstatSync(folder);
  if (!stat.isDirectory() || stat.isSymbolicLink() || fs.realpathSync(folder) !== folder) {
    throw Error('unsafe-screenshot-target');
  }
  return folder;
}

export function saveScreenshot(filename, png) {
  const token = process.env.INDIEDECK_CHECK_SCREENSHOTS;
  if (!/^[a-z0-9-]+\.png$/.test(filename)) throw Error('invalid-screenshot-name');
  const file = path.join(screenshotDirectory(token), filename);
  fs.writeFileSync(file, png, { flag: token === undefined ? 'w' : 'wx' });
}

// Match the scenario images by name so a single surviving frame cannot
// stand in for a missing confirmation, recovery or settings screen.
const scenarios = {
  'p0.paths': ['xunity-recovery', 'xunity-selection'],
  'p1.local-service': ['local-service'],
  'p1.managed-service': ['managed-service'],
  'p1.translation-memory': ['translation-memory'],
  'p2.mod-target': ['mod-install', 'mod-recovery', 'mod-copy-review', 'mod-progress', 'mod-removal-preview', 'mod-removal-restore',
    'mod-batch-stop', 'font-batch-stop', 'font-batch-partial'],
  'p2.mod-installations': ['mod-installation-review', 'mod-installation-linked', 'mod-installation-first'],
  'p2.mod-profiles': ['mod-profiles', 'mod-dependencies', 'mod-transition-user', 'mod-switch-blocked', 'mod-transition',
    'mod-switch-confirm', 'mod-switch-recover', 'mod-switch-recover-confirm'],
  'p3.ocr': ['ocr-review', 'ocr-running'],
  flow: ['flow', 'progress', 'gaming', 'stores', 'scan', 'thumbnail', 'store-artwork', 'library-classification', 'fonts',
    'mtool', 'maintenance', 'game-write-guard', 'reinstall', 'config-comparison', 'security', 'archives', 'updates'].map(name => 'desktop-' + name),
};

export function inspectScreenshots(folder, locale, stage) {
  const files = fs.readdirSync(folder).sort();
  if (!files.length) throw Error('missing-screenshots');
  const expected = scenarios[stage.slice(0, -3)];
  if (!expected || files.length !== expected.length ||
      !expected.every(name => files.includes(name + '-' + locale + '.png'))) throw Error('unexpected-screenshot');
  return files.map(file => {
    const target = path.join(folder, file);
    const stat = fs.lstatSync(target);
    if (!/^[a-z0-9-]+\.png$/.test(file) || !file.endsWith('-' + locale + '.png') ||
        !stat.isFile() || stat.nlink !== 1 || stat.size > 16 * 1024 * 1024) throw Error('unexpected-screenshot');
    const data = fs.readFileSync(target);
    if (data.length < 45 || data.toString('hex', 0, 8) !== '89504e470d0a1a0a' ||
        data.toString('ascii', 12, 16) !== 'IHDR' || !data.readUInt32BE(16) || !data.readUInt32BE(20) ||
        data.subarray(-12).toString('hex') !== '0000000049454e44ae426082') throw Error('invalid-screenshot');
    return { file: path.basename(folder) + '/' + file, bytes: data.length,
      width: data.readUInt32BE(16), height: data.readUInt32BE(20),
      sha256: createHash('sha256').update(data).digest('hex') };
  });
}
