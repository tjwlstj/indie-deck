import { randomUUID } from 'node:crypto';
import { planServiceLaunch, revalidateServiceLaunch, type LocalServiceProvider, type ServiceLaunchPlan } from '@indiedeck/core';
import { checkLaunchPort, startServiceChild, supportsServiceHost } from './managed-service-windows.ts';
import { createManagedChild, type ManagedChildOptions, type ManagedChildSnapshot } from './managed-child.ts';

type Reason = 'cancelled' | 'provider' | 'port' | 'executable' | 'model' | 'unsupported' |
  'stale' | 'busy' | 'occupied' | 'unavailable' | 'scan' | 'failed' | 'ownership' | 'timeout';
type Failure = { ok: false; reason: Reason };
type Result = { ok: true } | Failure;
type Preview = { ok: true; reviewId: string; plan: ServiceLaunchPlan } | Failure;
interface ServiceContext { provider: LocalServiceProvider; origin: string }
export type ManagedServiceSnapshot = ManagedChildSnapshot & Partial<ServiceContext>;
type Review = { id: string; plan: ServiceLaunchPlan; created: number };

interface ServiceOptions extends Partial<ManagedChildOptions<ServiceLaunchPlan, ServiceContext>> {
  pick: (kind: 'executable' | 'model', provider: LocalServiceProvider) => Promise<string | undefined>;
  scan: (file: string, signal: AbortSignal) => Promise<unknown>;
  port?: typeof checkLaunchPort;
}

const fail = (reason: Reason): Failure => ({ ok: false, reason });
const lifetime = 5 * 60_000;

/** A single, explicitly approved server. Reviews belong to the current
 * renderer. Process ownership exists only in this main-process instance. */
export function createManagedService(options: ServiceOptions) {
  const now = options.now ?? Date.now;
  const port = options.port ?? checkLaunchPort;
  const child = createManagedChild<ServiceLaunchPlan, ServiceContext>({
    ...options, spawn: options.spawn ?? startServiceChild,
  });
  let picking: symbol | undefined;
  let review: Review | undefined;
  let preparing: string | undefined;

  function resetReview() {
    picking = undefined;
    review = undefined;
    child.abortPreparation();
  }

  function release(id: unknown) {
    if (typeof id !== 'string' || !id) return;
    if (review?.id === id) review = undefined;
    if (preparing === id) child.abortPreparation();
  }

  async function choose(provider: unknown, portText: unknown): Promise<Preview> {
    if (picking || child.status().state !== 'idle') return fail('busy');
    review = undefined;
    if (provider !== 'ollama' && provider !== 'llama.cpp') return fail('provider');
    if (typeof portText !== 'string' || !/^[1-9][0-9]{0,4}$/.test(portText) || Number(portText) > 65535) return fail('port');
    if (!supportsServiceHost()) return fail('unsupported');
    const token = picking = Symbol();
    try {
      const file = await options.pick('executable', provider);
      if (picking !== token || !file) return fail('cancelled');
      const model = provider === 'llama.cpp' ? await options.pick('model', provider) : undefined;
      if (picking !== token || (provider === 'llama.cpp' && !model)) return fail('cancelled');
      const result = await planServiceLaunch(provider, portText, file, model);
      if (picking !== token) return fail('cancelled');
      if (!result.ok) return result;
      review = { id: randomUUID(), plan: result.plan, created: now() };
      return { ok: true, reviewId: review.id, plan: review.plan };
    } catch { return fail('failed'); }
    finally { if (picking === token) picking = undefined; }
  }

  async function launch(id: unknown): Promise<Result> {
    if (picking || child.status().state !== 'idle') return fail('busy');
    const candidate = review;
    if (!candidate || candidate.id !== id) return fail('stale');
    review = undefined;
    const { plan, created } = candidate;
    const check = (signal: AbortSignal) => {
      const age = now() - created;
      if (age < 0 || age >= lifetime) return fail('stale');
      if (signal.aborted) return fail('cancelled');
    };

    async function beforeProbe(signal: AbortSignal) {
      if (!await revalidateServiceLaunch(plan)) return fail('stale');
      const invalid = check(signal);
      if (invalid) return invalid;
      const before = await port(plan.port);
      if (before !== 'available') return fail(before);
    }

    async function prepare(signal: AbortSignal) {
      for (const file of [plan.executable, plan.model]) {
        if (!file) continue;
        const invalid = check(signal);
        if (invalid) return invalid;
        try { await options.scan(file, signal); }
        catch { return check(signal) ?? fail('scan'); }
      }
      const invalid = check(signal);
      if (invalid) return invalid;
      const after = await port(plan.port);
      if (after !== 'available') return fail(after);
      if (!await revalidateServiceLaunch(plan)) return fail('stale');
    }

    preparing = candidate.id;
    const remaining = lifetime - (now() - created);
    const timer = setTimeout(() => release(candidate.id), Math.max(1, Math.min(remaining, lifetime)));
    try {
      const context = { provider: plan.provider, origin: plan.origin };
      return await child.start(plan, context, prepare, check, beforeProbe);
    } finally {
      clearTimeout(timer);
      if (preparing === candidate.id) preparing = undefined;
    }
  }

  return { choose, launch, stop: child.stop, release, resetReview, status: child.status };
}
