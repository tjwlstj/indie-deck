import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { after, test } from 'node:test';
import { pendingConfigFile, xunityLayouts } from '../src/config/xunity-paths.ts';
import { readReceipts, receiptStoragePath, writeReceipt } from '../src/install/apply.ts';
import { removalMarker } from '../src/install/mod-removal-record.ts';
import { prepareRemovalBatch, type RemovalBatchResult } from '../src/install/removal-batch.ts';
import { switchMarker } from '../src/mods/switch-guard.ts';
import type { InstallReceipt, ReceiptEntry } from '../src/types.ts';
import { cleanupFixtures, fixtureRoot, makeGame, sha256 } from './fixtures.ts';

const previousHome = process.env.INDIEDECK_HOME;
const fallback = path.join(fixtureRoot(), 'isolated-fallback');
process.env.INDIEDECK_HOME = fallback;
after(() => {
  if (previousHome === undefined) delete process.env.INDIEDECK_HOME;
  else process.env.INDIEDECK_HOME = previousHome;
  cleanupFixtures();
});

const mod = { kind: 'mod', componentId: 'First' } as const;
const font = { kind: 'font', componentId: 'arialuni_sdf_u2021' } as const;
const loader = { kind: 'loader', componentId: 'Loader' } as const;
const translator = { kind: 'translator', componentId: 'xunity-autotranslator' } as const;
const ordinary = [font, loader, translator];
const bundle = font.componentId, plugin = 'Plugins/XUnity.AutoTranslator.Plugin.Core.dll';
const modFile = 'Mods/First.dll', loaderFile = 'winhttp.dll';
const sentinel = 'synthetic-fixture-content-not-for-reports';
const original = '[Language]\r\nLanguage=ko\r\n; ' + sentinel + '\r\n[Behaviour]\r\n';
const installed = original + 'FallbackFontTextMeshPro=' + bundle + '\r\n';
const markers = [['pending', removalMarker], ['saving', pendingConfigFile], ['switch', switchMarker]] as const;
const preserved = {
  'Game.exe': 'game', 'Saves/slot': 'save', 'Mods/Unmanaged.dll': 'unmanaged',
  'Translation/ko/Text/manual.txt': 'user', 'settings.ini': 'private',
};
const create = (file: string, content: string): ReceiptEntry => ({
  operation: 'create', path: file, sha256: sha256(content),
});

// Check directory timestamps too. A preview or blocked approval must never
// create a temporary file and then hide that write by cleaning up afterwards.
function snapshot(file: string): unknown {
  const info = fs.lstatSync(file, { bigint: true });
  const data = info.isSymbolicLink() ? fs.readlinkSync(file) : info.isDirectory()
    ? fs.readdirSync(file).sort().map(name => [name, snapshot(path.join(file, name))])
    : fs.readFileSync(file);
  return [info.dev, info.ino, info.nlink, info.mtimeNs, info.ctimeNs, data];
}

async function setup(name: string, options: {
  variant?: string; withMod?: boolean; legacy?: boolean; unowned?: boolean; config?: string;
} = {}) {
  const variantId = options.variant ?? 'bepinex';
  const config = options.config ?? xunityLayouts.find(row => row.variants.includes(variantId))!.config;
  const backup = '.indiedeck/backups/overlay/' + config;
  const scope = makeGame('components-' + name, { 'home/user.json': 'private' });
  const recoveryHome = path.join(scope, 'home');
  const root = makeGame('components-' + name + '/game', {
    ...preserved, [plugin]: 'translator', [loaderFile]: 'loader', [config]: installed,
    [bundle]: 'atlas', [backup]: original, ...(options.withMod ? { [modFile]: 'first' } : {}),
  });
  const file = (rel: string) => path.join(root, rel);
  const receipt = (item: Pick<InstallReceipt, 'kind' | 'componentId'>) => receiptStoragePath(root, item);
  const save = (record: InstallReceipt) => fs.writeFileSync(receipt(record), JSON.stringify(record));
  const xunity = await writeReceipt(root, { ...translator, version: '5.6.1', variantId,
    entries: [create(plugin, 'translator'), create(config, original)] });
  xunity.installedAt = '2025-01-01T00:00:00.000Z';
  save(xunity);
  const overlay: ReceiptEntry = { operation: 'modify', path: config, backup, sha256: sha256(installed) };
  if (!options.legacy) overlay.backupSha256 = sha256(original);
  const atlas = await writeReceipt(root, { ...font, version: 'local', variantId,
    entries: options.unowned ? [overlay] : [create(bundle, 'atlas'), overlay] });
  atlas.installedAt = '2025-01-02T00:00:00.000Z';
  save(atlas);
  const host = await writeReceipt(root, { ...loader, version: 'local', entries: [create(loaderFile, 'loader')] });
  if (options.withMod) await writeReceipt(root, { ...mod, version: 'local', entries: [create(modFile, 'first')] });
  const prepare = (component?: string) => prepareRemovalBatch(root, ['Game.exe'], { recoveryHome, component });
  const guard = [...Object.keys(preserved).map(file), path.join(recoveryHome, 'user.json')];
  const before = guard.map(snapshot);
  function checkPreserved() {
    assert.deepEqual(guard.map(snapshot), before);
    assert.equal(fs.existsSync(fallback), false);
  }
  return { root, scope, file, receipt, save, prepare, config, backup, atlas, xunity, host, checkPreserved };
}

