import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import type { ConfigChange, ConfigPlan } from '@indiedeck/core';

export interface ConfigWriteEvidence {
  gameId: string;
  gameRevision: number;
  translatorId: string;
  /** Main-only revision of the loaded configuration, host selection and receipts. */
  revision?: string;
  selectedHost?: string;
}

interface Form {
  source: string;
  selectedHost?: string;
  review?: { id: string; edit: string };
}

/** Renderer receives random handles only. No cached credentials, INI bytes,
 * paths, change lists or executable plans. A second preview replaces the first. */
export class ConfigWriteReviews {
  readonly #key = randomBytes(32);
  readonly #forms = new Map<string, Form>();

  #digest(...parts: unknown[]): string {
    return createHmac('sha256', this.#key).update(JSON.stringify(parts)).digest('hex');
  }

  #source({ gameId, gameRevision, translatorId, revision, selectedHost }: ConfigWriteEvidence): string {
    return this.#digest(gameId, gameRevision, translatorId, revision, selectedHost);
  }

  remember(evidence: ConfigWriteEvidence): string | undefined {
    if (!evidence.revision) return undefined;
    const source = this.#source(evidence);
    // The independent config read and detail refresh after saving can finish
    // in either order. Repainting identical evidence must not erase a preview.
    for (const [id, form] of this.#forms) {
      if (evidence.selectedHost || form.source !== source) continue;
      this.#forms.delete(id);
      this.#forms.set(id, form);
      return id;
    }
    while (this.#forms.size >= 100) this.#forms.delete(this.#forms.keys().next().value!);
    const id = randomUUID();
    this.#forms.set(id, { source, selectedHost: evidence.selectedHost });
    return id;
  }

  selectedHost(formId: unknown) {
    return typeof formId === 'string' ? this.#forms.get(formId)?.selectedHost : undefined;
  }

  release(formId: unknown) {
    if (typeof formId === 'string' && this.selectedHost(formId)) this.#forms.delete(formId);
  }

  preview(formId: unknown, evidence: ConfigWriteEvidence, changes: ConfigChange[], plan: ConfigPlan) {
    const form = typeof formId === 'string' ? this.#forms.get(formId) : undefined;
    if (!form) return { stale: true };
    delete form.review;
    if (!evidence.revision || form.source !== this.#source(evidence)) return { stale: true };
    if (!plan.valid || !plan.changes.length) return { stale: false };
    form.review = { id: randomUUID(), edit: this.#digest(changes, plan) };
    return { stale: false, reviewId: form.review.id };
  }

  /** Consume before any I/O. A read failure must not leave replay authority. */
  take(reviewId: unknown) {
    if (typeof reviewId !== 'string') return undefined;
    for (const form of this.#forms.values()) {
      if (form.review?.id !== reviewId) continue;
      const edit = form.review.edit;
      delete form.review;
      const approve = (evidence: ConfigWriteEvidence, changes: ConfigChange[], plan: ConfigPlan) =>
        Boolean(evidence.revision) && form.source === this.#source(evidence) &&
        plan.valid && plan.changes.length > 0 && edit === this.#digest(changes, plan);
      return Object.assign(approve, { selectedHost: form.selectedHost });
    }
    return undefined;
  }
}
