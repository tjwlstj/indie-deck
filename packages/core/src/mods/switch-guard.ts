import { inspectModPath } from './target.ts';

export const switchMarker = '.indiedeck/mod-switch.json';

/** Also block other IndieDeck clients using a different launcher data dir. */
export async function requireNoModSwitch(root: string) {
  if (await inspectModPath(root, switchMarker, false)) throw new Error('ui.modProfiles.status.pending');
}
