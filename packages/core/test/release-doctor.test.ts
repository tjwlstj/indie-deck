import assert from 'node:assert/strict';
import { test } from 'node:test';
import { runDoctor } from '../../../scripts/release-doctor.mjs';

const base = 'actions/runs/15';
const timestamp = '2026-12-04T00:00:01Z';
const url = 'https://github.com/tjwlstj/indie-deck/actions/runs/15';
function run(attempt = 2, conclusion: string | null = 'failure', status = 'completed') {
  return { id: 15, name: 'CI', run_attempt: attempt, head_sha: 'a'.repeat(40), status, conclusion };
}
function job(id: number, attempt = 2, conclusion = 'failure', steps = [step('Run npm test')]) {
  return { id, run_id: 15, run_attempt: attempt, status: 'completed', name: 'job-' + id, conclusion, steps };
}
function step(name: string, number = 3, conclusion = 'failure') {
  return { number, name, started_at: timestamp, completed_at: timestamp, conclusion };
}
const jobPage = (n = 2) => base + '/attempts/' + n + '/jobs?per_page=100&page=1';
const annotations = (id: number) => 'check-runs/' + id + '/annotations?per_page=100';
const warning = 'Node.js 20 is deprecated. The following actions target Node.js 20 but are being forced to run on Node.js 24: actions/upload-artifact@v4.';
function mock(routes: Record<string, unknown>) {
  const calls: string[] = [];
  const get = async (endpoint: string) => {
    calls.push(endpoint);
    if (!(endpoint in routes)) throw new Error('not available');
    const response = routes[endpoint];
    if (response instanceof Error) throw response;
    return typeof response === 'string' ? response : JSON.stringify(response);
  };
  return { calls, get };
}

test('doctor validates its fixed repository, numeric run and attempt without starting gh', async () => {
  const { calls, get } = mock({});
  for (const args of [[], ['--help', '1'], ['012'], ['Infinity'], ['--anything'], ['15', '--attempt', '0'],
    [url + '/attempts/1', '--attempt', '2'], [url + '?token=private'], [url.replace('indie-deck', 'elsewhere')], [url + '/job/123']]) {
    assert.equal((await runDoctor(args, get)).code, 2);
  }
  assert.equal((await runDoctor(['--help'], get)).code, 0);
  assert.deepEqual(calls, []);
});

test('older attempt uses only that attempt’s jobs and unique job logs, shows multiple causes and an independent warning', async () => {
  const routes = {
    [base + '/attempts/1']: run(1),
    [jobPage(1)]: { total_count: 2, jobs: [
      job(61, 1), job(62, 1, 'failure', [step('Ensure pinned Electron binary')]),
    ] },
    [annotations(61)]: [{ annotation_level: 'warning', message: warning }],
    [annotations(62)]: [],
    'actions/jobs/61/logs': timestamp + ' ##[group]Environment details\n' + timestamp + ' node: v24.22.3\n' +
      timestamp + ' npm: 11.19.1\n' + timestamp + ' ##[endgroup]\n' + timestamp + ' TypeError: extract needs input or file\n' + timestamp + ' at node-gyp\\lib\\install.js HTTP_TOKEN=private\n',
    'actions/jobs/62/logs': timestamp + ' HTTPError: Response code 504 for https://github.com/electron/electron/releases/download/v1/file.zip?token=private',
  };
  const { calls, get } = mock(routes);
  const result = await runDoctor([url + '/attempts/1'], get);
  assert.equal(result.code, 1);
  for (const phrase of ['시도 1', 'Node 24.22.3, npm 11.19.1', 'node-gyp', 'HTTP 504', '액션 런타임 경고', 'actions/upload-artifact@v4', url + '/job/61', url + '/job/62']) {
    assert.ok(result.text.includes(phrase), phrase);
  }
  assert.doesNotMatch(result.text, /HTTP_TOKEN|private|token=/);
  assert.ok(!calls.includes(base));
  assert.deepEqual(await runDoctor(['15', '--attempt', '1'], get), result);
});

test('a Node warning on a successful attempt is advisory and needs no job logs', async () => {
  const { calls, get } = mock({
    [base]: run(2, 'success'), [jobPage()]: { total_count: 1, jobs: [job(61, 2, 'success', [])] },
    [annotations(61)]: [{ annotation_level: 'warning', message: warning }],
  });
  const result = await runDoctor(['15'], get);
  assert.equal(result.code, 0);
  assert.match(result.text, /액션 런타임 경고/);
  assert.ok(calls.every(endpoint => !endpoint.endsWith('/logs')));
});

