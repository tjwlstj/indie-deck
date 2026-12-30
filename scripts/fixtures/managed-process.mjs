// Electron-only smoke adapter. Refuse every real process, intercept the exact
// expected fixture launches, and simulate the Windows creation-time reader.
import childProcess from 'node:child_process';
import { EventEmitter } from 'node:events';
import http from 'node:http';
import https from 'node:https';
import { syncBuiltinESMExports } from 'node:module';
import net from 'node:net';
import path from 'node:path';

export function interceptLaunches(dialog, { executables, marker, visible = false, port }) {
  const fake = { picks: [], launches: [], probes: [], stops: [], binds: 0, denied: 0 };
  const deny = () => { fake.denied++; throw Error('Unexpected external operation'); };
  http.request = http.get = https.request = https.get = globalThis.fetch = deny;
  net.createConnection = net.connect = deny;
  const createServer = net.createServer;
  net.createServer = (...args) => {
    const server = createServer(...args);
    const listen = server.listen.bind(server);
    server.listen = (options, callback) => {
      if (!port || options?.host !== '127.0.0.1' || options.port !== port) return deny();
      fake.binds++;
      return listen(options, callback);
    };
    return server;
  };
  dialog.showOpenDialog = async (owner, options) => {
    if (!owner || !fake.picks.length || !options?.properties.includes('dontAddToRecent')) return deny();
    const file = fake.picks.shift();
    if (file instanceof Error) throw file;
    if (file && !options.filters?.[0].extensions.includes(path.extname(file).slice(1))) return deny();
    return { canceled: !file, filePaths: file ? [file] : [] };
  };
  process.kill = deny;
  childProcess.ChildProcess.prototype.spawn = deny;
  for (const name of ['spawnSync', 'exec', 'execSync', 'execFile', 'execFileSync', 'fork']) childProcess[name] = deny;
  childProcess.spawn = (file, args, options) => {
    if (options?.shell !== false || !options.env || JSON.stringify(options.env).includes(marker)) return deny();
    if (file === 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe') {
      if (!options.windowsHide || !args.at(-1)?.includes('$p.StartTime.ToUniversalTime().Ticks') || !args.includes('-NonInteractive')) return deny();
      const pid = Number(options.env.INDIEDECK_CHILD_PID);
      const server = pid === process.pid
        ? { exitCode: null, signalCode: null, ticks: (BigInt(Date.now()) * 10000n + 621355968000000000n).toString() }
        : fake.launches.find(record => record.child.pid === pid)?.child;
      if (!server || server.exitCode !== null || server.signalCode !== null) return deny();
      fake.probes.push(pid);
      const probe = Object.assign(new EventEmitter(), { stdout: new EventEmitter(), stderr: new EventEmitter(), kill: deny });
      const reply = () => {
        probe.emit('spawn');
        probe.stdout.emit('data', Buffer.from(server.ticks, 'ascii'));
        probe.stdout.emit('end');
        probe.emit('close', 0);
      };
      if (fake.pauseProbe) fake.resume = reply;
      else setImmediate(reply);
      return probe;
    }
    if (!executables.includes(file) || options.windowsHide !== !visible) return deny();
    const child = Object.assign(new EventEmitter(), {
      pid: 800000 + fake.launches.length, exitCode: null, signalCode: null, unref() {},
      kill(signal = 'SIGTERM') {
        if (signal !== 'SIGTERM' || child.exitCode !== null || child.signalCode !== null) return deny();
        fake.stops.push(child.pid);
        setImmediate(() => { child.signalCode = signal; child.emit('exit', null, signal); });
        return true;
      },
    });
    fake.launches.push({ file, args, options, child });
    setImmediate(() => {
      child.ticks = (BigInt(Date.now()) * 10000n + 621355968000000000n).toString();
      child.emit('spawn');
    });
    return child;
  };
  syncBuiltinESMExports();
  return fake;
}
