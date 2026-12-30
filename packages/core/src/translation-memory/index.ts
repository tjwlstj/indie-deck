import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { directoryKey } from '../detect/index.ts';
import { defaultDataDir } from '../install/download.ts';
import { digest, readMemory, saveMemory, MemoryError, type StoredMemory } from './store.ts';

interface Scope {
  from: string;
  to: string;
  provider: 'manual' | 'ollama' | 'llama.cpp';
  model: string;
}
interface Pair { source: string; translation: string }
export type MemoryCommand = Scope & (
  | { action: 'inspect' }
  | { action: 'lookup'; source: string }
  | ({ action: 'remember'; revision: string } & Pair)
  | ({ action: 'set-term'; revision: string } & Pair)
  | { action: 'forget'; revision: string; source: string }
  | { action: 'remove-term'; revision: string; source: string }
  | { action: 'clear-cache'; revision: string }
  | { action: 'clear-game'; revision: string }
);

export type MemoryReply =
  | { ok: false; reason: 'input' | 'busy' | 'damaged' | 'storage' | 'stale' | 'limit' | 'game' }
  | { ok: true; revision: string; cacheCount: number; termCount: number; scopeCount: number; pairCacheCount: number;
      terms: Pair[]; matched?: Pair[]; translation?: string; invalidated: number };

const maxEntries = 4096;
const maxTerms = 512;

function record(input: unknown): input is Record<string, unknown> {
  return !!input && typeof input === 'object' && !Array.isArray(input);
}

function fields(value: Record<string, unknown>, keys: string[]): boolean {
  return Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
}

function text(value: unknown, length: number): value is string {
  return typeof value === 'string' && value.length <= length && value.trim().length > 0 &&
    !/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\ud800-\udfff]/u.test(value);
}

function language(value: unknown): value is string {
  return typeof value === 'string' && value.length <= 35 && /^[a-zA-Z]{2,8}(-[a-zA-Z0-9]{1,8}){0,3}$/.test(value);
}

function fingerprint(value: unknown): value is string {
  return typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
}

