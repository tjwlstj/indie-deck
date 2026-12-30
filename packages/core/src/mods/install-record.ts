import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { isSafeReceiptComponentId } from '../install/apply.ts';
import { defaultDataDir } from '../install/download.ts';
import type { InstallReceipt, ReceiptEntry } from '../types.ts';
import { digest, directory, readGameRecord, saveGameRecord } from '../util/game-record.ts';
import { inspectModPath, readModBytes } from './target.ts';

// The in-game notice only reserves a target. Its hash is a lookup key, never
// proof of ownership. A separate record in the installing home binds both
// filesystem objects and the intended receipt before installing a DLL.
const space = 'mod-installs';
const folder = '.indiedeck/' + space;
const hex = (x: unknown) => typeof x === 'string' && /^[a-f0-9]{64}$/.test(x);
const key = (s: string) => s.replace(/\\/g, '/').normalize('NFC').toUpperCase().toLowerCase();
const invalid = () => new Error('ui.mods.unsafe');
const stale = () => new Error('ui.mods.stale');
const pending = () => new Error('ui.mods.installPending');
const limit = 48;
const authorityPath = (m: Marker) => folder + '/' + digest(m) + '.json';
export const installReceipt = (name: string) => '.indiedeck/receipts/mod-' + name + '.json';
export const installationTargets = (m: Marker) => new Set([key(m.file), key(installReceipt(m.name))]);

type Marker = { nonce: string; name: string; loaderId: string; file: string } &
  ({ version: 1; backup: string } | { version: 2; backup?: never });
export type Notice = { marker: Marker; stamp: string };
export type Publication = { nonce: string; parent: string; file: string };
type Body = {
  game: string; owner: string; notice: string; after: string;
  original?: string; backup?: string; before?: string;
  parent?: string; payload?: Publication;
  installedAt: string; staged?: string; restored?: string;
  stagedInherited?: string; restoredInherited?: string;
  publication?: Publication;
};
export type Installation = Notice & { root: string; home: string; body: Body; checksum: string; recordStamp: string };

export function supportedInstall(loaderId: string) {
  return ['bepinex5', 'bepinex6-mono', 'bepinex6-il2cpp', 'melonloader'].includes(loaderId);
}

function validate(m: Marker) {
  const dir = m.loaderId === 'melonloader' ? 'Mods/' : 'BepInEx/plugins/';
  if (!supportedInstall(m.loaderId) || !isSafeReceiptComponentId(m.name) ||
      typeof m.nonce !== 'string' || typeof m.file !== 'string' ||
      !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(m.nonce) ||
      !m.file.startsWith(dir) || !isSafeReceiptComponentId(m.file.slice(dir.length)) || !/\.dll$/i.test(m.file)) throw invalid();
  if (m.version === 2) {
    if (Object.keys(m).length !== 5) throw invalid();
    return;
  }
  if (m.version !== 1 || typeof m.backup !== 'string' ||
      !/^\.indiedeck\/backups\/\d{4}(?:-\d\d){2}T\d\d-\d\d-\d\d-\d{3}Z\//.test(m.backup) ||
      m.backup.split('/').slice(3).join('/') !== m.file || Object.keys(m).length !== 6) throw invalid();
}

async function markerStamp(root: string, marker: Marker) {
  const file = authorityPath(marker);
  const stamp = await inspectModPath(root, file, false);
  if (!stamp || !(await readModBytes(root, file, 8192)).equals(Buffer.from(JSON.stringify(marker))) ||
      await inspectModPath(root, file, false) !== stamp) throw stale();
  return stamp;
}

export async function notices(root: string) {
  if (!path.isAbsolute(root) || path.resolve(root) === path.parse(root).root || /^[\\/]{2}/.test(root) ||
      (process.platform === 'win32' && !/^[a-z]:[\\/]/i.test(root)) ||
      root.slice(path.parse(root).root.length).includes(':') || root.split(/[\\/]/).includes('..') ||
      !(await fs.lstat(root)).isDirectory()) throw invalid();
  if (!await inspectModPath(root, folder, true)) return [];
  const list: Notice[] = [], seen = new Set<string>();
  const dir = await fs.opendir(path.join(root, folder));
  for await (const item of dir) {
    if (!item.isFile() || !/^[a-f0-9]{64}\.json$/.test(item.name) || list.length >= limit) throw invalid();
    const file = folder + '/' + item.name;
    const marker: Marker = JSON.parse((await readModBytes(root, file, 8192)).toString('utf8'));
    validate(marker);
    if (authorityPath(marker) !== file) throw invalid();
    for (const target of installationTargets(marker)) {
      if (seen.has(target)) throw invalid();
      seen.add(target);
    }
    list.push({ marker, stamp: await markerStamp(root, marker) });
  }
  return list.sort((a, b) => a.marker.file.localeCompare(b.marker.file));
}

