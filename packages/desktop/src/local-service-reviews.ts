import { randomUUID } from 'node:crypto';
import {
  checkLocalService, previewLocalService, type LocalServicePlan, type LocalServiceResult,
} from '@indiedeck/core';

type Review = { id: string; plan: LocalServicePlan; createdAt: number };
const lifetime = 5 * 60_000;

/** One app window, one transient preview. Never accept a request URL on check. */
export class LocalServiceReviews {
  private review?: Review;
  private running?: { id: string; controller: AbortController };
  private readonly now: () => number;

  constructor(now: () => number = Date.now) { this.now = now; }

  preview(provider: unknown, origin: unknown) {
    if (this.running) return { ok: false, reason: 'busy' } as const;
    this.review = undefined;
    const candidate = previewLocalService(provider, origin);
    if (!candidate.ok) return candidate;
    const id = randomUUID();
    this.review = { id, plan: candidate.plan, createdAt: this.now() };
    return { ok: true, plan: candidate.plan, reviewId: id } as const;
  }

  async check(id: unknown): Promise<LocalServiceResult> {
    if (this.running) return { status: 'busy' };
    const review = this.review;
    if (!review || id !== review.id) return { status: 'stale' };
    this.review = undefined;
    const elapsed = this.now() - review.createdAt;
    if (elapsed < 0 || elapsed >= lifetime) return { status: 'stale' };
    const controller = new AbortController();
    this.running = { id: review.id, controller };
    try {
      const result = await checkLocalService(review.plan, controller.signal);
      return controller.signal.aborted ? { status: 'cancelled' } : result;
    } catch {
      return { status: 'unexpected' };
    } finally {
      if (this.running?.controller === controller) this.running = undefined;
    }
  }

  release(id: unknown) {
    if (typeof id !== 'string') return;
    if (this.review?.id === id) this.review = undefined;
    if (this.running?.id === id) this.reset();
  }

  reset() {
    this.review = undefined;
    const previous = this.running;
    this.running = undefined;
    previous?.controller.abort();
  }
}
