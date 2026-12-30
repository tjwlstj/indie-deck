import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ocrImage } from '../packages/core/test/fixtures/ocr-image.ts';

const cli = fileURLToPath(new URL('../packages/cli/dist/index.js', import.meta.url));
const root = await fs.mkdtemp(path.join(os.tmpdir(), 'indiedeck-ocr-cli-'));
const initial = await fs.lstat(root, { bigint: true });
const env = {
  ...Object.fromEntries(Object.entries(process.env).filter(([key]) =>
    /^(SystemRoot|windir|TEMP|TMP|TMPDIR|PATH|ComSpec|PATHEXT|SystemDrive|LANG)$/i.test(key))),
  HOME: root, USERPROFILE: root, APPDATA: root, LOCALAPPDATA: root,
  INDIEDECK_HOME: root, INDIEDECK_REGISTRY: root, INDIEDECK_DISABLE_UPDATES: '1',
  OCR_FIXTURE: 'fixture-private',
};
// Record even a swallowed launch, socket, network or settings access as failure.
const guard = 'data:text/javascript,' + encodeURIComponent([
  "import cp from 'node:child_process'; import net from 'node:net'; import fs from 'node:fs';",
  "import path from 'node:path'; import {syncBuiltinESMExports} from 'node:module';",
  "let attempted = false; const block = () => {attempted = true; throw Error('Unexpected runtime action');};",
  "for (const key of ['spawn','spawnSync','exec','execSync','execFile','execFileSync','fork']) cp[key] = block;",
  'net.Socket.prototype.connect = net.Server.prototype.listen = globalThis.fetch = block;',
  'for (const [owner,key] of [[fs,"readFileSync"],[fs.promises,"readFile"],[fs.promises,"open"]]) {',
  ' const original = owner[key]; owner[key] = function (file,...rest) {',
  '   if (typeof file === "string" && path.dirname(file) === process.env.INDIEDECK_HOME && /\\.json$/i.test(file)) block();',
  '   return original.call(this,file,...rest);',
  ' };',
  '}',
  "syncBuiltinESMExports(); process.on('exit', () => {if (attempted) process.exitCode = 80;});",
].join('\n'));

let calls = 0;
function run(args, code = 0, prefix = []) {
  calls++;
  const child = spawnSync(process.execPath, ['--import', guard, cli, ...prefix, 'ocr-launch', ...args], {
    windowsHide: true, env, timeout: 10000, encoding: 'utf8',
  });
  if (child.error) throw child.error;
  const text = child.stdout + child.stderr;
  assert.doesNotMatch(text, /fixture-private|cli\.ocr\./);
  assert.equal(child.status, code, text);
  if (!args.includes('--json')) return text;
  const reply = JSON.parse(child.stdout);
  if (code) assert.deepEqual(Object.keys(reply).sort(), ['ok', 'reason']);
  assert.equal(reply.ok, code === 0);
  return reply;
}
const snapshot = async () => Promise.all((await fs.readdir(root)).sort().map(async name => {
  const file = path.join(root, name);
  const info = await fs.lstat(file);
  return [name, info.ino, info.mtimeMs, await fs.readFile(file)];
}));

try {
  const mort = path.join(root, 'MORT.exe');
  const luna = path.join(root, 'LunaTranslator.exe');
  await fs.writeFile(mort, ocrImage('x86'));
  await fs.writeFile(luna, ocrImage('x64'));
  await fs.writeFile(path.join(root, 'engines.json'), 'fixture-private-registry');
  await fs.writeFile(path.join(root, 'config.json'), 'fixture-private-settings');
  const before = await snapshot();
  for (const locale of ['ko', 'en']) {
    const prefix = ['--locale', locale];
    assert.match(run(['--help'], 0, prefix), /--dry-run/);
    for (const [provider, executable] of [['mort', mort], ['lunatranslator', luna]]) {
      const args = [provider, '--exe', executable];
      if (process.platform !== 'win32') {
        assert.equal(run([...args, '--json'], 1, prefix).reason, 'unsupported');
        continue;
      }
      const preview = run([...args, '--dry-run'], 0, prefix);
      assert.ok(preview.includes(executable));
      assert.match(preview, locale === 'ko' ? /문자 인식 결과는 확인하지/ : /recognition is unverified/);
      assert.match(preview, locale === 'ko' ? /외부 도구는 자체 설정/ : /external tool can access/);
      const json = run([...args, '--json'], 0, prefix);
      assert.deepEqual(json, { ok: true, dryRun: true, plan: {
        provider, executable, cwd: root, args: [], scope: 'indiedeck',
        capabilities: { screen: false, clipboard: false, network: false },
        externalAccess: 'independent', recognition: 'unverified',
      } });
      assert.deepEqual(run([...args, '--dry-run', '--json'], 0, prefix), json);
      assert.equal(run([provider, '--exe', 'fixture-private', '--json'], 2, prefix).reason, 'executable');
    }
  }
  assert.equal(run(['fixture-private', '--exe', mort, '--json'], 2).reason, 'provider');
  const valid = ['mort', '--exe', mort, '--json'];
  for (const extra of [['--run'], ['--check'], ['--start'], ['--write'], ['--trace'], ['--version'],
    ['--exe', 'fixture-private'], ['--dry-run=false'], ['--dry-run', '--dry-run'], ['--help'], ['-j'],
    ['--game=fixture-private'], ['--capture'], ['--clipboard'], ['--network'], ['--args=fixture-private'],
    ['--no-color', '--color'], ['fixture-private']]) {
    assert.equal(run([...valid, ...extra], 2).reason, 'arguments');
  }
  assert.equal(run(['fixture-private', '--json'], 2, ['--strat']).reason, 'arguments');
  assert.deepEqual(await snapshot(), before);
  console.log('[ocr-launch] Passed ' + calls + ' built CLI runs. No process, network, settings access or file changes.');
} finally {
  const current = await fs.lstat(root, { bigint: true });
  assert.equal(path.dirname(root), path.resolve(os.tmpdir()));
  assert.match(path.basename(root), /^indiedeck-ocr-cli-[a-zA-Z0-9]+$/);
  assert.ok(current.isDirectory() && !current.isSymbolicLink() && current.ino === initial.ino && current.dev === initial.dev);
  await fs.rm(root, { recursive: true, force: true, maxRetries: 3 });
}