type Game = Awaited<ReturnType<typeof setup>>;
type Stop = NonNullable<RemovalBatchResult['stop']>;

function checkReport(report: RemovalBatchResult) {
  assert.equal(JSON.stringify(report).includes(sentinel), false, 'INI contents must stay out of reports');
}

async function blocked(g: Game, reason: Stop['reason'], item: Stop['item'] = font) {
  const before = snapshot(g.scope);
  for (const dryRun of [true, false]) {
    const batch = await g.prepare();
    const steps: string[] = [];
    const result = await batch.run({ dryRun, onStep: row => { steps.push(row.componentId); } });
    assert.deepEqual(steps, []);
    assert.equal(result.stop?.phase, 'preflight');
    assert.equal(result.stop?.completed, 0);
    assert.equal(result.stop?.reason, reason);
    assert.deepEqual(result.stop?.item, item);
    assert.deepEqual(result.stop?.untouched, batch.selected.filter(row => row.componentId !== item.componentId));
    if (!markers.some(([key]) => key === reason)) {
      assert.equal(result.results.length, 1);
      const held = result.results[0]!;
      assert.equal(held.receipt, item.componentId);
      assert.equal(held.receiptRetained, true);
      assert.deepEqual([held.removed, held.restored], [[], []]);
      // An ownership dispute is not evidence that the user's files changed.
      if (reason === 'ownership') assert.deepEqual([held.missing, held.keptModified], [[], []]);
      else assert.ok(held.missing.length + held.keptModified.length);
    }
    checkReport(result);
    await assert.rejects(batch.run(), { message: 'ui.mods.stale' });
    assert.deepEqual(snapshot(g.scope), before);
  }
  g.checkPreserved();
}

for (const variant of xunityLayouts.flatMap(layout => layout.variants)) {
  for (const legacy of [false, true]) {
    const title = variant + (legacy ? '-legacy' : '-verified');
    test('shared INI preview predicts actual font, loader and translator removal / ' + title, async () => {
      const g = await setup(title, { variant, legacy });
      const before = snapshot(g.scope), kept = snapshot(g.file(g.backup));
      const batch = await g.prepare();
      assert.deepEqual(batch.selected, ordinary);
      assert.equal(JSON.stringify(batch).includes(sentinel), false);
      const preview = await batch.run({ dryRun: true });
      assert.deepEqual(snapshot(g.scope), before);
      assert.equal(preview.stop, undefined);
      checkReport(preview);
      assert.deepEqual(preview.results.map(row => row.receipt), ordinary.map(row => row.componentId));
      assert.deepEqual(preview.results[0]!.restored, [g.config]);
      assert.deepEqual(preview.results[0]!.removed, [bundle]);
      assert.deepEqual(preview.results[2]!.removed, [g.config, plugin]);
      const steps: string[] = [];
      const actual = await (await g.prepare()).run({ onStep: (row, index) => {
        steps.push(row.kind);
        if (index === 1) assert.equal(fs.readFileSync(g.file(g.config), 'utf8'), original);
      } });
      assert.deepEqual(steps, ['font', 'loader', 'translator']);
      assert.deepEqual(actual, preview);
      assert.deepEqual(await readReceipts(g.root), []);
      for (const name of [bundle, g.config, plugin, loaderFile]) assert.equal(fs.existsSync(g.file(name)), false);
      assert.deepEqual(snapshot(g.file(g.backup)), kept);
      g.checkPreserved();
    });
  }
}

