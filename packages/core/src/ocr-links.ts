import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { directoryKey } from './detect/index.ts';
import { defaultDataDir } from './install/download.ts';
import { ocrFilePath, ocrWitness, revalidateOcrLaunch, type OcrLaunchPlan, type OcrProvider } from './ocr-launch.ts';
import { digest, GameRecordError, readGameRecord, saveGameRecord } from './util/game-record.ts';

type Link = { provider: OcrProvider; executable: string; witness: string };
type RecordBody = { version: 1; game: string; generation: string; link: Link | null };
export type OcrLinkSnapshot = { revision: string; link: Link | null };
const space = 'ocr-links';
const hex = (value: unknown) => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
export class OcrLinkError extends Error {
  readonly reason: 'stale' | 'storage' | 'busy';
  constructor(reason: 'stale' | 'storage' | 'busy') {
    super(reason);
    this.reason = reason;
  }
}

function mapError(error: unknown): never {
  if (error instanceof OcrLinkError) throw error;
  if (error instanceof GameRecordError && (error.reason === 'busy' || error.reason === 'stale')) {
    throw new OcrLinkError(error.reason);
  }
  throw new OcrLinkError('storage');
}

function inside(parent: string, target: string) {
  const rel = path.relative(parent, target);
  return !path.isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + path.sep);
}

async function locate(gamePath: string, dataDir: string) {
  if (!path.isAbsolute(gamePath) || !path.isAbsolute(dataDir)) throw new OcrLinkError('storage');
  const root = directoryKey(gamePath);
  const home = path.resolve(dataDir);
  const store = path.join(home, space);
  if (inside(root, store) || inside(store, root)) throw new OcrLinkError('storage');
  const info = await fs.lstat(root, { bigint: true }).catch(() => undefined);
  if (!info?.isDirectory() || directoryKey(await fs.realpath(root)) !== root) throw new OcrLinkError('stale');
  const game = digest([space, root]);
  const identity = digest([game, String(info.dev), String(info.ino)]);
  return { home, root, game, identity };
}

function validate(value: unknown, game: string, root: string): asserts value is RecordBody {
  const data = value as RecordBody;
  if (!data || Object.keys(data).length !== 4 || data.version !== 1 || data.game !== game ||
      !hex(data.generation)) throw new OcrLinkError('storage');
  const link = data.link;
  if (link === null) return;
  if (!link || Object.keys(link).length !== 3 || !hex(link.witness) ||
      !['mort', 'lunatranslator'].includes(link.provider) || typeof link.executable !== 'string' ||
      ocrFilePath(link.provider, link.executable) !== link.executable || inside(root, link.executable)) {
    throw new OcrLinkError('storage');
  }
}

// Merely opening a game's panel does not inspect or execute any saved program.
// Only an explicit preview can turn a remembered location into a fresh plan.
async function inspect(gamePath: string, dataDir: string) {
  const target = await locate(gamePath, dataDir);
  const { checksum, body } = await readGameRecord(space, target.home, target.game, true);
  if (body !== undefined) validate(body, target.game, target.root);
  const revision = digest([target.identity, checksum]);
  return { ...target, checksum, revision, link: body?.link ?? null };
}

export async function readOcrLink(gamePath: string, dataDir = defaultDataDir()): Promise<OcrLinkSnapshot> {
  try {
    const { revision, link } = await inspect(gamePath, dataDir);
    return { revision, link };
  } catch (err) { return mapError(err); }
}

// A cleared record contains no tool path. Its fresh generation invalidates old
// reviews even after a save → clear → save cycle with exactly the same file.
export async function writeOcrLink(
  gamePath: string, revision: unknown, plan: OcrLaunchPlan | null, current: () => boolean,
  dataDir = defaultDataDir(),
) {
  try {
    const target = await inspect(gamePath, dataDir);
    if (!current() || revision !== target.revision || (!plan && !target.link)) throw new OcrLinkError('stale');
    const witness = plan && ocrWitness(plan);
    if (plan && (!witness || !await revalidateOcrLaunch(plan))) throw new OcrLinkError('stale');
    const body: RecordBody = {
      version: 1, game: target.game, generation: digest(randomUUID()),
      link: plan ? { provider: plan.provider, executable: plan.executable, witness: witness! } : null,
    };
    validate(body, target.game, target.root);
    await saveGameRecord(space, target.home, body, target.checksum, async () => {
      const fresh = await locate(gamePath, dataDir);
      if (fresh.identity !== target.identity || (plan && !await revalidateOcrLaunch(plan)) || !current()) {
        throw new OcrLinkError('stale');
      }
    });
  } catch (err) { mapError(err); }
}
