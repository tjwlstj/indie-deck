import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { cmdRegistry } from '../../cli/src/commands.ts';
import { stripAnsi } from '../../cli/src/ansi.ts';
import { loadRegistry } from '../src/registry/index.ts';

function offlineCheck(t: TestContext) {
  const reg = loadRegistry();
  const translator = reg.translators.find((item) => item.id === 'xunity-autotranslator')!;
  const stable = translator.versions.find((v) => v.channel === 'stable')!;
  translator.versions.unshift({ ...stable, channel: 'prerelease', version: '9.0.0-pre.1' });
  const output: string[] = [];
  t.mock.method(console, 'log', (line: string) => output.push(stripAnsi(line)));
  let tag: string | undefined;
  t.mock.method(globalThis, 'fetch', async (url: string) => {
    const release = url.includes('/BepInEx/BepInEx/') ? 'v5.4.23.6' : tag;
    return release === undefined ? new Response(null, { status: 404 }) : Response.json({ tag_name: release, assets: [] });
  });
  return async (pin: string, upstream?: string, json = true) => {
    stable.version = pin;
    tag = upstream;
    output.length = 0;
    assert.equal(await cmdRegistry({ reg, args: ['check'], flags: { online: true }, json }), 0);
    return output.join('\n');
  };
}

test('failed online lookups are advisory and never appear as current in either CLI format', async (t) => {
  const check = offlineCheck(t);
  const report = JSON.parse(await check('latest'));
  const failed = report.online.find((row) => row.component === 'bbepis/XUnity.AutoTranslator');
  assert.equal(failed.state, 'unknown');
  assert.equal(failed.stale, null);
  assert.match(failed.latest, /HTTP 404/);
  const table = await check('latest', undefined, false);
  assert.match(table, /bbepis\/XUnity\.AutoTranslator.*404.*unknown/);
});

test('online checks compare entire stable versions and distinguish floating or unrecognised tags', async (t) => {
  const check = offlineCheck(t);
  for (const [pin, tag, state, stale] of [
    ['5.6.1', 'v5.6.10', 'behind', true],
    ['5.6.10', 'v5.6.1', 'ahead', false],
    ['5.6.0', 'V5.6', 'current', false],
    ['5.6.1', 'v5.6.1-rc.1', 'unknown', null],
    ['latest', 'v2.0.1', 'dynamic', null],
  ] as const) {
    const report = JSON.parse(await check(pin, tag));
    const row = report.online.find((item) => item.component === 'bbepis/XUnity.AutoTranslator');
    assert.deepEqual([row.pinned, row.state, row.stale], [pin, state, stale], tag);
  }
});

test('BepInEx 6 previews do not overwrite the stable BepInEx 5 pin for the same GitHub repo', async (t) => {
  const check = offlineCheck(t);
  const report = JSON.parse(await check('5.6.1', 'v5.6.1'));
  const rows = report.online.filter((row) => row.component === 'BepInEx/BepInEx');
  assert.equal(rows.length, 1);
  const stable = loadRegistry().loaders.find((loader) => loader.id === 'bepinex5')!.versions.find((v) => v.channel === 'stable')!;
  assert.equal(rows[0].pinned, stable.version);
});
