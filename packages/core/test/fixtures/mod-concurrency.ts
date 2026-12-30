import assert from 'node:assert/strict';
import { once } from 'node:events';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { planConfigChanges, readGameConfig, writeGameConfig } from '../../src/config/index.ts';
import { pendingGameOperation } from '../../src/install/pending-operation.ts';
import { installModFromFile, setModEnabled } from '../../src/mods/index.ts';
import { loadRegistry } from '../../src/registry/index.ts';
import type { GameProfile } from '../../src/types.ts';

export const hosts = {
  bepinex5: {
    dir: 'BepInEx/plugins', variant: 'bepinex', ini: 'BepInEx/config/AutoTranslatorConfig.ini',
    plugin: 'BepInEx/plugins/XUnity.AutoTranslator/XUnity.AutoTranslator.Plugin.Core.dll',
  },
  melonloader: {
    dir: 'Mods', variant: 'melonmod', ini: 'AutoTranslator/Config.ini',
    plugin: 'Mods/XUnity.AutoTranslator.Plugin.MelonMod.dll',
  },
};
export const ini = '[General]\r\nLanguage=en\r\n; keep\r\n[Migrations]\r\nTag=5.6.1\r\n';
export const translator = 'xunity-autotranslator';
export type Host = keyof typeof hosts;
export const interrupted = 86;
export const stagingName = /^\.indiedeck-restore-[0-9a-f-]{36}\.tmp$/;
export const receiptStageName = /^\.indiedeck-receipt-[0-9a-f-]{36}\.tmp$/;
export type Gate = 'approved' | 'opened' | 'write' | 'renamed' | 'publish' | 'emptyReceipt' | 'published' | 'saving' |
  'receiptOpened' | 'receiptPartial' | 'receiptReady' | 'receiptLinked' | 'receiptRetired';
export type Job = {
  loader: Host; actor: 'left' | 'right'; game: 'one' | 'two'; name: 'Paper' | 'Cloth';
  action: 'install' | 'enable' | 'save' | 'restore' | 'finish' | 'finalize'; pause?: Exclude<Gate, 'approved' | 'saving'>;
  alias?: 'Another';
};
export type Reply = { phase: Gate } | { phase: 'done'; ok: true; backup?: string } |
  { phase: 'done'; ok: false; issue: string; rollback?: string };

export function layout(root: string, job: Job) {
  const host = hosts[job.loader];
  const game = path.join(root, job.game);
  const file = job.name + '.dll';
  const output = host.dir + '/' + file;
  const profile: GameProfile = {
    path: game, name: job.game, engineId: 'unity', engineName: 'Unity',
    confidence: 100, alternatives: [], arch: 'x64', captures: {}, notes: [], scannedAt: new Date(0).toISOString(),
    installedLoaders: [{ loaderId: job.loader, markers: [host.dir] }],
    installedTranslators: [{ translatorId: translator, variantId: host.variant, markers: [host.plugin] }],
    installedFontBundles: [],
  };
  return {
    game, profile, output, source: path.join(root, job.actor, file), home: path.join(root, job.actor, 'home'),
    ini: path.join(game, host.ini), target: path.join(game, output),
    receipt: path.join(game, '.indiedeck/receipts/mod-' + (job.alias ?? job.name) + '.json'),
  };
}

async function pause(phase: Gate) {
  const reply = once(process, 'message', { signal: AbortSignal.timeout(20_000) });
  process.send!({ phase });
  const [command] = await reply;
  if (command === 'interrupt' && phase !== 'approved' && phase !== 'saving') process.exit(interrupted);
  assert.equal(command, 'continue');
}

