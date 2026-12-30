// Read-only with respect to real launcher data, games and upstream services.
// Build local TypeScript once; each check gets its own disposable home.
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { matrix, parseOptions, selection } from './offline/plan.mjs';
import { runStage, runStages } from './offline/execute.mjs';
import { runId, previous, reportRoot, sourceState, saveReport, exitStatus } from './offline/report.mjs';

const root = fs.realpathSync(path.resolve(import.meta.dirname, '..'));
const version = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')).version;
const usage = [
  'npm run verify:offline -- [--only p0,p3.ocr.ko | --retry RUN_ID] [--list] [--strict] [--json]',
  'One local build, then the selected offline checks in order. No packaging or release.',
  '--list       Preview the plan without building or running tests.',
  '--only       Select exact stage IDs or their dot-delimited group names.',
  '--retry      Run failed and blocked stages from one completed run, plus a fresh build.',
  '--strict     Also exit 2 for partial coverage (known skips or exclusions).',
  '--json       Print the report on stdout. Progress is written to stderr.',
].join('\n');

// Process lifetime lock for the shared build. Each run has its own logs and images.
// Named pipes do not create a TCP listener or leave a stale lock on exit.
function reserve() {
  const name = createHash('sha256').update(root.toLowerCase()).digest('hex').slice(0, 28);
  const server = net.createServer(socket => socket.destroy());
  return new Promise((resolve, reject) => {
    server.once('error', err => reject(Error(err.code === 'EADDRINUSE' ? 'already-running' : 'lock-error')));
    server.listen('\\\\.\\pipe\\indiedeck-offline-' + name, () => resolve(() => server.close()));
  });
}

function printSummary(report, options) {
  const { id, mode, summary, stages } = report;
  if (options.json) return console.log(JSON.stringify(report));
  const t = summary.tests;
  console.log('[offline] ' + mode + ' / ' + summary.status + ' / ' + id);
  console.log('Stages ' + summary.stages.finished + '/' + stages.length + ', passed ' + summary.stages.passed +
    ', partial ' + summary.stages.partial + ', failed or blocked ' + summary.stages.failed);
  console.log('Node tests ' + t.tests + ', passed ' + t.passed + ', failed ' + t.failed + ', skipped ' + t.skipped +
    ', cancelled ' + t.cancelled + ', todo ' + t.todo + ', excluded before discovery ' + summary.excluded);
  console.log('Counted CLI calls ' + summary.cliCalls + ' (excludes combined XUnity checks)');
  for (const row of stages) {
    for (const item of row.skipped ?? []) console.log('  ' + row.id + ' / ' + item.category + ' / ' + item.name);
    for (const name of row.excluded ?? []) console.log('  ' + row.id + ' / excluded / ' + name);
    for (const name of row.failed ?? []) console.log('  ' + row.id + ' / failed / ' + name);
    if (row.reason) console.log('  ' + row.id + ' / ' + row.reason);
  }
  if (report.invalidated) console.log('Inputs changed during this run. Repeat all checks.');
  else if (summary.stages.failed) console.log('Retry: npm run verify:offline -- --retry ' + id);
  console.log('Report: out/offline/' + id + '/report.json');
  console.log('Offline fixture coverage only. Live tools, real games and release artifacts are unverified.');
}

async function main() {
  const options = parseOptions(process.argv.slice(2));
  if (options.help) { console.log(usage); return 0; }
  const prior = options.retry ? previous(root, options.retry) : undefined;
  const stages = selection(matrix(version), options, prior);
  if (options.list) {
    if (options.json) console.log(JSON.stringify(stages));
    else for (const s of stages) console.log(s.id.padEnd(32) + 'node ' + s.args.join(' '));
    return 0;
  }
  if (process.platform !== 'win32') throw Error('windows-required');
  const unlock = await reserve();
  const controller = new AbortController();
  const interrupt = () => controller.abort();
  process.on('SIGINT', interrupt);
  process.on('SIGTERM', interrupt);
  try {
    const id = runId();
    const directory = path.join(reportRoot(root, true), id);
    fs.mkdirSync(directory, { mode: 0o700 });
    const mode = prior ? 'retry' : options.only ? 'selection' : 'full';
    const report = {
      format: 1, id, mode, state: 'running', startedAt: new Date().toISOString(), strict: !!options.strict,
      version, node: process.version, platform: process.platform, arch: process.arch,
      ...(prior ? { retryOf: prior.id } : {}),
      unverified: ['live-game', 'native-defender', 'external-apps', 'online-translation', 'installed-package', 'publication'],
      stages: stages.map(({ id, args, timeoutMs, excluded }) => ({ id, args, timeoutMs, excluded, status: 'pending' })),
    };
    const checkpoint = row => {
      saveReport(directory, report);
      if (row) console.error('[' + id + '] ' + row.id + ' ' + row.status +
        (row.durationMs === undefined ? '' : ' ' + row.durationMs + 'ms') + (row.reason ? ' ' + row.reason : ''));
    };
    checkpoint();
    try {
      report.source = sourceState(root);
      if (prior) report.changedSinceRetrySource = prior.source?.digest !== report.source.digest;
      const signal = controller.signal;
      await runStages({ stages, report, checkpoint, signal, run: s => runStage(s, root, directory, signal) });
      report.endSource = sourceState(root);
      report.invalidated = report.source.digest !== report.endSource.digest || report.source.head !== report.endSource.head;
      report.state = 'finished';
    } catch (err) {
      report.state = 'aborted';
      report.reason = err.code ?? 'runner-error';
      throw err;
    } finally {
      report.finishedAt = new Date().toISOString();
      checkpoint();
      printSummary(report, options);
    }
    return exitStatus(report);
  } finally {
    process.off('SIGINT', interrupt);
    process.off('SIGTERM', interrupt);
    unlock();
  }
}

try { process.exitCode = await main(); }
catch (err) {
  console.error('[offline] ' + (err.code ?? err.message));
  process.exitCode = 1;
}
