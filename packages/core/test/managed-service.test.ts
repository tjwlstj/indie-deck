import assert from 'node:assert/strict';
import { EventEmitter, once } from 'node:events';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { spawn, type ChildProcess } from 'node:child_process';
import { createServer } from 'node:net';
import { test, type TestContext } from 'node:test';
import { createManagedService, type ManagedServiceSnapshot } from '../../desktop/src/managed-service.ts';
import { createManagedChild } from '../../desktop/src/managed-child.ts';
import {
  checkLaunchPort, childEnvironment, serviceEnvironment, supportsServiceHost, windowsCreationTime, type PortState,
} from '../../desktop/src/managed-service-windows.ts';

const windows = { skip: process.platform !== 'win32' };
const epoch = 621355968000000000n;
const stamp = (ms: number) => String(BigInt(ms) * 10_000n + epoch);
const reason = (code: string) => ({ ok: false, reason: code });
const success = { ok: true };

async function files(t: TestContext) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'indiedeck-owned-service-'));
  t.after(() => fs.rm(root, { recursive: true, force: true, maxRetries: 3 }));
  const exe = path.join(root, 'ollama.exe');
  const llama = path.join(root, 'llama-server.exe');
  const model = path.join(root, 'demo.gguf');
  // Headers for validation only. No fixture is ever passed to native spawn.
  const pe = Buffer.alloc(1024);
  pe.writeUInt16LE(0x5a4d);
  pe.writeUInt32LE(0x80, 0x3c);
  pe.writeUInt32LE(0x4550, 0x80);
  pe.writeUInt16LE(0x8664, 0x84);
  pe.writeUInt16LE(1, 0x86);
  pe.writeUInt16LE(0xf0, 0x94);
  pe.writeUInt16LE(0x22, 0x96);
  pe.writeUInt16LE(0x20b, 0x98);
  const weights = Buffer.alloc(128);
  weights.write('GGUF');
  weights.writeUInt32LE(3, 4);
  weights.writeBigUInt64LE(1n, 8);
  weights.writeBigUInt64LE(1n, 16);
  await fs.writeFile(exe, pe);
  await fs.writeFile(llama, pe);
  await fs.writeFile(model, weights);
  return { exe, llama, model, root };
}

function fakeChild() {
  const child = Object.assign(new EventEmitter(), {
    pid: 10101, exitCode: null as number | null, signalCode: null as string | null,
    unref() {}, stops: 0,
    kill(signal: string): boolean {
      assert.equal(signal, 'SIGTERM');
      child.stops++;
      setImmediate(() => { child.signalCode = signal; child.emit('exit', null, signal); });
      return true;
    },
  });
  return child;
}

async function fixture(t: TestContext) {
  const paths = await files(t);
  const state = {
    now: Date.now(), children: [] as ReturnType<typeof fakeChild>[], messages: [] as ManagedServiceSnapshot[],
    scans: [] as string[], ports: [] as number[], births: [] as number[], picks: 0,
    port: async (): Promise<PortState> => 'available',
    scan: async (_file: string, _signal: AbortSignal) => {},
    readable: true,
    start: (child: ReturnType<typeof fakeChild>) => { setImmediate(() => child.emit('spawn')); },
    ticks: async (): Promise<string | undefined> => stamp(state.now),
  };
  const control = createManagedService({
    now: () => state.now, publish: event => state.messages.push(event),
    async pick(kind, provider) {
      state.picks++;
      return kind === 'model' ? paths.model : provider === 'ollama' ? paths.exe : paths.llama;
    },
    port: async port => { state.ports.push(port); return state.port(); },
    scan: async (file, signal) => { state.scans.push(file); await state.scan(file, signal); },
    spawn: () => {
      const child = fakeChild();
      state.children.push(child);
      state.start(child);
      return child as unknown as ChildProcess;
    },
    creationTime: async pid => {
      state.births.push(pid);
      if (!state.readable) return;
      return pid === process.pid ? stamp(state.now) : state.ticks();
    },
    exitTimeoutMs: 45, spawnTimeoutMs: 150,
  });
  const choose = async (provider = 'ollama') => {
    const r = await control.choose(provider, '11434');
    assert.ok(r.ok);
    return r;
  };
  const start = async () => {
    assert.deepEqual(await control.launch((await choose()).reviewId), success);
    const { sessionId, state } = control.status();
    assert.ok(sessionId);
    assert.equal(state, 'running');
    return sessionId;
  };
  return { control, paths, state, choose, start };
}