test('a configuration-only font leaves a pre-existing external atlas intact', async () => {
  const g = await setup('unowned', { unowned: true, withMod: true });
  const kept = snapshot(g.file(bundle));
  const preview = await (await g.prepare()).run({ dryRun: true });
  assert.equal(preview.stop, undefined);
  assert.deepEqual(preview.results.map(row => row.receipt), [mod, ...ordinary].map(row => row.componentId));
  assert.deepEqual(await (await g.prepare()).run(), preview);
  assert.deepEqual(snapshot(g.file(bundle)), kept);
  assert.deepEqual(await readReceipts(g.root), []);
  g.checkPreserved();
});

for (const absent of [bundle, loaderFile, plugin]) {
  test('an already absent created file does not block restoring the translator setting / ' + absent, async () => {
    const owner = absent === bundle ? font : absent === loaderFile ? loader : translator;
    const g = await setup('missing-' + owner.kind);
    fs.unlinkSync(g.file(absent));
    const before = snapshot(g.scope);
    const preview = await (await g.prepare()).run({ dryRun: true });
    assert.deepEqual(snapshot(g.scope), before);
    assert.equal(preview.stop, undefined);
    assert.deepEqual(preview.results.find(row => row.receipt === owner.componentId)?.missing, [absent]);
    assert.deepEqual(await (await g.prepare()).run(), preview);
    assert.deepEqual(await readReceipts(g.root), []);
    g.checkPreserved();
  });
}

test('a new file in a previously empty ordinary slot is never treated as an approved deletion', async () => {
  const g = await setup('late-create');
  fs.unlinkSync(g.file(loaderFile));
  const batch = await g.prepare();
  fs.writeFileSync(g.file(loaderFile), 'loader', { flag: 'wx' });
  const before = snapshot(g.scope);
  const result = await batch.run();
  assert.equal(result.stop?.phase, 'preflight');
  assert.equal(result.stop?.completed, 0);
  assert.equal(result.stop?.reason, 'stale');
  assert.deepEqual(result.stop?.item, loader);
  assert.deepEqual(snapshot(g.scope), before);
});

test('a valid font backup digest does not prove ownership of an independently edited predecessor', async () => {
  const g = await setup('edited-predecessor');
  const content = original + '; changed before font installation';
  fs.writeFileSync(g.file(g.backup), content);
  g.atlas.entries[1]!.backupSha256 = sha256(content);
  g.save(g.atlas);
  const before = snapshot(g.scope);
  for (const dryRun of [true, false]) {
    const result = await (await g.prepare()).run({ dryRun });
    assert.equal(result.stop?.phase, 'preflight');
    assert.equal(result.stop?.completed, 0);
    assert.equal(result.stop?.reason, 'backup');
    assert.deepEqual(result.stop?.item, font);
    assert.deepEqual(result.results[0]?.keptModified, [g.backup]);
    assert.deepEqual(snapshot(g.scope), before);
    checkReport(result);
  }
});

for (const fault of ['ini', 'missing ini', 'backup', 'missing backup', 'legacy backup', 'atlas', 'plugin', 'loader'] as const) {
  test('a known ' + fault + ' problem blocks even the first mod before writing', async () => {
    const g = await setup('blocked-' + fault, { withMod: true, legacy: fault === 'legacy backup' });
    switch (fault) {
      case 'ini': fs.appendFileSync(g.file(g.config), '; user settings'); return blocked(g, 'changed');
      case 'missing ini': fs.unlinkSync(g.file(g.config)); return blocked(g, 'missing');
      case 'backup': case 'legacy backup': fs.writeFileSync(g.file(g.backup), 'substitute'); return blocked(g, 'backup');
      case 'missing backup': fs.unlinkSync(g.file(g.backup)); return blocked(g, 'backup');
      case 'atlas': fs.appendFileSync(g.file(bundle), 'edited'); return blocked(g, 'changed');
      case 'plugin': fs.writeFileSync(g.file(plugin), 'outside'); return blocked(g, 'changed', translator);
      case 'loader': fs.writeFileSync(g.file(loaderFile), 'outside'); return blocked(g, 'changed', loader);
    }
  });
}

