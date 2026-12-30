// The parent checks both the process exit and this final record. Never infer
// outcomes from test names, console output, or per-file summaries.
const countNames = ['tests', 'suites', 'pass', 'fail', 'cancelled', 'skipped', 'todo'];
const cancelled = new Set(['cancelledByParent', 'testAborted', 'testTimeoutFailure']);
const singleLine = value => String(value).replace(/[\p{Cc}\p{Zl}\p{Zp}]/gu, ' ').trim();
const label = (reason, fallback) => typeof reason === 'string' && singleLine(reason) || fallback;
const count = n => Number.isSafeInteger(n) && n >= 0;
function requireEvidence(valid, reason) {
  if (!valid) throw Error('Invalid offline test evidence: ' + reason);
}

function outcome(type, data) {
  if (data.details?.type === 'suite') return 'suites';
  if (data.skip !== undefined) return 'skipped';
  if (data.todo !== undefined) return 'todo';
  if (type === 'test:pass') return 'passed';
  return cancelled.has(data.details?.error?.failureType) ? 'cancelled' : 'failed';
}

export default async function* reporter(source) {
  const totals = { tests: 0, passed: 0, failed: 0, skipped: 0, cancelled: 0, todo: 0 };
  const skips = [], failures = [], diagnostics = [];
  let suites = 0, topLevel = 0, plan, summary, sawFileSummary = false, ended = false;
  for await (const { type, data } of source) {
    requireEvidence(!summary, 'event after final summary');
    requireEvidence(type !== 'test:interrupted', 'interrupted run');
    if (type === 'test:stdout' || type === 'test:stderr' || type === 'test:diagnostic') {
      // Quote every line, including fixture output that resembles a footer.
      yield '[' + type + '] ' + singleLine(data.message) + '\n';
      if (type === 'test:diagnostic' && data.file === undefined && data.nesting === 0) {
        const match = /^(tests|suites|pass|fail|cancelled|skipped|todo) (0|[1-9]\d*)$/.exec(data.message);
        if (match) {
          requireEvidence(plan !== undefined && match[1] === countNames[diagnostics.length], 'unexpected counter');
          diagnostics.push(Number(match[2]));
        } else if (data.message.startsWith('duration_ms ')) {
          requireEvidence(!ended && diagnostics.length === countNames.length &&
            /^duration_ms \d+(?:\.\d+)?$/.test(data.message), 'unexpected duration');
          ended = true;
        }
      }
    } else if (type === 'test:plan' && data.nesting === 0 && data.file === undefined) {
      requireEvidence(plan === undefined && count(data.count), 'invalid or repeated plan');
      plan = data.count;
    } else if (type === 'test:pass' || type === 'test:fail') {
      requireEvidence(plan === undefined && count(data.nesting) && typeof data.name === 'string', 'invalid test result');
      const key = outcome(type, data);
      const name = singleLine(data.name) || '(unnamed test)';
      const error = data.details?.error;
      if (data.nesting === 0) topLevel++;
      if (key === 'suites') suites++;
      else { totals.tests++; totals[key]++; }
      let reason;
      if (key === 'skipped') {
        reason = label(data.skip, 'No reason supplied');
        skips.push({ name, reason });
      } else if (key === 'failed' || key === 'cancelled') {
        reason = label(error?.message, error?.failureType ?? key);
        failures.push({ name, reason });
      } else if (key === 'todo') reason = label(data.todo, 'Pending');
      yield '[' + key + '] ' + name + (reason ? ' — ' + reason : '') + '\n';
      if (error) {
        for (const line of String(error.cause?.stack ?? error.stack ?? error.message).split(/\r?\n/)) {
          yield '[error] ' + singleLine(line) + '\n';
        }
      }
    } else if (type === 'test:summary') {
      if (data.file !== undefined) sawFileSummary = true;
      else summary = data;
    }
  }

  const { tests, passed, failed, skipped, todo } = totals;
  requireEvidence(tests > 0 && plan === topLevel && ended, 'missing results or incorrect plan');
  const expected = [tests, suites, passed, failed, totals.cancelled, skipped, todo];
  requireEvidence(expected.length === diagnostics.length && expected.every((n, i) => n === diagnostics[i]),
    'missing or inconsistent counters');
  // Older Node 22 runtimes can emit only the final plan and diagnostics.
  // Once file summaries exist the stream must end in an aggregate summary.
  if (summary || sawFileSummary || !process.versions.node.startsWith('22.')) {
    requireEvidence(summary && typeof summary.success === 'boolean' && summary.success === !failures.length,
      'missing or inconsistent summary');
    for (const [key, n] of Object.entries({ ...totals, suites, topLevel })) {
      requireEvidence(summary.counts?.[key] === n, 'summary mismatch for ' + key);
    }
  }
  yield '[offline:tests] ' + JSON.stringify({ ...totals, skips, failures }) + '\n';
}
