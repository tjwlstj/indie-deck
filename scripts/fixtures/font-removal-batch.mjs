// Isolated Unity fixtures. The translator creates its actual host INI first.
// A separate font install owns the later edit, not the plugin or translation.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

const font = 'arialuni_sdf_u2021';
const translator = 'xunity-autotranslator';
const mod = 'Previous';
const modFile = 'Mods/Previous.dll';
const original = '[Language]\nLanguage=ko\n[Behaviour]\n; fixture-private-original\n';
const overlay = original + 'FallbackFontTextMeshPro=' + font + '\n';
const changed = overlay + '; fixture-private-user\n';
const digest = value => createHash('sha256').update(value).digest('hex');
const create = (name, value) => ({ path: name, operation: 'create', sha256: digest(value) });
const receipt = (kind, id) => '.indiedeck/receipts/' + kind + '-' + id + '.json';
const row = (id, values) => ({ receipt: id, removed: [], restored: [], missing: [], keptModified: [], ...values });

async function scoped(game) {
  const root = path.basename(game) === 'TwinPlugins' ? path.dirname(path.dirname(game)) : path.dirname(game);
  assert.equal(path.dirname(root), path.resolve(os.tmpdir()));
  assert.match(path.basename(root), /^indiedeck-mod-target-[a-zA-Z0-9]+$/);
  assert.match(path.relative(root, game).split(path.sep).join('/'), /^(games\/TwinPlugins|overlay-(ko|en)-[a-z-]+)$/);
  assert.equal(await fs.realpath(game), game);
  return root;
}

function layout(variant) {
  assert.ok(['melonmod', 'bepinex'].includes(variant));
  const melon = variant === 'melonmod';
  const ini = melon ? 'AutoTranslator/Config.ini' : 'BepInEx/config/AutoTranslatorConfig.ini';
  return {
    variant, ini, font, translator, backup: '.indiedeck/backups/font-overlay/' + ini,
    fontReceipt: receipt('font', font), loader: melon ? 'melonloader' : 'bepinex5',
    loaderFile: melon ? 'MelonLoader/net35/MelonLoader.dll' : 'BepInEx/core/BepInEx.dll',
    plugin: melon ? 'Mods/XUnity.AutoTranslator.Plugin.MelonMod.dll' : 'BepInEx/plugins/XUnity.AutoTranslator.Plugin.BepInEx.dll',
    translation: (melon ? 'AutoTranslator' : 'BepInEx') + '/Translation/ko/Text/Existing.txt',
  };
}

export async function prepareOverlay(game, variant, scenario, withMod) {
  await scoped(game);
  const { writeReceipt } = await import('../../packages/core/dist/install/apply.js');
  const fixture = { ...layout(variant), withMod };
  const { ini, backup, loader, loaderFile, plugin, translation } = fixture;
  const file = name => path.join(game, name);
  const put = async (name, bytes) => {
    await fs.mkdir(path.dirname(file(name)), { recursive: true });
    assert.equal(await fs.realpath(path.dirname(file(name))), path.dirname(file(name)));
    await fs.writeFile(file(name), bytes, { flag: 'wx' });
  };
  const record = (kind, componentId, entries, version, second) => writeReceipt(game, {
    kind, componentId, entries, version, installedAt: '2026-01-01T00:00:0' + second + '.000Z',
    ...(['font', 'translator'].includes(kind) ? { variantId: variant } : {}),
  });
  await put(translation, 'fixture-private-translation');
  await put('arialuni_sdf_u2019', 'external font');
  await put('Saves/slot.sav', 'fixture-private-save');
  await put(path.posix.dirname(ini) + '/unmanaged.ini', 'fixture-private-user');
  await put(path.posix.dirname(loaderFile) + '/unmanaged.ini', 'fixture-private-loader');
  assert.equal(await fs.realpath(file(loaderFile)), file(loaderFile));
  await record('loader', loader, [create(loaderFile, await fs.readFile(file(loaderFile)))], 'local', 1);
  await put(plugin, 'plugin');
  await put(ini, original);
  await record('translator', translator, [create(plugin, 'plugin'), create(ini, original)], '5.6.1', 2);
  await put(backup, await fs.readFile(file(ini)));
  await put(font, 'bundle');
  await fs.writeFile(file(ini), overlay);
  await record('font', font, [
    { path: ini, operation: 'modify', sha256: digest(overlay), backup, backupSha256: digest(original) },
    create(font, 'bundle'),
  ], '5.5.0', 3);
  if (withMod) {
    await put(modFile, 'previous');
    await record('mod', mod, [create(modFile, 'previous')], 'local', 4);
  }
  if (scenario === 'changed') await fs.writeFile(file(ini), changed);
  if (scenario === 'backup') await fs.unlink(file(backup));
  return fixture;
}

export function overlayPlan({ withMod, loader, loaderFile, ini, plugin }, retry = false) {
  return [
    ...(withMod && !retry ? [row(mod, { removed: [modFile] })] : []),
    row(font, { restored: [ini], ...(retry ? { missing: [font] } : { removed: [font] }) }),
    row(loader, { removed: [loaderFile] }), row(translator, { removed: [ini, plugin] }),
  ];
}