for (const ambiguity of ['variant', 'time', 'reversed', 'second font', 'extra owner', 'duplicate entry', 'legacy path',
  'other game', 'duplicate id'] as const) {
  test('ambiguous configuration ownership blocks removal / ' + ambiguity, async () => {
    const g = await setup('ambiguous-' + ambiguity, ambiguity === 'legacy path'
      ? { variant: 'ipa', config: 'UserData/AutoTranslatorConfig.ini' } : {});
    switch (ambiguity) {
      case 'variant': g.atlas.variantId = 'melonmod'; break;
      case 'time': g.atlas.installedAt = 'unknown'; break;
      case 'reversed': g.atlas.installedAt = '2024-01-01T00:00:00.000Z'; break;
      case 'second font':
        g.save({ ...g.atlas, id: 'other', componentId: 'other-font', entries: [g.atlas.entries[1]!] });
        break;
      case 'extra owner': g.host.entries.push(create(g.config, installed)); g.save(g.host); break;
      case 'duplicate entry': g.atlas.entries.push({ ...g.atlas.entries[1]! }); break;
      case 'other game': g.atlas.gamePath = path.join(g.scope, 'other-game'); break;
      case 'duplicate id': g.atlas.id = g.xunity.id; break;
    }
    g.save(g.atlas);
    await blocked(g, 'ownership');
  });
}

for (const [name, active, disabled, conflict] of [
  ['loose', 'Mods/First.dll', 'Mods/First.dll.disabled', true],
  ['folder', 'BepInEx/plugins/Pack/First.dll', 'BepInEx/plugins.disabled/Pack/First.dll', true],
  ['separate folder', 'BepInEx/plugins/Pack/First.dll', 'BepInEx/plugins.disabled/Pack/First.dll', false],
] as const) {
  test('loader-only removal respects an unselected disabled mod / ' + name, async () => {
    const g = await setup('alias-' + name);
    const payload = conflict ? disabled : 'BepInEx/plugins.disabled/Pack2/First.dll';
    fs.mkdirSync(path.dirname(g.file(disabled)), { recursive: true });
    fs.writeFileSync(g.file(disabled), 'identical');
    if (!conflict) {
      fs.mkdirSync(path.dirname(g.file(payload)), { recursive: true });
      fs.writeFileSync(g.file(payload), 'identical');
    }
    await writeReceipt(g.root, { ...mod, version: 'local', entries: [create(active, 'identical')] });
    g.host.entries.push(create(payload, 'identical'));
    g.save(g.host);
    const before = snapshot(g.scope), keep = [g.file(disabled), g.receipt(mod)].map(snapshot);
    for (const dryRun of [true, false]) {
      const batch = await g.prepare(loader.componentId);
      assert.deepEqual(batch.selected, [loader]);
      const result = await batch.run({ dryRun });
      if (conflict) {
        assert.deepEqual(result.stop, { phase: 'preflight', reason: 'ownership', item: loader, completed: 0, untouched: [] });
        assert.equal(result.results[0]?.receiptRetained, true);
      } else {
        assert.equal(result.stop, undefined);
        assert.deepEqual(result.results[0]?.removed, [payload, loaderFile]);
      }
      if (conflict || dryRun) assert.deepEqual(snapshot(g.scope), before);
      else assert.equal(fs.existsSync(g.file(payload)), false);
      assert.deepEqual([g.file(disabled), g.receipt(mod)].map(snapshot), keep);
    }
    g.checkPreserved();
  });
}

test('oversized ordinary INI is reported as a limit before a large read or any write', async t => {
  const g = await setup('ini-limit');
  const ini = g.file(g.config);
  fs.truncateSync(ini, 32 * 1024 * 1024 + 1);
  // Do not allocate or hash the oversized fixture in this test.
  const stamp = () => {
    const st = fs.lstatSync(ini, { bigint: true });
    return [st.dev, st.ino, st.size, st.mtimeNs, st.ctimeNs];
  };
  const files = [g.file('.indiedeck'), g.file(bundle), g.file(plugin), g.file(loaderFile)];
  const before = [stamp(), ...files.map(snapshot)];
  let opened = false;
  const open = fsp.open;
  t.mock.method(fsp, 'open', async (...args: Parameters<typeof open>) => {
    if (args[0] === ini) {
      opened = true;
      throw new Error('unexpected oversized INI read');
    }
    return open(...args);
  });
  const result = await (await g.prepare()).run();
  assert.equal(opened, false);
  assert.equal(result.stop?.phase, 'preflight');
  assert.equal(result.stop?.completed, 0);
  assert.equal(result.stop?.reason, 'limit');
  assert.deepEqual(result.stop?.item, font);
  assert.deepEqual([stamp(), ...files.map(snapshot)], before);
  g.checkPreserved();
});