test('a missing/expired job log retains the known failed step and withholds cause', async () => {
  const { get } = mock({ [base]: run(), [jobPage()]: { total_count: 1, jobs: [job(10)] },
    'actions/jobs/10/logs': new Error('GitHub HTTP 410') });
  const result = await runDoctor(['15'], get);
  assert.equal(result.code, 1);
  assert.match(result.text, /410/); assert.match(result.text, /단계 3 · Run npm test/); assert.match(result.text, /원인 미확인/);
});

test('signatures outside the failing step and unrelated operations do not become its cause', async () => {
  const jobLog = '2026-12-04T00:00:00Z TypeError: extract needs input or file\n' +
    '2026-12-04T00:00:00Z at node-gyp/lib/install.js\n' + timestamp + ' GET https://other.invalid/file 504';
  const { get } = mock({ [base]: run(), [jobPage()]: { total_count: 1, jobs: [job(10)] },
    [annotations(10)]: [], 'actions/jobs/10/logs': jobLog });
  const result = await runDoctor(['15'], get);
  assert.equal(result.code, 1); assert.match(result.text, /원인 미확인/); assert.doesNotMatch(result.text, /HTTP 504|헤더 압축/);
});

test('diagnoses the node worker and installer fixtures only with matching evidence', async () => {
  const { get } = mock({ [base]: run(), [jobPage()]: { total_count: 2, jobs: [
    job(10), job(11, 2, 'failure', [step('Inspect installer wizard readability')]),
  ] }, [annotations(10)]: [], [annotations(11)]: [],
  'actions/jobs/10/logs': timestamp + ' Unable to deserialize cloned data\n' + timestamp + ' ERR_TEST_FAILURE',
  'actions/jobs/11/logs': timestamp + ' Owned wizard did not display the isolated destination on its directory page.',
  });
  const result = await runDoctor(['15'], get);
  assert.equal(result.code, 1);
  assert.match(result.text, /역직렬화/); assert.match(result.text, /검사 대상 폴더/);
});

test('queued, missing, duplicate and mismatched-job metadata cannot report success', async () => {
  const { calls, get } = mock({ [base]: run(2, null, 'queued') });
  assert.equal((await runDoctor(['15'], get)).code, 2);
  assert.deepEqual(calls, [base]);
  assert.equal((await runDoctor(['15'], mock({}).get)).code, 2);
  for (const page of [
    { total_count: 0, jobs: [] }, { total_count: 2, jobs: [job(10)] }, { total_count: 2, jobs: [job(10), job(10)] },
    { total_count: 1, jobs: [job(10, 1)] }, { total_count: 1, jobs: [{ ...job(10), run_id: 99 }] },
  ]) {
    assert.equal((await runDoctor(['15'], mock({ [base]: run(2,'success'), [jobPage()]: page }).get)).code, 2);
  }
});

test('job pagination includes a late failing job and reports a cancelled attempt', async () => {
  const jobs = Array.from({ length: 100 }, (_, i) => job(i + 1, 2, 'success', []));
  const { get } = mock({ [base]: run(2, 'cancelled'), [jobPage()]: { total_count: 101, jobs },
    [jobPage().replace(/page=1$/, 'page=2')]: { total_count: 101, jobs: [job(101, 2, 'cancelled', [])] },
  });
  const result = await runDoctor(['15'], get);
  assert.equal(result.code, 1); assert.match(result.text, /job-101 · cancelled/);
});


test('recognizes the exact timed-out step in the selected retry attempt', async () => {
  const name = 'Install Chromium system libraries and Korean fonts';
  const routes = { [base + '/attempts/1']: run(1), [jobPage(1)]: { total_count: 1, jobs: [
    job(10, 1, 'failure', [step(name)]),
  ] }, [annotations(10)]: [], 'actions/jobs/10/logs': timestamp + " ##[error]The action '" + name + "' has timed out after 8 minutes." };
  const result = await runDoctor(['15', '--attempt', '1'], mock(routes).get);
  assert.equal(result.code, 1);
  assert.match(result.text, /단계 시간 제한 8분/);
});

