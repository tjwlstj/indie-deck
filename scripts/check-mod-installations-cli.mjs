// Reopen the compiled CLI between every query. All files and workers live
// under one temporary tree, and only synthetic backups reach the scanner.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createStoppedInstall, installFixtureEnv, offlineInstallGuard, pauses } from './fixtures/mod-installations.mjs';
import { createMixedInstall, variants, verifyRemovalCopies } from './fixtures/mod-mixed-installations.mjs';
import { checkFirstFiles, checkFirstReceipt, checkFirstRemoval, checkFirstRoot,
  checkFirstRow, createFirstInstall, firstInstalls } from './fixtures/mod-first-install.mjs';

const temp = await fs.mkdtemp(path.join(os.tmpdir(), 'indiedeck-mod-installations-'));
const cli = fileURLToPath(new URL('../packages/cli/dist/index.js', import.meta.url));
const probe = new URL('./fixtures/mod-installations.mjs', import.meta.url).href;
const languages = ['ko', 'en'];
const hash = value => createHash('sha256').update(value).digest('hex');
const catalog = {};
let calls = 0;

async function snapshot(root) {
  const files = (await fs.readdir(root, { recursive: true })).sort();
  return Promise.all(files.map(async rel => {
    const file = path.join(root, rel), stat = await fs.lstat(file, { bigint: true });
    return [rel, stat.ino, stat.mtimeNs, stat.ctimeNs, stat.isFile() ? hash(await fs.readFile(file)) : null];
  }));
}

function caller(files, locale) {
  return (sub, args, code = 0, scan) => {
    const env = installFixtureEnv(temp, files.home);
    // Installation review must work even without a registry or library.
    if (sub === 'installations') env.INDIEDECK_REGISTRY = path.join(files.root, 'absent');
    const preload = ['--import', offlineInstallGuard];
    if (scan) {
      const params = [process.pid, scan.backup, scan.result];
      const script = 'import {probeInstallRestore} from ' + JSON.stringify(probe) +
        ';await probeInstallRestore(...' + JSON.stringify(params) + ');';
      preload.push('--import', 'data:text/javascript,' + encodeURIComponent(script));
    }
    const command = sub === 'preview' ? ['uninstall', files.game, ...args, '--dry-run'] :
      sub === 'remove' ? ['uninstall', files.game, '--json'] :
      ['mods', sub, ...(args.includes('--help') ? [] : [files.game]), ...args];
    const child = spawnSync(process.execPath, [...preload, cli, '--locale', locale, ...command], {
      cwd: files.root, env, encoding: 'utf8', timeout: 12_000, windowsHide: true,
    });
    if (child.error) throw child.error;
    const text = child.stdout + child.stderr;
    assert.equal(child.status, code, [locale, sub, ...args, text].join(' '));
    assert.doesNotMatch(text, /ui\.mods\.|ui\.security\.|cli\.modInstallations\.|Language=en|fixture-private/);
    assert.ok(!text.includes(path.basename(files.root)), text);
    calls++;
    if (!args.includes('--json')) return text;
    assert.equal(child.stderr, '');
    return JSON.parse(child.stdout);
  };
}

const approval = (action, revision) => ['--action', action, '--revision', revision, '--game-closed', '--yes', '--json'];
function checkArguments(run, item, labels) {
  const rev = item.revision;
  const request = approval('finish', rev);
  assert.equal(run('installations', ['--help']).trim(), labels.usage);
  for (const bad of [
    ['--yes', '--json'], ['--revision', rev, '--json'], ['--action', 'close', '--json'],
    request.filter(x => x !== '--yes'), request.filter(x => x !== '--game-closed'),
    approval('replace', rev), approval('finish', rev.slice(0, 63)),
    [...request, '--yes'], [...request, '--revision', rev], [...request, '--action=restore'],
    [...request, '--trace'], [...request, '--loader=melonloader'], [...request, 'extra'],
  ]) assert.deepEqual(run('installations', bad, 1), { error: labels.usage });
}

