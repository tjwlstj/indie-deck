// Focused source regression suite. No installed game, launcher profile, or
// downloaded distribution is needed. Keep optional package checks in CI.
import { spawnSync } from 'node:child_process';
import { lstatSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { groups, skipIpa } from './offline/xunity.mjs';
const selected = process.argv.slice(2);
if (selected.some(name => !Object.hasOwn(groups, name))) {
  throw new Error('Choose settings, installation, fonts or library. Omit the group to run all tests.');
}
const files = [...new Set((selected.length ? selected : Object.keys(groups)).flatMap(name => groups[name]))]
  .map(name => 'packages/core/test/' + name + '.test.ts');
const base = realpathSync(tmpdir());
const profile = mkdtempSync(path.join(base, 'indiedeck-config-check-'));
const created = lstatSync(profile);
try {
  const env = { ...process.env, INDIEDECK_HOME: profile, INDIEDECK_DISABLE_UPDATES: '1' };
  for (const key of Object.keys(env)) {
    if (/^INDIEDECK_.*FIXTURE/i.test(key)) delete env[key];
  }
  console.log('[offline] ' + files.length + ' test files. Excluding the optional official IPA ZIP installation.');
  const run = spawnSync(process.execPath, [
    '--test', '--test-concurrency=1', '--experimental-strip-types', skipIpa, ...files,
  ], { cwd: path.resolve(import.meta.dirname, '..'), windowsHide: true, stdio: 'inherit', env });
  if (run.error) throw run.error;
  process.exitCode = run.status ?? 1;
} finally {
  const current = lstatSync(profile);
  if (path.dirname(profile) !== base || realpathSync(profile) !== profile || !current.isDirectory() ||
      current.isSymbolicLink() || current.dev !== created.dev || current.ino !== created.ino) {
    throw new Error('The temporary test profile changed. Cleanup stopped.');
  }
  rmSync(profile, { recursive: true, maxRetries: 3 });
}
