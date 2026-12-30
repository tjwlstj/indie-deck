import path from 'node:path';
import process from 'node:process';
import { defaultDataDir, loadLibrary, runTranslationMemory, t, type MemoryReply } from '@indiedeck/core';
import type { Ctx } from './commands.ts';
import { quoted, requestFromPipe, validPipeFlags } from './json-pipe.ts';

const usage = 'indiedeck memory <game> [--write] [--json] < request.json';
const label = (key: string) => t('cli.translationMemory.' + key);
const writes = new Set(['remember', 'forget', 'set-term', 'remove-term', 'clear-cache', 'clear-game']);
type Failure = Extract<MemoryReply, { ok: false }>['reason'] | 'arguments' | 'approval';
type Success = Extract<MemoryReply, { ok: true }>;

/** Never probe or rescan a game folder. A substring or ambiguous folder
 * name cannot authorize operations such as clearing a game's whole cache. */
async function indexedGame(query: string, home: string): Promise<string | undefined> {
  const { games } = await loadLibrary(home);
  const absolute = path.isAbsolute(query);
  const key = (value: string) => process.platform === 'win32' ? value.toLowerCase() : value;
  const wanted = key(absolute ? path.resolve(query) : query);
  const matches = games.filter(game => typeof game.path === 'string' && path.isAbsolute(game.path) &&
    key(absolute ? path.resolve(game.path) : path.basename(game.path)) === wanted);
  return matches.length === 1 ? matches[0]!.path : undefined;
}

function show(action: string, result: Success, json: boolean): void {
  const { revision, cacheCount, termCount, scopeCount, pairCacheCount, invalidated } = result;
  const terms = action === 'inspect' ? result.terms : action === 'lookup' ? result.matched : undefined;
  if (json) {
    console.log(quoted({ ok: true, revision, cacheCount, termCount, scopeCount, pairCacheCount, invalidated,
      ...(action === 'inspect' ? { terms } : action === 'lookup' ? { matched: terms, translation: result.translation } : {}),
    }));
    return;
  }
  console.log(t('cli.translationMemory.counts', { cacheCount, termCount, scopeCount, pairCacheCount }));
  if (writes.has(action)) console.log(t('cli.translationMemory.saved', { invalidated }));
  if (action === 'lookup') {
    console.log(result.translation === undefined ? label('miss') : label('hit') + '  ' + quoted(result.translation));
  }
  if (terms?.length) {
    console.log(label(action === 'lookup' ? 'matched' : 'terms'));
    for (const term of terms) console.log('  ' + quoted(term.source) + ' → ' + quoted(term.translation));
  }
  console.log('revision  ' + revision);
}

export async function cmdTranslationMemory({ args, flags, json }: Omit<Ctx, 'reg'>): Promise<number> {
  const reject = (reason: Failure) => {
    if (json || Object.hasOwn(flags, 'json')) console.log(JSON.stringify({ ok: false, reason }));
    else console.error(label(reason) + (reason === 'arguments' ? '\n' + usage : ''));
    return ['arguments', 'input', 'approval', 'game'].includes(reason) ? 2 : 1;
  };
  if (!validPipeFlags(flags)) return reject('arguments');
  if (flags.help) {
    if (args.length || flags.write || flags.json) return reject('arguments');
    console.log([usage, label('summary'), label('fields'), label('actions'), label('approval'), label('scope')].join('\n'));
    return 0;
  }
  if (args.length !== 1 || !args[0]?.trim()) return reject('arguments');
  const request = await requestFromPipe();
  const action = request?.action;
  if (!request || !action || (!writes.has(action) && !['inspect', 'lookup'].includes(action))) return reject('input');
  if (writes.has(action) !== (flags.write === true) || (flags.write && !request.revision?.trim())) return reject('approval');
  try {
    const home = defaultDataDir();
    const game = await indexedGame(args[0], home);
    if (!game) return reject('game');
    const result = await runTranslationMemory(game, request, home);
    if (!result.ok) return reject(result.reason);
    show(action, result, json);
    return 0;
  } catch { return reject('storage'); }
}