test('OCR and server sessions reject cross-tool stop tokens even with the same mock PID and birth time', windows, async t => {
  const { control, state, start } = await fixture(t);
  const serverId = await start();
  const child = fakeChild();
  const ocr = createManagedChild<{ executable: string }, { tool: string }>({
    now: () => state.now,
    creationTime: async () => stamp(state.now),
    spawn: () => {
      setImmediate(() => child.emit('spawn'));
      return child as unknown as ChildProcess;
    },
  });
  const plan = { executable: 'fixture-private.exe' };
  const context = { tool: 'mort' };
  assert.deepEqual(await ocr.start(plan, context, async () => undefined), success);
  context.tool = 'changed';
  const current = ocr.status();
  assert.ok(current.sessionId);
  assert.equal(current.tool, 'mort');
  assert.doesNotMatch(JSON.stringify(current), /private|\.exe|10101/);
  assert.deepEqual(await ocr.stop(serverId), reason('ownership'));
  assert.deepEqual(await control.stop(current.sessionId), reason('ownership'));
  assert.deepEqual([child.stops, state.children[0]!.stops], [0, 0]);
  assert.deepEqual(await ocr.stop(current.sessionId), success);
  assert.equal(control.status().state, 'running');
  assert.equal(ocr.status().tool, undefined);
  assert.deepEqual(await control.stop(serverId), success);
  assert.deepEqual([child.stops, state.children[0]!.stops], [1, 1]);
});

test('revocation during the creation probe or after preparation prevents any spawn', async () => {
  for (const phase of ['probe', 'prepare', 'final-check']) {
    let prepared = false, spawns = 0;
    const manager = createManagedChild({
      creationTime: async () => {
        if (phase === 'probe') manager.abortPreparation();
        return stamp(Date.now());
      },
      spawn: () => { spawns++; throw new Error('unexpected spawn'); },
    });
    const result = await manager.start({}, {}, async () => {
      prepared = true;
      if (phase === 'prepare') manager.abortPreparation();
      return undefined;
    }, () => prepared && phase === 'final-check' ? { ok: false, reason: 'stale' } : undefined);
    assert.deepEqual(result, reason(phase === 'final-check' ? 'stale' : 'cancelled'));
    assert.equal(prepared, phase !== 'probe');
    assert.equal(manager.status().state, 'idle');
    assert.equal(spawns, 0);
  }
});

test('the shared desktop child environment contains no caller-defined flags, credentials or proxy', () => {
  const env = childEnvironment({
    PATH: 'private', USERPROFILE: 'profile', APPDATA: 'private\0bad', NODE_OPTIONS: 'private',
    OLLAMA_HOST: 'private', DEEPL_AUTH_KEY: 'private', HTTPS_PROXY: 'private', GAME_PATH: 'private',
  });
  assert.equal(env.USERPROFILE, 'profile');
  assert.doesNotMatch(JSON.stringify(env), /private/);
});

test('unsupported system roots and unreadable process evidence block startup before scanning', windows, async t => {
  assert.equal(supportsServiceHost('D:\\Other'), false);
  assert.equal(supportsServiceHost('c:\\WINDOWS'), true);
  assert.equal(await windowsCreationTime(0), undefined);
  const { state, control, choose } = await fixture(t);
  state.readable = false;
  assert.deepEqual(await control.launch((await choose()).reviewId), reason('unavailable'));
  assert.deepEqual(state.births, [process.pid]);
  assert.deepEqual(state.scans, []);
  assert.equal(state.children.length, 0);
});