async function check(loader, pause) {
  const f = await createStoppedInstall(temp, loader, pause);
  const original = ['opened', 'write'].includes(pause);
  const empty = pause === 'emptyReceipt', recorded = pause === 'published';
  const state = original ? 'original' : empty ? 'unverified' : recorded ? 'recorded' : 'replaced';
  const receipt = empty ? 'empty' : recorded ? 'verified' : 'missing';
  const action = original || recorded ? 'close' : pause === 'publish' ? 'restore' : 'finish';
  const inspect = () => snapshot(f.root);
  const before = await inspect();
  let preview;
  for (const locale of languages) {
    const run = caller(f, locale);
    const { ui, cli: { modInstallations: labels } } = catalog[locale];
    const review = run('installations', ['--json']);
    if (preview) assert.deepEqual(review, preview);
    preview = review;
    assert.equal(review.status, 'found');
    assert.equal(review.items.length, 1);
    const item = review.items[0];
    assert.match(item.revision, /^[a-f0-9]{64}$/);
    assert.ok(item.backup.startsWith('.indiedeck/backups/') && item.backup.endsWith('/' + f.output));
    assert.deepEqual(item, {
      name: 'Paper', loaderId: loader, file: f.output, backup: item.backup, state, receipt, backupVerified: true,
      revision: item.revision, actions: empty ? [] : state === 'replaced' ? ['finish', 'restore'] : ['close'],
    });
    const text = run('installations', []);
    for (const part of [labels.title, labels.found, labels.state[state], labels.receipt[receipt], labels.backup,
      f.output, item.backup, empty ? labels.hold : labels.confirm]) assert.ok(text.includes(part), part);
    assert.equal(text.includes(item.revision), !empty);
    for (const choice of ['finish', 'restore', 'close', 'finalize']) {
      assert.equal(text.includes('--action ' + choice + ' · ' + labels.action[choice]), item.actions.includes(choice));
    }
    const list = run('list', ['--json']);
    assert.ok(list.mods.some(m => m.id === 'Paper' && m.loaderId === loader));
    assert.deepEqual(list.installations, review);
    assert.equal(run('recovery', ['--json']).status, 'clear');
    assert.deepEqual(run('add', [f.source, '--loader', loader, '--dry-run', '--json'], 1), { error: ui.mods.installPending });
    assert.deepEqual(run('installations', approval(action, '0'.repeat(64)), 1), { error: ui.mods.stale });
    if (pause === 'renamed' && loader === 'bepinex5') checkArguments(run, item, labels);
  }
  const item = preview.items[0];
  const locale = loader === 'bepinex5' ? 'ko' : 'en';
  const run = caller(f, locale);
  const approve = (code, result) => run('installations', approval(action, item.revision), code,
    result ? { backup: item.backup, result } : undefined);
  if (action === 'restore') {
    for (const [result, key] of [['wrong', 'changed'], ['attention', 'attention'],
      ['not-checked', 'notChecked'], ['missing-version', 'notChecked']]) {
      assert.deepEqual(approve(1, result), { error: catalog[locale].ui.security.block[key] });
      assert.deepEqual(await inspect(), before);
    }
  }
  assert.deepEqual(await inspect(), before);
  const stale = { error: catalog[locale].ui.mods.stale };
  if (empty) assert.deepEqual(approve(1), stale);
  else assert.deepEqual(approve(0, action === 'restore' ? 'clean' : undefined), { resolved: action });
  const after = await inspect();
  assert.deepEqual(run('installations', ['--json']), empty ? preview : { status: 'clear', items: [] });
  assert.deepEqual(approve(1), stale);
  assert.deepEqual(await inspect(), after);
  if (empty) assert.deepEqual(after, before);
  assert.equal(await fs.readFile(f.target, 'utf8'), original || action === 'restore' ? 'original' : 'installed');
  assert.equal(await fs.readFile(path.join(f.game, item.backup), 'utf8'), 'original');
  if (recorded || (!empty && action === 'finish')) {
    const doc = JSON.parse(await fs.readFile(f.receipt, 'utf8'));
    assert.equal(doc.componentId, 'Paper');
    assert.deepEqual(doc.entries, [{ path: f.output, operation: 'modify', sha256: hash('installed'),
      backup: item.backup, backupSha256: hash('original') }]);
  } else if (empty) assert.equal(await fs.readFile(f.receipt, 'utf8'), '');
  else await assert.rejects(fs.lstat(f.receipt), { code: 'ENOENT' });
  // The only existing payload that may change during resolution is the
  // target in an explicitly approved original restore. Keep every old copy.
  const payloads = rows => rows.filter(([rel, , , , bytes]) => {
    const file = path.join(f.root, rel);
    return bytes && !rel.split(path.sep).includes('mod-installs') &&
      !(file === f.receipt && !recorded) && !(file === f.target && action === 'restore');
  });
  assert.deepEqual(payloads(after), payloads(before));
}