test('an old backup lacking independent evidence never replaces an intact loader', async () => {
  const g = await setup('unproven-original');
  const backup = '.indiedeck/backups/old/winhttp.dll';
  fs.mkdirSync(path.dirname(g.file(backup)), { recursive: true });
  fs.writeFileSync(g.file(backup), 'unknown original');
  g.host.entries = [{ operation: 'modify', path: loaderFile, backup, sha256: sha256('loader') }];
  g.save(g.host);
  const before = snapshot(g.scope);
  for (const dryRun of [true, false]) {
    const result = await (await g.prepare()).run({ dryRun });
    assert.equal(result.stop?.reason, 'backup');
    assert.equal(result.stop?.item.kind, 'loader');
    assert.equal(result.stop?.completed, 0);
    assert.deepEqual(result.results[0]?.preservedBackups, [backup]);
    assert.deepEqual(snapshot(g.scope), before);
  }
});

test('an unverified loader backup matching current bytes cannot prove that restoration finished', async () => {
  const g = await setup('unproven-retry');
  const backup = '.indiedeck/backups/loader/winhttp.dll';
  fs.mkdirSync(path.dirname(g.file(backup)), { recursive: true });
  fs.writeFileSync(g.file(backup), 'original');
  fs.writeFileSync(g.file(loaderFile), 'original');
  g.host.entries = [{ operation: 'modify', path: loaderFile, backup, sha256: sha256('loader') }];
  g.save(g.host);
  const before = snapshot(g.scope);
  for (const dryRun of [true, false]) {
    const result = await (await g.prepare(loader.componentId)).run({ dryRun });
    assert.equal(result.stop?.phase, 'preflight');
    assert.equal(result.stop?.completed, 0);
    assert.ok(['backup', 'changed'].includes(result.stop!.reason));
    assert.deepEqual(result.stop?.item, loader);
    assert.equal(result.results[0]?.receiptRetained, true);
    assert.deepEqual(result.results[0]?.restored, []);
    assert.deepEqual(snapshot(g.scope), before);
  }
});

function substitute(g: Game, file: string, content?: string) {
  const old = path.join(g.scope, 'old');
  fs.renameSync(file, old);
  fs.writeFileSync(file, content ?? fs.readFileSync(old), { flag: 'wx' });
}

test('the loader receipt is rechecked after reading a later owner in the final metadata pass', async t => {
  const g = await setup('swap-in-final-pass');
  const batch = await g.prepare(loader.componentId);
  const current = g.receipt(loader), later = g.receipt(translator);
  const open = fsp.open;
  let changed: unknown;
  t.mock.method(fsp, 'open', async (...args: Parameters<typeof open>) => {
    const handle = await open(...args);
    if (!changed && args[0] === later && !fs.existsSync(g.file(loaderFile))) {
      // 'loader-' precedes 'translator-' in the canonical receipt enumeration.
      // The current receipt was read, but its path now names another object.
      substitute(g, current);
      changed = snapshot(g.scope);
    }
    return handle;
  });
  const result = await batch.run();
  assert.ok(changed);
  assert.deepEqual(result.stop, { phase: 'execution', reason: 'stale', completed: 0, item: loader, untouched: [] });
  assert.deepEqual(result.results[0]?.removed, [loaderFile]);
  assert.equal(result.results[0]?.receiptRetained, true);
  assert.deepEqual(snapshot(g.scope), changed);
  g.checkPreserved();
});

