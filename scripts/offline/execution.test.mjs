import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { isolatedEnv, observe, runStage, runStages, temporaryProfile } from './execute.mjs';
import { exitStatus, previous, reportRoot, runId, saveReport } from './report.mjs';
import { selection } from './plan.mjs';
import { inspectScreenshots, screenshotDirectory } from './screenshots.mjs';

function fixture(t) {
  const temp = temporaryProfile();
  t.after(() => temp.remove());
  return temp.home;
}

test('fixture environment never inherits user profile, provider, proxy, test or Electron switches', t => {
  const root = fixture(t);
  const env = isolatedEnv(root, { USERPROFILE: 'private', INDIEDECK_HOME: 'private', NODE_TEST_CONTEXT: 'private',
    INDIEDECK_XUNITY_564_FIXTURE: 'private', ELECTRON_RUN_AS_NODE: 'private', DEEPL_API_KEY: 'private',
    HTTP_PROXY: 'private', NODE_OPTIONS: 'private', APPDATA: 'private', TEMP: 'private', SystemRoot: 'os' });
  assert.doesNotMatch(JSON.stringify(env), /private/);
  assert.equal(env.SystemRoot, 'os');
  assert.equal(env.INDIEDECK_HOME, path.join(root, 'profile'));
  assert.equal(env.INDIEDECK_DISABLE_UPDATES, '1');
  for (const key of ['HOME', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'TEMP', 'TMP']) assert.equal(env[key], root);
});

test('only new run-specific screenshots for the selected locale provide evidence', t => {
  const root = fixture(t);
  const id = runId();
  const folder = path.join(root, 'offline', id, 'p1.local-service.ko.screens');
  fs.mkdirSync(folder, { recursive: true });
  assert.equal(screenshotDirectory(undefined, root), root);
  assert.equal(screenshotDirectory(id + '/p1.local-service.ko', root), folder);
  for (const token of ['', id + '/../flow.ko', id + '/flow.ko/extra', '../flow.ko', id + '/..']) {
    assert.throws(() => screenshotDirectory(token, root), /invalid-screenshot-target/);
  }
  assert.throws(() => inspectScreenshots(folder, 'ko', 'p1.local-service.ko'), /missing-screenshots/);
  const file = path.join(folder, 'local-service-ko.png');
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/p9sAAAAASUVORK5CYII=', 'base64');
  fs.writeFileSync(file, png.subarray(0, -1));
  assert.throws(() => inspectScreenshots(folder, 'ko', 'p1.local-service.ko'), /invalid-screenshot/);
  fs.writeFileSync(file, png);
  assert.throws(() => inspectScreenshots(folder, 'en', 'p1.local-service.en'), /unexpected-screenshot/);
  assert.throws(() => inspectScreenshots(folder, 'ko', 'flow.ko'), /unexpected-screenshot/);
  const [entry] = inspectScreenshots(folder, 'ko', 'p1.local-service.ko');
  assert.equal(entry.file, 'p1.local-service.ko.screens/local-service-ko.png');
  assert.deepEqual([entry.width, entry.height, entry.bytes], [1, 1, png.length]);
  assert.match(entry.sha256, /^[a-f0-9]{64}$/);
});

test('child evidence is drained, bounded by a deadline and never accepted after cancellation', async t => {
  const home = fixture(t);
  const run = (code, ms = 5000, signal) =>
    observe({ args: ['-e', code], timeoutMs: ms }, home, isolatedEnv(home), signal);
  const child = await run("process.stdout.write('확인');process.stderr.write('late');process.exitCode=6");
  assert.equal(child.stdout, '확인');
  assert.equal(child.stderr, 'late');
  assert.equal(child.code, 6);
  assert.equal((await run('setTimeout(()=>{},30000)', 180)).error, 'timeout');
  const cancel = new AbortController();
  const flight = run('setTimeout(()=>{},30000)', 6000, cancel.signal);
  cancel.abort();
  assert.equal((await flight).error, 'cancelled');
  assert.equal((await run('process.exit(0)', 5000, cancel.signal)).error, 'cancelled');
});

test('failed run writes separate logs; retry uses current commands and ignores previous arguments', async t => {
  const root = fixture(t);
  const id = runId();
  const folder = path.join(reportRoot(root, true), id);
  fs.mkdirSync(folder);
  const stages = [
    { id: 'build', kind: 'build', args: ['-e', 'process.exit(0)'], timeoutMs: 5000 },
    { id: 'registry', kind: 'registry', args: ['-e', "console.error('fixture-error');process.exitCode=2"], timeoutMs: 5000 },
    { id: 'other', kind: 'build', args: ['-e', 'process.exit(0)'], timeoutMs: 5000 },
  ];
  const report = { id, format: 1, state: 'running', stages: stages.map(s => ({ ...s, status: 'pending' })) };
  const checkpoint = () => saveReport(folder, report);
  checkpoint();
  assert.equal(exitStatus(report), 1);
  assert.throws(() => previous(root, id), /invalid-retry/);
  await runStages({ report, stages, checkpoint, run: stage => runStage(stage, root, folder) });
  assert.deepEqual(report.stages.map(row => row.status), ['passed', 'failed', 'passed']);
  report.state = 'finished';
  checkpoint();
  assert.equal(exitStatus(report), 1);
  const raw = fs.readFileSync(path.join(folder, 'registry.stderr.log'), 'utf8');
  assert.match(raw, /^fixture-error/);
  assert.equal(report.stages[1].logs.stderr.bytes, Buffer.byteLength(raw));
  const fresh = stages.map(row => ({ ...row, args: ['current'] }));
  const retry = selection(fresh, { retry: id }, previous(root, id));
  assert.deepEqual(retry, fresh.slice(0, 2));
  assert.throws(() => previous(root, '../' + id));
  const file = path.join(folder, 'report.json');
  const original = fs.readFileSync(file, 'utf8');
  for (const corrupt of [original.slice(0, -8), original.replace('"format": 1', '"format": 2, "format": 1')]) {
    fs.writeFileSync(file, corrupt);
    assert.throws(() => previous(root, id), /invalid-retry/);
  }
});

test('build failure or timeout blocks dependent work, while ordinary failures leave independent checks runnable', async () => {
  const stages = ['build', 'one', 'two'].map(id => ({ id }));
  for (const [outcomes, expected] of [
    [['failed'], ['failed', 'blocked', 'blocked']],
    [['passed', 'timeout'], ['passed', 'timeout', 'blocked']],
    [['passed', 'failed', 'passed'], ['passed', 'failed', 'passed']],
  ]) {
    const report = { stages: stages.map(row => ({ ...row })) };
    const results = [...outcomes];
    await runStages({ stages, report, checkpoint() {}, run: async () => ({ status: results.shift() }) });
    assert.deepEqual(report.stages.map(r => r.status), expected);
    assert.equal(results.length, 0);
  }
});

test('strict mode distinguishes partial from full; changed inputs and unfinished reports cannot pass', t => {
  const root = fixture(t);
  const report = { state: 'finished', strict: true, stages: [{ status: 'partial' }] };
  saveReport(root, report);
  assert.equal(exitStatus(report), 2);
  assert.equal(exitStatus({ ...report, strict: false }), 0);
  report.stages[0].status = 'passed';
  saveReport(root, report);
  assert.equal(exitStatus(report), 0);
  report.invalidated = true;
  saveReport(root, report);
  assert.equal(report.summary.status, 'invalidated');
  assert.equal(exitStatus(report), 1);
});
