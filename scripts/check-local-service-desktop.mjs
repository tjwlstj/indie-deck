// Run after building with node scripts/check-local-service-desktop.mjs ko (or en).
// The Electron child runs the real app with no games, existing profiles or provider.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import os from 'node:os';
import path from 'node:path';
import { saveScreenshot } from './offline/screenshots.mjs';
import { spawnSync } from 'node:child_process';
import { createRequire, syncBuiltinESMExports } from 'node:module';
import { fileURLToPath } from 'node:url';
import { setTimeout as pause } from 'node:timers/promises';

const privateMarker = 'service-fixture-private';
const base = fileURLToPath(new URL('..', import.meta.url));
const fixture = locale => JSON.stringify({ locale, roots: [], scanOnLaunch: false, externalTools: { mtoolRoot: null } });

function launch(locale) {
  assert.ok(['ko', 'en'].includes(locale));
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'indiedeck-service-'));
  const home = path.join(root, 'home');
  const config = path.join(home, 'config.json');
  try {
    fs.mkdirSync(home);
    fs.writeFileSync(config, fixture(locale));
    const { version } = JSON.parse(fs.readFileSync(path.join(base, 'package.json'), 'utf8'));
    fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({
      name: 'indiedeck-service-smoke', version, main: fileURLToPath(import.meta.url),
    }));
    fs.mkdirSync(path.join(base, 'out'), { recursive: true });
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
      /^(SystemRoot|windir|TEMP|TMP|PATH|ComSpec|PATHEXT|SystemDrive|LANG|DISPLAY|XAUTHORITY|INDIEDECK_CHECK_SCREENSHOTS)$/i.test(key)));
    const result = spawnSync(createRequire(import.meta.url)('electron'), [root], {
      cwd: base, windowsHide: true, timeout: 60000, encoding: 'utf8',
      env: { ...env, HOME: home, USERPROFILE: home, APPDATA: home, LOCALAPPDATA: home,
        INDIEDECK_HOME: home, INDIEDECK_SMOKE: '1', INDIEDECK_DISABLE_UPDATES: '1', INDIEDECK_SERVICE_LOCALE: locale },
    });
    if (result.error) throw result.error;
    const output = result.stdout + result.stderr;
    assert.ok(!output.includes(privateMarker), 'A fixture secret appeared in the process output');
    if (result.status !== 0 || !output.includes('[service] passed')) throw new Error(output.slice(-1500));
    assert.equal(fs.readFileSync(config, 'utf8'), fixture(locale));
    assert.ok(!fs.existsSync(path.join(home, 'deepl-vault.bin')));
    console.log('[service] ' + locale + ' passed. Preview, consent, cancellation, redaction and unchanged settings verified.');
  } finally {
    assert.equal(path.dirname(root), path.resolve(os.tmpdir()));
    assert.match(path.basename(root), /^indiedeck-service-[a-zA-Z0-9]+$/);
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 });
  }
}

