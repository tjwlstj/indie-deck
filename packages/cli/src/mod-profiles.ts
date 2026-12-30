import fs from 'node:fs/promises';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import {
  createSecurityScanner, detectGame, findGames, loadLibrary, loadRegistry, runModProfiles, t,
  type GameProfile, type ModDependencyReport, type ModProfileReply, type Registry,
} from '@indiedeck/core';
import type { Ctx } from './commands.ts';
import { quoted, requestFromPipe, validPipeFlags } from './json-pipe.ts';
import { pendingFailure, pendingInfo, writeBlock } from './pending.ts';

const usage = 'indiedeck mod-profiles <game|path> [--write | --switch] [--json] < request.json';
const label = (key: string, params?: Record<string, string | number>) => t('cli.modProfiles.' + key, params);
const writes = new Set(['save', 'replace', 'delete']);
const switches = new Set(['apply', 'recover']);
type Failure = Extract<ModProfileReply, { ok: false }>['reason'] | 'arguments' | 'approval';
type Success = Extract<ModProfileReply, { ok: true }>;

// A cached profile can supply only a path. Callers validate the selected
// directory before reading anything inside it.
export async function localModRoot(query: string) {
  const remote = (value: string) => /^[\\/]{2}/.test(value);
  if (remote(query)) return;
  if (path.isAbsolute(query)) return query;
  const target = path.resolve(query);
  try { await fs.lstat(target); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return;
    const matches = findGames(await loadLibrary(), query);
    const indexed = matches[0]?.path;
    if (matches.length !== 1 || !indexed || !path.isAbsolute(indexed) || remote(indexed)) return;
    return indexed;
  }
  return target;
}

// Never fall back to the old loader inventory if detection now fails.
export async function freshProfile(reg: Registry, query: string) {
  const root = await localModRoot(query);
  if (!root) return;
  const target = path.resolve(root);
  if (!(await fs.lstat(target)).isDirectory() || path.relative(target, await fs.realpath(target))) return;
  return detectGame(reg, target, { rejectLinks: true });
}

function showDependencies(result: Success): void {
  const dependency = (key: string, params?: Record<string, string | number>) =>
    t('ui.modProfiles.dependencies.' + key, params);
  const reports: [string, ModDependencyReport][] = [];
  if (result.dependencies) reports.push([dependency('current'), result.dependencies.current]);
  if (result.dependencies?.proposed) reports.push([dependency('proposed'), result.dependencies.proposed]);
  if (result.transition) reports.push([label('transition.candidates'), result.transition.dependencies]);
  if (!reports.length) return;
  console.log(dependency('title') + ' · ' + dependency('scope'));
  if (result.dependencies?.proposed) console.log(dependency('simulation'));
  if (result.transition) console.log(label('transition.scope'));
  const seen = new Map<string, string>();
  for (const [name, { total, unchecked, plugins, issues }] of reports) {
    console.log([dependency('count', { name, total }),
      dependency('plugins', { count: plugins }), dependency('unchecked', { count: unchecked })].join(' · '));
    // Reuse identical complete issue lists without claiming that hidden issues
    // or the user and managed configurations themselves are the same.
    if (issues.length && issues.length === total) {
      const key = JSON.stringify(issues);
      const previous = seen.get(key);
      if (previous) {
        console.log('  ' + label('transition.sameIssues', { name: previous }));
        continue;
      }
      seen.set(key, name);
    }
    for (const issue of issues) {
      const pair = quoted(issue.id) + (issue.target ? ' → ' + quoted(issue.target) : '');
      console.log('  ' + [dependency('issue.' + issue.kind), pair,
        issue.min && dependency('minimum', { value: issue.min }),
        issue.version && dependency('detected', { value: issue.version }),
        quoted(issue.loaderId), quoted(issue.file)].filter(Boolean).join(' · '));
    }
    if (issues.length < total) console.log(dependency('limit', { count: issues.length, total }));
  }
}

function show(action: string, result: Success): void {
  if (writes.has(action) || switches.has(action)) console.log(label('done.' + action, { count: result.affected ?? 0 }));
  console.log(result.catalogUnavailable ? label('damaged') : label('count', { count: result.profiles.length }));
  for (const profile of result.profiles) {
    const totals = label('totals', { enabled: profile.enabled, total: profile.total });
    console.log('  ' + quoted(profile.name) + '  ·  ' + totals + '  ·  ' + quoted(profile.capturedAt));
  }
  if (result.rows) {
    const { transition } = result;
    const steps = new Map(transition?.steps.map(step => [step.row, step] as const));
    const excluded = new Map(transition?.excluded.map(item => [item.row, item.reason] as const));
    if (transition) {
      console.log(label('transition.summary', { steps: steps.size, excluded: excluded.size }));
    }
    console.log(label(action === 'compare' ? 'comparison' : 'inventory'));
    for (const [index, row] of result.rows.entries()) {
      const details = (enabled: boolean | null, owner: string | null, version: string | null) =>
        [enabled === null ? '—' : label(enabled ? 'on' : 'off'), owner && label('owners.' + owner),
          version && quoted(version)].filter(Boolean).join(' · ');
      const current = details(row.enabled, row.owner, row.version);
      const saved = details(row.savedEnabled, row.savedOwner, row.savedVersion);
      const state = action === 'compare' && current !== saved ? saved + ' → ' + current : current;
      console.log('  ' + label('statuses.' + row.status) + '  ' + quoted(row.loaderId) + '  ' + quoted(row.file) + '  ·  ' + state);
      const step = steps.get(index);
      const reason = excluded.get(index);
      if (step) {
        console.log('    ' + label('transition.strategy.' + step.strategy) + '  ' + quoted(step.from) + ' → ' + quoted(step.to));
      } else if (reason) {
        console.log('    ' + label('transition.keep') + ' · ' + label('transition.reason.' + reason));
      }
    }
    if (!result.canSave) console.log(label('blocked'));
  }
  showDependencies(result);
  if (result.transition) {
    console.log(label(result.transition.canApply ? 'switchReady' : 'switchBlocked'));
    console.log('transition.revision  ' + result.transition.revision);
  }
  if (result.recovery) {
    const { total, moved, items, canRecover, revision } = result.recovery;
    console.log(label('recovery', { total, moved }));
    for (const item of items) {
      console.log('  ' + t('ui.modProfiles.recovery.state.' + item.state) + '  ' + quoted(item.loaderId) + '  ' + quoted(item.name));
    }
    console.log(label(canRecover ? 'recoverReady' : 'manual'));
    console.log('recovery.revision  ' + revision);
  }
  if (!result.catalogUnavailable) {
    console.log('revision  ' + result.revision);
    console.log('catalogRevision  ' + result.catalogRevision);
  }
}