export async function requireFreeModTargets(root: string, files?: Iterable<string>) {
  const rows = await notices(root).catch(() => { throw pending(); });
  if (!rows.length) return;
  if (!files) throw pending();
  const paths = [...files].map(file => key(file).replace(/\.dll\.disabled$/, '.dll'));
  for (const { marker } of rows) for (const target of installationTargets(marker)) {
    if (paths.some(p => p === target || p.startsWith(target + '/') || target.startsWith(p + '/'))) throw pending();
  }
}

async function owner(root: string, home: string) {
  const info = await fs.lstat(root, { bigint: true });
  const rel = path.relative(root, home);
  if (!info.isDirectory() || info.isSymbolicLink() || !info.ino || !path.isAbsolute(home) ||
      !(rel.startsWith('..' + path.sep) || rel === '..' || path.isAbsolute(rel)) ||
      path.relative(root, await fs.realpath(root))) throw invalid();
  return digest([key(path.resolve(root)), String(info.dev), String(info.ino), String(info.birthtimeNs)]);
}

// A rename changes ctime. On Windows it may also carry the previous
// destination's birth time over to the incoming file. Compute both hashes
// from the same staged object before the rename, never from a later claim.
async function moveStamp(root: string, file: string) {
  const stamp = await inspectModPath(root, file, false);
  const info = await fs.lstat(path.join(root, file), { bigint: true });
  if (!stamp || !info.ino || await inspectModPath(root, file, false) !== stamp) throw stale();
  const identity = (birth = info.birthtimeNs) =>
    digest([stamp.split(':').slice(0, -1), String(birth), String(info.size), String(info.mtimeNs)]);
  return { identity, birth: info.birthtimeNs };
}

export async function movedIdentity(root: string, file: string) {
  return (await moveStamp(root, file)).identity();
}

export function matchesMove(body: Body, phase: 'staged' | 'restored', current: string) {
  return current === body[phase] || (process.platform === 'win32' && current === body[`${phase}Inherited`]);
}

async function recordStamp(home: string, id: string) {
  const base = await directory(space, home, false);
  const stamp = base && await inspectModPath(base, id + '.json', false);
  if (!stamp) throw stale();
  return stamp;
}

function validPublication(pub: Publication) {
  return pub && typeof pub.nonce === 'string' &&
    /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(pub.nonce) &&
    hex(pub.parent) && hex(pub.file);
}

// Ignore timestamps changed by creating the two names in a directory.
// Retain the identities of the directory and every ancestor in the game.
export async function publicationParent(root: string, folder: string) {
  const stamp = await inspectModPath(root, folder, true);
  return stamp && digest(stamp.split(':').slice(0, -1));
}

export async function loadInstallation(root: string, home: string, notice: Notice): Promise<Installation> {
  const { marker, stamp } = notice;
  const id = digest(marker);
  const before = await recordStamp(home, id);
  const { checksum, body: value } = await readGameRecord(space, home, id, true);
  const body = value as Body;
  if (!body || body.game !== id || body.notice !== digest(stamp) || !hex(body.after) ||
      (body.publication !== undefined && !validPublication(body.publication)) ||
      body.owner !== await owner(root, home) ||
      (body.staged !== undefined && !hex(body.staged)) || (body.restored !== undefined && !hex(body.restored)) ||
      (body.stagedInherited !== undefined && (!body.staged || !hex(body.stagedInherited))) ||
      (body.restoredInherited !== undefined && (!body.restored || !hex(body.restoredInherited))) ||
      new Date(body.installedAt).toISOString() !== body.installedAt ||
      await recordStamp(home, id) !== before || await markerStamp(root, marker) !== stamp) throw stale();
  if (marker.version === 2) {
    if (!hex(body.parent) || await publicationParent(root, path.posix.dirname(marker.file)) !== body.parent ||
        (body.payload !== undefined && (!validPublication(body.payload) || body.payload.parent !== body.parent)) ||
        (body.publication && !body.payload) ||
        ['original', 'before', 'backup', 'staged', 'restored'].some(field => Object.hasOwn(body, field))) throw stale();
  } else if (![body.before, body.original, body.backup].every(hex) ||
      body.payload !== undefined || body.parent !== undefined) throw stale();
  // The receipt includes gamePath. Canonicalize a validated path only
  // after rejecting traversal and checking the game and notice identities.
  const canonical = await fs.realpath(root);
  if (path.relative(root, canonical)) throw stale();
  return { ...notice, root: canonical, home, body, checksum, recordStamp: before };
}

export async function assertInstallation(j: Installation) {
  const current = await loadInstallation(j.root, j.home, { marker: j.marker, stamp: j.stamp });
  if (current.checksum !== j.checksum || current.recordStamp !== j.recordStamp) throw stale();
}

