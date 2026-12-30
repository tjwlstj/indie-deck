/** Game changes have their own review tokens, separate from catalog writes. */
export type ModProfileCommand =
  | { action: 'list' | 'preview' }
  | { action: 'compare'; name: string }
  | { action: 'apply'; name: string; revision: string }
  | { action: 'recover'; revision: string }
  | { action: 'save' | 'replace' | 'delete'; name: string; revision: string };

export interface ModProfileSummary {
  name: string;
  capturedAt: string;
  total: number;
  enabled: number;
}

export type ModOwner = 'verified' | 'user' | 'modified' | 'unverified' | 'conflict';
export interface ModDependencyIssue {
  kind: 'missing' | 'disabled' | 'unknownVersion' | 'version' | 'cycle' | 'conflict' |
    'duplicate' | 'ambiguous' | 'blocked' | 'incomplete';
  loaderId: string;
  id: string;
  file: string;
  target?: string;
  min?: string;
  version?: string;
}

export interface ModDependencyReport {
  /** Number of enabled plugin declarations, not the number of folders. */
  plugins: number;
  /** Mod rows without a complete supported declaration scan. */
  unchecked: number;
  total: number;
  issues: ModDependencyIssue[];
}
export type ModDifference = 'current' | 'same' | 'enable' | 'disable' | 'missing' | 'loader' | 'added' | 'changed' | 'conflict';
export interface ModProfileRow {
  name: string;
  loaderId: string;
  /** Relative to the game. Disabled items use their observed paths. */
  file: string;
  /** null for missing rows or no saved counterpart. */
  enabled: boolean | null;
  savedEnabled: boolean | null;
  status: ModDifference;
  owner: ModOwner | null;
  savedOwner: ModOwner | null;
  version: string | null;
  savedVersion: string | null;
}

export type ModTransitionExclusion = 'user' | 'unverified' | 'changed' | 'conflict' |
  'missing' | 'loader' | 'added' | 'unsupported' | 'occupied' | 'unsafe';

/** Read-only analysis. Row indices point into this reply, never into stored data.
 * The paths illustrate the effect; they are not authorization to move a file. */
export interface ModTransitionReview {
  canApply: boolean;
  revision: string;
  steps: { row: number; from: string; to: string; strategy: 'move-to-disabled' | 'rename-suffix' }[];
  excluded: { row: number; reason: ModTransitionExclusion }[];
  dependencies: ModDependencyReport;
}

export interface ModRecoveryReview {
  revision: string;
  canRecover: boolean;
  total: number;
  moved: number;
  items: {
    loaderId: string; name: string;
    state: 'original' | 'moved' | 'both' | 'missing' | 'changed' | 'unsafe';
  }[];
}

export type ModProfileError = 'input' | 'game' | 'storage' | 'busy' | 'stale' | 'damaged' | 'limit' |
  'pending' | 'saving' | 'removing' | 'manual' | 'blocked' | 'scan' | 'reverted' | 'cancelled' |
  'exists' | 'missing' | 'unsafe' | 'conflict' | 'unavailable';
export type ModProfileReply = { ok: false; reason: ModProfileError } | {
  ok: true;
  profiles: ModProfileSummary[];
  /** list/delete give a catalog revision for deletes. preview/compare and
   * save/replace give the observation revision required for save/replace. */
  revision: string;
  /** Always supplied. Deletion uses this value regardless of the view. */
  catalogRevision: string;
  /** Present on preview, compare, save and replace. */
  rows?: ModProfileRow[];
  /** Derived from the live inventory only. Never persisted in the catalog. */
  dependencies?: { current: ModDependencyReport; proposed?: ModDependencyReport };
  /** Compare only. All non-managed differences remain in their current state. */
  transition?: ModTransitionReview;
  recovery?: ModRecoveryReview;
  /** An independent recovery can remain available after catalog damage. */
  catalogUnavailable?: boolean;
  affected?: number;
  /** False for a conflicting or incomplete current inventory. */
  canSave?: boolean;
};