export function overlayStop({ withMod, loader, ini, backup }, reason) {
  const execution = reason === 'failed';
  const prior = withMod && execution;
  const results = [
    ...(prior ? [row(mod, { removed: [modFile] })] : []),
    row(font, { receiptRetained: true, ...(execution ? { removed: [font] } : {}),
      ...(reason === 'changed' ? { keptModified: [ini] } : {}),
      ...(reason === 'backup' ? { missing: [backup] } : { preservedBackups: [backup] }) }),
  ];
  const ref = (kind, componentId) => ({ kind, componentId });
  const stop = {
    phase: execution ? 'execution' : 'preflight', reason, item: ref('font', font), completed: Number(prior),
    untouched: [...(withMod && !prior ? [ref('mod', mod)] : []), ref('loader', loader), ref('translator', translator)],
  };
  return { results, stop };
}

export function overlayNotice(fixture, labels, reason) {
  const copy = labels.removalBatch;
  const { stop } = overlayStop(fixture, reason);
  const fields = {
    changed: { keptModified: fixture.ini, preservedBackups: fixture.backup },
    backup: { missingBackup: fixture.backup },
    stale: { preservedBackups: fixture.backup },
    failed: { removed: font, preservedBackups: fixture.backup },
  }[reason];
  const lines = {
    title: copy.stopped + ' · ' + copy[stop.phase],
    completed: copy.completed.replace('{count}', String(stop.completed)) + (stop.completed ? ' — "Previous"' : ''),
    blocked: copy.blocked + ' — font "' + font + '"',
    untouched: copy.untouched.replace('{count}', String(stop.untouched.length)) + ' — ' +
      stop.untouched.map(ref => ref.kind + ' "' + ref.componentId + '"').join(', '),
    message: copy.reason[reason] + (stop.completed ? ' ' + labels.modRemovalPrior : ''),
  };
  const files = Object.entries(fields).map(([key, value]) => ({
    key, value, label: copy.files[key].replace('{count}', '1'),
  }));
  return { lines, files, partial: reason === 'failed' ? copy.partial : null };
}

export function assertOverlayChanges(fixture, before, after, stage) {
  assert.ok(['complete', 'partial', 'retry'].includes(stage));
  const { withMod, loader, loaderFile, ini, plugin, fontReceipt } = fixture;
  const removed = stage === 'retry' ? [] : [font];
  const parents = ['', '.indiedeck', '.indiedeck/receipts', path.posix.dirname(ini)];
  if (withMod && stage !== 'retry') {
    removed.push(modFile, receipt('mod', mod));
    parents.push('Mods', 'mod-removals');
  }
  if (stage !== 'partial') {
    removed.push(ini, plugin, loaderFile, fontReceipt, receipt('translator', translator),
      receipt('loader', loader), '.indiedeck/receipts');
    parents.push(path.posix.dirname(loaderFile), path.posix.dirname(plugin));
  }
  const mutable = new Set(parents.map(name => name ? path.normalize(name) : ''));
  const gone = new Set(removed.map(path.normalize));
  const stable = rows => rows.map(item => mutable.has(item[0]) ? item.slice(0, 2) : item);
  const remaining = before[0].filter(([name]) => !gone.has(name));
  assert.equal(before[0].length - remaining.length, gone.size);
  assert.deepEqual(stable(after[0]), stable(remaining));
  assert.deepEqual(stable(after[1]), stable(before[1]));
}

// Deny exactly one publishing rename after removing the bundle. The original
// backup and all unattempted components must still be present on the retry.
export async function denyIni(game, variant, parentPid) {
  const root = await scoped(game);
  const cli = path.basename(game) !== 'TwinPlugins';
  if (cli) {
    assert.equal(process.ppid, parentPid);
    assert.equal(process.cwd(), root);
    assert.equal(process.env.INDIEDECK_HOME, path.join(root, 'profile'));
    assert.match(path.basename(game), /^overlay-(ko|en)-deny(-text)?$/);
  }
  const { ini, backup, plugin, loaderFile } = layout(variant);
  const target = path.join(game, ini);
  assert.equal(await fs.realpath(target), target);
  const rename = fs.rename;
  let hits = 0, failed;
  fs.rename = async (src, dest) => {
    if (dest !== target) return rename(src, dest);
    hits++;
    try {
      assert.equal(path.dirname(src), path.dirname(target));
      assert.match(path.basename(src), /^\.indiedeck-restore-[a-f0-9-]{36}\.tmp$/);
      assert.equal(await fs.readFile(src, 'utf8'), original);
      assert.equal(await fs.readFile(target, 'utf8'), overlay);
      assert.equal(await fs.readFile(path.join(game, backup), 'utf8'), original);
      for (const name of [modFile, receipt('mod', mod), font]) {
        await assert.rejects(fs.lstat(path.join(game, name)), { code: 'ENOENT' });
      }
      for (const name of [plugin, loaderFile]) assert.ok((await fs.lstat(path.join(game, name))).isFile());
    } catch (error) {
      failed = error;
      throw error;
    }
    throw Object.assign(Error('fixture-private'), { code: 'EACCES' });
  };
  if (cli) process.on('exit', () => { if (hits !== 1 || failed) process.exitCode = 85; });
  return () => {
    fs.rename = rename;
    if (failed) throw failed;
    assert.equal(hits, 1);
  };
}