async function sharedSecond(name: string, messages: string[]) {
  const steps = [step('Previous', 1, 'success'), step(name, 2), step('Next', 3, 'success')];
  const lines = messages.map((msg, i) => timestamp.replace('Z', '.' + String(i * 10).padStart(3, '0') + 'Z') + ' ' + msg);
  const routes = { [base]: run(), [jobPage()]: { total_count: 1, jobs: [job(10, 2, 'failure', steps)] },
    [annotations(10)]: [], 'actions/jobs/10/logs': lines.join('\n') };
  return runDoctor(['15'], mock(routes).get);
}

test('adjacent steps in the same second cannot supply npm test evidence', async () => {
  const signature = ['TypeError: extract needs input or file', 'at node-gyp/lib/install.js'];
  for (const header of ['##[group]Run npm test', '##[group]unrecognized command']) {
    const result = await sharedSecond('Run npm test', ['##[group]Run previous', ...signature, header, '##[endgroup]',
      'unrelated failure', '##[error]Process completed with exit code 1.', '##[group]Run next', ...signature]);
    assert.equal(result.code, 1);
    assert.match(result.text, /원인 미확인/);
    assert.doesNotMatch(result.text, /헤더 압축/);
  }
  const positive = await sharedSecond('Run npm test', ['##[group]Run npm test', '##[endgroup]', ...signature,
    '##[error]Process completed with exit code 1.', '##[group]Run next']);
  assert.match(positive.text, /헤더 압축/);
});

test('npm audit outputs only a bounded public advisory ID and count from its own report', async () => {
  const advisory = 'GHSA-c6wh-w8c3-cv3g';
  const unrelated = ['# npm audit report', 'Other - https://github.com/advisories/GHSA-xxxx-xxxx-xxxx', '999 high severity vulnerabilities'];
  const result = await sharedSecond('Audit development and runtime dependencies', ['##[group]Run previous', ...unrelated,
    '##[group]Run npm audit --audit-level=moderate', '##[endgroup]', '# npm audit report',
    'sensitive-text - https://github.com/advisories/' + advisory, 'Duplicate - https://github.com/advisories/' + advisory,
    'SECRET - https://private.invalid/advisories/GHSA-wwww-wwww-wwww',
    'Arbitrary - https://github.com/advisories/GHSA-pppp-pppp-pppp?token=private',
    '10 moderate severity vulnerabilities', '##[error]Process completed with exit code 1.', '##[group]Run next', ...unrelated]);
  assert.equal(result.code, 1);
  assert.match(result.text, /취약점 10건/);
  assert.equal(result.text.split(advisory).length, 2);
  assert.doesNotMatch(result.text, /999|xxxx|wwww|pppp|SECRET|private|sensitive-text/);
});

test('unrelated or unrecognized audit output leaves the cause unknown', async () => {
  const report = ['# npm audit report', '1 high severity vulnerability'];
  for (const [name, messages] of [
    ['Run npm test', ['##[group]Run npm test', ...report]],
    ['Dependency audit', ['##[group]Run npm audit --audit-level=moderate', '1 high severity vulnerability']],
    ['Dependency audit', ['##[group]Run npm audit --audit-level=moderate', '# npm audit report',
      'Arbitrary - https://github.com/advisories/GHSA-pppp-pppp-pppp?token=private']],
  ] as const) {
    const result = await sharedSecond(name, [...messages, '##[error]Process completed with exit code 1.']);
    assert.match(result.text, /원인 미확인/);
    assert.doesNotMatch(result.text, /npm audit 보고서|token=/);
  }
});

test('recognizes exact pinned action SHAs in runtime warnings without printing arbitrary references', async () => {
  const sha = 'a1'.repeat(20);
  const message = warning.replace('actions/upload-artifact@v4.', 'actions/checkout@' + sha + ', actions/upload-artifact@v4. ' +
    'actions/private@' + sha + 'a actions/other@' + sha + '-private actions/no@' + sha + '.secret');
  const routes = { [base]: run(2, 'success'), [jobPage()]: { total_count: 1, jobs: [job(10, 2, 'success', [])] },
    [annotations(10)]: [{ annotation_level: 'warning', message }] };
  const result = await runDoctor(['15'], mock(routes).get);
  assert.equal(result.code, 0);
  assert.ok(result.text.includes('actions/checkout@' + sha));
  assert.match(result.text, /actions\/upload-artifact@v4/);
  assert.doesNotMatch(result.text, /actions\/(?:private|other|no)@/);
});
