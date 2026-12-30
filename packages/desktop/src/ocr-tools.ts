import { randomUUID } from 'node:crypto';
import path from 'node:path';
import {
  OcrLinkError, ocrWitness, planOcrLaunch, readOcrLink, revalidateOcrLaunch, writeOcrLink,
  type OcrLaunchPlan, type OcrProvider,
} from '@indiedeck/core';
import { createManagedChild, type ManagedChildOptions } from './managed-child.ts';
import { startOcrChild, supportsServiceHost } from './managed-service-windows.ts';
import { inspectLaunchDirectory } from './launch-target-guard.ts';

type Context = { gameId: string; provider: OcrProvider };
type Options = Partial<ManagedChildOptions<OcrLaunchPlan, Context>> & {
  gamePath: (gameId: string) => string;
  pick: (provider: OcrProvider) => Promise<string | undefined>;
  scan: (file: string, signal: AbortSignal) => Promise<unknown>;
  dataDir?: string;
};
type Review = {
  id: string; gameId: string; root: string; revision: string;
  plan: OcrLaunchPlan; saved: boolean; created: number;
};
const fail = <R extends string>(reason: R) => ({ ok: false as const, reason });
const failure = (err: unknown) => fail(err instanceof OcrLinkError ? err.reason : 'failed');
const lifetime = 5 * 60_000;

/** The renderer can request a picker or a previously saved association. It
 * never supplies a path, args, environment, PID or permission to read a game. */
export function createOcrTools(options: Options) {
  const now = options.now ?? Date.now;
  const child = createManagedChild<OcrLaunchPlan, Context>({ ...options, spawn: options.spawn ?? startOcrChild });
  let picking: symbol | undefined;
  let review: Review | undefined;
  let applying: Review | undefined;

  function game(id: unknown) {
    if (typeof id !== 'string' || !/^[0-9a-f]{16}$/.test(id)) throw new OcrLinkError('stale');
    try { return options.gamePath(id); } catch { throw new OcrLinkError('stale'); }
  }
  function current(id: string, root: string) {
    try { return game(id) === root; } catch { return false; }
  }
  function available() {
    return !applying && !picking && child.status().state === 'idle';
  }
  async function snapshot(root: string) {
    await inspectLaunchDirectory(root).catch(() => { throw new OcrLinkError('stale'); });
    return readOcrLink(root, options.dataDir);
  }
  async function link(gameId: string) {
    try {
      if (!supportsServiceHost()) return fail('unsupported');
      const root = game(gameId);
      const { revision, link: stored } = await snapshot(root);
      if (!current(gameId, root)) return fail('stale');
      return { ok: true as const, revision, link: stored && { provider: stored.provider, executable: stored.executable } };
    } catch (err) { return failure(err); }
  }

  function release(id: unknown) {
    if (typeof id !== 'string' || !id) return;
    if (review?.id === id) review = undefined;
    if (applying?.id === id) { applying = undefined; child.abortPreparation(); }
  }
  function resetReview() {
    picking = undefined;
    review = undefined;
    applying = undefined;
    child.abortPreparation();
  }

  async function inspect(gameId: string, saved: boolean, provider: unknown, expected?: string) {
    if (!available()) return fail('busy');
    review = undefined;
    if (!supportsServiceHost()) return fail('unsupported');
    const token = picking = Symbol();
    try {
      const root = game(gameId);
      const before = await snapshot(root);
      if (picking !== token || !current(gameId, root)) return fail('cancelled');
      if (expected !== undefined && expected !== before.revision) return fail('stale');
      if (saved) {
        if (!before.link) return fail('unlinked');
        provider = before.link.provider;
      }
      if (provider !== 'mort' && provider !== 'lunatranslator') return fail('provider');
      const file = saved ? before.link!.executable : await options.pick(provider);
      if (!file || picking !== token) return fail('cancelled');
      const result = await planOcrLaunch(provider, file);
      if (!result.ok) return result;
      const { plan } = result;
      const relative = path.relative(root, plan.executable);
      if (!path.isAbsolute(relative) && relative !== '..' && !relative.startsWith('..' + path.sep)) {
        return fail('executable');
      }
      if (saved && before.link!.witness !== ocrWitness(plan)) return fail('stale');
      if ((await snapshot(root)).revision !== before.revision || !current(gameId, root)) return fail('stale');
      if (picking !== token) return fail('cancelled');
      const id = randomUUID();
      review = { id, gameId, root, revision: before.revision, saved, plan, created: now() };
      return { ok: true as const, reviewId: id, plan, saved };
    } catch (err) { return failure(err); }
    finally { if (picking === token) picking = undefined; }
  }

  async function clear(gameId: string, revision: unknown) {
    if (!available()) return fail('busy');
    review = undefined;
    const token = picking = Symbol();
    try {
      const root = game(gameId);
      await inspectLaunchDirectory(root);
      await writeOcrLink(root, revision, null, () => picking === token && current(gameId, root), options.dataDir);
      return { ok: true as const };
    } catch (err) { return failure(err); }
    finally { if (picking === token) picking = undefined; }
  }

  async function apply(gameId: string, id: unknown, save: boolean) {
    if (!available()) return fail('busy');
    const candidate = review;
    if (!candidate || candidate.id !== id || candidate.gameId !== gameId) return fail('stale');
    review = undefined;
    const { provider, executable } = candidate.plan;
    const { plan, root, revision, created } = candidate;
    if (save && candidate.saved) return fail('stale');
    applying = candidate;
    function check(signal?: AbortSignal) {
      const age = now() - created;
      if (age < 0 || age >= lifetime || !current(gameId, root)) return fail('stale');
      if (signal?.aborted || applying !== candidate) return fail('cancelled');
    }
    async function validate(signal: AbortSignal) {
      try {
        if ((await snapshot(root)).revision !== revision || !await revalidateOcrLaunch(plan)) return fail('stale');
        return check(signal);
      } catch (err) { return failure(err); }
    }
    async function prepare(signal: AbortSignal) {
      const invalid = await validate(signal);
      if (invalid) return invalid;
      try { await options.scan(executable, signal); }
      catch { return check(signal) ?? fail('scan'); }
      return check(signal) ?? validate(signal);
    }
    const timer = setTimeout(() => release(candidate.id), Math.max(1, Math.min(lifetime, lifetime - (now() - created))));
    try {
      const invalid = check();
      if (invalid) return invalid;
      if (save) {
        await writeOcrLink(root, revision, plan, () => !check(), options.dataDir);
        return { ok: true as const };
      }
      return await child.start(plan, { gameId, provider }, prepare, check, validate);
    } catch (err) { return failure(err); }
    finally {
      clearTimeout(timer);
      if (applying === candidate) applying = undefined;
    }
  }

  return {
    link, clear, resetReview, release, status: child.status, stop: child.stop,
    choose: (gameId: string, provider: unknown, expected?: string) => inspect(gameId, false, provider, expected),
    preview: (gameId: string, expected?: string) => inspect(gameId, true, undefined, expected),
    launch: (gameId: string, id: unknown) => apply(gameId, id, false),
    save: (gameId: string, id: unknown) => apply(gameId, id, true),
  };
}
