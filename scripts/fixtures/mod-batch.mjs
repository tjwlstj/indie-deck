// Three independent, inert receipts. Bravo replaces an original, so a failure
// deleting its receipt must roll back that replacement without reviving Alpha.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

const files = { Alpha: 'Mods/Alpha.dll', Bravo: 'Mods/Bravo.dll', Charlie: 'BepInEx/plugins/Charlie.dll' };
export const batchIds = Object.keys(files);
const backup = '.indiedeck/backups/pre/Bravo.dll';
const receipt = id => '.indiedeck/receipts/mod-' + id + '.json';
const original = 'original-Bravo';
const digest = value => createHash('sha256').update(value).digest('hex');

async function fixtureRoot(game) {
  const desktop = path.basename(game) === 'TwinPlugins';
  const root = desktop ? path.dirname(path.dirname(game)) : path.dirname(game);
  assert.equal(path.dirname(root), path.resolve(os.tmpdir()));
  assert.match(path.basename(root), /^indiedeck-mod-target-[a-zA-Z0-9]+$/);
  assert.match(path.relative(root, game).split(path.sep).join('/'), /^(games\/TwinPlugins|batch-(ko|en)-[a-z-]+)$/);
  for (const dir of [game, path.join(game, 'Mods'), path.join(game, 'BepInEx/plugins')]) {
    assert.equal(await fs.realpath(dir), dir);
  }
  return root;
}

export async function prepareBatch(game, scenario) {
  await fixtureRoot(game);
  const { writeReceipt } = await import('../../packages/core/dist/install/apply.js');
  const paths = { ...files };
  if (scenario === 'legacy') paths.Bravo = 'Legacy/extension.dat';
  const file = name => path.join(game, name);
  const write = async (name, value) => {
    await fs.mkdir(path.dirname(file(name)), { recursive: true });
    await fs.writeFile(file(name), value, { flag: 'wx' });
  };
  await write(backup, original);
  await write('Mods/batch-user.ini', 'fixture-private');
  await write('Saves/batch-slot.sav', 'fixture-private');
  for (const [id, name] of Object.entries(paths)) {
    await write(name, id);
    await writeReceipt(game, { kind: 'mod', componentId: id, version: 'local', entries: [{
      path: name, sha256: digest(id), ...(id === 'Bravo'
        ? { operation: 'modify', backup, backupSha256: digest(original) } : { operation: 'create' }),
    }] });
  }
  const bravo = file(paths.Bravo);
  if (scenario === 'both') await write(paths.Bravo + '.disabled', 'fixture-private');
  if (scenario === 'parked') await fs.rename(bravo, bravo + '.disabled');
  if (scenario === 'missing') await fs.unlink(bravo);
  if (scenario === 'pending') await write('.indiedeck/mod-removal.pending', 'fixture-private');
  if (['changed', 'single', 'legacy'].includes(scenario)) await fs.writeFile(bravo, 'fixture-private');
  if (scenario === 'last') await fs.writeFile(file(paths.Charlie), 'fixture-private');
  if (scenario === 'backup') await fs.writeFile(file(backup), 'fixture-private');
}

export function stopAt(reason, item, completed = 0, ids = batchIds) {
  const ref = componentId => ({ kind: 'mod', componentId });
  return {
    phase: completed ? 'execution' : 'preflight', reason, item: ref(item), completed,
    untouched: ids.slice(completed).filter(id => id !== item).map(ref),
  };
}

