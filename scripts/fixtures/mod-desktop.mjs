import { execFile } from 'node:child_process';
import { createRequire } from 'node:module';
import { createInterface } from 'node:readline';
import { setTimeout as pause } from 'node:timers/promises';

// Each poll runs an Electron IPC round trip and re-reads the current DOM.
// Back off while disk work is outstanding. The fixture moves Date.now()
// during approval expiry tests, so measure elapsed time monotonically.
export function waitForModUI(execute, denied) {
  return async expression => {
    const deadline = performance.now() + 18_000;
    let delay = 20;
    do {
      if (await execute('return ' + expression)) return;
      await pause(delay);
      delay = Math.min(120, delay * 2);
    } while (performance.now() < deadline);
    throw Error('Timeout at ' + expression + ', denied=' + denied());
  };
}

// A full set of real disk/IPC scenarios can take over two minutes. Watch
// individual scenarios from the parent so a wedged Electron main process
// cannot keep itself alive. Neither polling nor Chromium output counts.
export function markScenario(name) {
  console.log('[mod-scenario] ' + name);
}

export function runModDesktop(cwd, root, home, env, success) {
  const electron = createRequire(import.meta.url)('electron');
  return new Promise((resolve, reject) => {
    let current = 'startup', timeout;
    const child = execFile(electron, [root], {
      cwd, windowsHide: true, encoding: 'utf8',
      env: { ...env, HOME: home, USERPROFILE: home, APPDATA: home, LOCALAPPDATA: home, INDIEDECK_HOME: home,
        INDIEDECK_SMOKE: '1', INDIEDECK_SMOKE_SECURITY: '1', INDIEDECK_DISABLE_UPDATES: '1' },
    }, (error, stdout, stderr) => {
      clearTimeout(idle);
      clearTimeout(limit);
      // Windows Electron can emit CR-CR-LF through a redirected pipe.
      if (timeout || error || !stdout.split(/[\r\n]+/).includes(success)) {
        const reason = timeout || (error ? 'Electron failed (' + (error.signal ?? error.code) + ')' : 'Missing success marker');
        reject(Error(reason + ' at ' + current + '\n' + (stdout + stderr).slice(-2400)));
      } else resolve();
    });
    const stop = reason => {
      timeout ??= reason;
      child.kill('SIGKILL');
    };
    const idle = setTimeout(() => stop('No scenario progress for 35s'), 35_000);
    // Leave time for fixture setup and cleanup inside the runner's 300s limit.
    const limit = setTimeout(() => stop('Electron exceeded 210s'), 210_000);
    createInterface({ input: child.stdout }).on('line', line => {
      const next = /^\[mod-scenario\] ([a-z0-9-]+)$/.exec(line)?.[1];
      if (next && next !== current) {
        current = next;
        idle.refresh();
      }
    });
  });
}
