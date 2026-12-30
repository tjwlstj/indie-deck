import fs from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { directoryKey } from '../detect/index.ts';
import { defaultDataDir } from '../install/download.ts';
import { PendingOperationError } from '../install/pending-operation.ts';
import { requireNewModOperation } from './mutation-guard.ts';
import { digest, GameRecordError, readGameRecord, saveGameRecord } from '../util/game-record.ts';
import type { GameProfile, Registry } from '../types.ts';
import { knownVersion, maxMods, modKey, observeMods, relativeFile, type ObservedMod } from './profile-inventory.ts';
import { reviewDependencies } from './dependencies.ts';
import { reviewTransition } from './profile-transition.ts';
import { readJournal } from './switch-journal.ts';
import { applySwitch, recoverSwitch, reviewRecovery, SwitchError, type SwitchHooks } from './profile-switch.ts';
import type { ModProfileCommand, ModProfileReply, ModProfileRow, ModProfileError } from './profile-types.ts';

type Saved = { name: string; capturedAt: string; mods: ObservedMod[] };
type Catalog = { version: 1; game: string; generation: string; profiles: Saved[] };
type View = Awaited<ReturnType<typeof observeMods>>;
const maxProfiles = 24;
const space = 'mod-profiles';
const fail = (reason: ModProfileError): ModProfileReply => ({ ok: false, reason });
const hash = (s: unknown): s is string => typeof s === 'string' && /^[0-9a-f]{64}$/.test(s);
const lower = (s: string) => s.normalize('NFC').toLowerCase();
const nameOK = (s: unknown): s is string => typeof s === 'string' && s === s.trim() && !s.endsWith('.') &&
  /^[\p{L}\p{N} _().-]{1,48}$/u.test(s) && /[\p{L}\p{N}]/u.test(s);
const record = (o: unknown): o is Record<string, unknown> => !!o && typeof o === 'object' && !Array.isArray(o);
function exact(o: Record<string, unknown>, keys: string[]) {
  return Object.keys(o).length === keys.length && keys.every(key => Object.hasOwn(o, key));
}

function isCommand(c: unknown): c is ModProfileCommand {
  if (!record(c)) return false;
  if (c.action === 'list' || c.action === 'preview') return exact(c, ['action']);
  if (c.action === 'recover') return hash(c.revision) && exact(c, ['action', 'revision']);
  if (!nameOK(c.name)) return false;
  if (c.action === 'compare') return exact(c, ['action', 'name']);
  return (c.action === 'save' || c.action === 'replace' || c.action === 'delete' || c.action === 'apply') &&
    hash(c.revision) && exact(c, ['action', 'name', 'revision']);
}

function validMod(m: unknown): m is ObservedMod {
  return record(m) && exact(m, ['name', 'loaderId', 'canonical', 'file', 'enabled', 'owner', 'version', 'fingerprint']) &&
    relativeFile(m.name) && !m.name.includes('/') && relativeFile(m.file) && relativeFile(m.canonical) &&
    typeof m.loaderId === 'string' && /^[a-z0-9-]{1,80}$/.test(m.loaderId) &&
    typeof m.enabled === 'boolean' && typeof m.owner === 'string' &&
    ['verified', 'modified', 'user', 'unverified'].includes(m.owner) &&
    (m.version === null || (m.owner === 'verified' && knownVersion(m.version))) && hash(m.fingerprint);
}

function validate(body: unknown, game: string): asserts body is Catalog {
  const bad = () => new GameRecordError('damaged');
  if (!record(body) || !exact(body, ['version', 'game', 'generation', 'profiles']) || body.version !== 1 ||
      body.game !== game || !hash(body.generation) || !Array.isArray(body.profiles) || body.profiles.length > maxProfiles) throw bad();
  const names = new Set<string>();
  for (const saved of body.profiles) {
    if (!record(saved) || !exact(saved, ['name', 'capturedAt', 'mods']) || !nameOK(saved.name) ||
        names.has(lower(saved.name)) || typeof saved.capturedAt !== 'string' || !Number.isFinite(Date.parse(saved.capturedAt)) ||
        new Date(saved.capturedAt).toISOString() !== saved.capturedAt || !Array.isArray(saved.mods) ||
        saved.mods.length > maxMods) throw bad();
    names.add(lower(saved.name));
    const seen = new Set<string>();
    for (const mod of saved.mods) {
      if (!validMod(mod) || seen.has(lower(mod.canonical))) throw bad();
      seen.add(lower(mod.canonical));
    }
  }
}