for (const [reason, marker] of markers) {
  test('a ' + reason + ' marker blocks even a mod-free game before and after preparing removal', async () => {
    const g = await setup('marker-' + reason);
    const approved = await g.prepare();
    fs.writeFileSync(g.file(marker), 'pending');
    const before = snapshot(g.scope);
    const result = await approved.run();
    assert.equal(result.stop?.reason, reason);
    assert.equal(result.stop?.completed, 0);
    assert.deepEqual(result.stop?.item, font);
    assert.deepEqual(snapshot(g.scope), before);
    await blocked(g, reason);
  });

  test('a ' + reason + ' marker after the last mod preserves the entire remaining selection', async () => {
    const g = await setup('late-marker-' + reason, { withMod: true });
    const approved = await g.prepare();
    let before: unknown;
    const result = await approved.run({ onStep: row => {
      if (row.kind !== 'font') return;
      fs.writeFileSync(g.file(marker), 'pending', { flag: 'wx' });
      before = snapshot(g.scope);
    } });
    assert.equal(result.stop?.phase, 'execution');
    assert.equal(result.stop?.completed, 1);
    assert.equal(result.stop?.reason, reason);
    assert.deepEqual(result.stop?.item, font);
    assert.deepEqual(result.stop?.untouched, [loader, translator]);
    assert.deepEqual(result.results[0]?.removed, [modFile]);
    assert.equal(fs.existsSync(g.receipt(mod)), false);
    assert.deepEqual(snapshot(g.scope), before);
    g.checkPreserved();
  });
}

for (const change of ['receipt', 'identical receipt', 'ini', 'backup', 'plugin', 'bundle'] as const) {
  for (const withMod of [false, true]) {
    test('reject a substituted ' + change + ' at font notification, prior mod ' + withMod, async () => {
      const g = await setup('substitute-' + change + '-' + withMod, { withMod });
      const target = change === 'ini' ? g.file(g.config) : change === 'backup' ? g.file(g.backup) :
        change === 'plugin' ? g.file(plugin) : change === 'bundle' ? g.file(bundle) : g.receipt(font);
      const approved = await g.prepare();
      let before: unknown;
      const result = await approved.run({ onStep: row => {
        if (row.kind !== 'font') return;
        substitute(g, target, change === 'receipt' ? JSON.stringify({ ...g.atlas, id: 'new-owner' }) : undefined);
        before = snapshot(g.scope);
      } });
      assert.equal(result.stop?.phase, withMod ? 'execution' : 'preflight');
      assert.equal(result.stop?.completed, Number(withMod));
      assert.equal(result.stop?.reason, 'stale');
      assert.deepEqual(result.stop?.item, change === 'plugin' ? translator : font);
      if (withMod) assert.deepEqual(result.results[0]?.removed, [modFile]);
      assert.deepEqual(snapshot(g.scope), before);
      g.checkPreserved();
    });
  }
}

test('an unselected owner replaced after approval blocks even a single ordinary component', async () => {
  const g = await setup('unselected');
  const approved = await g.prepare(loader.componentId);
  substitute(g, g.receipt(translator));
  const before = snapshot(g.scope);
  const result = await approved.run();
  assert.equal(result.stop?.reason, 'stale');
  assert.equal(result.stop?.completed, 0);
  assert.deepEqual(result.stop?.item, loader);
  assert.deepEqual(result.stop?.untouched, []);
  assert.deepEqual(snapshot(g.scope), before);
});

test('a changed loader during dry run discards all earlier predictions', async () => {
  const g = await setup('dry-step', { withMod: true });
  let before: unknown;
  const result = await (await g.prepare()).run({ dryRun: true, onStep: row => {
    if (row.kind !== 'loader') return;
    substitute(g, g.receipt(loader));
    before = snapshot(g.scope);
  } });
  assert.equal(result.stop?.phase, 'preflight');
  assert.equal(result.stop?.completed, 0);
  assert.deepEqual(result.stop?.item, loader);
  assert.deepEqual(result.stop?.untouched, [mod, font, translator]);
  assert.deepEqual(result.results.map(row => row.receipt), [loader.componentId]);
  assert.deepEqual(snapshot(g.scope), before);
});

