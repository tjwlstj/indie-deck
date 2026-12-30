// All games, profiles and switch backups are disposable. No external
// commands or network calls are allowed, including real scanner launches.
import { modListenGuard } from './fixtures/mod-ipc.mjs';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { makeBepDll } from '../packages/core/test/fixtures/bepinex-dll.ts';

const repo = fileURLToPath(new URL('../', import.meta.url));
const cli = path.join(repo, 'packages/cli/dist/index.js');
const root = await fs.mkdtemp(path.join(os.tmpdir(), 'indiedeck-mod-profiles-'));
const home = path.join(root, 'profile');
const games = path.join(root, 'games');
const game = path.join(games, 'Twin A');
const other = path.join(games, 'Twin B');
const env = {
  ...process.env, INDIEDECK_HOME: home, INDIEDECK_DISABLE_UPDATES: '1',
  INDIEDECK_REGISTRY: path.join(repo, 'registry'), INDIEDECK_LOCALES: path.join(repo, 'locales'),
};
const guard = 'data:text/javascript,' + encodeURIComponent([
  "import cp from 'node:child_process'; import net from 'node:net';",
  "import {syncBuiltinESMExports} from 'node:module';",
  "let attempted = false; const block = () => {attempted = true; throw Error('Unexpected runtime action');};",
  "for (const key of ['spawn','spawnSync','exec','execSync','execFile','execFileSync','fork']) cp[key] = block;",
  'net.Socket.prototype.connect = globalThis.fetch = block;',
  modListenGuard('block'),
  "syncBuiltinESMExports(); process.on('exit', () => {if (attempted) process.exitCode = 80;});",
].join('\n'));
let calls = 0;
function run(args, request = '', expected = 0, prefix = [], hooks = []) {
  calls++;
  const input = typeof request === 'string' || Buffer.isBuffer(request) ? request : JSON.stringify(request);
  const child = spawnSync(process.execPath, ['--import', guard, ...hooks, cli, ...prefix, 'mod-profiles', ...args], {
    cwd: root, env, windowsHide: true, timeout: 10000, encoding: 'utf8', input,
  });
  if (child.error) throw child.error;
  const text = child.stdout + child.stderr;
  assert.equal(child.status, expected, text);
  assert.doesNotMatch(text, /fixture-private|indiedeck-mod-profiles-|(?:cli|ui)\.modProfiles\.|\u202e/);
  if (!args.includes('--json')) return text;
  assert.equal(child.stderr, '');
  const reply = JSON.parse(child.stdout);
  assert.equal(reply.ok, expected === 0);
  if (expected) {
    const held = request.action === 'apply' && ['pending', 'removing', 'saving'].includes(reply.reason);
    assert.deepEqual(Object.keys(reply).sort(), held ? ['code', 'error', 'ok', 'reason'] : ['ok', 'reason']);
  }
  for (const row of reply.rows ?? []) {
    assert.deepEqual(Object.keys(row).sort(), ['enabled', 'file', 'loaderId', 'name', 'owner', 'savedEnabled',
      'savedOwner', 'savedVersion', 'status', 'version']);
    assert.ok(!path.isAbsolute(row.file));
  }
  return reply;
}
async function snapshot(dir) {
  const names = (await fs.readdir(dir, { recursive: true })).sort();
  return Promise.all(names.map(async relative => {
    const file = path.join(dir, relative);
    const stat = await fs.lstat(file, { bigint: true });
    return [relative, stat.ino, stat.isDirectory() ? null : [stat.mtimeNs, await fs.readFile(file)]];
  }));
}
const name = '게임 A (1)';
const preview = { action: 'preview' };
const compare = { action: 'compare', name };
const read = (request, target = game) => run([target, '--json'], request);
const write = (action, revision, expected = 0, target = game) =>
  run(['--write', target, '--json'], { action, name, revision }, expected);

