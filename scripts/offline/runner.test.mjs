import assert from 'node:assert/strict';
import { readFileSync, statSync } from 'node:fs';
import { test } from 'node:test';
import { restrictModListen } from '../fixtures/mod-ipc.mjs';
import { matrix, parseOptions, selection, validId } from './plan.mjs';
import { aggregate, verdict } from './verdict.mjs';
import { excludedIpa, groups, skipIpa } from './xunity.mjs';

const pkg = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8'));
const all = matrix(pkg.version);
const byId = id => {
  const stage = all.find(s => s.id === id);
  assert.ok(stage, id);
  return stage;
};
const ids = rows => rows.map(s => s.id);
const runId = '20261230T075000123Z-012345abcdef';
const obs = (stdout, changes) => ({ stdout, stderr: '', signal: null, code: 0, ...changes });

test('matrix has unique bounded local stages and uses the same source and smoke checks as package scripts', () => {
  assert.equal(new Set(ids(all)).size, all.length);
  assert.equal(all[0].id, 'build');
  assert.equal(byId('metadata').args[1], 'v' + pkg.version);
  const smoke = stage => ['node', 'scripts/' + stage.script, ...stage.parameters].join(' ');
  const scripts = key => {
    const [build, ...checks] = pkg.scripts[key].split(' && ');
    assert.equal(build, 'npm run build');
    return checks.map(line => line.replace(' --experimental-strip-types', ''));
  };
  const stages = id => all.filter(s => s.id.startsWith(id + '.'));
  for (const stage of all) {
    assert.match(stage.id, /^[a-z0-9-]+(?:\.[a-z0-9-]+)*$/);
    assert.ok(Number.isSafeInteger(stage.timeoutMs) && stage.timeoutMs > 0);
    if (stage.kind === 'smoke') assert.deepEqual(stage.args, ['--experimental-strip-types', 'scripts/' + stage.script, ...stage.parameters]);
    for (const file of stage.args.filter(arg => /^(?:scripts|packages\/core\/test)\//.test(arg))) {
      assert.ok(!file.includes('..') && statSync(new URL('../../' + file, import.meta.url)).isFile(), file);
    }
  }
  for (const id of ['p1.local-service', 'p1.managed-service', 'p1.translation-memory', 'p2.mod-target', 'p2.mod-installations', 'p2.mod-profiles', 'p3.ocr']) {
    const [source, ...rest] = stages(id);
    assert.deepEqual(ids(rest), ['cli', 'ko', 'en'].map(target => id + '.' + target));
    const files = source.args.filter(arg => !arg.startsWith('--'));
    assert.deepEqual(['node --test ' + files.join(' '), ...rest.map(smoke)], scripts('test:' + id.slice(3)));
  }
  assert.deepEqual(stages('p0.paths').map(smoke), scripts('desktop:settings'));
  assert.deepEqual(stages('p0.paths').map(smoke).map(x => x.replace(' --settings', '')), scripts('desktop:paths'));
  assert.deepEqual(stages('flow').map(smoke), scripts('desktop:flow'));
  for (const [key, names] of Object.entries(groups)) {
    const stage = byId('p0.' + key);
    assert.deepEqual(stage.args.filter(arg => !arg.startsWith('--')), names.map(name => 'packages/core/test/' + name + '.test.ts'));
    const exclusions = key === 'installation';
    assert.deepEqual(stage.excluded, exclusions ? [excludedIpa] : []);
    assert.deepEqual(stage.args.filter(arg => arg.startsWith('--test-skip-pattern')), exclusions ? [skipIpa] : []);
  }
});

test('selection includes build once and matches full stage segments without widening a prefix', () => {
  assert.deepEqual(selection(all, parseOptions([])), all);
  const options = parseOptions(['--only', 'p3,p3.ocr.source,p0.paths.ko', '--json', '--strict']);
  assert.ok(options.json && options.strict);
  assert.deepEqual(ids(selection(all, options)), ['build', 'p0.paths.ko', 'p3.ocr.source', 'p3.ocr.cli', 'p3.ocr.ko', 'p3.ocr.en']);
  assert.throws(() => selection(all, parseOptions(['--only', 'p1.local'])), /unknown-stage/);
  for (const input of [['--strict', '--strict'], ['--help', '--json'], ['--only', 'a,,b'], ['--only', './scripts/a'],
    ['--retry', runId, '--only', 'p1'], ['--retry', runId, '--retry', runId], ['--only'], ['--unknown']]) {
    assert.throws(() => parseOptions(input));
  }
});

test('retry accepts only completed reports and reselects trusted commands, never paths or argv from records', () => {
  assert.equal(validId(runId), true);
  for (const id of ['../' + runId, runId + '.json', './' + runId, runId.toLowerCase(), runId + ';cmd',
    'C:\\temp\\' + runId, runId + '/other', '--help', null]) {
    assert.equal(validId(id), false);
    assert.throws(() => parseOptions(['--retry', id]));
  }
  const options = parseOptions(['--retry', runId]);
  const row = { id: 'p3.ocr.cli', status: 'failed', kind: 'arbitrary', script: '../../outside', args: ['--eval', 'doNotRun()'] };
  const prior = { format: 1, id: runId, state: 'finished', stages: [
    { id: 'p3.ocr.en', status: 'blocked' }, row, { id: 'p3.ocr.source', status: 'passed' },
    { id: 'p0.fonts', status: 'partial' }, { id: 'p0.settings', status: 'timeout' },
    { id: 'p1.managed-service.cli', status: 'error' }, { id: 'p3.ocr.ko', status: 'cancelled' },
  ] };
  const retried = selection(all, options, prior);
  assert.deepEqual(ids(retried), ['build', 'p0.settings', 'p1.managed-service.cli', 'p3.ocr.cli', 'p3.ocr.ko', 'p3.ocr.en']);
  assert.ok(retried.every(stage => stage === byId(stage.id)));
  for (const patch of [{ format: 2 }, { id: 'elsewhere' }, { state: 'running' }, { invalidated: true }, { stages: null },
    { stages: [row, row] }, { stages: [row, null] }, { stages: [{ ...row, id: '../p3' }] }, { stages: [{ ...row, status: 'ok' }] }]) {
    assert.throws(() => selection(all, options, { ...prior, ...patch }), /invalid-retry/);
  }
  assert.throws(() => selection(all, options, { ...prior, stages: [{ ...row, status: 'partial' }] }), /no-failed-stages/);
});

const prefix = '[offline:tests] ';
const passing = { tests: 1, passed: 1, failed: 0, skipped: 0, cancelled: 0, todo: 0, skips: [], failures: [] };
function report(changes = {}) {
  const data = { ...passing, ...changes };
  const lines = [
    ...(data.passed ? ['[passed] example'] : []),
    ...data.skips.map(row => '[skipped] ' + row.name + ' — ' + row.reason),
    ...data.failures.map(row => (data.failed ? '[failed] ' : '[cancelled] ') + row.name + ' — ' + row.reason),
    ...(data.todo ? ['[todo] later — Pending'] : []),
    ...['tests', 'suites', 'pass', 'fail', 'cancelled', 'skipped', 'todo', 'duration_ms'].map((name, index) =>
      '[test:diagnostic] ' + name + ' ' + [data.tests, 0, data.passed, data.failed, data.cancelled, data.skipped, data.todo, 12][index]),
  ];
  return lines.join('\n') + '\n' + prefix + JSON.stringify(data) + '\n';
}

const tests = (text, id = 'p3.ocr.source', changes) => verdict(byId(id), obs(text, changes));
test('expected exclusions and host limitations stay partial; foreign skips, todo and no passing tests fail', () => {
  assert.equal(tests(report()).status, 'passed');
  assert.equal(tests(report(), 'p0.installation').status, 'partial');
  for (const [stage, category, name, reason] of [
    ['p0.installation', 'optional-archive', 'official nested IPA package recovers to the complete BepInEx 5.4.23.5 + XUnity 5.6.1 pair',
      'Optional pinned IPA and Windows BepInEx archives required'],
    ['p0.fonts', 'host-link-permission', 'a linked font receipt cannot mask the config change',
      'Cannot create a file link on this host: EPERM: fixture-private'],
    ['p1.local-service.source', 'host-ipv6', 'local service connects to the literal IPv6 loopback without rewriting its authority',
      'IPv6 loopback is unavailable on this host'],
  ]) {
    const data = { tests: 2, skipped: 1, skips: [{ name, reason }] };
    const partial = tests(report(data), stage);
    assert.equal(partial.status, 'partial');
    assert.deepEqual(partial.skipped, [{ name, category }]);
    assert.equal(tests(report(data)).reason, 'unexpected-skip');
    if (category === 'optional-archive') {
      const spoof = { ...data, skips: [{ name: name + ' unrelated', reason }] };
      assert.equal(tests(report(spoof), stage).reason, 'unexpected-skip');
    }
    assert.equal(tests(report({ ...data, tests: 1, passed: 0 }), stage).reason, 'no-pass');
  }
  assert.equal(tests(report({ tests: 2, todo: 1 })).reason, 'unfinished-tests');
  assert.equal(tests(report({ tests: 2, skipped: 1, skips: [{ name: 'test', reason: 'disabled' }] })).reason, 'unexpected-skip');
});

test('source verdict rejects truncation, duplicates, quoted footers and impossible counters', () => {
  const normal = report();
  assert.equal(tests(normal.replaceAll('\n', '\r\n')).status, 'passed');
  assert.equal(tests('FATAL: unexpected\n' + normal).reason, 'unknown-event');
  assert.equal(tests('[test:stdout] ' + prefix + '{}\n' + normal).status, 'passed');
  assert.equal(tests(normal.slice(0, -1)).reason, 'truncated-output');
  for (const text of [normal + normal, normal + 'fatal\n', normal.replace(prefix, 'quoted ' + prefix), normal.replace(prefix, ' ' + prefix),
    normal.replace(prefix, '[offline:testsX] '), normal.replace(prefix, prefix + '['), '']) {
    assert.equal(tests(text).status, 'failed');
  }
  for (const text of [normal.replace('"tests":1', '"tests":0,"tests":1'), normal.replace('"passed":1', '"passed":1,"extra":1'),
    report({ tests: 0, passed: 0 }), report({ tests: 2 }), report({ tests: -1, passed: -1 }),
    report({ tests: 1.5, passed: 1.5 }), report({ tests: Number.MAX_SAFE_INTEGER + 1, passed: Number.MAX_SAFE_INTEGER + 1 }),
    report({ tests: 2, skipped: 1 }), report({ tests: 2, cancelled: 1 }), report({ tests: 2, failed: 1, failures: [{ name: 'x', reason: '' }] })]) {
    assert.equal(tests(text).status, 'failed');
  }
});

test('process failure cannot be hidden by success markers and test failures keep safe names without private diagnostics', () => {
  for (const [props, status, reason] of [
    [{ error: 'timeout' }, 'timeout', 'timeout'], [{ error: 'cancelled' }, 'cancelled', 'cancelled'],
    [{ error: 'spawn' }, 'error', 'spawn'], [{ signal: 'SIGTERM' }, 'failed', 'abnormal-exit'],
    [{ code: null }, 'failed', 'abnormal-exit'], [{ code: 1 }, 'failed', 'nonzero-exit'],
    [{ stderr: 'stderr' }, 'failed', 'unexpected-stderr'],
  ]) {
    const result = tests(report(), 'p3.ocr.source', props);
    assert.deepEqual([result.status, result.reason], [status, reason]);
  }
  for (const kind of ['failed', 'cancelled']) {
    const output = report({ tests: 2, [kind]: 1, failures: [{ name: 'safe', reason: 'fixture-private' }] });
    const result = tests(output, 'p3.ocr.source', { code: 1, stderr: 'fixture-private' });
    assert.equal(result.reason, 'test-failure');
    assert.deepEqual(result.failed, ['safe']);
    assert.doesNotMatch(JSON.stringify(result), /fixture-private/);
    assert.equal(tests(output).status, 'failed');
  }
});

test('build, version, registry and CLI markers require the correct contract and successful termination', () => {
  const check = (id, stdout, changes) => verdict(byId(id), obs(stdout, changes));
  const meta = '[release] launcher manifests and tag v' + pkg.version + ' agree on ' + pkg.version + '; browser companion 0.3.0 is independently versioned\n';
  const updated = Object.fromEntries(['engines', 'loaders', 'translators', 'compat', 'fonts'].map(key => [key, '2026-12-29']));
  const registry = JSON.stringify({ issues: [], online: [], updated }, null, 2);
  const cli = '[ocr-launch] Passed 38 built CLI runs. No process, network, settings access or file changes.\n';
  for (const [id, stdout] of [['build', ''], ['metadata', meta], ['registry', registry], ['p3.ocr.cli', cli]]) {
    assert.equal(check(id, stdout).status, 'passed');
    assert.equal(check(id, stdout, { code: 1 }).status, 'failed');
    assert.equal(check(id, stdout + 'error').status, 'failed');
    assert.equal(check(id, stdout, { stderr: 'fatal' }).status, 'failed');
  }
  assert.equal(check('p3.ocr.cli', cli).calls, 38);
  assert.equal(check('metadata', meta.replace('tag v', 'tag v0.')).status, 'failed');
  for (const text of [registry.replace('"online": []', '"online": [1]'), registry.replace('"issues": []', '"issues": [1]'),
    registry.replace('"issues": []', '"issues": [1],\n  "issues": []'), registry.replace('2026-12-29', 'unknown')]) {
    assert.equal(check('registry', text).status, 'failed');
  }
});

test('aggregation keeps partial coverage, blocked stages and unfinished work distinct', () => {
  const passed = tests(report()), partial = { ...tests(report(), 'p0.installation'), excluded: [excludedIpa] };
  assert.equal(aggregate([]).status, 'incomplete');
  assert.equal(aggregate([passed]).status, 'passed');
  assert.equal(aggregate([passed, { status: 'running' }]).status, 'incomplete');
  assert.equal(aggregate([partial, passed]).status, 'partial');
  const result = aggregate([passed, partial, { status: 'passed', calls: 38 }, { status: 'failed' }, { status: 'blocked' },
    { status: 'timeout' }, { status: 'cancelled' }, { status: 'error' }, { status: 'pending' }]);
  assert.equal(result.status, 'failed');
  assert.deepEqual(result.stages, { total: 9, finished: 8, passed: 2, partial: 1, failed: 5 });
  assert.deepEqual(result.tests, { tests: 2, passed: 2, failed: 0, skipped: 0, cancelled: 0, todo: 0 });
  assert.equal(result.excluded, 1);
  assert.equal(result.cliCalls, 38);
});

test('mod checks permit only exact local lease names and never forward other listen options', () => {
  const accepted = [];
  class Server {
    listen(options) { accepted.push(options); }
  }
  restrictModListen({ Server }, () => { throw new Error('denied'); });
  const listener = new Server(), callback = () => {};
  const prefix = process.platform === 'win32' ? '\\\\.\\pipe\\' : '\0';
  const base = prefix + 'indiedeck-mod-' + 'e'.repeat(32) + '-';
  const valid = { path: base + '511', exclusive: true };
  for (const value of [
    0, 'pipe', { port: 0 }, { fd: 2 }, { host: 'localhost', port: 1234 },
    { ...valid, handle: 1 }, { ...valid, path: 'other' }, { ...valid, port: 1234 },
    { ...valid, path: base + '512' }, { ...valid, path: base + '0/' }, { ...valid, exclusive: false },
  ]) assert.throws(() => listener.listen(value, callback), /denied/);
  assert.throws(() => listener.listen(valid, callback, 0), /denied/);
  assert.equal(accepted.length, 0);
  if (['win32', 'linux'].includes(process.platform)) {
    listener.listen(valid, callback);
    assert.deepEqual(accepted, [valid]);
  }
});