export function intendedReceipt({ root, marker: m, body }: Installation): InstallReceipt {
  return {
    id: m.nonce, schemaVersion: 2, gamePath: root, installedAt: body.installedAt,
    kind: 'mod', componentId: m.name, version: 'local',
    entries: [m.version === 2 ? { path: m.file, operation: 'create', sha256: body.after } :
      { path: m.file, operation: 'modify', sha256: body.after, backup: m.backup, backupSha256: body.before! }],
  };
}

export async function startInstallation(root: string, name: string, loaderId: string, entry: ReceiptEntry) {
  if (!entry.sha256 || (entry.operation !== 'create' &&
      (entry.operation !== 'modify' || !entry.backup || !entry.backupSha256))) throw invalid();
  const common = { nonce: randomUUID(), name, loaderId, file: entry.path };
  const marker: Marker = entry.operation === 'create' ? { version: 2, ...common } :
    { version: 1, ...common, backup: entry.backup! };
  validate(marker);
  const home = defaultDataDir();
  const game = digest(marker), token = await owner(root, home);
  const original = await inspectModPath(root, marker.file, false);
  const evidence: Partial<Body> = {};
  if (marker.version === 2) {
    const parent = await publicationParent(root, path.posix.dirname(marker.file));
    if (!parent || original || await inspectModPath(root, marker.file + '.disabled', false)) throw stale();
    evidence.parent = parent;
  } else {
    const backup = await inspectModPath(root, marker.backup, false);
    if (!original || !backup) throw invalid();
    Object.assign(evidence, { original: digest(original), backup: digest(backup), before: entry.backupSha256 });
  }
  if ((await notices(root)).length >= limit) throw invalid();
  await requireFreeModTargets(root, installationTargets(marker));
  if (!await inspectModPath(root, folder, true)) {
    await fs.mkdir(path.join(root, folder), { recursive: true, mode: 0o700 });
    if (!await inspectModPath(root, folder, true)) throw invalid();
  }
  const handle = await fs.open(path.join(root, authorityPath(marker)), 'wx', 0o600);
  try { await handle.writeFile(JSON.stringify(marker)); await handle.sync(); }
  finally { await handle.close(); }
  const stamp = await markerStamp(root, marker);
  const body: Body = {
    game, owner: token, notice: digest(stamp), ...evidence,
    after: entry.sha256, installedAt: new Date().toISOString(),
  };
  try {
    const checksum = await saveGameRecord(space, home, body, '');
    const j = await loadInstallation(root, home, { marker, stamp });
    if (j.checksum !== checksum) throw stale();
    return j;
  } catch (error) {
    // No DLL was staged if creating the private record failed.
    if (await markerStamp(root, marker) === stamp) await fs.unlink(path.join(root, authorityPath(marker)));
    throw error;
  }
}

export async function bindStagedDll(j: Installation, temporary: string, phase: 'staged' | 'restored') {
  if (j.marker.version !== 1) throw invalid();
  const relative = path.relative(j.root, temporary);
  if (path.dirname(relative) !== path.dirname(path.normalize(j.marker.file))) throw stale();
  const incoming = await moveStamp(j.root, relative);
  const body = { ...j.body, [phase]: incoming.identity() };
  if (process.platform === 'win32') {
    const prior = await moveStamp(j.root, j.marker.file);
    body[`${phase}Inherited`] = incoming.identity(prior.birth);
  }
  await updateRecord(j, body);
}

export async function bindPublication(j: Installation, part: 'payload' | 'publication', publication: Publication) {
  if (part === 'payload' && (j.marker.version !== 2 || j.body.payload || j.body.parent !== publication.parent)) throw stale();
  await updateRecord(j, { ...j.body, [part]: publication });
}

async function updateRecord(j: Installation, body: Body) {
  await assertInstallation(j);
  const checksum = await saveGameRecord(space, j.home, body, j.checksum, async () => {
    if (await markerStamp(j.root, j.marker) !== j.stamp || await recordStamp(j.home, body.game) !== j.recordStamp) throw stale();
  });
  Object.assign(j, { body, checksum, recordStamp: await recordStamp(j.home, body.game) });
  await assertInstallation(j);
}

export async function closeInstallation(j: Installation) {
  await assertInstallation(j);
  await fs.unlink(path.join(j.root, authorityPath(j.marker)));
  // An orphan in the home cannot authorize any future work on its own.
  // Leave uncertain files in place, without rolling back a completed install.
  const id = j.body.game;
  try {
    if ((await readGameRecord(space, j.home, id, true)).checksum === j.checksum &&
        await recordStamp(j.home, id) === j.recordStamp) await fs.unlink(path.join(j.home, space, id + '.json'));
  } catch { /* preserve an inaccessible or replaced record */ }
}