async function checkMixed(variant, locale) {
  const f = await createMixedInstall(temp, variant);
  const { game, linked, other } = f;
  const { ui, cli: { modInstallations: labels } } = catalog[locale];
  const run = caller(f, locale);
  const review = () => run('installations', ['--json']);
  const inspect = () => snapshot(f.root);
  const before = await inspect();
  const installed = review();
  assert.equal(installed.status, 'found');
  assert.equal(installed.items.length, 2);
  const row = installed.items.find(item => item.loaderId === linked.loaderId);
  const peer = installed.items.find(item => item.loaderId === other.loaderId);
  assert.deepEqual([row.state, row.receipt, row.actions, row.file, row.name, row.backupVerified],
    ['linked', 'linked', ['finalize'], linked.file, linked.name, true]);
  assert.deepEqual([peer.file, peer.name, peer.actions, peer.state, peer.receipt,
    peer.backupVerified, peer.waitingForPublication], [other.file, other.name, [], 'unverified', 'missing', true, true]);
  assert.match(row.temporary, /^\.indiedeck\/receipts\/\.indiedeck-receipt-[a-f0-9-]{36}\.tmp$/);
  const alias = path.join(game, row.temporary);
  const record = path.join(game, '.indiedeck/receipts/mod-' + linked.name + '.json');
  const stat = await fs.lstat(record, { bigint: true });
  assert.equal(stat.nlink, 2n);
  assert.equal((await fs.lstat(alias, { bigint: true })).ino, stat.ino);
  const bytes = await fs.readFile(record);
  const listed = run('list', ['--json']);
  assert.deepEqual(listed.installations, installed);
  for (const item of [linked, other]) assert.ok(listed.mods.some(mod =>
    mod.file === item.file && mod.loaderId === item.loaderId));
  const text = run('installations', []);
  for (const piece of [labels.state.linked, labels.receipt.linked, labels.temporary, labels.action.finalize,
    row.temporary, row.revision, linked.file, other.file, linked.name, other.name, labels.waitingForPublication,
    labels.receipt.missing, peer.backup]) assert.ok(text.includes(piece), piece);
  const authorize = approval('finalize', row.revision);
  for (const flag of ['--yes', '--game-closed']) {
    assert.deepEqual(run('installations', authorize.filter(v => v !== flag), 1), { error: labels.usage });
  }
  const stale = { error: ui.mods.stale };
  assert.deepEqual(run('installations', approval('close', row.revision), 1), stale);
  assert.deepEqual(run('installations', approval('finalize', peer.revision), 1), stale);
  assert.deepEqual(run('preview', [linked.name, '--json'], 1), { error: ui.operation.receiptBlocked });
  assert.deepEqual(await inspect(), before);

  assert.deepEqual(run('installations', authorize), { resolved: 'finalize' });
  const afterLink = await inspect();
  assert.deepEqual(run('installations', authorize, 1), stale);
  const resolved = await fs.lstat(record, { bigint: true });
  assert.deepEqual([resolved.ino, resolved.nlink, resolved.mtimeNs], [stat.ino, 1n, stat.mtimeNs]);
  assert.deepEqual(await fs.readFile(record), bytes);
  await assert.rejects(fs.lstat(alias), { code: 'ENOENT' });
  const entries = review().items;
  const verified = entries.find(item => item.loaderId === linked.loaderId);
  assert.deepEqual([verified.state, verified.actions, verified.temporary], ['recorded', ['close'], undefined]);
  const released = entries.find(item => item.loaderId === other.loaderId);
  assert.equal(released.state, 'replaced');
  assert.ok(!released.waitingForPublication);
  assert.deepEqual(await inspect(), afterLink);
  assert.deepEqual(run('installations', approval('close', verified.revision)), { resolved: 'close' });
  const afterClose = await inspect();
  const checkRemoval = (plan, expected) => {
    assert.equal(plan.length, expected.length);
    for (const item of expected) {
      const entry = plan.find(row => row.receipt === item.name);
      assert.deepEqual([entry.restored, entry.removed, entry.keptModified, entry.missing], [[item.file], [], [], []]);
    }
  };
  checkRemoval(run('preview', [linked.name, '--json']), [linked]);
  const next = review();
  assert.equal(next.items.length, 1);
  const [remaining] = next.items;
  assert.deepEqual([remaining.file, remaining.state, remaining.actions], [other.file, 'replaced', ['finish', 'restore']]);
  assert.deepEqual(await inspect(), afterClose);
  assert.deepEqual(run('installations', approval('finish', remaining.revision)), { resolved: 'finish' });
  const after = await inspect();
  assert.deepEqual(review(), { status: 'clear', items: [] });
  checkRemoval(run('preview', [other.name, '--json']), [other]);
  const preview = run('preview', ['--json']);
  checkRemoval(preview, [linked, other]);
  assert.deepEqual(await inspect(), after);
  const unchanged = rows => rows.filter(([rel, , , , value]) => value &&
    !rel.split(path.sep).some(dir => dir === 'mod-installs' || dir === 'receipts'));
  for (const state of [afterLink, afterClose, after]) assert.deepEqual(unchanged(state), unchanged(before));
  assert.equal(path.dirname(f.root), temp);
  assert.equal(await fs.realpath(game), path.join(f.root, '두 로더'));
  assert.equal(await fs.readFile(path.join(f.root, '.owner'), 'utf8'), String(process.pid));
  assert.deepEqual(run('remove', ['--json']), preview);
  const removed = await inspect();
  assert.deepEqual(review(), { status: 'clear', items: [] });
  assert.equal(run('recovery', ['--json']).status, 'clear');
  assert.deepEqual(await inspect(), removed);
  const keep = rows => Object.fromEntries(rows.flatMap(([rel, ...info]) => {
    const relative = path.relative(game, path.join(f.root, rel)).split(path.sep).join('/');
    return info.at(-1) && !relative.startsWith('../') && !relative.startsWith('.indiedeck/receipts/') &&
      relative !== linked.file && relative !== other.file ? [[relative, info]] : [];
  }));
  const old = keep(after), current = keep(removed);
  for (const file of verifyRemovalCopies([linked, other], old, current)) delete current[file];
  assert.deepEqual(current, old);
  for (const item of [linked, other]) {
    assert.equal(await fs.readFile(path.join(game, item.file), 'utf8'), item.before);
    await assert.rejects(fs.lstat(path.join(game, '.indiedeck/receipts/mod-' + item.name + '.json')), { code: 'ENOENT' });
  }
}