function isCommand(c: unknown): c is MemoryCommand {
  if (!record(c) || !language(c.from) || !language(c.to) || c.from.toLowerCase() === c.to.toLowerCase()) return false;
  if (c.provider === 'manual') {
    if (c.model !== '') return false;
  } else if ((c.provider !== 'ollama' && c.provider !== 'llama.cpp') || !text(c.model, 128) ||
      c.model.trim() !== c.model || /:\/\/|[\\@?#\t\r\n]/.test(c.model)) return false;
  const base = ['action', 'from', 'to', 'provider', 'model'];
  if (c.action === 'inspect') return fields(c, base);
  if (c.action === 'lookup') return fields(c, [...base, 'source']) && text(c.source, 8192);
  if (!fingerprint(c.revision)) return false;
  base.push('revision');
  if (c.action === 'clear-cache' || c.action === 'clear-game') return fields(c, base);
  const size = c.action === 'set-term' || c.action === 'remove-term' ? 160 : 8192;
  if (!text(c.source, size)) return false;
  base.push('source');
  if (c.action === 'forget' || c.action === 'remove-term') return fields(c, base);
  return (c.action === 'remember' || c.action === 'set-term') && fields(c, [...base, 'translation']) &&
    text(c.translation, size);
}

function validPair(value: unknown): boolean {
  if (typeof value !== 'string' || value.length > 71 || value !== value.toLowerCase()) return false;
  const [from, to, extra] = value.split('/');
  return extra === undefined && language(from) && language(to) && from !== to;
}

// Refuse foreign or partially damaged stores instead of silently repairing or
// overwriting them. A renamed copy from a different game cannot be imported.
function validate(body: unknown, game: string): asserts body is StoredMemory {
  if (!record(body) || !fields(body, ['version', 'game', 'generation', 'terms', 'entries']) ||
      body.version !== 1 || body.game !== game || !fingerprint(body.generation) ||
      !Array.isArray(body.terms) || !Array.isArray(body.entries) ||
      body.terms.length > maxTerms || body.entries.length > maxEntries) throw new MemoryError('damaged');
  const seen = new Set<string>();
  for (const term of body.terms) {
    if (!record(term) || !fields(term, ['pair', 'source', 'translation']) || !validPair(term.pair) ||
        !text(term.source, 160) || !text(term.translation, 160)) throw new MemoryError('damaged');
    const key = JSON.stringify([term.pair, term.source]);
    if (seen.has(key)) throw new MemoryError('damaged');
    seen.add(key);
  }
  for (const entry of body.entries) {
    if (!record(entry) || !fields(entry, ['pair', 'scope', 'key', 'translation']) || !validPair(entry.pair) ||
        !fingerprint(entry.scope) || !fingerprint(entry.key) || !text(entry.translation, 8192) ||
        seen.has(entry.key)) throw new MemoryError('damaged');
    seen.add(entry.key);
  }
}

function view(data: StoredMemory, pair: string, c: MemoryCommand, checksum: string) {
  const terms = data.terms.filter(item => item.pair === pair)
    .map(({ source, translation }) => ({ source, translation }));
  // A term is shared across providers for this language pair. Its actual
  // contents also participate in the key even though edits evict old entries.
  const scope = digest([data.game, pair, c.provider, c.model, terms]);
  const revision = digest([scope, data.generation, checksum]);
  return { scope, terms, revision };
}

function apply(data: StoredMemory, pair: string, scope: string, c: MemoryCommand): boolean {
  if (c.action === 'inspect' || c.action === 'lookup') return false;
  if (c.action === 'clear-cache' || c.action === 'clear-game') {
    const changed = data.entries.length > 0 || (c.action === 'clear-game' && data.terms.length > 0);
    data.entries = [];
    if (c.action === 'clear-game') data.terms = [];
    return changed;
  }
  if (c.action === 'remove-term' || c.action === 'set-term') {
    const index = data.terms.findIndex(t => t.pair === pair && t.source === c.source);
    if (c.action === 'remove-term') {
      if (index === -1) return false;
      data.terms.splice(index, 1);
    } else {
      if (data.terms[index]?.translation === c.translation) return false;
      if (index === -1 && data.terms.length >= maxTerms) throw new MemoryError('limit');
      data.terms[index === -1 ? data.terms.length : index] = { pair, source: c.source, translation: c.translation };
    }
    data.entries = data.entries.filter(item => item.pair !== pair);
    return true;
  }
  const key = digest([scope, c.source]);
  const index = data.entries.findIndex(item => item.scope === scope && item.key === key);
  if (c.action === 'forget') {
    if (index === -1) return false;
    data.entries.splice(index, 1);
  } else if (c.action === 'remember') {
    if (data.entries[index]?.translation === c.translation) return false;
    if (index === -1 && data.entries.length >= maxEntries) throw new MemoryError('limit');
    data.entries[index === -1 ? data.entries.length : index] = { pair, scope, key, translation: c.translation };
  }
  return true;
}

/** No network, game file reads, or config access. Callers resolve the game
 * through their library. All error reports are fixed labels, never raw input. */
export async function runTranslationMemory(
  gamePath: string, command: unknown, dataDir = defaultDataDir(),
): Promise<MemoryReply> {
  try {
    if (!isCommand(command)) return { ok: false, reason: 'input' };
    const c = { ...command };
    if (typeof gamePath !== 'string' || !path.isAbsolute(gamePath) || gamePath.includes('\0')) {
      return { ok: false, reason: 'game' };
    }
    if (typeof dataDir !== 'string' || !dataDir.trim()) return { ok: false, reason: 'storage' };
    const root = directoryKey(gamePath);
    const home = path.resolve(dataDir);
    const relative = path.relative(root, directoryKey(path.join(home, 'translation-memory')));
    if (relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative)) {
      return { ok: false, reason: 'storage' };
    }
    const game = digest(['game', root]);
    const pair = c.from.toLowerCase() + '/' + c.to.toLowerCase();
    const stored = await readMemory(home, game, 'revision' in c);
    const data = stored.body ?? {
      game, version: 1, generation: digest(['empty', game]), terms: [], entries: [],
    };
    validate(data, game);
    let { scope, terms, revision } = view(data, pair, c, stored.checksum);
    if ('revision' in c && revision !== c.revision) return { ok: false, reason: 'stale' };
    const before = data.entries.length;
    if (apply(data, pair, scope, c)) {
      data.generation = digest([randomUUID()]);
      const checksum = await saveMemory(home, data, stored.checksum);
      ({ scope, terms, revision } = view(data, pair, c, checksum));
    }
    const pairEntries = data.entries.filter(item => item.pair === pair);
    const entries = pairEntries.filter(item => item.scope === scope);
    const result: MemoryReply = {
      ok: true, revision, cacheCount: data.entries.length, termCount: data.terms.length,
      scopeCount: entries.length, pairCacheCount: pairEntries.length, terms,
      invalidated: Math.max(0, before - data.entries.length),
    };
    if (c.action === 'lookup') {
      const key = digest([scope, c.source]);
      const found = entries.find(item => item.key === key);
      if (found) result.translation = found.translation;
      result.matched = terms.filter(term => c.source.includes(term.source))
        .sort((left, right) => right.source.length - left.source.length);
    }
    return result;
  } catch (error) {
    return { ok: false, reason: error instanceof MemoryError ? error.reason : 'storage' };
  }
}