// Both entry points supply snapshots with name and inode in the first two
// columns. Exclude only the expected mutations, never other receipts or saves.
export async function assertBatchChanges(game, before, after, stage) {
  assert.ok(['single', 'rollback', 'complete', 'retry', 'parked'].includes(stage));
  const complete = ['complete', 'retry', 'parked'].includes(stage);
  const parents = ['.indiedeck', '.indiedeck/receipts', 'Mods', 'BepInEx/plugins', 'mod-removals'].map(path.normalize);
  const stable = (rows, omit = []) => rows.filter(([name]) => !omit.includes(name))
    .map(row => parents.includes(row[0]) ? row.slice(0, 2) : row);
  const gone = stage === 'retry' ? [] : [files.Alpha, receipt('Alpha')];
  if (complete) gone.push(receipt('Bravo'), files.Charlie, receipt('Charlie'), '.indiedeck/receipts');
  if (stage !== 'single') gone.push(files.Bravo + (stage === 'parked' ? '.disabled' : ''));
  // Each write to an existing active slot saves the previous version. Undo
  // writes the installed DLL back, so a rolled-back receipt has two new
  // backups. Retry compares against that exact snapshot to keep them both.
  const versions = stage === 'rollback' ? ['Bravo', original] : ['complete', 'retry'].includes(stage) ? ['Bravo'] : [];
  const backups = path.normalize('.indiedeck/backups');
  const added = after[0].map(row => row[0]).filter(name =>
    path.dirname(name) === backups && !before[0].some(row => row[0] === name));
  assert.equal(added.length, versions.length);
  const replaced = stage === 'single' ? [] : [path.normalize(files.Bravo)];
  if (added.length) parents.push(backups);
  for (const [index, dir] of added.entries()) {
    assert.match(path.basename(dir), /^\d{4}-\d\d-\d\dT\d\d-\d\d-\d\d-\d{3}Z$/);
    const folder = path.join(dir, 'Mods'), saved = path.join(dir, files.Bravo);
    for (const name of [dir, folder]) assert.ok((await fs.lstat(path.join(game, name))).isDirectory());
    const stat = await fs.lstat(path.join(game, saved));
    assert.ok(stat.isFile() && stat.nlink === 1);
    assert.equal(await fs.readFile(path.join(game, saved), 'utf8'), versions[index]);
    replaced.push(dir, folder, saved);
  }
  const expected = stable(before[0], gone.map(path.normalize));
  assert.equal(expected.length, before[0].length - gone.length);
  assert.equal(after[0].length, expected.length + replaced.length);
  assert.deepEqual(stable(after[0], replaced), expected);
  assert.deepEqual(stable(after[1]), stable(before[1]));
  if (stage !== 'single') {
    assert.equal(await fs.readFile(path.join(game, files.Bravo), 'utf8'), complete ? original : 'Bravo');
  }
}

export async function denyBravo(game, parentPid) {
  const root = await fixtureRoot(game);
  const cli = path.basename(game) !== 'TwinPlugins';
  if (cli) {
    assert.equal(process.ppid, parentPid);
    assert.equal(process.cwd(), root);
    assert.equal(process.env.INDIEDECK_HOME, path.join(root, 'profile'));
    assert.match(path.basename(game), /^batch-(ko|en)-rollback(-text)?$/);
  }
  const file = name => path.join(game, name);
  const store = file(receipt('Bravo'));
  assert.equal(await fs.realpath(store), store);
  const unlink = fs.unlink;
  let hits = 0, failed;
  fs.unlink = async target => {
    if (target !== store) return unlink(target);
    hits++;
    try {
      for (const name of [files.Alpha, receipt('Alpha')]) await assert.rejects(fs.lstat(file(name)), { code: 'ENOENT' });
      assert.equal(await fs.readFile(file(files.Bravo), 'utf8'), original);
      assert.equal(await fs.readFile(file(files.Charlie), 'utf8'), 'Charlie');
    } catch (error) {
      failed = error;
      throw error;
    }
    throw Object.assign(Error('fixture-private'), { code: 'EACCES' });
  };
  if (cli) process.on('exit', () => { if (hits !== 1 || failed) process.exitCode = 84; });
  return () => {
    fs.unlink = unlink;
    if (failed) throw failed;
    assert.equal(hits, 1);
  };
}