function compare(current: View, saved?: Saved): ModProfileRow[] {
  const previous = new Map(saved?.mods.map(m => [modKey(m), m]));
  const rows: ModProfileRow[] = [];
  for (const mod of current.rows) {
    const id = modKey(mod);
    const old = previous.get(id);
    previous.delete(id);
    const status = mod.owner === 'conflict' ? 'conflict'
      : !saved ? 'current' : !old ? 'added'
      : mod.fingerprint !== old.fingerprint || mod.owner !== old.owner || mod.version !== old.version ? 'changed'
      : old.enabled === mod.enabled ? 'same' : old.enabled ? 'enable' : 'disable';
    rows.push({ name: mod.name, loaderId: mod.loaderId, file: mod.file, enabled: mod.enabled,
      savedEnabled: old?.enabled ?? null, owner: mod.owner, savedOwner: old?.owner ?? null,
      version: mod.version, savedVersion: old?.version ?? null, status });
  }
  for (const old of previous.values()) {
    rows.push({ name: old.name, loaderId: old.loaderId, file: old.file, enabled: null, savedEnabled: old.enabled,
      owner: null, savedOwner: old.owner, version: null, savedVersion: old.version,
      status: current.hosts.includes(old.loaderId) ? 'missing' : 'loader' });
  }
  return rows;
}

function overlaps(a: string, b: string) {
  const relative = path.relative(a, b);
  return !path.isAbsolute(relative) && relative !== '..' && !relative.startsWith('..' + path.sep);
}

/** Saved paths are display data and comparison keys.
 * No stored field is ever used as a filesystem target. */