try {
  const exe = Buffer.alloc(512);
  exe.writeUInt16LE(0x5a4d);
  exe.writeUInt32LE(0x80, 0x3c);
  exe.writeUInt32LE(0x4550, 0x80);
  exe.writeUInt16LE(0x8664, 0x84);
  const melon = 'Mods/Same.dll';
  for (const folder of [game, other]) {
    for (const [rel, bytes] of Object.entries({
      'Game.exe': exe, 'UnityPlayer.dll': 'stub', 'Game_Data/globalgamemanagers': '2021.3.16f1',
      'Game_Data/Managed/Assembly-CSharp.dll': 'stub', 'BepInEx/core/BepInEx.dll': 'stub',
      'MelonLoader/net35/MelonLoader.dll': 'stub', 'BepInEx/plugins/Same.dll': 'first', [melon]: 'second',
      'AutoTranslator/Config.ini': 'fixture-private-settings', 'AutoTranslator/Translation/ko/Text/local.txt': 'fixture-private-text',
    })) {
      const file = path.join(folder, rel);
      await fs.mkdir(path.dirname(file), { recursive: true });
      await fs.writeFile(file, bytes);
    }
  }
  await fs.mkdir(home);
  const obsolete = path.join(games, 'Obsolete');
  await fs.mkdir(obsolete);
  const library = JSON.stringify({
    revision: 1, scannedAt: '', roots: [games],
    games: [...[game, other].map(file => ({ name: path.basename(file), path: file })),
      { name: 'Obsolete', path: obsolete, engineId: 'unity', installedLoaders: [{ loaderId: 'bepinex5' }] }],
  });
  await fs.writeFile(path.join(home, 'library.json'), library);
  await fs.writeFile(path.join(home, 'config.json'), 'fixture-private-config');
  const baseline = await snapshot(games);
  const original = await snapshot(home);
  for (const locale of ['ko', 'en']) {
    const help = run(['--help', '--locale', locale]);
    for (const marker of ['catalogRevision', 'transition.revision', 'recovery.revision', '--switch']) {
      assert.ok(help.includes(marker));
    }
    assert.match(run([game, '--locale', locale]), locale === 'ko' ? /저장된 프로필/ : /Saved profiles/);
    assert.match(run([game, '--locale', locale], preview), locale === 'ko' ? /현재 모드 구성/ : /Current mods/);
  }
  const empty = read('');
  assert.deepEqual(empty.profiles, []);
  assert.deepEqual(read(' \n', 'Twin A'), empty);
  assert.deepEqual(read({ action: 'list' }), empty);
  for (const target of ['Twin', 'Obsolete', 'fixture-private', path.join(root, 'unknown')]) {
    assert.equal(run([target, '--json'], preview, 2).reason, 'game');
  }
  assert.equal(run(['Obsolete', '--json'], '', 2).reason, 'game');
  const first = read(preview);
  assert.equal(first.transition, undefined);
  assert.equal(first.canSave, true);
  assert.deepEqual(first.rows.map(row => row.loaderId).sort(), ['bepinex5', 'melonloader']);
  assert.ok(first.rows.every(row => row.enabled && row.status === 'current' && row.owner === 'user' && !path.isAbsolute(row.file)));
  assert.notEqual(read(preview, other).revision, first.revision);
  const save = { action: 'save', name, revision: first.revision };
  const mutate = [game, '--write', '--json'];
  assert.equal(run([game, '--json'], save, 2).reason, 'approval');
  assert.equal(run(mutate, { action: 'save', name }, 2).reason, 'approval');
  assert.equal(run(mutate, '', 2).reason, 'approval');
  assert.equal(run(mutate, preview, 2).reason, 'approval');
  for (const extra of [['--write'], ['--write=false'], ['--trace'], ['--yes'], ['--dry-run'], ['--version'],
    ['--apply'], ['--name=fixture-private'], ['-j'], ['--locale'], ['--locale=ko', '--locale=en'], ['fixture-private']]) {
    assert.equal(run([...mutate, ...extra], save, 2).reason, 'arguments');
  }
  assert.equal(run(mutate, save, 2, ['--writ']).reason, 'arguments');
  for (const body of ['[]', '{"action":"list"}{}', Buffer.from([255]), 'a'.repeat(4097), { ...save, extra: 'fixture-private' },
    { ...save, name: '../fixture-private' }, { ...save, action: 'apply' }, { ...save, revision: 123 },
    '{"action":"delete",' + JSON.stringify(save).slice(1), '{"revi\\u0073ion":"bad",' + JSON.stringify(save).slice(1)]) {
    assert.equal(run(mutate, body, 2).reason, 'input');
  }
  assert.deepEqual(await snapshot(home), original);
  assert.equal(write('save', first.revision, 1, other).reason, 'stale');
  const saved = write('save', first.revision);
  assert.equal(saved.profiles[0].enabled, 2);
  assert.equal(saved.profiles[0].name, name);
  assert.deepEqual(read('').profiles, saved.profiles);
  assert.deepEqual(read('', other).profiles, []);
  const reviewed = read(compare);
  assert.ok(reviewed.rows.every(row => row.status === 'same'));
  assert.equal(write('delete', empty.catalogRevision, 1).reason, 'stale');
  const duplicate = { ...save, name: name.toLowerCase(), revision: read(preview).revision };
  assert.equal(run(mutate, duplicate, 1).reason, 'exists');
  assert.deepEqual(await snapshot(games), baseline);

  const file = path.join(game, melon);
  await fs.rename(file, file + '.disabled');
  const changed = await snapshot(games);
  const beforeStale = await snapshot(home);
  assert.equal(write('replace', reviewed.revision, 1).reason, 'stale');
  assert.deepEqual(await snapshot(home), beforeStale);
  const latest = read(compare, 'Twin A');
  assert.equal(latest.rows.find(row => row.loaderId === 'bepinex5').status, 'same');
  assert.equal(latest.rows.find(row => row.loaderId === 'melonloader').status, 'enable');
  assert.deepEqual(latest.transition.steps, []);
  assert.deepEqual(latest.transition.excluded, [
    { row: latest.rows.findIndex(row => row.loaderId === 'melonloader'), reason: 'user' },
  ]);
  for (const locale of ['ko', 'en']) {
    const text = run([game, '--locale', locale], compare);
    assert.match(text, locale === 'ko' ? /켜기 필요/ : /Enable needed/);
    assert.match(text, locale === 'ko' ? /현재 상태 유지 · 사용자 모드/ : /Keep current state · User mod/);
    assert.match(text, locale === 'ko' ? /파일 변경 없음/ : /No files changed/);
  }
  const replaced = write('replace', latest.revision);
  assert.equal(replaced.profiles[0].enabled, 1);
  assert.ok(read(compare).rows.every(row => row.status === 'same'));
  assert.equal(write('delete', reviewed.catalogRevision, 1).reason, 'stale');
  const deleted = write('delete', read('').catalogRevision);
  assert.deepEqual(deleted.profiles, []);
  assert.equal(run([game, '--json'], compare, 1).reason, 'missing');
  assert.deepEqual(await snapshot(games), changed);
  assert.equal(await fs.readFile(path.join(home, 'library.json'), 'utf8'), library);
  assert.equal(await fs.readFile(path.join(home, 'config.json'), 'utf8'), 'fixture-private-config');
  await fs.writeFile(file, 'second copy');
  const conflict = await snapshot(games);
  const blocked = read(preview);
  assert.equal(blocked.canSave, false);
  assert.ok(blocked.rows.some(row => row.status === 'conflict'));
  assert.equal(write('save', blocked.revision, 1).reason, 'conflict');
  assert.deepEqual(read('').profiles, []);
  assert.deepEqual(await snapshot(games), conflict);

  const demo = path.join(games, 'Declarations');
  const folder = 'BepInEx/plugins/';
  const plugin = (id, props = {}) => ({ id, version: '1.0.0', requires: [], conflicts: [], ...props });
  const binary = (...plugins) => makeBepDll(plugins, { displayName: 'fixture-private-display-name' });
  for (const [relative, data] of Object.entries({
    'Game.exe': exe, 'UnityPlayer.dll': 'stub', 'Game_Data/globalgamemanagers': '2021.3.16f1',
    'Game_Data/Managed/Assembly-CSharp.dll': 'stub', 'BepInEx/core/BepInEx.dll': 'stub',
    [folder + 'Core/Framework.dll']: binary(plugin('Core', { version: '1.9' })),
    [folder + 'Features.dll']: binary(
      plugin('Feature', { requires: [{ id: 'Core', min: '1.10' }, { id: 'Optional', optional: true }] }),
      plugin('Other', { conflicts: ['Feature'] }),
    ),
  })) {
    const file = path.join(demo, relative);
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, data);
  }
  const demoFiles = await snapshot(demo);
  const info = read(preview, demo);
  assert.deepEqual(info.dependencies.current.issues.map(issue => [issue.kind, issue.id, issue.target]), [
    ['version', 'Feature', 'Core'], ['conflict', 'Other', 'Feature'],
  ]);
  assert.equal(info.dependencies.current.plugins, 3);
  assert.equal(info.dependencies.current.unchecked, 0);
  for (const locale of ['ko', 'en']) {
    const output = run([demo, '--locale', locale], preview);
    assert.match(output, locale === 'ko' ? /필수 모드 버전 부족/ : /Required mod out of date/);
    assert.match(output, locale === 'ko' ? /충돌로 명시된 조합/ : /Declared conflict/);
    assert.match(output, /"Feature" → "Core"/);
    assert.doesNotMatch(output, /Optional/);
  }
  const report = write('save', info.revision, 0, demo);
  assert.equal(report.dependencies.current.total, 2);
  assert.deepEqual(await snapshot(demo), demoFiles);
  const parked = path.join(demo, 'BepInEx/plugins.disabled');
  await fs.mkdir(parked);
  await fs.rename(path.join(demo, folder, 'Core'), path.join(parked, 'Core'));
  const parkedFiles = await snapshot(demo);
  const savedProfile = read(compare, demo);
  assert.deepEqual(savedProfile.dependencies.current.issues.map(i => i.kind), ['disabled', 'conflict']);
  assert.deepEqual(savedProfile.dependencies.proposed, info.dependencies.current);
  assert.deepEqual(savedProfile.transition.dependencies, savedProfile.dependencies.current);
  assert.deepEqual(savedProfile.transition.steps, []);
  assert.deepEqual(await snapshot(demo), parkedFiles);

  // Both plugins were on when saved. Only Managed has a matching receipt.
  // Re-enabling it alone would still leave its required user plugin off.
  const mixed = path.join(games, 'Mixed ownership');
  const managed = binary(plugin('Managed', { requires: [{ id: 'User' }] }));
  const managedFile = folder + 'Managed.dll';
  for (const [rel, bytes] of Object.entries({
    'Game.exe': exe, 'UnityPlayer.dll': 'stub', 'Game_Data/globalgamemanagers': '2021.3.16f1',
    'Game_Data/Managed/Assembly-CSharp.dll': 'stub', 'BepInEx/core/BepInEx.dll': 'stub',
    [managedFile]: managed, [folder + 'User.dll']: binary(plugin('User')),
    '.indiedeck/receipts/mod-Managed.json': JSON.stringify({
      kind: 'mod', componentId: 'Managed', id: 'Managed', schemaVersion: 2, version: '1.0.0',
      installedAt: new Date(0).toISOString(), gamePath: mixed,
      entries: [{ path: managedFile, operation: 'create', sha256: createHash('sha256').update(managed).digest('hex') }],
    }),
  })) {
    const file = path.join(mixed, rel);
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, bytes);
  }
  write('save', read(preview, mixed).revision, 0, mixed);
  for (const rel of [managedFile, folder + 'User.dll']) {
    const file = path.join(mixed, rel);
    await fs.rename(file, file + '.disabled');
  }
  const untouched = await snapshot(root);
  const mixedView = read(compare, mixed);
  const { transition, rows, dependencies } = mixedView;
  assert.equal(transition.canApply, false);
  assert.equal(run([mixed, '--switch', '--json'], {
    action: 'apply', name, revision: transition.revision,
  }, 1).reason, 'blocked');
  assert.deepEqual(transition.steps, [{
    row: rows.findIndex(row => row.owner === 'verified'), strategy: 'rename-suffix',
    from: managedFile + '.disabled', to: managedFile,
  }]);
  assert.deepEqual(transition.excluded, [{ row: rows.findIndex(row => row.owner === 'user'), reason: 'user' }]);
  assert.deepEqual([dependencies.current.plugins, dependencies.proposed.plugins, transition.dependencies.plugins], [0, 2, 1]);
  assert.deepEqual(transition.dependencies.issues.map(i => [i.kind, i.id, i.target]), [['disabled', 'Managed', 'User']]);
  for (const locale of ['ko', 'en']) {
    const text = run([mixed, '--locale', locale], compare);
    assert.match(text, locale === 'ko' ? /전환 후보 · 이름 변경/ : /Candidate · Rename/);
    assert.match(text, /"BepInEx\/plugins\/Managed\.dll\.disabled" → "BepInEx\/plugins\/Managed\.dll"/);
    assert.match(text, locale === 'ko' ? /후보 구성 1건/ : /Candidate configuration · Issues 1/);
    assert.match(text, locale === 'ko' ? /필수 모드 꺼짐/ : /Required mod disabled/);
  }
  assert.deepEqual(await snapshot(root), untouched);

  // Save two disabled DLLs. The managed DLL requires the user DLL.
  // Restoring just the saved managed state disables it without enabling
  // anything and therefore must not start a security scan.
  const target = path.join(games, 'Switch');
  await fs.cp(mixed, target, { recursive: true });
  const receipt = path.join(target, '.indiedeck/receipts/mod-Managed.json');
  const record = JSON.parse(await fs.readFile(receipt, 'utf8'));
  record.gamePath = target;
  await fs.writeFile(receipt, JSON.stringify(record));
  await fs.writeFile(path.join(target, 'save.dat'), 'fixture-private-save');
  await fs.writeFile(path.join(target, 'Config.ini'), 'fixture-private-settings');
  const savedDisabled = write('save', read(preview, target).revision, 0, target);
  assert.equal(savedDisabled.profiles[0].enabled, 0);
  const active = path.join(target, managedFile);
  const parkedDll = active + '.disabled';
  for (const file of [active, path.join(target, folder, 'User.dll')]) await fs.rename(file + '.disabled', file);
  const approved = read(compare, target);
  assert.equal(approved.transition.canApply, true);
  assert.notEqual(approved.transition.revision, approved.revision);
  assert.equal(approved.transition.steps.length, 1);
  assert.equal(approved.transition.excluded[0].reason, 'user');
  const apply = { action: 'apply', name, revision: approved.transition.revision };
  const change = ['--switch', target, '--json'];
  const beforeApproval = await snapshot(root);
  for (const locale of ['ko', 'en']) {
    const text = run([target, '--locale', locale], compare);
    assert.ok(text.includes('transition.revision  ' + apply.revision));
    assert.match(text, locale === 'ko' ? /후보만 전환/ : /switch candidates only/);
  }
  assert.equal(run([target, '--json'], apply, 2).reason, 'approval');
  assert.equal(run([target, '--json', '--write'], apply, 2).reason, 'input');
  assert.equal(run(change, compare, 2).reason, 'approval');
  assert.equal(run(change, { ...apply, revision: '' }, 2).reason, 'approval');
  assert.equal(run(change, { ...apply, revision: approved.revision }, 1).reason, 'stale');
  assert.equal(run(change, { ...apply, from: managedFile }, 2).reason, 'input');
  for (const option of ['--switch', '--color', '--write', '--help', '--trace', '--no-scan', 'fixture-private']) {
    assert.equal(run([...change, option], apply, 2).reason, 'arguments');
  }
  assert.equal(run([target, '--switch=true', '--json'], apply, 2).reason, 'arguments');
  assert.deepEqual(await snapshot(root), beforeApproval);

  // Verify both sides of the CLI/core boundary. A competing save or
  // removal may also begin after the CLI reads the selected game.
  const markers = [
    ['config-write.pending.json', 'saving', 'saving', 'configPending'],
    ['mod-removal.pending', 'removing', 'pending', 'modRemovalPending'],
  ];
  const competing = markers.map(([file]) => path.join(target, '.indiedeck', file));
  const languages = await Promise.all(['ko', 'en'].map(async locale => [locale,
    JSON.parse(await fs.readFile(path.join(repo, 'locales', locale + '.json'), 'utf8')).ui.maintenance.reason]));
  for (const [i, [, reason, code, key]] of markers.entries()) {
    const file = competing[i];
    await fs.writeFile(file, 'fixture-private', { flag: 'wx' });
    const before = await snapshot(root);
    assert.equal(read(compare, target).transition.steps.length, 1);
    const late = 'data:text/javascript,' + encodeURIComponent([
      "import fs from 'node:fs/promises'; const stat = fs.lstat; let calls = 0;",
      'fs.lstat = async (file, ...args) => {',
      '  if (file === ' + JSON.stringify(file) + ' && ++calls === 1)',
      "    throw Object.assign(new Error('absent'), { code: 'ENOENT' });",
      '  return stat(file, ...args);',
      '};',
      "process.on('exit', () => { if (calls < 2) process.exitCode = 83; });",
    ].join('\n'));
    for (const [locale, labels] of languages) {
      const expected = { ok: false, reason, code, error: labels[key] };
      const args = [...change, '--locale', locale];
      assert.deepEqual(run(args, apply, 1), expected);
      assert.deepEqual(run(args, apply, 1, [], ['--import', late]), expected);
      assert.equal(run([target, '--switch', '--locale', locale], apply, 1).trim(), expected.error);
    }
    assert.deepEqual(await snapshot(root), before);
    await fs.unlink(file);
  }
  assert.deepEqual(await snapshot(root), beforeApproval);

  // Interrupt this child only, after the journal is durable and before
  // the first hard link. The next CLI must rediscover the original DLL.
  const stop = 'data:text/javascript,' + encodeURIComponent([
    "import fs from 'node:fs/promises';import path from 'node:path';",
    'const source = ' + JSON.stringify(active) + ';',
    'const link = fs.link; fs.link = async (from,to) => {',
    ' if (path.resolve(from) === source && path.resolve(to) === source + ".disabled") process.exit(81);',
    ' return link(from,to); };',
  ].join('\n'));
  run([target, '--switch'], apply, 81, [], ['--import', stop]);
  const interrupted = read('', target);
  assert.equal(interrupted.recovery.canRecover, true);
  assert.equal(interrupted.recovery.moved, 0);
  assert.deepEqual(interrupted.recovery.items.map(i => [i.loaderId, i.name, i.state]),
    [['bepinex5', 'Managed.dll', 'original']]);
  const recover = { action: 'recover', revision: interrupted.recovery.revision };
  const beforeRecovery = await snapshot(root);
  for (const locale of ['ko', 'en']) {
    const text = run([target, '--locale', locale]);
    assert.ok(text.includes('recovery.revision  ' + recover.revision));
    assert.match(text, locale === 'ko' ? /원래 위치/ : /Original location/);
  }
  assert.equal(run([target, '--json'], recover, 2).reason, 'approval');
  assert.equal(run([target, '--write', '--json'], recover, 2).reason, 'input');
  assert.equal(run(change, { ...recover, name }, 2).reason, 'input');
  assert.equal(run(change, apply, 1).reason, 'pending');
  assert.deepEqual(await snapshot(root), beforeRecovery);
  // A verified switch recovery takes precedence over both other markers.
  for (const file of competing) await fs.writeFile(file, 'fixture-private', { flag: 'wx' });
  const held = await snapshot(root);
  for (const [locale, labels] of languages) {
    const error = labels.modSwitchPending;
    assert.deepEqual(run([...change, '--locale', locale], apply, 1), { ok: false, reason: 'pending', code: 'switch', error });
    assert.equal(run([target, '--switch', '--locale', locale], apply, 1).trim(), error);
    assert.equal(run([target, '--json', '--locale', locale]).recovery.revision, recover.revision);
  }
  assert.deepEqual(await snapshot(root), held);
  assert.equal(run(change, recover).affected, 0);
  for (const file of competing) {
    assert.equal(await fs.readFile(file, 'utf8'), 'fixture-private');
    await fs.unlink(file);
  }
  assert.equal(read('', target).recovery, undefined);
  assert.equal(run(change, recover, 1).reason, 'stale');

  const currentPlan = read(compare, target);
  const consent = { ...apply, revision: currentPlan.transition.revision };
  const prior = await snapshot(games);
  const switched = run([...change, '--locale', 'ko', '--no-color'], consent);
  assert.equal(switched.affected, 1);
  assert.equal(switched.catalogRevision, savedDisabled.catalogRevision);
  assert.deepEqual(await fs.readFile(parkedDll), managed);
  await assert.rejects(fs.stat(active), { code: 'ENOENT' });
  const after = await snapshot(games);
  assert.deepEqual(after.filter(([f]) => f !== path.relative(games, parkedDll)),
    prior.filter(([f]) => f !== path.relative(games, active)));
  const final = read(compare, target);
  assert.equal(final.transition.canApply, false);
  assert.equal(final.rows.find(r => r.owner === 'user').enabled, true);
  assert.equal(final.rows.find(r => r.owner === 'verified').enabled, false);
  const beforeReplay = await snapshot(root);
  assert.equal(run(change, consent, 1).reason, 'stale');
  assert.deepEqual(await snapshot(root), beforeReplay);
  assert.equal(await fs.readFile(path.join(home, 'config.json'), 'utf8'), 'fixture-private-config');
  console.log('Mod profiles OK (ko/en, ' + calls + ' compiled CLI calls, isolated game and launcher profile).');
} finally {
  await fs.rm(root, { recursive: true, force: true, maxRetries: 3 });
}
