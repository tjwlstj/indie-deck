import { inspectModPath, readModBytes } from '../mods/target.ts';
import { digest } from '../util/game-record.ts';
import { removalOwner, type RemovalRecord } from './mod-removal-record.ts';
import { folderHash, maxAttempts, requireValid } from './mod-removal-ticket.ts';

type Header = {
  file: string; previous: string; count: number; token: string;
  owner: { pid: number; session: string };
  originals?: true; resume?: true;
};
export type RestoreEvent =
  | ['created' | 'done' | 'aborted', number, string]
  | ['withdraw', number, string, string[], string | null];
type Publication = { id: string; stamp?: string; complete?: boolean };
export type Withdrawal = { proof: string; directories: string[]; parked: string | null };
type Attempt = { name: string; stamp: string };
export type RestoreHistory = {
  original: RemovalRecord;
  record: RemovalRecord;
  attempts: Attempt[];
  published: Map<number, Publication>;
  withdrawn: Map<number, Withdrawal>;
  first: number;
  pending?: number;
  ownWriter?: boolean;
  owner: ReturnType<typeof removalOwner>;
};
export const nameOf = (record: RemovalRecord, i: number) => record.plan.game + '.restore-' + i;
const hash = (v: unknown) => typeof v === 'string' && /^[0-9a-f]{64}$/.test(v);
export const encode = (header: Header) => JSON.stringify([header, digest(header)]) + '\n';

export async function checkAttempts(record: RemovalRecord, attempts: Attempt[], active?: string) {
  await record.recheck();
  for (const attempt of attempts) {
    requireValid(await inspectModPath(record.dir, attempt.name, false) === attempt.stamp);
  }
  if (active) requireValid(await inspectModPath(record.dir, nameOf(record, attempts.length), false) === active);
  requireValid(!await inspectModPath(record.dir, nameOf(record, attempts.length + Number(!!active)), false));
}

// Only the current reverse step may be incomplete. Retry headers bind the
// preceding ticket and distinguish an already published disabled file from
// a fresh attempt at a vacant destination.
function replay(history: RestoreHistory, header: Header, lines: string[], remaining: number) {
  const { published, withdrawn, original } = history;
  const items = original.plan.items;
  const mixed = items.slice(0, header.count).some(item => !!item.original);
  requireValid(header.originals === (mixed ? true : undefined));
  if (history.first) {
    const n = history.pending;
    if (n !== undefined) {
      const previous = published.get(n)!;
      if (header.count === remaining - 1) {
        requireValid(!items[n]!.original || withdrawn.has(n));
        previous.complete = true;
        remaining--;
        history.pending = undefined;
      } else if (!header.resume) {
        requireValid(!withdrawn.get(n)?.parked);
        published.delete(n);
        history.pending = undefined;
      }
    }
    requireValid(header.count === remaining);
  } else {
    history.first = remaining = header.count;
  }
  requireValid(header.resume === (history.pending !== undefined ? true : undefined));
  if (header.resume) {
    const item = items[remaining - 1]!;
    requireValid(item.original && item.active !== item.file);
  }
  for (let row = 1; row < lines.length; row++) {
    const n = remaining - 1, item = items[n];
    const entry = JSON.parse(lines[row]!);
    requireValid(item && Array.isArray(entry) && entry[1] === n && hash(entry[2]) &&
      lines[row] === JSON.stringify(entry));
    const [kind, , value] = entry;
    const old = published.get(n);
    const withdrawal = withdrawn.get(n);
    const parked = item.file !== item.active;
    if (kind === 'withdraw') {
      const [, , proof, directories, prior] = entry;
      requireValid(item.original && !withdrawal && entry.length === 5 &&
        Array.isArray(directories) && directories.length <= 2048 && directories.every(hash));
      if (parked) requireValid(old && hash(prior));
      else requireValid(!old && prior === null && !directories.length);
      withdrawn.set(n, { proof, directories, parked: prior });
      continue;
    }
    requireValid(entry.length === 3);
    if (kind === 'created') {
      requireValid(!old && (!item.original || (parked ? !withdrawal : !!withdrawal)));
      published.set(n, { id: value });
      history.pending = n;
      continue;
    }
    requireValid(old && !old.complete && history.pending === n);
    history.pending = undefined;
    if (kind === 'aborted') {
      requireValid(row === lines.length - 1 && old.id === value && !withdrawal?.parked);
      published.delete(n);
      break;
    }
    requireValid(kind === 'done' && (!item.original || withdrawal) &&
      (!withdrawal?.parked || withdrawal.parked === value));
    old.stamp = value;
    old.complete = true;
    remaining--;
  }
  return remaining;
}

// A removal processes a prefix of the receipt. Restore only that prefix in
// reverse order. The log has no paths and cannot select another receipt.
export async function readRestoreHistory(original: RemovalRecord, permit?: string): Promise<RestoreHistory> {
  const attempts: Attempt[] = [];
  const published = new Map<number, Publication>();
  const history: RestoreHistory = { original, record: original, attempts, published, withdrawn: new Map(), first: 0, owner: 'ended' };
  let revision = original.revision;
  let remaining = 0, budget = 2 * 1024 * 1024;
  let last: Header | undefined;
  for (let i = 0; i <= maxAttempts; i++) {
    const name = nameOf(original, i);
    const stamp = await inspectModPath(original.dir, name, false);
    if (!stamp) break;
    if (i === maxAttempts) throw new Error('ui.mods.limit');
    const raw = await readModBytes(original.dir, name, Math.min(budget, 1024 * 1024));
    budget -= raw.length;
    requireValid(raw.at(-1) === 10 && await inspectModPath(original.dir, name, false) === stamp);
    const lines = raw.toString('utf8').slice(0, -1).split('\n');
    const [header] = JSON.parse(lines[0]!) as [Header];
    requireValid(lines[0] + '\n' === encode(header) && header.file === folderHash(stamp) &&
      header.previous === revision && Number.isInteger(header.count) && header.count > 0 &&
      header.count <= 2048 && header.count <= original.plan.items.length &&
      typeof header.token === 'string' && /^[0-9a-f-]{36}$/.test(header.token) && lines.length <= 1 + 3 * header.count);
    remaining = replay(history, header, lines, remaining);
    last = header;
    attempts.push({ name, stamp });
    revision = digest([stamp, raw.toString('utf8')]);
  }
  await checkAttempts(original, attempts);
  history.ownWriter = !!last && permit === attempts.at(-1)?.stamp;
  if (last && !history.ownWriter) {
    history.owner = removalOwner({ version: 2, token: last.token, owner: last.owner });
  }
  // Subsequent cleanup must bind the exact restoration evidence too.
  history.record = { ...original, revision,
    recheck: () => checkAttempts(original, attempts),
    async retire(cleanups) {
      await checkAttempts(original, attempts);
      await original.retire([...cleanups, ...attempts]);
    },
  };
  return history;
}
