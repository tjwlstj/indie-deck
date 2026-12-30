import type { GameProfile, Registry } from '../types.ts';
import { reviewDependencies } from './dependencies.ts';
import { selectModHost } from './index.ts';
import { relativeFile, type observeMods } from './profile-inventory.ts';
import type { ModProfileRow, ModTransitionExclusion, ModTransitionReview } from './profile-types.ts';
import { modMove, requireVacant } from './target.ts';
import { GameRecordError } from '../util/game-record.ts';

type View = Awaited<ReturnType<typeof observeMods>>;

/** What could be switched using only verified installations? No profile
 * contents, including saved relative paths, are ever passed to a file API. */
export async function reviewTransition(reg: Registry, profile: GameProfile, view: View,
  rows: ModProfileRow[]): Promise<Omit<ModTransitionReview, 'revision'>> {
  const steps: ModTransitionReview['steps'] = [];
  const excluded: ModTransitionReview['excluded'] = [];
  const projected = rows.slice();
  let inspectedTargets = false;
  for (const [row, item] of rows.entries()) {
    const skip = (reason: ModTransitionExclusion) => { excluded.push({ row, reason }); };
    if (item.status === 'same' || item.status === 'current') continue;
    if (item.status !== 'enable' && item.status !== 'disable') {
      skip(item.status);
      continue;
    }
    if (item.owner === 'user') { skip('user'); continue; }
    if (item.owner !== 'verified' || item.savedOwner !== 'verified') { skip('unverified'); continue; }
    const mod = view.entries[row];
    const meta = view.declarations[row];
    if (!mod || !meta || meta.incomplete || !meta.declarations.length ||
        (mod.loaderId !== 'bepinex5' && mod.loaderId !== 'gdweave')) {
      skip('unsupported');
      continue;
    }
    const enabled = item.status === 'enable';
    try {
      const host = selectModHost(reg, profile, mod.loaderId);
      const move = modMove(host, mod, enabled);
      const from = mod.file.replace(/\\/g, '/');
      const to = move.to.replace(/\\/g, '/');
      if (!relativeFile(to) || from !== item.file || mod.enabled === enabled) {
        skip('unsafe');
        continue;
      }
      // Only original installation paths may carry a claim. A receipt for
      // the parked path could belong to a different or incomplete install.
      if (view.claimed(enabled ? from : to)) { skip('occupied'); continue; }
      inspectedTargets = true;
      await requireVacant(profile.path, to, mod.isDirectory);
      steps.push({ row, from, to, strategy: move.strategy });
      projected[row] = { ...item, enabled };
    } catch (error) {
      const key = error instanceof Error ? error.message : '';
      skip(key === 'ui.mods.conflict' ? 'occupied' : key === 'ui.mods.sharedHost' ? 'conflict' : 'unsafe');
    }
  }
  if (inspectedTargets) {
    try {
      await view.recheck();
      // A non-mod file may occupy a destination without changing the
      // inventory, e.g. a plain file in a disabled-folders directory.
      for (const step of steps) await requireVacant(profile.path, step.to, view.entries[step.row]!.isDirectory);
    } catch { throw new GameRecordError('stale'); }
  }
  // Never infer success from the hypothetical full profile. For example,
  // an excluded user dependency must stay disabled in this calculation.
  const dependencies = reviewDependencies(projected, view.declarations);
  const affected = new Set(steps.map(s => rows[s.row]!.loaderId));
  const canApply = steps.length > 0 && dependencies.total === 0 &&
    !rows.some((row, i) => row.status === 'conflict' || (row.enabled !== null &&
      affected.has(row.loaderId) && view.declarations[i]?.incomplete));
  return { steps, excluded, dependencies, canApply };
}
