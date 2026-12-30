import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import { createServer, type Server } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import type { ModHost } from './index.ts';

const canonical = (name: string) => name.replace(/\\/g, '/').normalize('NFC').toUpperCase().toLowerCase();
const digest = (text: string) => createHash('sha256').update(text).digest('hex');
const busy = () => new Error('ui.mods.busy');

/** Reserve both spellings of a mod through the same active top-level name.
 * A nested archive and the folder toggle affect the same tree. */
export function modWriteTargets(host: ModHost, activeFiles: readonly string[], receipt?: string) {
  const prefix = canonical(host.dir) + '/';
  const targets = new Set<string>();
  for (const file of activeFiles) {
    const normalized = canonical(file);
    const name = normalized.slice(prefix.length).split('/')[0];
    if (!normalized.startsWith(prefix) || !name || name === '.' || name === '..') throw new Error('ui.mods.unsafe');
    targets.add(prefix + name);
  }
  if (host.registryFile) targets.add(canonical(host.registryFile));
  if (receipt) targets.add(canonical(receipt));
  return targets;
}

function address(game: string, slot: number) {
  const name = 'indiedeck-mod-' + game + '-' + slot;
  if (process.platform === 'win32') return '\\\\.\\pipe\\' + name;
  if (process.platform === 'linux') return '\0' + name;
  return path.join(os.tmpdir(), name);
}

async function acquire(name: string) {
  // Only the local IPC name is used. Do not bind a TCP port, read a request
  // or expose a game path. Windows pipes and Linux abstract sockets vanish
  // when the worker exits, including after abrupt termination.
  const server = createServer({ pauseOnConnect: true }, socket => socket.destroy());
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen({ path: name, exclusive: true }, () => {
      server.off('error', reject);
      resolve();
    });
  }).catch(() => { throw busy(); });
  return server;
}

async function close(server: Server) {
  if (server.listening) await new Promise<void>(resolve => server.close(() => resolve()));
}

/** No waiting or takeover. Scope starts after user approval and outlives
 * transaction rollback. Limit handles even for ZIPs with 10,000 entries.
 * A slot collision may require a retry but cannot let two writers through. */
export async function claimModWrites(root: string, targets: ReadonlySet<string>) {
  const stat = await fs.lstat(root, { bigint: true });
  if (!stat.isDirectory() || stat.isSymbolicLink() || !targets.size) throw new Error('ui.mods.unsafe');
  const id = stat.ino ? String(stat.dev) + '/' + stat.ino : canonical(await fs.realpath(root));
  const game = digest(id).slice(0, 32);
  const slots = new Set([...targets].map(name => parseInt(digest(canonical(name)).slice(0, 4), 16) % 512));
  const servers: Server[] = [];
  let lost = false;
  const release = async () => {
    lost = true;
    await Promise.all(servers.splice(0).map(close));
  };
  const check = () => {
    if (lost || servers.length !== slots.size || servers.some(server => !server.listening)) throw busy();
  };
  try {
    for (const slot of [...slots].sort((a, b) => a - b)) {
      const server = await acquire(address(game, slot));
      server.on('error', () => { lost = true; });
      servers.push(server);
    }
    check();
    return { check, release };
  } catch (error) {
    await release();
    throw error;
  }
}
