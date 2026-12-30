import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { loadRegistry } from '../../src/registry/index.ts';
import { runModProfiles } from '../../src/mods/profiles.ts';
import type { GameProfile } from '../../src/types.ts';

const registry = loadRegistry();
export const exitCode = 86;
export const name = 'Other setup';

export function participant(root: string, desktop = false) {
  const home = path.join(root, 'home');
  const game = desktop ? path.join(root, 'games', 'Glade') : path.join(root, 'game');
  const marker = path.join(game, '.indiedeck', 'mod-switch.json');
  const slot = (id: string, on: boolean) => path.join(game, 'GDWeave', on ? 'mods' : 'mods.disabled', id);
  const profile: GameProfile = {
    path: game, name: 'Crash fixture', engineId: 'godot', engineName: 'Godot', confidence: 100,
    alternatives: [], arch: 'x64', captures: {}, installedLoaders: [{ loaderId: 'gdweave', markers: [] }],
    installedTranslators: [], installedFontBundles: [], notes: [], scannedAt: new Date(0).toISOString(),
  };
  const scans: string[] = [];
  const run = (command: unknown) => runModProfiles(registry, profile, command, home, {
    beforeEnable: async file => {
      assert.ok([slot('A', false), slot('B', false)].includes(file));
      scans.push(file);
    },
  });
  return { home, game, marker, slot, scans, run, profile };
}

// Only the disposable child overrides fs. process.exit deliberately skips
// finally blocks and leaves the journal as a new launcher would see it.
if (process.argv[2] === '--crash-switch') {
  const [, , , action, stop, revision, desktopName] = process.argv;
  const root = process.cwd();
  const desktop = !!desktopName;
  assert.equal(path.dirname(root), path.resolve(os.tmpdir()));
  assert.match(path.basename(root), desktop ? /^indiedeck-mod-profiles-[a-zA-Z0-9]+$/ : /^indiedeck-switch-crash-[a-zA-Z0-9]+$/);
  assert.equal(path.relative(root, await fs.realpath(root)), '');
  assert.equal(await fs.readFile(path.join(root, '.fixture'), 'utf8'), String(process.ppid));
  assert.ok(action === 'apply' || action === 'recover');
  const { marker, slot, run, scans } = participant(root, desktop);
  const rename = fs.rename, unlink = fs.unlink;
  const order = action === 'apply' ? ['A', 'B'] : ['B', 'A'];
  let moves = 0;
  fs.rename = async (from, to) => {
    const id = order[moves];
    // Ignore e.g. the launcher's atomic journal publication.
    if (id && from === slot(id, moves === 0)) {
      assert.equal(to, slot(id, moves !== 0));
      assert.deepEqual(scans, [slot(order[1]!, false)]);
      await fs.access(marker);
      moves++;
      if (stop === 'before-' + moves) process.exit(exitCode);
      await rename(from, to);
      if (stop === 'after-' + moves) process.exit(exitCode);
    } else await rename(from, to);
  };
  fs.unlink = async file => {
    if (file === marker) {
      assert.equal(moves, 2);
      if (stop === 'before-commit') process.exit(exitCode);
      await unlink(file);
      if (stop === 'after-commit') process.exit(exitCode);
    } else await unlink(file);
  };
  const reply = await run(action === 'apply' ? { action, name: desktopName ?? name, revision } : { action, revision });
  throw Error('Did not reach crash point ' + stop + ' after ' + moves + ' moves (' +
    (reply.ok ? 'completed' : reply.reason) + ')');
}
