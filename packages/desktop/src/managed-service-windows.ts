import { spawn, type ChildProcess } from 'node:child_process';
import { createServer } from 'node:net';
import path from 'node:path';
import type { ServiceLaunchPlan } from '@indiedeck/core';

const windows = 'C:\\Windows';
const powershell = path.win32.join(windows, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');

// Match the existing Windows scanner's fixed system location. Never select
// a command interpreter by searching PATH or a user-defined replacement.
export function supportsServiceHost(root = process.env.SystemRoot): boolean {
  return process.platform === 'win32' && root?.toLowerCase() === windows.toLowerCase();
}

export type PortState = 'available' | 'occupied' | 'unavailable';

/** A short local bind, never a client connection. Call only after approval.
 * This is a preflight check, not evidence of who owns a listening service. */
export function checkLaunchPort(port: number): Promise<PortState> {
  if (!Number.isInteger(port) || port < 1 || port > 65535) return Promise.resolve('unavailable');
  return new Promise(resolve => {
    const server = createServer(socket => socket.destroy());
    server.once('error', (error: NodeJS.ErrnoException) => {
      resolve(error.code === 'EADDRINUSE' ? 'occupied' : 'unavailable');
    });
    try {
      server.listen({ host: '127.0.0.1', port, exclusive: true }, () => {
        server.close(err => resolve(err ? 'unavailable' : 'available'));
      });
    } catch { resolve('unavailable'); }
  });
}

/** No user-defined flags, proxies, tokens, provider endpoints or Node flags.
 * Programs are independent desktop applications, not sandboxed by this list. */
export function childEnvironment(source = process.env): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    SystemRoot: windows, windir: windows, SystemDrive: 'C:',
    PATH: windows + '\\System32;' + windows,
  };
  for (const key of ['TEMP', 'TMP', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'ProgramData', 'ProgramFiles',
    'OS', 'PROCESSOR_ARCHITECTURE', 'NUMBER_OF_PROCESSORS']) {
    const value = source[key];
    if (typeof value === 'string' && value && !value.includes('\0')) env[key] = value;
  }
  return env;
}

export function serviceEnvironment(plan: ServiceLaunchPlan, source = process.env): NodeJS.ProcessEnv {
  return Object.assign(childEnvironment(source), plan.env);
}

export function startServiceChild(plan: ServiceLaunchPlan): ChildProcess {
  if (!supportsServiceHost()) throw new Error('unsupported');
  return spawn(plan.executable, plan.args, {
    cwd: plan.cwd, env: serviceEnvironment(plan), windowsHide: true, shell: false,
    stdio: 'ignore', detached: false,
  });
}

/** The reviewed OCR program opens visibly. The game and its paths are not
 * arguments or environment overrides. Only the original child is managed. */
export function startOcrChild(plan: { executable: string; cwd: string }): ChildProcess {
  if (!supportsServiceHost()) throw new Error('unsupported');
  return spawn(plan.executable, [], {
    cwd: plan.cwd, env: childEnvironment(), windowsHide: false, shell: false,
    stdio: 'ignore', detached: false,
  });
}

// Only the launcher's own ID or a main-owned child's ID reaches this query.
// Keep the full Windows timestamp. Converting to milliseconds for comparison
// would discard part of the creation-time evidence used at stop.
const query = [
  "$ErrorActionPreference = 'Stop'",
  '$p = [System.Diagnostics.Process]::GetProcessById([int]$env:INDIEDECK_CHILD_PID)',
  'try {',
  '  if ($p.HasExited) { exit 1 }',
  '  [Console]::Write($p.StartTime.ToUniversalTime().Ticks.ToString([Globalization.CultureInfo]::InvariantCulture))',
  '} finally { $p.Dispose() }',
].join('\n');

export function windowsCreationTime(pid: number): Promise<string | undefined> {
  if (!supportsServiceHost() || !Number.isSafeInteger(pid) || pid <= 0 || pid > 0x7fffffff) {
    return Promise.resolve(undefined);
  }
  return new Promise(resolve => {
    let probe;
    try {
      probe = spawn(powershell, ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', query], {
        cwd: path.win32.dirname(powershell), shell: false, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'],
        env: { SystemRoot: windows, windir: windows, SystemDrive: 'C:', PATH: windows + '\\System32',
          INDIEDECK_CHILD_PID: String(pid) },
      });
    } catch { resolve(undefined); return; }
    let output = '';
    let finished = false;
    const done = (result?: string) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      resolve(result);
    };
    const abort = () => {
      if (finished) return;
      done();
      // Close only the short-lived timestamp reader itself.
      try { probe.kill(); } catch { /* no ownership evidence */ }
    };
    const timer = setTimeout(abort, 5000);
    probe.stdout.on('data', (bytes: Buffer) => {
      if (finished) return;
      if (output.length + bytes.length > 20) { abort(); return; }
      output += bytes.toString('latin1');
    });
    probe.stdout.on('error', abort);
    probe.once('error', () => done());
    probe.once('close', code => {
      done(code === 0 && /^[0-9]{18}$/.test(output.trim()) ? output.trim() : undefined);
    });
  });
}
