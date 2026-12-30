import { createHash, randomBytes } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { validId } from './plan.mjs';
import { aggregate } from './verdict.mjs';

const encode = report => JSON.stringify(report, null, 2) + '\n';
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
export const runId = () => new Date().toISOString().replace(/[-:.]/g, '') + '-' + randomBytes(6).toString('hex');

function ensureFolder(directory, create) {
  if (create && !fs.existsSync(directory)) fs.mkdirSync(directory, { mode: 0o700 });
  const file = fs.lstatSync(directory);
  if (!file.isDirectory() || file.isSymbolicLink() || fs.realpathSync(directory) !== directory) {
    throw Error('unsafe-report-directory');
  }
  return directory;
}

export function reportRoot(root, create) {
  return ensureFolder(path.join(ensureFolder(path.join(root, 'out'), create), 'offline'), create);
}

export function previous(root, id) {
  if (!validId(id)) throw Error('invalid-retry');
  const folder = ensureFolder(path.join(reportRoot(root, false), id), false);
  const file = path.join(folder, 'report.json');
  const info = fs.lstatSync(file);
  if (!info.isFile() || info.nlink !== 1 || info.size > 1024 * 1024) throw Error('invalid-retry');
  const raw = fs.readFileSync(file, 'utf8');
  let report;
  try { report = JSON.parse(raw); } catch { throw Error('invalid-retry'); }
  if (encode(report) !== raw || report?.id !== id || !Array.isArray(report.stages) ||
      report.stages.some(row => !row || typeof row.id !== 'string') ||
      report.summary?.status !== 'failed' || aggregate(report.stages).status !== 'failed') throw Error('invalid-retry');
  return report;
}

// SHA alone does not identify a dirty checkout. Include new and deleted
// files in the source fingerprint, without recording their contents or names.
export function sourceState(root) {
  const git = (...args) => execFileSync('git', ['--no-optional-locks', ...args], {
    cwd: root, windowsHide: true, encoding: 'utf8', timeout: 15000, stdio: ['ignore', 'pipe', 'pipe'],
  }).trimEnd();
  const head = git('rev-parse', 'HEAD');
  const dirty = git('status', '--porcelain=v1', '--untracked-files=all').length > 0;
  const files = git('ls-files', '-z', '--cached', '--others', '--exclude-standard', '--',
    'packages', 'scripts', 'locales', 'registry', 'extensions/browser-companion', 'tsconfig*.json',
    'package.json', 'package-lock.json', 'CHANGELOG.md').split('\0').filter(Boolean).sort();
  if (!files.includes('scripts/verify-offline.mjs') || !files.includes('package.json')) throw Error('source-inventory');
  const tree = createHash('sha256');
  for (const name of files) {
    const location = path.join(root, name);
    const info = fs.lstatSync(location, { throwIfNoEntry: false });
    if (info && !info.isFile()) throw Error('source-file-type');
    tree.update(JSON.stringify([name, info ? hash(fs.readFileSync(location)) : null]));
  }
  return { head, dirty, files: files.length, digest: tree.digest('hex') };
}

export function saveReport(directory, report) {
  const current = path.join(directory, 'report.json');
  const next = path.join(directory, 'report.next');
  report.summary = aggregate(report.stages);
  if (report.invalidated) report.summary.status = 'invalidated';
  else if (report.state !== 'finished') report.summary.status = 'incomplete';
  fs.writeFileSync(next, encode(report), { flag: 'wx', mode: 0o600, flush: true });
  fs.renameSync(next, current);
}

export function exitStatus(report) {
  if (report.state !== 'finished' || report.invalidated) return 1;
  if (report.summary.status === 'passed') return 0;
  if (report.summary.status === 'partial') return report.strict ? 2 : 0;
  return 1;
}
