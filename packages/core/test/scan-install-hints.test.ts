import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { findInstalledGameHints } from '../../desktop/src/scan-install-hints.ts';

async function fixture(t: TestContext) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'indiedeck-installed-hints-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const folder = async (...parts: string[]) => {
    const target = path.join(dir, ...parts);
    await fs.mkdir(target, { recursive: true });
    return target;
  };
  const write = async (file: string, text: string | Buffer) => {
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, text);
  };
  return { dir, folder, write };
}

const acf = (id: string, folder: string, flags = '4') =>
  '"AppState" { "appid" "' + id + '" "installdir" "' + folder + '" "StateFlags" "' + flags + '" }';
const escaped = (value: string) => value.replace(/\\/g, '\\\\');

test('Steam reads default, relocated and old-style libraries without admitting out-of-root or incomplete installs', async t => {
  const { dir, folder, write } = await fixture(t);
  const root = await folder('games');
  const client = await folder('games', 'Steam');
  const moved = await folder('games', 'custom location');
  const legacy = await folder('games', 'legacy location');
  const outside = await folder('games-other');
  const vdf = '"LibraryFolders" { // config\n"0" { "path" "' + escaped(client) + '" } ' +
    '"1" { "path" "' + escaped(moved) + '" "apps" { "20" "4096" } } "2" "' + escaped(legacy) + '" ' +
    '"3" { "path" "' + escaped(outside) + '" } }';
  await write(path.join(client, 'config', 'libraryfolders.vdf'), vdf);
  const expected: string[] = [];
  for (const [id, library] of [['10', client], ['20', moved], ['30', legacy], ['40', outside]] as const) {
    const game = await folder(path.relative(dir, library), 'steamapps', 'common', '게임 ' + id);
    await write(path.join(library, 'steamapps', 'appmanifest_' + id + '.acf'), acf(id, path.basename(game)));
    if (library !== outside) expected.push(game);
  }
  const apps = path.join(moved, 'steamapps');
  await folder(path.relative(dir, apps), 'common', 'ignore');
  await write(path.join(apps, 'appmanifest_21.acf'), acf('21', 'ignore', '1'));
  await write(path.join(apps, 'appmanifest_22.acf'), acf('99', 'ignore'));
  await write(path.join(apps, 'appmanifest_23.acf'), acf('23', '..'));
  await write(path.join(apps, 'appmanifest_24.acf'), acf('24', 'missing'));
  await write(path.join(apps, 'appmanifest_25.acf'), '"AppState" { "appid" "25" "StateFlags" "4" "nested" { "installdir" "ignore" } }');
  const sources = { steamClients: [client], heroicGogIndex: path.join(dir, 'invalid.json') };
  await write(sources.heroicGogIndex, '{');
  assert.deepEqual((await findInstalledGameHints([root], { sources })).sort(), expected.sort());
  const one = expected.find(p => p.includes('legacy location'))!;
  assert.deepEqual(await findInstalledGameHints([one], { sources }), [one]);
  assert.deepEqual(await findInstalledGameHints([root], { sources, signal: AbortSignal.abort() }), []);
});

test('Epic, GOG (Heroic and offline) and itch receipts produce unique scoped candidates; a bad source is isolated', async t => {
  const { dir, folder, write } = await fixture(t);
  const root = await folder('registered');
  const epic = await folder('private-index', 'Epic');
  const heroic = path.join(dir, 'private-index', 'installed.json');
  const itch = await folder('registered', 'itch apps');
  const gog = await folder('registered', 'GOG Games');
  const matchedGog = await folder('registered', 'GOG Games', 'offline');
  const matchedItch = await folder('registered', 'itch apps', 'real');
  const fromEpic = await folder('registered', 'nested', 'epic');
  const fromGog = await folder('registered', 'nested', 'gog');
  const ignored = await folder('registered', 'not a game');
  const outside = await folder('registered-other', 'outside');
  const item = (location: string, extra = {}) => JSON.stringify({ AppName: 'base', LaunchExecutable: 'Game.exe', InstallLocation: location, ...extra });
  await write(path.join(epic, 'real.item'), item(fromEpic));
  await write(path.join(epic, 'duplicate.item'), item(fromEpic));
  await write(path.join(epic, 'dlc.item'), item(ignored, { MainGameAppName: 'different' }));
  await write(path.join(epic, 'partial.item'), item(ignored, { bIsIncompleteInstall: true }));
  await write(path.join(epic, 'outside.item'), item(outside));
  await write(path.join(epic, 'bad.item'), '{' );
  await write(path.join(epic, 'big.item'), item(ignored, { padding: ' '.repeat(256 * 1024) }));
  await write(heroic, JSON.stringify({ installed: [
    { appName: '1000', install_path: fromGog }, { appName: '1001', install_path: ignored, is_dlc: true },
    { appName: '1002', install_path: outside }, { appName: '1003', install_path: fromEpic }, null,
  ] }));
  await write(path.join(matchedGog, 'goggame-1004.info'), '{"gameId":"1004","rootGameId":"1004"}');
  await write(path.join(gog, 'dlc', 'goggame-1005.info'), '{"gameId":"1005","rootGameId":"1004"}');
  await write(path.join(matchedItch, '.itch', 'receipt.json.gz'), Buffer.from([31, 139, 8]));
  await write(path.join(itch, 'downloads', '.itch', 'receipt.json.gz'), Buffer.from([31, 139, 8]));
  await folder('registered', 'itch apps', 'missing receipt');
  const sources = { epicManifests: epic, heroicGogIndex: heroic, itchLocations: [itch], gogLocations: [gog] };
  assert.deepEqual((await findInstalledGameHints([root], { sources })).sort(), [fromEpic, fromGog, matchedItch, matchedGog].sort());
  assert.deepEqual(await findInstalledGameHints([itch], { sources: {} }), [matchedItch]);
  assert.deepEqual(await findInstalledGameHints([gog], { sources: {} }), [matchedGog]);
});

test('junctions in metadata directories and game paths never add games from another location', async t => {
  const { folder, write } = await fixture(t);
  const root = await folder('registered');
  const outside = await folder('outside');
  const inside = await folder('registered', 'legit');
  const fake = await folder('outside', 'fake');
  const link = path.join(root, 'linked');
  try { await fs.symlink(outside, link, process.platform === 'win32' ? 'junction' : 'dir'); }
  catch (error) {
    if (['EPERM', 'EACCES', 'ENOTSUP'].includes((error as NodeJS.ErrnoException).code ?? '')) {
      t.skip('Directory links are unavailable'); return;
    }
    throw error;
  }
  const epic = await folder('outside', 'epic');
  const item = (location: string) => JSON.stringify({ AppName: 'game', LaunchExecutable: 'Game.exe', InstallLocation: location });
  await write(path.join(epic, 'good.item'), item(inside));
  await write(path.join(epic, 'linked.item'), item(path.join(link, path.basename(fake))));
  assert.deepEqual(await findInstalledGameHints([root], { sources: { epicManifests: path.join(link, 'epic') } }), []);
  assert.deepEqual(await findInstalledGameHints([root], { sources: { epicManifests: epic } }), [inside]);
});