test('a revoked review cancels its in-flight model inspection and cannot start a process', windows, async t => {
  const { state, control, choose, paths } = await fixture(t);
  const r = await choose('llama.cpp');
  state.scan = async (file, signal) => {
    if (file !== paths.model) return;
    control.release('unrelated');
    assert.equal(signal.aborted, false);
    const aborted = once(signal, 'abort');
    control.resetReview();
    await aborted;
    throw new Error('cancelled');
  };
  assert.deepEqual(await control.launch(r.reviewId), reason('cancelled'));
  assert.deepEqual(state.scans, [paths.llama, paths.model]);
  assert.equal(state.children.length, 0);
  assert.equal(control.status().state, 'idle');
});

test('only approved local port probes bind and never establish a client connection', async t => {
  for (const port of [0, NaN, 1.5, 65536]) assert.equal(await checkLaunchPort(port), 'unavailable');
  let connections = 0;
  const server = createServer(socket => { connections++; socket.destroy(); });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { if (server.listening) server.close(); });
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  assert.equal(await checkLaunchPort(address.port), 'occupied');
  const closed = once(server, 'close');
  server.close();
  await closed;
  assert.equal(await checkLaunchPort(address.port), 'available');
  assert.equal(connections, 0);
});

test('cancelled picker, replay, wrong token, clock rollback, expiry and reload never probe, scan or spawn', windows, async t => {
  const { state, control, choose } = await fixture(t);
  for (const [provider, port, code] of [['other', '11', 'provider'], ['ollama', 123, 'port'], ['ollama', '001', 'port']]) {
    assert.deepEqual(await control.choose(provider, port), reason(String(code)));
  }
  assert.equal(state.picks, 0);
  const first = control.choose('llama.cpp', '123');
  const duplicate = control.choose('ollama', '123');
  control.resetReview();
  assert.deepEqual(await duplicate, reason('busy'));
  assert.deepEqual(await first, reason('cancelled'));
  assert.equal(state.picks, 1);
  const second = control.choose('llama.cpp', '123');
  // Let the executable choice settle so the model picker is now pending.
  await Promise.resolve();
  assert.equal(state.picks, 3);
  control.resetReview();
  assert.deepEqual(await second, reason('cancelled'));
  const old = await choose();
  const next = await choose();
  for (const forged of [old.reviewId, next.plan, structuredClone(next), null, undefined]) {
    assert.deepEqual(await control.launch(forged), reason('stale'));
  }
  control.release(next.reviewId);
  assert.deepEqual(await control.launch(next.reviewId), reason('stale'));
  for (const elapsed of [-1, 300000, 310000]) {
    const { reviewId } = await choose();
    state.now += elapsed;
    assert.deepEqual(await control.launch(reviewId), reason('stale'));
  }
  assert.deepEqual([state.ports, state.children, state.scans, state.messages.at(-1)?.state], [[], [], [], 'idle']);
});

