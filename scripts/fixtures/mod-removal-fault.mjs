// Inject exactly one failed receipt unlink in the synthetic mod-target game.
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

export async function denyReceipt(game, conflict, beforeDenial) {
  const desktop = path.basename(game) === 'TwinPlugins';
  const root = desktop ? path.dirname(path.dirname(game)) : path.dirname(game);
  assert.equal(path.dirname(root), path.resolve(os.tmpdir()));
  assert.match(path.basename(root), /^indiedeck-mod-target-[a-zA-Z0-9]+$/);
  assert.match(path.relative(root, game).split(path.sep).join('/'), /^(games\/TwinPlugins|rollback-(ko|en)-(json|text))$/);
  assert.equal(await fs.realpath(game), game);
  const name = desktop ? 'NewBep' : 'Extra';
  const receipt = path.join(game, '.indiedeck', 'receipts', 'mod-' + name + '.json');
  const file = path.join(game, 'BepInEx', 'plugins', name + '.dll');
  assert.equal(await fs.readFile(file, 'utf8'), desktop ? 'selected BepInEx source' : 'synthetic payload');
  const unlink = fs.unlink;
  let denied = false;
  let checkError;
  fs.unlink = async target => {
    if (denied || target !== receipt) return unlink(target);
    try {
      await assert.rejects(fs.lstat(file), { code: 'ENOENT' });
      await beforeDenial?.();
      if (conflict) await fs.writeFile(file, 'fixture-private', { flag: 'wx' });
    } catch (error) {
      // Uninstall catches unlink errors for rollback. Surface any failed
      // precondition to the harness even when rollback itself succeeds.
      checkError = error;
      throw error;
    }
    denied = true;
    throw Object.assign(Error('fixture-private'), { code: 'EACCES' });
  };
  return () => {
    fs.unlink = unlink;
    if (checkError) throw checkError;
    assert.ok(denied);
  };
}
