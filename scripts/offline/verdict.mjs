import { checkSmoke } from './markers.mjs';

const prefix = '[offline:tests] ';
const failure = reason => ({ status: 'failed', reason });
const count = n => Number.isSafeInteger(n) && n >= 0;
const evidence = row => row && typeof row.name === 'string' && row.name.length &&
  typeof row.reason === 'string' && row.reason.length;
const countKeys = ['tests', 'passed', 'failed', 'skipped', 'cancelled', 'todo'];

const xunity564 = 'Set INDIEDECK_XUNITY_564_FIXTURE to the official BepInEx IL2CPP 5.6.4 ZIP.';
const bep = 'Set INDIEDECK_XUNITY_FIXTURE_DIR to a folder containing the upstream 5.5.2 and 5.6.1 BepInEx ZIPs.';
const optional = new Map([
  ['official nested IPA package recovers to the complete BepInEx 5.4.23.5 + XUnity 5.6.1 pair',
    'Optional pinned IPA and Windows BepInEx archives required'],
  ['fresh install upgrades the full official 5.5.2 BepInEx package and restores its exact post-cleanup files', bep],
  ['fresh force install restores a customized DLL alongside six official residual DLLs from the 5.5.2 package', bep],
  ['a real forced XUnity install can add and remove the official TMP atlas without reinstalling the translator',
    'Set INDIEDECK_XUNITY_FIXTURE_DIR and INDIEDECK_FONT_FIXTURE to the cached official ZIP directory and font 7z.'],
  ['official 5.6.4 ZIP survives fresh install, redetection, reinstall and removal in an isolated fixture', xunity564],
  ['reviewed 5.6.1 to 5.6.4 upgrade and ordinary reinstall preserve the integrated TMP font and INI', xunity564],
  ['reviewed 5.6.1 to 5.6.4 upgrade and ordinary reinstall preserve the standalone TMP font and INI', xunity564],
]);

function skippedBy(stage, { name, reason }) {
  if (stage === 'p0.installation' && optional.get(name) === reason) return 'optional-archive';
  if (stage === 'p0.fonts' && reason === xunity564 &&
      name === 'the pinned 5.6.4 package provides the IL2CPP assembly evidence without launching a binary') return 'optional-archive';
  if (stage === 'p0.fonts' && /^Cannot create a (file|directory) link on this host: (EPERM|EACCES|ENOTSUP):/.test(reason)) {
    return 'host-link-permission';
  }
  if (stage === 'p1.local-service.source' && reason === 'IPv6 loopback is unavailable on this host') return 'host-ipv6';
  if (stage === 'p0.settings' && reason === 'The fixture volume did not generate an 8.3 alias.') return 'host-alias';
  const linkReason = {
    'p0.fonts': 'this host does not permit isolated symlink/junction fixtures',
    'p0.library': 'Host does not support directory links',
    'p0.settings': 'Local directory link privilege unavailable',
    'p0.installation': 'junctions unavailable',
    'p2.mod-target.source': 'Host does not support the isolated link fixture',
  }[stage];
  if (reason === linkReason) return 'host-links';
  return 'unexpected-skip';
}