export async function runModProfiles(
  reg: Registry, profile: GameProfile, command: unknown, dataDir = defaultDataDir(),
  hooks: SwitchHooks = {},
): Promise<ModProfileReply> {
  try {
    if (!isCommand(command)) return fail('input');
    const c = { ...command };
    if (typeof profile?.path !== 'string' || !path.isAbsolute(profile.path) || profile.path.includes('\0')) return fail('game');
    const root = directoryKey(profile.path);
    const actual = await fs.realpath(root).catch(() => undefined);
    if (!actual || !(await fs.lstat(root)).isDirectory()) return fail('game');
    if (directoryKey(actual) !== root) return fail('unsafe');
    if (typeof dataDir !== 'string' || !path.isAbsolute(dataDir)) return fail('storage');
    const home = path.resolve(dataDir);
    for (const folder of [space, 'mod-switches']) {
      const store = directoryKey(path.join(home, folder));
      if (overlaps(root, store) || overlaps(store, root)) return fail('storage');
    }
    const game = digest([space, root]);
    const journal = await readJournal(profile.path, home, game).catch(() => { throw new SwitchError('manual'); });
    if (journal && c.action !== 'recover' && c.action !== 'list') return fail('pending');
    if (c.action === 'apply') await requireNewModOperation(profile.path);
    if (c.action === 'recover' && !journal) return fail('stale');
    let stored: Awaited<ReturnType<typeof readGameRecord>>;
    let data: Catalog;
    try {
      stored = await readGameRecord(space, home, game, 'revision' in c && !journal);
      const raw = stored.body ?? { version: 1, game, generation: digest(['empty', game]), profiles: [] };
      validate(raw, game);
      data = raw;
    } catch (error) {
      // Restoring the pre-switch positions depends on the independent
      // journal, never on the contents or health of a saved profile.
      if (!journal) throw error;
      const recovery = await reviewRecovery(reg, profile, journal);
      const summary = { profiles: [], revision: '', catalogRevision: '', catalogUnavailable: true };
      if (c.action === 'list') return { ok: true, ...summary, recovery };
      if (c.action !== 'recover' || !recovery.canRecover) return fail('manual');
      if (recovery.revision !== c.revision) return fail('stale');
      const affected = await recoverSwitch(reg, profile, journal, c.revision, hooks);
      return { ok: true, ...summary, affected };
    }
    let catalogRevision = digest([space, game, data.generation, stored.checksum]);
    function summary() {
      return { profiles: data.profiles.map(p => ({ name: p.name, capturedAt: p.capturedAt, total: p.mods.length,
        enabled: p.mods.filter(m => m.enabled).length })), catalogRevision };
    }
    async function commit(beforePublish?: () => Promise<void>) {
      data.generation = digest([randomUUID()]);
      validate(data, game);
      const checksum = await saveGameRecord(space, home, data, stored.checksum, async () => {
        await beforePublish?.();
        if (await readJournal(profile.path, home, game)) throw new SwitchError('pending');
      });
      catalogRevision = digest([space, game, data.generation, checksum]);
    }
    if (c.action === 'list') return { ok: true, ...summary(), revision: catalogRevision,
      ...(journal && { recovery: await reviewRecovery(reg, profile, journal) }) };
    if (c.action === 'recover') {
      const review = await reviewRecovery(reg, profile, journal!);
      if (!review.canRecover) return fail('manual');
      if (review.revision !== c.revision) return fail('stale');
      const affected = await recoverSwitch(reg, profile, journal!, c.revision, hooks);
      return { ok: true, ...summary(), revision: catalogRevision, affected };
    }
    const selected = 'name' in c ? lower(c.name) : '';
    const index = data.profiles.findIndex(p => lower(p.name) === selected);
    const saved = data.profiles[index];
    if (c.action === 'delete') {
      if (catalogRevision !== c.revision) return fail('stale');
      if (!saved) return fail('missing');
      data.profiles.splice(index, 1);
      await commit();
      return { ok: true, ...summary(), revision: catalogRevision };
    }
    if ((c.action === 'replace' || c.action === 'compare' || c.action === 'apply') && !saved) return fail('missing');
    if (c.action === 'save' && saved) return fail('exists');
    let view: View;
    try { view = await observeMods(reg, profile); }
    catch (error) {
      if (error instanceof Error && error.message === 'ui.mods.limit') return fail('limit');
      if (error instanceof Error && error.message === 'ui.mods.stale') return fail('stale');
      if (error instanceof Error && error.message === 'ui.mods.unsafe') return fail('unsafe');
      return fail('unavailable');
    }
    const canSave = view.hosts.length > 0 && !view.rows.some(m => m.owner === 'conflict');
    const comparing = c.action === 'compare' || c.action === 'apply';
    const rows = compare(view, comparing ? saved : undefined);
    const dependencies = {
      current: reviewDependencies(rows, view.declarations),
      ...(comparing && { proposed: reviewDependencies(rows, view.declarations, true) }),
    };
    const plan = comparing ? await reviewTransition(reg, profile, view, rows) : undefined;
    const transition = plan && { ...plan, revision: digest(['apply', catalogRevision, selected, profile.engineId,
      view.hosts, view.identity, rows, plan]) };
    // Don't return a plan for a profile replaced during the inventory scan.
    if (transition && (await readGameRecord(space, home, game, false)).checksum !== stored.checksum) return fail('stale');
    const observation = digest([game, profile.engineId, view.hosts, view.rows, view.identity]);
    const revisionFor = (name: string) => digest([catalogRevision, observation, name]);
    if (c.action === 'apply') {
      if (!transition || transition.revision !== c.revision) return fail('stale');
      const affected = await applySwitch(reg, profile, home, game, view, transition, hooks, async () => {
        await view.recheck().catch(() => { throw new GameRecordError('stale'); });
        const current = await reviewTransition(reg, profile, view, rows);
        if (digest(current) !== digest(plan) ||
            (await readGameRecord(space, home, game, true)).checksum !== stored.checksum) throw new GameRecordError('stale');
      });
      return { ok: true, ...summary(), revision: catalogRevision, affected };
    }
    if (c.action === 'save' || c.action === 'replace') {
      if (c.revision !== revisionFor(c.action === 'save' ? '' : selected)) return fail('stale');
      if (!canSave) return fail(view.hosts.length ? 'conflict' : 'unavailable');
      if (!saved && data.profiles.length >= maxProfiles) return fail('limit');
      const snapshot = { name: saved?.name ?? c.name.normalize('NFC'), capturedAt: new Date().toISOString(), mods: view.rows };
      if (saved) data.profiles[index] = snapshot;
      else data.profiles.push(snapshot);
      await commit(() => view.recheck().catch(() => { throw new GameRecordError('stale'); }));
    }
    return { ok: true, ...summary(), revision: revisionFor(comparing ? selected : ''), canSave, rows, dependencies,
      ...(transition && { transition }) };
  } catch (error) {
    if (error instanceof PendingOperationError) {
      return fail(error.code === 'pending' ? 'removing' : error.code === 'saving' ? 'saving' : 'pending');
    }
    return fail(error instanceof GameRecordError || error instanceof SwitchError ? error.reason : 'storage');
  }
}
