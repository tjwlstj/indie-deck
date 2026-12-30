import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { installModFromFile } from '../../src/mods/index.ts';
import { resolveModInstallation, reviewModInstallations } from '../../src/mods/installations.ts';
import { loadRegistry } from '../../src/registry/index.ts';
import { hosts, interrupted, layout, receiptStageName, type Host, type Job } from './mod-concurrency.ts';

export const dllStageName = /^\.indiedeck-dll-[a-f0-9-]{36}\.tmp$/;
export const payload = 'first fixture payload';
export const stops = ['dll-open', 'dll-part', 'dll-sync', 'dll-bound', 'dll-linked', 'dll-published',
  'receipt-open', 'receipt-part', 'receipt-sync', 'receipt-bound', 'receipt-linked', 'receipt-published'] as const;
export type Stop = typeof stops[number];

export function initialJob(loader: Host): Job {
  return { loader, actor: 'right', game: 'one', name: 'Paper', action: 'install' };
}

export function firstFiles(root: string, loader: Host) {
  const base = layout(root, initialJob(loader));
  const name = '신규 설치', filename = '모드 하나.dll';
  const output = hosts[loader].dir + '/' + filename;
  return {
    root, loader, name, output, game: base.game, home: base.home, profile: base.profile,
    source: path.join(root, 'right', filename), target: path.join(base.game, output),
    receipt: path.join(base.game, '.indiedeck/receipts/mod-' + name + '.json'),
    neighbor: base.target,
  };
}

// Exit while the real file handles are still held. The parent only inspects
// disk state after the OS has closed the worker's handles and leases.
async function run(loader: Host, stop: Stop, operation: string) {
  const root = process.cwd();
  assert.ok(Object.hasOwn(hosts, loader) && stops.includes(stop));
  assert.equal(path.dirname(root), path.resolve(os.tmpdir()));
  assert.match(path.basename(root), /^indiedeck-mod-pair-[a-zA-Z0-9]+$/);
  assert.equal(await fs.readFile(path.join(root, '.owner'), 'utf8'), String(process.ppid));
  const { home, game, profile, name, source, target, receipt, output } = firstFiles(root, loader);
  assert.equal(process.env.INDIEDECK_HOME, home);
  for (const dir of [root, game, home]) assert.equal(path.relative(dir, await fs.realpath(dir)), '');
  const registry = loadRegistry();
  if (operation === 'contender') {
    const { items } = await reviewModInstallations(game, home);
    assert.equal(items.length, 1);
    assert.equal(items[0]!.state, 'busy');
    assert.deepEqual(items[0]!.actions, []);
    await assert.rejects(installModFromFile(registry, profile, source, { loaderId: loader, name: 'Different' }),
      { message: 'ui.mods.installPending' });
    return;
  }

  const { open, link, unlink } = fs;
  const stages = { dll: '', receipt: '' };
  const synced = { dll: false, receipt: false };
  const pause = (phase: string) => { if (stop === phase) process.exit(interrupted); };
  function kind(file: unknown) {
    if (typeof file !== 'string') return;
    if (path.dirname(file) === path.dirname(target) && dllStageName.test(path.basename(file))) return 'dll';
    if (path.dirname(file) === path.dirname(receipt) && receiptStageName.test(path.basename(file))) return 'receipt';
  }
  fs.open = async (file, flags, ...rest) => {
    if (flags === 'wx' && (file === target || file === receipt)) assert.fail('never write directly to the final name');
    const handle = await open(file, flags, ...rest);
    const key = flags === 'wx' && kind(file);
    if (!key) return handle;
    assert.equal(stages[key], '');
    stages[key] = String(file);
    pause(key + '-open');
    const sync = handle.sync.bind(handle);
    if (stop === key + '-part') {
      handle.writeFile = async data => {
        assert.ok(Buffer.isBuffer(data) && data.length > 4);
        await handle.write(data.subarray(0, 4));
        await sync();
        process.exit(interrupted);
      };
    }
    handle.sync = async () => {
      await sync();
      synced[key] = true;
      pause(key + '-sync');
    };
    return handle;
  };
  fs.link = async (from, to) => {
    const key = to === target ? 'dll' : to === receipt ? 'receipt' : undefined;
    if (!key) return link(from, to);
    assert.equal(from, stages[key]);
    assert.equal(synced[key], true);
    pause(key + '-bound');
    await link(from, to);
    pause(key + '-linked');
  };
  fs.unlink = async file => {
    await unlink(file);
    const key = kind(file);
    if (key) pause(key + '-published');
  };
  if (operation === 'install') {
    await installModFromFile(registry, profile, source, { loaderId: loader, name });
  } else {
    assert.ok(operation === 'finalize' || operation === 'finish');
    const { items } = await reviewModInstallations(game, home);
    assert.equal(items.length, 1);
    const [row] = items;
    assert.ok(row && row.file === output && row.actions.includes(operation));
    await resolveModInstallation(game, row.revision, operation, { home });
  }
  assert.fail('did not stop at ' + stop);
}

if (process.argv[1] === fileURLToPath(import.meta.url) && process.argv[2] === '--first-install') {
  globalThis.fetch = async () => { throw new Error('offline fixtures only'); };
  await run(process.argv[3] as Host, process.argv[4] as Stop, process.argv[5]!);
}