test('explicit start consumes a single review, scans both files and limits the environment', windows, async t => {
  const { state, paths, control, choose } = await fixture(t);
  const review = await choose('llama.cpp');
  const env = serviceEnvironment(review.plan, {
    PATH: 'private-bin', HTTP_PROXY: 'private', USERPROFILE: 'profile', NODE_OPTIONS: 'private',
    OLLAMA_HOST: 'private', LLAMA_ARG_HOST: 'private', DEEPL_AUTH_KEY: 'private', HF_TOKEN: 'private',
  });
  assert.doesNotMatch(JSON.stringify(env), /private/);
  assert.equal(env.USERPROFILE, 'profile');
  assert.deepEqual([state.ports, state.scans], [[], []]);
  const pending = control.launch(review.reviewId);
  assert.equal(control.status().state, 'starting');
  assert.deepEqual(await control.launch(review.reviewId), reason('busy'));
  assert.deepEqual(await pending, success);
  assert.deepEqual(state.scans, [paths.llama, paths.model]);
  assert.deepEqual(state.ports, [11434, 11434]);
  assert.equal(state.children.length, 1);
  assert.deepEqual(state.births, [process.pid, state.children[0]!.pid]);
  assert.doesNotMatch(JSON.stringify(state.messages), /gguf|\.exe|10101|USERPROFILE/);
  control.resetReview();
  control.release(review.reviewId);
  assert.equal(control.status().state, 'running');
  assert.deepEqual(await control.choose('ollama', '1234'), reason('busy'));
  assert.deepEqual(await control.stop(review.reviewId), reason('ownership'));
  const { sessionId } = control.status();
  const stopping = control.stop(sessionId);
  assert.deepEqual(await control.stop(sessionId), reason('busy'));
  assert.deepEqual(await stopping, success);
  assert.equal(state.children[0]!.stops, 1);
  assert.deepEqual(await control.stop(sessionId), reason('ownership'));
  assert.deepEqual(await control.launch(review.reviewId), reason('stale'));
  assert.deepEqual(state.messages.map(event => event.state), ['starting', 'starting', 'running', 'stopping', 'idle']);
  assert.deepEqual(state.messages.map(event => !!event.preparing), [true, false, false, false, false]);
});

test('occupied ports, failed scans, changed files and revoked consent abort before execution', windows, async t => {
  for (const issue of ['occupied', 'unavailable', 'during-scan', 'scan', 'cancel', 'reload', 'expired', 'exe', 'model']) {
    const { control, state, paths, choose } = await fixture(t);
    const review = await choose('llama.cpp');
    if (issue === 'occupied' || issue === 'unavailable') state.port = async () => issue;
    state.scan = async file => {
      if (issue === 'scan') throw new Error('fixture-private');
      if (issue === 'cancel') control.release(review.reviewId);
      if (issue === 'reload') control.resetReview();
      if (issue === 'expired') state.now += 301000;
      if (issue === 'during-scan') state.port = async () => 'occupied';
      if (issue === 'exe' && file === paths.llama) await fs.appendFile(file, 'changed');
      if (issue === 'model' && file === paths.model) await fs.appendFile(file, 'changed');
    };
    const code = ({ 'during-scan': 'occupied', cancel: 'cancelled', reload: 'cancelled',
      expired: 'stale', exe: 'stale', model: 'stale' } as Record<string, string>)[issue] ?? issue;
    assert.deepEqual(await control.launch(review.reviewId), reason(code), issue);
    assert.equal(state.children.length, 0);
    assert.equal(control.status().state, 'idle');
    assert.deepEqual(await control.launch(review.reviewId), reason('stale'));
  }
});

test('spawn failures and early exits release the reservation without claiming success', windows, async t => {
  for (const issue of ['throw', 'error', 'exit']) {
    const { control, state, choose } = await fixture(t);
    state.start = child => {
      if (issue === 'throw') throw new Error('private');
      setImmediate(() => {
        if (issue === 'error') { child.pid = 0; child.emit('error', new Error('private')); }
        else { child.emit('spawn'); child.emit('exit', 1); }
      });
    };
    assert.deepEqual(await control.launch((await choose()).reviewId), reason('failed'));
    assert.equal(control.status().state, 'idle');
  }
});

test('missing or implausible initial creation times disable stop even if later probes would work', windows, async t => {
  for (const problem of [undefined, '0', 'private', 'earlier', 'later']) {
    const { control, state, choose } = await fixture(t);
    state.ticks = async () => problem === 'earlier' ? stamp(state.now - 3100)
      : problem === 'later' ? stamp(state.now + 3100) : problem;
    assert.deepEqual(await control.launch((await choose()).reviewId), reason('ownership'));
    assert.equal(control.status().state, 'unverified');
    assert.equal(control.status().sessionId, undefined);
    state.ticks = async () => stamp(state.now);
    assert.deepEqual(await control.stop(undefined), reason('ownership'));
    assert.equal(state.children[0]!.stops, 0);
    state.children[0]!.emit('exit', 1);
    assert.equal(control.status().state, 'idle');
  }
});