// Read only the reporter's canonical, final record. Preserve detailed failures
// in local logs; avoid embedding stack traces or paths in the run summary.
function testEvidence(stage, stdout) {
  const lines = stdout.split(/\r?\n/);
  if (lines.at(-1) !== '') return failure('truncated-output');
  lines.pop();
  const line = lines.pop();
  if (!line?.startsWith(prefix) || lines.some(text => text.startsWith(prefix))) return failure('test-footer');
  if (lines.some(text => !/^\[(?:passed|skipped|failed|cancelled|todo|suites|error|test:stdout|test:stderr|test:diagnostic)\] /.test(text))) {
    return failure('unknown-event');
  }
  let data;
  try { data = JSON.parse(line.slice(prefix.length)); } catch { return failure('test-json'); }
  if (!data || prefix + JSON.stringify(data) !== line || Object.keys(data).length !== 8 ||
      !countKeys.every(key => count(data[key])) || data.tests === 0 ||
      data.tests !== data.passed + data.failed + data.skipped + data.cancelled + data.todo ||
      !Array.isArray(data.skips) || !Array.isArray(data.failures) ||
      data.skips.length !== data.skipped || data.failures.length !== data.failed + data.cancelled ||
      !data.skips.every(evidence) || !data.failures.every(evidence)) return failure('test-counts');
  const { failures, skips, ...counts } = data;
  for (const key of countKeys.slice(1)) {
    if (lines.filter(text => text.startsWith('[' + key + '] ')).length !== counts[key]) {
      return failure('result-count');
    }
  }
  if (!/^\[test:diagnostic\] duration_ms \d+(?:\.\d+)?$/.test(lines.at(-1))) return failure('test-duration');
  const skipped = skips.map(row => ({ name: row.name, category: skippedBy(stage.id, row) }));
  const failed = failures.map(row => row.name);
  const reason = data.failed || data.cancelled ? 'test-failure'
    : data.todo ? 'unfinished-tests' : !data.passed ? 'no-pass'
    : skipped.some(s => s.category === 'unexpected-skip') ? 'unexpected-skip' : undefined;
  return { status: reason ? 'failed' : skipped.length || stage.excluded?.length ? 'partial' : 'passed',
    reason, counts, skipped, failed };
}

function registry(stdout) {
  let data;
  try { data = JSON.parse(stdout); } catch { return false; }
  return data && JSON.stringify(data, null, 2) === stdout.trimEnd() &&
    Array.isArray(data.issues) && !data.issues.length && Array.isArray(data.online) && !data.online.length &&
    ['engines', 'loaders', 'translators', 'compat', 'fonts'].every(k =>
      typeof data.updated?.[k] === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(data.updated[k]));
}

export function verdict(stage, observation, screens) {
  const { code, signal, error, stdout, stderr } = observation;
  if (error === 'timeout' || error === 'cancelled') return { status: error, reason: error };
  if (error) return { status: 'error', reason: error };
  if (signal || code === null) return failure('abnormal-exit');
  if (stage.kind === 'tests') {
    const result = testEvidence(stage, stdout);
    if (code !== 0 && result.reason !== 'test-failure') return { ...result, ...failure('nonzero-exit') };
    if (stderr.trim() && code === 0) return { ...result, ...failure('unexpected-stderr') };
    return result;
  }
  if (code !== 0) return failure('nonzero-exit');
  if (stage.kind === 'smoke') {
    const result = checkSmoke(stage.script, stage.parameters, stdout, stderr, screens);
    return result.ok ? { status: 'passed', calls: result.calls } : failure(result.reason);
  }
  if (stderr.trim()) return failure('unexpected-stderr');
  if (stage.kind === 'build' && !stdout.trim()) return { status: 'passed' };
  if (stage.kind === 'metadata') {
    const tag = stage.args[1];
    const expected = '[release] launcher manifests and tag ' + tag + ' agree on ' + tag.slice(1) + '; browser companion ';
    const line = stdout.trimEnd();
    if (line.startsWith(expected) && /^\d+\.\d+\.\d+ is independently versioned$/.test(line.slice(expected.length))) {
      return { status: 'passed' };
    }
  }
  if (stage.kind === 'registry' && registry(stdout)) return { status: 'passed' };
  return failure('invalid-evidence');
}

export function aggregate(stages) {
  const rows = stages.filter(stage => ['passed', 'partial', 'failed', 'blocked', 'error', 'timeout', 'cancelled'].includes(stage.status));
  const total = key => rows.reduce((sum, stage) => sum + (stage.counts?.[key] ?? 0), 0);
  const byStatus = name => rows.filter(row => row.status === name).length;
  const partial = byStatus('partial'), passed = byStatus('passed');
  const failed = rows.length - partial - passed;
  return {
    status: failed ? 'failed' : !stages.length || rows.length !== stages.length ? 'incomplete' : partial ? 'partial' : 'passed',
    stages: { total: stages.length, finished: rows.length, passed, partial, failed },
    tests: Object.fromEntries(countKeys.map(key => [key, total(key)])),
    excluded: stages.reduce((n, s) => n + (s.excluded?.length ?? 0), 0),
    cliCalls: rows.reduce((n, row) => n + (row.calls ?? 0), 0),
  };
}