for (const fault of ['new receipt', 'same receipt', 'new marker', 'next payload', 'next receipt', 'later owner'] as const) {
  test('recheck between ordinary file writes and before receipt removal / ' + fault, async t => {
    const g = await setup('mid-write-' + fault);
    const next = 'host.dll';
    const more = fault === 'next payload' || fault === 'next receipt';
    if (more) {
      fs.writeFileSync(g.file(next), 'host');
      g.host.entries.unshift(create(next, 'host'));
      g.save(g.host);
    }
    const approved = await g.prepare();
    const rm = fsp.rm;
    let after: unknown;
    t.mock.method(fsp, 'rm', async (...args: Parameters<typeof rm>) => {
      await rm(...args);
      if (args[0] !== g.file(loaderFile)) return;
      if (fault === 'new marker') fs.writeFileSync(g.file(removalMarker), 'other process', { flag: 'wx' });
      else if (fault === 'next payload') substitute(g, g.file(next));
      else if (fault === 'later owner') substitute(g, g.receipt(translator));
      else substitute(g, g.receipt(loader), fault === 'new receipt' ? JSON.stringify({ ...g.host, id: 'other' }) : undefined);
      after = snapshot(g.scope);
    });
    const result = await approved.run();
    assert.ok(after);
    assert.equal(result.stop?.phase, 'execution');
    assert.equal(result.stop?.completed, 1);
    assert.equal(result.stop?.reason, fault === 'new marker' ? 'pending' : 'stale');
    assert.deepEqual(result.stop?.item, loader);
    assert.deepEqual(result.stop?.untouched, [translator]);
    const held = result.results[1]!;
    assert.equal(held.receipt, loader.componentId);
    assert.equal(held.receiptRetained, true);
    assert.deepEqual(held.removed, [loaderFile]);
    assert.deepEqual(snapshot(g.scope), after);
    g.checkPreserved();
  });
}

const denied = () => Object.assign(new Error('fixture access denied'), { code: 'EACCES' });

for (const fault of ['ini', 'bundle', 'loader file', 'loader receipt'] as const) {
  test('EACCES reports actual progress and allows fresh approval after unlocking / ' + fault, async t => {
    const g = await setup('denied-' + fault, { withMod: true });
    const approved = await g.prepare();
    const backup = snapshot(g.file(g.backup));
    const rename = fsp.rename, rm = fsp.rm;
    const owner = fault.startsWith('loader') ? loader : font;
    const completed = owner === font ? 1 : 2;
    let blocked = 0;
    if (fault === 'ini') {
      t.mock.method(fsp, 'rename', async (...args: Parameters<typeof rename>) => {
        if (args[1] === g.file(g.config)) { blocked++; throw denied(); }
        return rename(...args);
      });
    } else {
      const target = fault === 'loader receipt' ? g.receipt(loader) : g.file(fault === 'bundle' ? bundle : loaderFile);
      t.mock.method(fsp, 'rm', async (...args: Parameters<typeof rm>) => {
        if (args[0] === target) { blocked++; throw denied(); }
        return rm(...args);
      });
    }
    const result = await approved.run();
    assert.equal(blocked, 1);
    assert.equal(result.stop?.phase, 'execution');
    assert.equal(result.stop?.reason, 'failed');
    assert.equal(result.stop?.completed, completed);
    assert.deepEqual(result.stop?.item, owner);
    assert.deepEqual(result.stop?.untouched, owner === font ? [loader, translator] : [translator]);
    const held = result.results[completed]!;
    assert.equal(held.receipt, owner.componentId);
    assert.equal(held.receiptRetained, true);
    assert.deepEqual(held.removed, fault === 'loader receipt' ? [loaderFile] : []);
    assert.deepEqual(held.restored, fault === 'bundle' ? [g.config] : []);
    if (owner === font) assert.deepEqual(held.preservedBackups, [g.backup]);
    assert.equal(fs.existsSync(g.receipt(mod)), false);
    assert.equal(fs.existsSync(g.receipt(owner)), true);
    assert.equal(fs.existsSync(g.file(plugin)), true);
    assert.equal(fs.readFileSync(g.file(g.config), 'utf8'), fault === 'ini' ? installed : original);
    assert.deepEqual(snapshot(g.file(g.backup)), backup);
    checkReport(result);
    await assert.rejects(approved.run(), { message: 'ui.mods.stale' });
    t.mock.restoreAll();
    const retry = await (await g.prepare()).run();
    assert.equal(retry.stop, undefined);
    assert.deepEqual(retry.results.map(row => row.receipt), ordinary.slice(completed - 1).map(row => row.componentId));
    assert.deepEqual(await readReceipts(g.root), []);
    for (const name of [modFile, loaderFile, plugin, g.config, bundle]) assert.equal(fs.existsSync(g.file(name)), false);
    assert.deepEqual(snapshot(g.file(g.backup)), backup);
    g.checkPreserved();
  });
}
