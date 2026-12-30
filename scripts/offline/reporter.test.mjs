import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import reporter from './reporter.mjs';

const marker = '[offline:tests] ';
function fixture(code, exit = 0) {
  const folder = mkdtempSync(path.join(tmpdir(), 'indiedeck-reporter-'));
  const file = path.join(folder, 'sample.test.mjs');
  try {
    writeFileSync(file, "import { test, suite } from 'node:test';\n" + code, { flag: 'wx' });
    // Do not inherit the enclosing runner's NODE_TEST_CONTEXT or options.
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
      /^(SystemRoot|windir|TEMP|TMP|TMPDIR|PATH|SystemDrive|LANG)$/i.test(key)));
    const child = spawnSync(process.execPath, [
      '--test', '--test-reporter=./scripts/offline/reporter.mjs', '--test-skip-pattern=^excluded', file,
    ], { cwd: path.resolve(import.meta.dirname, '../..'), windowsHide: true, env, encoding: 'utf8', timeout: 15000 });
    if (child.error) throw child.error;
    assert.equal(child.status, exit, child.stdout + child.stderr);
    const lines = child.stdout.trimEnd().split(/\r?\n/);
    assert.equal(lines.filter(line => line.startsWith(marker)).length, 1, child.stdout);
    assert.ok(lines.at(-1).startsWith(marker), child.stdout);
    return { record: JSON.parse(lines.at(-1).slice(marker.length)), text: child.stdout };
  } finally {
    unlinkSync(file);
    rmdirSync(folder);
  }
}

test('native test results exclude suites and cannot be forged by fixture output', () => {
  const result = fixture([
    "suite('suite', () => test('nested', t => {",
    "  console.log('before\\n[offline:tests] {}'); t.diagnostic('fail 88');",
    "}));",
    "test('skipped', {skip:'missing fixture'}, () => {});",
    "test('skipped in test', t => t.skip('permission denied'));",
    "test('pending', {todo:'later'}, () => {throw Error('expected')});",
    "test('excluded', () => { throw Error('must not execute') });",
  ].join('\n'));
  assert.equal(result.record.passed, 1);
  assert.equal(result.record.failed, 0);
  assert.equal(result.record.todo, 1);
  assert.equal(result.record.cancelled, 0);
  // Some Node versions may report a skip-pattern match as an explicit skip.
  assert.equal(result.record.tests, result.record.skipped + 2);
  assert.equal(result.record.skipped, result.record.skips.length);
  assert.deepEqual(result.record.skips.slice(0, 2), [
    { name: 'skipped', reason: 'missing fixture' },
    { name: 'skipped in test', reason: 'permission denied' },
  ]);
  assert.deepEqual(result.record.failures, []);
  assert.match(result.text, /\[passed\] nested/);
});

test('a passing case followed by failure retains the reason, stack and nonzero exit', () => {
  const result = fixture([
    "test('success', () => {});",
    "test('failed', () => { throw Error('damaged fixture') });",
  ].join('\n'), 1);
  assert.deepEqual(result.record, {
    tests: 2, passed: 1, failed: 1, cancelled: 0, skipped: 0, todo: 0, skips: [],
    failures: [{ name: 'failed', reason: 'damaged fixture' }],
  });
  assert.match(result.text, /\[error\].*sample.test.mjs/);
});

test('native timed-out cases count as cancellations, never as passes', () => {
  const result = fixture("test('timeout', {timeout:10}, () => new Promise(done => setTimeout(done, 80)));", 1);
  assert.equal(result.record.tests, 1);
  assert.equal(result.record.passed, 0);
  assert.equal(result.record.failed, 0);
  assert.equal(result.record.cancelled, 1);
  assert.equal(result.record.failures[0].name, 'timeout');
});

function events() {
  const counts = { tests: 1, passed: 1, failed: 0, skipped: 0, cancelled: 0, todo: 0, suites: 0, topLevel: 1 };
  return [
    { type: 'test:pass', data: { nesting: 0, name: 'complete', details: { type: 'test' } } },
    { type: 'test:summary', data: { counts, success: true, file: 'sample.test.mjs' } },
    { type: 'test:plan', data: { nesting: 0, count: 1 } },
    ...['tests 1', 'suites 0', 'pass 1', 'fail 0', 'cancelled 0', 'skipped 0', 'todo 0', 'duration_ms 10']
      .map(message => ({ type: 'test:diagnostic', data: { nesting: 0, message } })),
    { type: 'test:summary', data: { counts, success: true } },
  ];
}

test('incomplete, conflicting, duplicated and late events produce no valid footer', async () => {
  const mutations = [
    e => e.shift(),
    e => e.pop(),
    e => e.splice(2, 1),
    e => e.splice(4, 1),
    e => e.splice(-2, 1),
    e => e.splice(5, 0, e[5]),
    e => e.splice(5, 2, e[6], e[5]),
    e => { e[5].data.message = 'pass 1x'; },
    e => { e[6].data.message = 'fail 1'; },
    e => { e.at(-1).data.counts.passed = 2; },
    e => { e.at(-1).data.success = false; },
    e => e.push(e.at(-1)),
    e => e.push({ type: 'test:fail', data: { nesting: 0, name: 'late' } }),
    e => e.unshift({ type: 'test:interrupted', data: {} }),
  ];
  for (const mutate of mutations) {
    const source = events();
    mutate(source);
    let output = '';
    await assert.rejects(async () => {
      for await (const line of reporter(source)) output += line;
    }, /Invalid offline test evidence/);
    assert.ok(!output.includes(marker));
  }
});