test('PID reuse, changed handles and unavailable ownership probes do not signal any process', windows, async t => {
  for (const problem of ['pid', 'tick', 'missing', 'failure', 'dies']) {
    const { control, state, start } = await fixture(t);
    const id = await start();
    const child = state.children[0]!;
    state.ticks = async () => {
      if (problem === 'pid') child.pid++;
      if (problem === 'tick') return String(BigInt(stamp(state.now)) + 1n);
      if (problem === 'missing') return;
      if (problem === 'failure') throw new Error('private');
      if (problem === 'dies') child.emit('exit', 0);
      return stamp(state.now);
    };
    assert.deepEqual(await control.stop(id), reason('ownership'));
    assert.equal(child.stops, 0);
    assert.equal(control.status().state, problem === 'dies' ? 'idle' : 'unverified');
  }
});

test('a late stop verification cannot affect a newly started process with the same PID', windows, async t => {
  const { control, state, start } = await fixture(t);
  const old = await start();
  let release!: (value: string) => void;
  state.ticks = () => new Promise(resolve => { release = resolve; });
  const first = control.stop(old);
  state.children[0]!.emit('exit', 0);
  state.ticks = async () => stamp(state.now);
  const current = await start();
  assert.notEqual(old, current);
  release(stamp(state.now));
  assert.deepEqual(await first, reason('ownership'));
  assert.equal(control.status().sessionId, current);
  assert.deepEqual(await control.stop(old), reason('ownership'));
  assert.deepEqual(state.children.map(c => c.stops), [0, 0]);
  assert.deepEqual(await control.stop(current), success);
});

test('timeouts and rejected stop requests do not count as a confirmed exit', windows, async t => {
  for (const issue of ['no-spawn', 'no-exit', 'rejected']) {
    const { control, state, choose, start } = await fixture(t);
    if (issue === 'no-spawn') {
      state.start = () => {};
      assert.deepEqual(await control.launch((await choose()).reviewId), reason('timeout'));
    } else {
      const id = await start();
      state.children[0]!.kill = () => issue !== 'rejected';
      assert.deepEqual(await control.stop(id), reason(issue === 'rejected' ? 'failed' : 'timeout'));
    }
    assert.equal(control.status().state, 'unverified');
    if (issue === 'no-spawn') {
      const child = state.children[0]!;
      child.pid = 0;
      child.emit('error', new Error('late failure'));
      child.emit('close', -1);
    } else state.children[0]!.emit('exit', 0);
    assert.equal(control.status().state, 'idle');
  }
});

// Only the installed Node runtime is used as a short, self-expiring test child.
// No chosen executable, service, real game, model or foreign process is run.
test('Windows rechecks real creation ticks and observes exit of its own disposable Node child', windows, async t => {
  const paths = await files(t);
  let child: ChildProcess | undefined;
  const control = createManagedService({
    pick: async () => paths.exe,
    scan: async () => {},
    port: async () => 'available',
    spawn: plan => {
      child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 15000)'], {
        cwd: paths.root, shell: false, stdio: 'ignore', windowsHide: true, env: serviceEnvironment(plan, {}),
      });
      return child;
    },
  });
  const preview = await control.choose('ollama', '11434');
  assert.ok(preview.ok);
  const result = await control.launch(preview.reviewId);
  assert.deepEqual(result, success);
  assert.ok(child?.pid);
  const before = control.status();
  assert.equal(before.state, 'running');
  assert.ok(before.startedAt && before.sessionId);
  assert.ok(await windowsCreationTime(child.pid));
  assert.deepEqual(await control.stop(before.sessionId), success);
  assert.ok(child.signalCode !== null || child.exitCode !== null);
  assert.equal(control.status().state, 'idle');
});
