import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { verdict } from './verdict.mjs';
import { inspectScreenshots } from './screenshots.mjs';

export function isolatedEnv(home, source = process.env) {
  const env = {};
  for (const key of ['SystemRoot', 'windir', 'SystemDrive', 'ComSpec', 'PATHEXT', 'PATH', 'LANG', 'OS',
    'PROCESSOR_ARCHITECTURE', 'NUMBER_OF_PROCESSORS']) {
    if (source[key]) env[key] = source[key];
  }
  return {
    ...env, HOME: home, USERPROFILE: home, APPDATA: home, LOCALAPPDATA: home,
    TEMP: home, TMP: home, TMPDIR: home, INDIEDECK_HOME: path.join(home, 'profile'),
    INDIEDECK_DISABLE_UPDATES: '1',
  };
}

// Use only a new, verified profile. Cleanup never follows a replacement
// directory, and a forced stop may leave children still using the profile.
export function temporaryProfile() {
  const base = fs.realpathSync(os.tmpdir());
  const home = fs.mkdtempSync(path.join(base, 'id-check-'));
  const original = fs.lstatSync(home, { bigint: true });
  return { home, remove() {
    const current = fs.lstatSync(home, { bigint: true });
    if (path.dirname(home) !== base || fs.realpathSync(home) !== home ||
        !current.isDirectory() || current.isSymbolicLink() ||
        current.dev !== original.dev || current.ino !== original.ino) throw Error('profile-changed');
    fs.rmSync(home, { recursive: true, maxRetries: 4, retryDelay: 150 });
  } };
}

const maxLogBytes = 16 * 1024 * 1024;
export function observe(stage, root, env, signal) {
  return new Promise(resolve => {
    const output = { stdout: [], stderr: [] };
    let child, timer, error, size = 0;
    const stop = reason => {
      if (error) return;
      error = reason;
      // Do not enumerate or terminate other processes. On a forced stop
      // the evidence is incomplete even if the child printed a PASS line.
      child.stdout?.destroy();
      child.stderr?.destroy();
      try { child.kill('SIGKILL'); } catch { /* still wait for close */ }
    };
    const cancel = () => stop('cancelled');
    const finish = (code, exitSignal) => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', cancel);
      resolve({
        code, signal: exitSignal, error,
        stdout: Buffer.concat(output.stdout).toString('utf8'),
        stderr: Buffer.concat(output.stderr).toString('utf8'),
      });
    };
    if (signal?.aborted) { error = 'cancelled'; finish(null, null); return; }
    try {
      child = spawn(process.execPath, stage.args, {
        cwd: root, env, shell: false, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
      });
    } catch { error = 'spawn-error'; finish(null, null); return; }
    child.once('error', () => { error ??= 'spawn-error'; });
    child.once('close', finish);
    for (const stream of ['stdout', 'stderr']) {
      child[stream].on('error', () => stop('stream-error'));
      child[stream].on('data', chunk => {
        size += chunk.length;
        if (size > maxLogBytes) stop('log-limit');
        else output[stream].push(chunk);
      });
    }
    signal?.addEventListener('abort', cancel, { once: true });
    timer = setTimeout(() => stop('timeout'), stage.timeoutMs);
  });
}

export async function runStage(stage, root, directory, signal) {
  const locale = stage.kind === 'smoke' && stage.parameters[0];
  const screens = ['ko', 'en'].includes(locale) ? path.join(directory, stage.id + '.screens') : undefined;
  if (screens) fs.mkdirSync(screens, { mode: 0o700 });
  const profile = temporaryProfile();
  const env = isolatedEnv(profile.home);
  if (screens) env.INDIEDECK_CHECK_SCREENSHOTS = path.basename(directory) + '/' + stage.id;
  const observed = await observe(stage, root, env, signal);
  const result = verdict(stage, observed, screens);
  if (screens && result.status === 'passed') {
    try { result.screenshots = inspectScreenshots(screens, locale, stage.id); }
    catch { Object.assign(result, { status: 'failed', reason: 'screenshot-evidence' }); }
  }
  if (observed.error || observed.signal) {
    result.retainedProfile = path.basename(profile.home);
  } else {
    try { profile.remove(); }
    catch {
      result.retainedProfile = path.basename(profile.home);
      result.status = 'error';
      result.reason = 'profile-cleanup';
    }
  }
  const logs = {};
  for (const stream of ['stdout', 'stderr']) {
    const file = stage.id + '.' + stream + '.log';
    const text = observed[stream];
    fs.writeFileSync(path.join(directory, file), text, { flag: 'wx', mode: 0o600 });
    logs[stream] = { file, bytes: Buffer.byteLength(text), sha256: createHash('sha256').update(text).digest('hex') };
  }
  return { ...result, code: observed.code, signal: observed.signal, logs };
}

export async function runStages({ stages, report, checkpoint, run, signal }) {
  let stopReason;
  for (const [index, stage] of stages.entries()) {
    const row = report.stages[index];
    if (stopReason || signal?.aborted) {
      Object.assign(row, { status: 'blocked', reason: stopReason ?? 'cancelled' });
      continue;
    }
    Object.assign(row, { status: 'running', startedAt: new Date().toISOString() });
    checkpoint(row);
    const before = performance.now();
    try { Object.assign(row, await run(stage)); }
    catch (err) {
      Object.assign(row, { status: 'error', reason: 'runner-error', errorCode: err.code ?? 'unknown' });
    }
    row.durationMs = Math.round(performance.now() - before);
    if (stage.id === 'build' && row.status !== 'passed') stopReason = 'build-required';
    if (['timeout', 'error', 'cancelled'].includes(row.status) || row.signal) stopReason = 'execution-interrupted';
    checkpoint(row);
  }
}