export async function cmdModProfiles({ args, flags, json }: Omit<Ctx, 'reg'>): Promise<number> {
  const blocked = (info: ReturnType<typeof pendingInfo>) => {
    // Keep the profile API's original 'pending' for a switch journal.
    const reason = { switch: 'pending', pending: 'removing', saving: 'saving' }[info.code];
    if (json) console.log(JSON.stringify({ ok: false, reason, ...info }));
    else console.error(info.error);
    return 1;
  };
  const reject = (reason: Failure, message: string = reason === 'blocked' ? 'switchBlocked' : reason) => {
    if (json || Object.hasOwn(flags, 'json')) console.log(JSON.stringify({ ok: false, reason }));
    else console.error(label(message) + (reason === 'arguments' ? '\n' + usage : ''));
    return ['arguments', 'input', 'approval', 'game'].includes(reason) ? 2 : 1;
  };
  // Keep --switch private to mod-profiles. --write remains exclusively for
  // profile catalog edits, including callers that pipe an old command file.
  const { switch: switchFlag, ...pipeFlags } = flags;
  if (!validPipeFlags(pipeFlags) || (switchFlag !== undefined &&
      (switchFlag !== true || flags.write || flags.color || flags.help))) return reject('arguments');
  if (flags.help) {
    if (args.length || flags.write || flags.json) return reject('arguments');
    console.log([usage, label('summary'), label('commands'), label('approval'), label('switchApproval'),
      label('names'), label('scope')].join('\n'));
    return 0;
  }
  if (args.length !== 1 || !args[0]?.trim()) return reject('arguments');
  const request = await requestFromPipe({ action: 'list' }, 4096);
  const action = request?.action;
  if (!request || !action || (!writes.has(action) && !switches.has(action) &&
      !['list', 'preview', 'compare'].includes(action))) return reject('input');
  if (switches.has(action) && flags.write) return reject('input');
  if (switches.has(action) !== (switchFlag === true) || (switchFlag && !request.revision?.trim())) return reject('approval', 'switchApproval');
  if (writes.has(action) !== (flags.write === true) || (flags.write && !request.revision?.trim())) return reject('approval');

  // Resolve one supplied target only. Registry and lookup errors can contain
  // absolute paths or library titles, so never forward their messages.
  try {
    const reg = loadRegistry();
    const query = args[0];
    const profile = await freshProfile(reg, query).catch(() => undefined);
    if (!profile) return reject('game');
    if (action === 'apply') {
      const info = await writeBlock(profile.path);
      if (info) return blocked(info);
    }
    const result = await runModProfiles(reg, profile, request, undefined, switchFlag ? switchHooks(reg, query, profile) : undefined);
    if (!result.ok && action === 'apply') {
      if (result.reason === 'pending') return blocked(pendingInfo('switch'));
      if (result.reason === 'removing') return blocked(pendingInfo('pending'));
      if (result.reason === 'saving') return blocked(pendingInfo('saving'));
    }
    if (!result.ok) return reject(result.reason);
    if (json) console.log(quoted(result));
    else show(action, result);
    return 0;
  } catch (error) {
    const info = action === 'apply' && pendingFailure(error);
    return info ? blocked(info) : reject('storage');
  }
}

function switchHooks(reg: Registry, query: string, expected: GameProfile) {
  const identity = (game: GameProfile) => [game.path, game.engineId, game.arch, game.executable,
    game.unity?.backend, game.unity?.version, game.installedLoaders];
  const reviewed = identity(expected);
  let scanner: ReturnType<typeof createSecurityScanner> | undefined;
  return {
    validateGame: async () => {
      // Resolve the original selector again, including library-name ambiguity.
      const current = await freshProfile(reg, query).catch(() => undefined);
      return !!current && isDeepStrictEqual(identity(current), reviewed);
    },
    beforeEnable: async (file: string) => {
      scanner ??= createSecurityScanner();
      if ((await scanner.scanTarget(file)).verdict !== 'clean') throw new Error('scan');
    },
  };
}
