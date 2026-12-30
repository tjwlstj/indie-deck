import type { ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { windowsCreationTime } from './managed-service-windows.ts';

type Phase = 'starting' | 'running' | 'unverified' | 'stopping';
export interface ManagedChildSnapshot {
  revision: number;
  state: 'idle' | Phase;
  preparing?: boolean;
  sessionId?: string;
  startedAt?: string;
}
interface Session<Context> {
  id: string;
  context: Context;
  state: Phase;
  preparation: AbortController;
  child?: ChildProcess;
  pid?: number;
  birth?: string;
  startedAt?: string;
  exited: Promise<void>;
  onExit: () => void;
}

type ProcessFailure = 'busy' | 'cancelled' | 'unavailable' | 'ownership' | 'timeout' | 'failed';
type Failure<R extends string> = { ok: false; reason: R };
export type ManagedChildResult<R extends string = string> = { ok: true } | Failure<ProcessFailure | R>;
export interface ManagedChildOptions<Plan, Context extends object> {
  spawn: (plan: Plan) => ChildProcess;
  publish?: (snapshot: ManagedChildSnapshot & Partial<Context>) => void;
  now?: () => number;
  creationTime?: typeof windowsCreationTime;
  exitTimeoutMs?: number;
  spawnTimeoutMs?: number;
}

const fail = (reason: ProcessFailure): Failure<ProcessFailure> => ({ ok: false, reason });
const windowsEpoch = 621355968000000000n;
const birthMillis = (ticks: string) => Number((BigInt(ticks) - windowsEpoch) / 10000n);

function live(session: Session<unknown>) {
  const child = session.child;
  return !!child && !!session.pid && child.pid === session.pid &&
    child.exitCode === null && child.signalCode === null;
}

/** Ownership lasts for this main-process instance only. Context is the safe
 * display subset. Never publish the plan, file names, review token or PID. */
export function createManagedChild<Plan, Context extends object>(options: ManagedChildOptions<Plan, Context>) {
  const now = options.now ?? Date.now;
  const timestamp = options.creationTime ?? windowsCreationTime;
  let active: Session<Context> | undefined;
  let revision = 0;

  function status(): ManagedChildSnapshot & Partial<Context> {
    if (!active) return Object.assign({} as Partial<Context>, { revision, state: 'idle' as const });
    return {
      ...active.context, revision, state: active.state,
      ...(active.state === 'starting' && !active.child ? { preparing: true } : {}),
      ...(active.startedAt ? { startedAt: active.startedAt } : {}),
      ...(active.state === 'running' ? { sessionId: active.id } : {}),
    };
  }

  function publish() {
    revision++;
    try { options.publish?.(status()); } catch { /* losing a view cannot discard its child */ }
  }

  function finish(session: Session<Context>) {
    session.onExit();
    if (active === session) { active = undefined; publish(); }
  }

  function unverified(session: Session<Context>, reason: ProcessFailure = 'ownership') {
    if (active === session) { session.state = 'unverified'; publish(); }
    return fail(reason);
  }

  function abortPreparation() {
    if (active && !active.child) active.preparation.abort();
  }

  // Establish evidence once, while the very same child is still observable.
  // A missing timestamp may never be inferred from a later listener or PID.
  async function verify(session: Session<Context>, before: number, after: number): Promise<ManagedChildResult<never>> {
    if (!live(session) || !Number.isSafeInteger(session.pid) || session.pid! <= 0) return unverified(session);
    const stamp = await timestamp(session.pid!).catch(() => undefined);
    if (active !== session) return fail('failed');
    if (!live(session) || !stamp || !/^[0-9]{18}$/.test(stamp)) return unverified(session);
    const created = birthMillis(stamp);
    if (after < before || created < before - 3000 || created > after + 3000) return unverified(session);
    session.birth = stamp;
    session.startedAt = new Date(created).toISOString();
    session.state = 'running';
    publish();
    return { ok: true };
  }

  function startChild(session: Session<Context>, plan: Plan): Promise<ManagedChildResult<never>> {
    const before = now();
    const child = session.child = options.spawn(plan);
    publish();
    return new Promise(resolve => {
      let acknowledged = false;
      const timer = setTimeout(() => {
        acknowledged = true;
        resolve(unverified(session, 'timeout'));
      }, options.spawnTimeoutMs ?? 8000);
      child.once('exit', () => {
        clearTimeout(timer);
        finish(session);
        resolve(fail('failed'));
      });
      child.once('close', () => {
        // A failed spawn can emit only error and close after our timeout.
        if (!child.pid && active === session) {
          clearTimeout(timer);
          finish(session);
          resolve(fail('failed'));
        }
      });
      child.on('error', () => {
        // A later signal delivery error does not prove that the child exited.
        if (acknowledged || active !== session) return;
        clearTimeout(timer);
        acknowledged = true;
        if (child.pid) unverified(session); else finish(session);
        resolve(fail('failed'));
      });
      child.once('spawn', () => {
        clearTimeout(timer);
        child.unref();
        if (acknowledged || active !== session) return;
        acknowledged = true;
        session.pid = child.pid;
        void verify(session, before, now()).then(resolve, () => resolve(unverified(session)));
      });
    });
  }

  async function start<R extends string>(
    plan: Plan,
    context: Context,
    prepare: (signal: AbortSignal) => Promise<Failure<R> | undefined>,
    check?: (signal: AbortSignal) => Failure<R> | undefined,
    beforeProbe?: (signal: AbortSignal) => Promise<Failure<R> | undefined>,
  ): Promise<ManagedChildResult<R>> {
    if (active) return fail('busy');
    const session: Session<Context> = {
      id: randomUUID(), context: { ...context }, state: 'starting', preparation: new AbortController(),
      onExit: () => {}, exited: Promise.resolve(),
    };
    session.exited = new Promise(resolve => { session.onExit = resolve; });
    active = session;
    publish();
    const { signal } = session.preparation;
    const invalid = () => check?.(signal) ?? (signal.aborted ? fail('cancelled') : undefined);
    try {
      let failure = invalid();
      if (!failure && beforeProbe) failure = await beforeProbe(signal) ?? invalid();
      if (!failure) {
        // Check that the host can supply creation evidence before scanning.
        // This reads only the launcher's own process timestamp.
        const self = await timestamp(process.pid).catch(() => undefined);
        failure = invalid();
        if (!failure && (!self || !/^[0-9]{18}$/.test(self))) failure = fail('unavailable');
      }
      if (!failure) failure = await prepare(signal) ?? invalid();
      if (failure) { finish(session); return failure; }
      // No await between the final approval check and spawning this child.
      return await startChild(session, plan);
    } catch {
      if (session.child) return unverified(session);
      finish(session);
      return fail(signal.aborted ? 'cancelled' : 'failed');
    }
  }

  async function stop(id: unknown): Promise<ManagedChildResult<never>> {
    const session = active;
    if (!session || session.id !== id) return fail('ownership');
    if (session.state === 'stopping') return fail('busy');
    if (session.state !== 'running' || !session.birth || !session.child || !live(session)) return fail('ownership');
    session.state = 'stopping';
    publish();
    try {
      const current = await timestamp(session.pid!);
      if (active !== session || !live(session) || current !== session.birth) return unverified(session);
      // No shell, process.kill(pid), port-based stop, descendant enumeration,
      // or persisted ownership. Use only the original Windows child object.
      if (!session.child.kill('SIGTERM')) return unverified(session, 'failed');
      let timer: ReturnType<typeof setTimeout> | undefined;
      const timeout = new Promise<boolean>(resolve => {
        timer = setTimeout(() => resolve(false), options.exitTimeoutMs ?? 5000);
      });
      const ended = await Promise.race([session.exited.then(() => true), timeout]);
      clearTimeout(timer);
      return ended ? { ok: true } : unverified(session, 'timeout');
    } catch { return unverified(session); }
  }

  return { start, stop, abortPreparation, status };
}