async function run(job: Job): Promise<Reply> {
  const root = process.cwd();
  assert.ok(process.send);
  assert.equal(path.dirname(root), path.resolve(os.tmpdir()));
  assert.match(path.basename(root), /^indiedeck-mod-pair-[a-zA-Z0-9]+$/);
  assert.equal(await fs.readFile(path.join(root, '.owner'), 'utf8'), String(process.ppid));
  assert.ok(Object.hasOwn(hosts, job.loader));
  assert.ok(['left', 'right'].includes(job.actor) && ['one', 'two'].includes(job.game));
  assert.ok(['Paper', 'Cloth'].includes(job.name));
  assert.ok(!job.alias || job.alias === 'Another');
  const files = layout(root, job);
  assert.equal(process.env.INDIEDECK_HOME, files.home);
  for (const dir of [root, files.home, files.game]) assert.equal(path.relative(dir, await fs.realpath(dir)), '');
  const reg = loadRegistry();
  const { profile, game } = files;
  const { open, rename, link, unlink } = fs;
  let held = false, synced = false, renamed = false;
  let receiptStage: string | undefined;
  let receiptSynced = false;
  const isReceiptStage = (file: unknown): file is string => typeof file === 'string' &&
    path.dirname(file) === path.dirname(files.receipt) && receiptStageName.test(path.basename(file));
  const publishing = job.action === 'install' || job.action === 'restore';
  let staging: string | undefined;
  const hold = async (phase: Gate) => {
    assert.ok(!held);
    held = true;
    await pause(phase);
  };
  fs.open = async (file, flags, ...rest) => {
    if (flags === 'wx' && file === files.receipt) assert.fail('the canonical receipt was opened before publication');
    const creating = flags === 'wx' && isReceiptStage(file);
    if (creating && job.pause === 'publish') await hold('publish');
    if (creating && job.pause === 'emptyReceipt') {
      // Simulate a competing or older writer. Only the fixture creates
      // an empty canonical record. The actual installer must leave it alone.
      const foreign = await open(files.receipt, 'wx');
      await foreign.close();
      await hold('emptyReceipt');
    }
    const handle = await open(file, flags, ...rest);
    if (creating) {
      assert.equal(receiptStage, undefined);
      receiptStage = file;
      const sync = handle.sync.bind(handle);
      handle.sync = async () => { await sync(); receiptSynced = true; };
      if (job.pause === 'receiptOpened') await hold('receiptOpened');
      if (job.pause === 'receiptPartial') {
        const write = handle.writeFile.bind(handle);
        handle.writeFile = async (data, options) => {
          assert.ok(Buffer.isBuffer(data));
          assert.ok(data.length > 25);
          await write(data.subarray(0, 25), options);
          await hold('receiptPartial');
          await write(data.subarray(25), options);
        };
      }
    }
    if (publishing && flags === 'wx' && typeof file === 'string' &&
        path.dirname(file) === path.dirname(files.target) && stagingName.test(path.basename(file))) {
      assert.equal(staging, undefined);
      staging = file;
      const sync = handle.sync.bind(handle);
      handle.sync = async () => { await sync(); synced = true; };
      if (job.pause === 'opened') await hold('opened');
    }
    if (!held && job.action === 'save' && file === files.ini && flags === 'r+') {
      assert.equal(await pendingGameOperation(game), 'saving');
      await hold('saving');
    }
    return handle;
  };
  fs.link = async (from, to) => {
    if (to !== files.receipt) return link(from, to);
    assert.equal(from, receiptStage);
    assert.ok(receiptSynced, 'the receipt must be synced before publication');
    if (job.pause === 'receiptReady') await hold('receiptReady');
    await link(from, to);
    if (job.pause === 'receiptLinked') await hold('receiptLinked');
  };
  fs.unlink = async file => {
    await unlink(file);
    if (!isReceiptStage(file)) return;
    if (job.pause === 'published') {
      assert.equal(file, receiptStage);
      await hold('published');
    }
    if (job.pause === 'receiptRetired') {
      assert.equal(job.action, 'finalize');
      await hold('receiptRetired');
    }
  };
  fs.rename = async (from, to) => {
    if (!publishing || to !== files.target) return rename(from, to);
    assert.equal(from, staging);
    assert.ok(synced, 'the replacement must be synced before publication');
    if (job.pause === 'write') await hold('write');
    await rename(from, to);
    renamed = true;
    if (job.pause === 'renamed') await hold('renamed');
  };
  try {
    if (job.action === 'save') {
      const config = await readGameConfig(reg, reg.configSchemas, profile, translator);
      assert.equal(config.location.path, hosts[job.loader].ini);
      const plan = planConfigChanges(reg.configSchemas.get(translator)!, config, [{ id: 'xunity.targetLanguage', value: 'ko' }]);
      assert.ok(plan.valid && plan.changes.length === 1);
      const saved = await writeGameConfig(profile, config, plan, { recoveryHome: files.home });
      assert.ok(held && saved.backup && !saved.recoveryPending);
      return { phase: 'done', ok: true, backup: saved.backup };
    }
    let approved = false;
    const approve = async () => {
      assert.ok(!approved);
      approved = true;
      await pause('approved');
      return true;
    };
    if (job.action === 'restore' || job.action === 'finish' || job.action === 'finalize') {
      const { reviewModInstallations, resolveModInstallation } = await import('../../src/mods/installations.ts');
      const { items } = await reviewModInstallations(game, files.home);
      assert.equal(items.length, 1);
      const item = items[0]!;
      assert.equal(item.file, files.output);
      assert.ok(item.actions.includes(job.action));
      await approve();
      await resolveModInstallation(game, item.revision, job.action, {
        home: files.home, scanSource: async source => {
          assert.equal(source, path.join(game, item.backup));
        },
      });
    } else if (job.action === 'enable') {
      await setModEnabled(reg, profile, job.name, true, { loaderId: job.loader, beforeEnable: async () => { await approve(); } });
    } else {
      const installed = await installModFromFile(reg, profile, files.source, {
        loaderId: job.loader, ...(job.alias && { name: job.alias }), confirmOverwrites: async paths => {
          assert.deepEqual(paths, [files.output]);
          return approve();
        },
      });
      assert.ok(renamed, 'overwriting an existing DLL requires atomic publication');
      assert.equal(installed.receipt?.componentId, job.alias ?? job.name);
    }
    assert.ok(approved && (!job.pause || held));
    return { phase: 'done', ok: true };
  } catch (error) {
    const err = error as Error & { code?: string; rollbackResult?: { status: string } };
    if (err.code !== 'saving' && !/^ui\.mods\.(busy|stale|claimed|record|installPending)$/.test(err.message)) throw error;
    return { phase: 'done', ok: false, issue: err.code ?? err.message,
      ...(err.rollbackResult && { rollback: err.rollbackResult.status }) };
  } finally { Object.assign(fs, { open, rename, link, unlink }); }
}

if (process.argv[2] === '--mod-pair') {
  globalThis.fetch = async () => { throw new Error('Offline fixtures only'); };
  const [job] = await once(process, 'message', { signal: AbortSignal.timeout(20_000) });
  const answer = await run(job);
  process.send!(answer, () => process.disconnect());
}