async function checkFirst(first, locale) {
  const f = await createFirstInstall(temp, locale, first);
  const { game } = f;
  const run = caller(f, locale);
  const { ui, cli: { modInstallations: labels } } = catalog[locale];
  const inspect = () => snapshot(f.root);
  const files = rows => Object.fromEntries(rows.flatMap(([rel, ...info]) => {
    const name = path.relative(game, path.join(f.root, rel)).split(path.sep).join('/');
    return info.at(-1) && !name.startsWith('../') ? [[name, info]] : [];
  }));
  const before = await inspect();
  const initial = run('list', ['--json']);
  assert.deepEqual(run('add', [f.source, '--loader', first.loaderId, '--dry-run', '--json'], 1),
    { error: ui.mods.installPending });
  assert.deepEqual(await inspect(), before);
  const stages = [first.stop];
  if (first.stop === 'dll-linked') stages.push('added');
  if (first.stop === 'linked') stages.push('recorded');
  const stale = { error: ui.mods.stale };
  const review = () => run('installations', ['--json']);
  let alias, previous;
  for (const state of stages) {
    const unchanged = await inspect();
    const current = review();
    if (!previous) assert.deepEqual(current, initial.installations);
    assert.equal(current.status, 'found');
    assert.equal(current.items.length, 1);
    const [item] = current.items;
    const { action, key, paths } = checkFirstRow(item, first, state);
    assert.match(item.revision, /^[a-f0-9]{64}$/);
    assert.notEqual(item.revision, previous);
    previous = item.revision;
    if (item.temporary) alias = item.temporary;
    const text = run('installations', []);
    for (const part of [labels.firstInstall, labels.state[state], labels.receipt[item.receipt],
      '--action ' + action + ' · ' + labels.action[key], item.revision, ...paths]) assert.ok(text.includes(part), part);
    assert.doesNotMatch(text, /--action restore|\.indiedeck\/backups|undefined/);
    assert.ok(!text.includes(labels.backup) && !text.includes(labels.unverifiedBackup));
    const request = approval(action, item.revision);
    for (const flag of ['--yes', '--game-closed']) {
      assert.deepEqual(run('installations', request.filter(value => value !== flag), 1), { error: labels.usage });
    }
    assert.deepEqual(run('installations', approval('restore', item.revision), 1), stale);
    assert.deepEqual(await inspect(), unchanged);
    assert.deepEqual(run('installations', request), { resolved: action });
    const accepted = await inspect();
    assert.deepEqual(run('installations', request, 1), stale);
    assert.deepEqual(await inspect(), accepted);
  }
  const final = await inspect();
  assert.deepEqual(review(), { status: 'clear', items: [] });
  checkFirstFiles(first, files(before), files(final), alias);
  assert.deepEqual(await inspect(), final);
  if (first.stop === 'vacant') return;
  await checkFirstReceipt(game, first);
  const preview = run('preview', ['--json']);
  assert.deepEqual(await inspect(), final);
  await checkFirstRoot(f.root, temp, game, process.pid);
  const result = run('remove', ['--json']);
  assert.deepEqual(result, preview);
  const removed = await inspect();
  checkFirstRemoval(first, result, files(final), files(removed));
  assert.deepEqual(review(), { status: 'clear', items: [] });
  assert.equal(run('recovery', ['--json']).status, 'clear');
  assert.deepEqual(await inspect(), removed);
}

try {
  for (const lang of languages) {
    const file = new URL('../locales/' + lang + '.json', import.meta.url);
    catalog[lang] = JSON.parse(await fs.readFile(file, 'utf8'));
  }
  for (const loader of ['bepinex5', 'melonloader']) for (const pause of pauses) await check(loader, pause);
  assert.equal(calls, 216);
  for (const variant of variants) for (const locale of languages) await checkMixed(variant, locale);
  assert.equal(calls, 300);
  for (const locale of languages) for (const first of firstInstalls(locale)) await checkFirst(first, locale);
  assert.equal(calls, 432);
} finally {
  assert.equal(path.dirname(temp), path.resolve(os.tmpdir()));
  assert.match(path.basename(temp), /^indiedeck-mod-installations-[a-zA-Z0-9]+$/);
  assert.equal(await fs.realpath(temp), temp);
  await fs.rm(temp, { recursive: true, force: true, maxRetries: 3 });
}
console.log('Mod installations OK (ko/en, ' + calls + ' compiled CLI calls, 12 interrupted replacements, 4 mixed-loader reviews, 8 interrupted first installs and removal).');