async function check({ app }) {
  const locale = process.env.INDIEDECK_SERVICE_LOCALE;
  const home = process.env.INDIEDECK_HOME;
  assert.ok(['ko', 'en'].includes(locale));
  assert.equal(process.env.INDIEDECK_SMOKE, '1');
  assert.equal(path.dirname(path.dirname(home)), path.resolve(os.tmpdir()));
  assert.match(path.basename(path.dirname(home)), /^indiedeck-service-[a-zA-Z0-9]+$/);
  assert.equal(path.basename(home), 'home');
  assert.deepEqual(fs.readdirSync(home), ['config.json']);
  assert.equal(fs.readFileSync(path.join(home, 'config.json'), 'utf8'), fixture(locale));
  const profile = path.join(home, 'electron-profile');
  fs.mkdirSync(profile);
  app.setPath('userData', profile);
  app.setPath('sessionData', profile);
  app.commandLine.appendSwitch('disable-background-networking');
  app.commandLine.appendSwitch('disable-background-timer-throttling');
  app.commandLine.appendSwitch('disable-renderer-backgrounding');
  app.commandLine.appendSwitch('force-device-scale-factor', '2');

  let mode = 'compatible', port, cancelled = 0, refused = 0;
  const calls = [];
  const server = http.createServer((req, res) => {
    calls.push({ method: req.method, path: req.url, private: Boolean(req.headers.authorization || req.headers.cookie ||
      req.headers['proxy-authorization'] || req.headers['content-length'] || req.headers['transfer-encoding']) });
    if (mode === 'hold') { res.on('close', () => cancelled++); return; }
    res.setHeader('Content-Type', 'application/json');
    if (mode === 'redirect') {
      res.writeHead(302, { location: 'http://127.0.0.1:' + port + '/' + privateMarker });
    }
    const response = mode === 'unexpected' ? { error: privateMarker } :
      req.url === '/health' ? { status: 'ok' } : { models: [{ name: privateMarker }, { name: 'second' }] };
    res.end(JSON.stringify(response));
  });
  // A regression must never contact a real provider, even at a default loopback port.
  const deny = () => { refused++; throw new Error('Request outside fixture'); };
  const request = http.request;
  http.request = (options, callback) => port && options?.hostname === '127.0.0.1' && options.port === port &&
    options.method === 'GET' && ['/api/tags', '/health'].includes(options.path) ? request(options, callback) : deny();
  http.get = https.get = https.request = globalThis.fetch = deny;
  syncBuiltinESMExports();
  const created = new Promise(resolve => app.once('browser-window-created', (_, win) => {
    // Main has chosen its offline scanner. This runner owns the remaining smoke steps.
    delete process.env.INDIEDECK_SMOKE;
    win.show = () => {};
    win.webContents.setBackgroundThrottling(false);
    win.webContents.once('did-finish-load', () => resolve(win));
  }));
  await import('../packages/desktop/dist/main.js');
  const win = await created;
  await new Promise((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve));
  port = server.address().port;
  const execute = code => win.webContents.executeJavaScript(
    '(async()=>{ const $=id=>document.getElementById(id);' + code + '})()');
  const wait = async (test, label, attempts = 150) => {
    for (let i = 0; i < attempts; i++) { if (await test()) return; await pause(40); }
    throw new Error('Timeout at ' + label + ' · ' + await execute("return $('localServiceStatus')?.dataset.state"));
  };
  const until = expression => wait(() => execute('return ' + expression), expression);
  const expect = status => until("$('localServiceStatus').dataset.state === '" + status + "'");
  const click = id => execute("const b=$('" + id + "');if(b.hidden||b.disabled)throw Error('Unavailable " + id + "');b.click()");
  const field = (id, value) => execute("const f=$('localService" + id + "');f.value=" + JSON.stringify(String(value)) +
    ";f.dispatchEvent(new Event(f.tagName==='INPUT'?'input':'change',{bubbles:true}))");
  const open = async () => {
    await until("document.body.dataset.libraryState==='ready' && !$('openSettings').disabled");
    await click('openSettings');
    await execute("$('settingsSectionJump').value='localServiceSettings';$('goToSettingsSection').click()");
    await until("document.activeElement===$('localServiceSettings').querySelector('h2')");
    assert.equal(await execute('return document.documentElement.lang'), locale);
    await expect('idle');
    assert.ok(await execute("return $('localServicePlan').hidden && $('localServiceCheck').disabled && $('localServicePort').value==='11434'"));
  };
  const preview = async (endpoint = '/api/tags') => {
    const count = calls.length;
    await field('Port', port);
    await click('localServicePreview');
    await expect('ready');
    assert.equal(await execute("return $('localServicePlan').querySelector('code').textContent"), 'GET http://127.0.0.1:' + port + endpoint);
    assert.equal(calls.length, count);
  };
  const safe = async () => {
    assert.equal(await execute("return document.body.textContent.includes('" + privateMarker + "') || $('localServicePanel').textContent.includes('ui.localService.')"), false);
    assert.equal(refused, 0);
  };
  const testCheck = async (scenario, endpoint = '/api/tags') => {
    mode = scenario;
    await preview(endpoint);
    const count = calls.length;
    await execute("$('localServiceCheck').click();$('localServiceCheck').click()");
    await expect(scenario);
    assert.equal(calls.length, count + 1);
    assert.deepEqual(calls.at(-1), { method: 'GET', path: endpoint, private: false });
    assert.ok(await execute("return $('localServiceCheck').disabled"));
    await safe();
  };

  try {
    win.setSize(1160, 820);
    await open();
    await field('Port', 'http://user:' + privateMarker + '@127.0.0.1');
    await expect('address');
    assert.equal(await execute("return $('localServicePort').value"), '');
    await safe();
    await preview();
    await field('Provider', 'llama.cpp');
    await expect('idle');
    assert.equal(await execute("return $('localServicePort').value"), '9931');
    await preview('/health');
    await field('Host', 'localhost');
    await expect('idle');
    await field('Provider', 'ollama');
    await preview();
    await click('localServiceCancel');
    await expect('cancelled');
    assert.equal(calls.length, 0);
    await testCheck('compatible');
    assert.match(await execute("return $('localServiceStatus').textContent"), /2/);
    const rect = await execute(`
      const card = $('localServiceSettings');
      card.scrollIntoView({block:'center'});
      await document.fonts.ready;
      await new Promise(done=>requestAnimationFrame(()=>requestAnimationFrame(done)));
      const box = card.getBoundingClientRect();
      if (box.top < 0 || box.bottom > innerHeight || card.scrollWidth > card.clientWidth + 1) throw Error('Clipped settings');
      return {x: Math.floor(box.x), y: Math.floor(box.y), width: Math.ceil(box.width), height: Math.ceil(box.height)};
    `);
    const image = await win.webContents.capturePage(rect, { stayHidden: true, stayAwake: true });
    assert.ok(!image.isEmpty());
    saveScreenshot('local-service-' + locale + '.png', image.toPNG());
    await testCheck('unexpected');
    await testCheck('redirect');
    await field('Provider', 'llama.cpp');
    await testCheck('compatible', '/health');
    mode = 'hold';
    for (const action of ['localServiceCancel', 'changePort', 'closeSettings', 'reload']) {
      // Closing settings has already restored Ollama before the reload case.
      await preview(action === 'reload' ? '/api/tags' : '/health');
      const count = calls.length, before = cancelled;
      await click('localServiceCheck');
      await wait(() => calls.length === count + 1, 'approved connection');
      if (action === 'reload') {
        const loaded = new Promise(resolve => win.webContents.once('did-finish-load', resolve));
        win.webContents.reload();
        await loaded;
      } else if (action === 'changePort') {
        await field('Port', '');
      } else await click(action);
      await wait(() => cancelled === before + 1, 'cancelled request', 45);
      if (action === 'closeSettings' || action === 'reload') await open();
      else await expect(action === 'changePort' ? 'idle' : 'cancelled');
    }
    assert.equal(calls.length, 8);
    await safe();
    console.log('[service] passed');
  } finally {
    server.closeAllConnections();
    server.close();
  }
}

if (process.versions.electron) {
  const electron = (await import('electron')).default;
  void check(electron).then(() => electron.app.exit(0), error => { console.error(error); electron.app.exit(1); });
} else {
  launch(process.argv[2] ?? 'ko');
}
