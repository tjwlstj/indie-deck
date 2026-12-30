// After building, run node scripts/check-managed-service-desktop.mjs ko (or en).
// Only Electron runs. All process creation inside it is intercepted before main loads.
import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import { interceptLaunches } from './fixtures/managed-process.mjs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { saveScreenshot } from './offline/screenshots.mjs';
import { setTimeout as pause } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

const base = fileURLToPath(new URL('..', import.meta.url));
const marker = 'managed-fixture-private';
const fixture = locale => JSON.stringify({ locale, roots: [], scanOnLaunch: false, externalTools: { mtoolRoot: null } });
const prefix = /^indiedeck-managed-[a-zA-Z0-9]+$/;

function launch(locale) {
  assert.ok(['ko', 'en'].includes(locale));
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'indiedeck-managed-'));
  const original = fs.lstatSync(root);
  const home = path.join(root, 'home');
  const config = path.join(home, 'config.json');
  try {
    fs.mkdirSync(home);
    fs.writeFileSync(config, fixture(locale));
    const { version } = JSON.parse(fs.readFileSync(path.join(base, 'package.json'), 'utf8'));
    fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({
      name: 'indiedeck-managed-smoke', version, main: fileURLToPath(import.meta.url),
    }));
    fs.mkdirSync(path.join(base, 'out'), { recursive: true });
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
      /^(SystemRoot|windir|TEMP|TMP|PATH|ComSpec|PATHEXT|SystemDrive|LANG|DISPLAY|XAUTHORITY|INDIEDECK_CHECK_SCREENSHOTS)$/i.test(key)));
    const result = childProcess.spawnSync(createRequire(import.meta.url)('electron'), [root], {
      cwd: base, windowsHide: true, timeout: 90000, encoding: 'utf8',
      env: { ...env, HOME: home, USERPROFILE: home, APPDATA: home, LOCALAPPDATA: home,
        INDIEDECK_HOME: home, INDIEDECK_SMOKE: '1', INDIEDECK_SMOKE_SECURITY: '1',
        INDIEDECK_DISABLE_UPDATES: '1', INDIEDECK_MANAGED_LOCALE: locale, FIXTURE_PRIVATE: marker },
    });
    if (result.error) throw result.error;
    const output = result.stdout + result.stderr;
    assert.ok(!output.includes(marker), 'Unexpected fixture value in process logs');
    if (result.status !== 0 || !output.includes('[managed] passed')) throw new Error(output.slice(-1900));
    assert.equal(fs.readFileSync(config, 'utf8'), fixture(locale));
    assert.ok(!fs.existsSync(path.join(home, 'deepl-vault.bin')));
    console.log('[managed] ' + locale + ' passed. Synthetic processes, local port checks and unchanged settings verified.');
  } finally {
    const current = fs.lstatSync(root);
    assert.equal(path.dirname(root), path.resolve(os.tmpdir()));
    assert.match(path.basename(root), prefix);
    assert.ok(current.isDirectory() && !current.isSymbolicLink() && current.ino === original.ino && current.dev === original.dev);
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 });
  }
}

function filesFor(root) {
  const dir = path.join(root, 'Local tools');
  fs.mkdirSync(dir);
  const files = { ollama: path.join(dir, 'ollama.exe'), llama: path.join(dir, 'llama-server.exe'),
    model: path.join(dir, '별빛 model.gguf') };
  // Minimal signatures, deliberately non-executable and not a usable model.
  const pe = Buffer.alloc(1024);
  pe.writeUInt16LE(0x5a4d, 0); pe.writeUInt32LE(0x80, 0x3c); pe.writeUInt32LE(0x4550, 0x80);
  pe.writeUInt16LE(0x8664, 0x84); pe.writeUInt16LE(1, 0x86);
  pe.writeUInt16LE(0xf0, 0x94); pe.writeUInt16LE(0x22, 0x96); pe.writeUInt16LE(0x20b, 0x98);
  const gguf = Buffer.alloc(128);
  gguf.write('GGUF'); gguf.writeUInt32LE(3, 4); gguf.writeBigUInt64LE(1n, 8); gguf.writeBigUInt64LE(1n, 16);
  fs.writeFileSync(files.ollama, pe);
  fs.writeFileSync(files.llama, pe);
  fs.writeFileSync(files.model, gguf);
  return files;
}


async function check({ app, dialog }) {
  const locale = process.env.INDIEDECK_MANAGED_LOCALE;
  const home = process.env.INDIEDECK_HOME;
  const root = path.dirname(home);
  assert.ok(['ko', 'en'].includes(locale));
  assert.equal(process.env.INDIEDECK_SMOKE, '1');
  assert.equal(process.env.INDIEDECK_SMOKE_SECURITY, '1');
  assert.equal(path.dirname(root), path.resolve(os.tmpdir()));
  assert.match(path.basename(root), prefix);
  assert.equal(path.basename(home), 'home');
  assert.deepEqual(fs.readdirSync(home), ['config.json']);
  assert.equal(fs.readFileSync(path.join(home, 'config.json'), 'utf8'), fixture(locale));
  const profile = path.join(home, 'electron-profile');
  fs.mkdirSync(profile);
  app.setPath('userData', profile);
  app.setPath('sessionData', profile);
  for (const flag of ['disable-background-networking', 'disable-background-timer-throttling', 'disable-renderer-backgrounding']) {
    app.commandLine.appendSwitch(flag);
  }
  app.commandLine.appendSwitch('force-device-scale-factor', '1.5');
  const files = filesFor(root);
  // An occupied port must fail at launch, even after a successful preview.
  // The harness never makes a client connection, including to this listener.
  const reservation = net.createServer(socket => socket.destroy());
  reservation.listen(0, '127.0.0.1');
  await once(reservation, 'listening');
  const fake = interceptLaunches(dialog, { executables: [files.ollama, files.llama], marker, port: reservation.address().port });
  const port = String(reservation.address().port);
  const created = new Promise(resolve => app.once('browser-window-created', (_, win) => {
    // Main selected the offline scanner already. This script owns the UI flow.
    delete process.env.INDIEDECK_SMOKE;
    win.show = () => {};
    win.webContents.setBackgroundThrottling(false);
    win.webContents.once('did-finish-load', () => resolve(win));
  }));
  await import('../packages/desktop/dist/main.js');
  const win = await created;
  win.setSize(1300, 1060);
  const execute = code => win.webContents.executeJavaScript(
    '(async()=>{ const $=id=>document.getElementById(id);const api=window.indiedeck.managedService;' + code + '})()');
  const until = async (expression, label = expression) => {
    for (let n = 0; n < 150; n++) {
      if (await execute('return ' + expression)) return;
      await pause(40);
    }
    throw Error('Timeout at ' + label + ', state=' + await execute("return $('managedServiceStatus')?.dataset.state") +
      ', denied=' + fake.denied);
  };
  const click = async id => {
    const target = "$('" + id + "')";
    await until('!!' + target + '?.getClientRects().length && !' + target + '.disabled', 'enabled ' + id);
    await execute(target + '.click()');
  };
  const input = (id, value) => execute("const f=$('managedService" + id + "');f.value=" + JSON.stringify(String(value)) +
    ";f.dispatchEvent(new Event(f.tagName==='SELECT'?'change':'input',{bubbles:true}))");
  const expect = state => until("$('managedServiceStatus')?.dataset.state===" + JSON.stringify(state), state);
  const owned = state => until("$('managedServiceOwned')?.dataset.state===" + JSON.stringify(state), 'owned ' + state);
  const open = async (state = 'idle') => {
    await until("document.body.dataset.libraryState==='ready' && !$('openSettings').disabled");
    await click('openSettings');
    await execute("$('settingsSectionJump').value='localServiceSettings';$('goToSettingsSection').click()");
    await until("document.activeElement===$('localServiceSettings').querySelector('h2')");
    await execute("const panel=$('managedServicePanel');if(!panel.open)panel.querySelector('summary').click()");
    await until("$('managedServicePanel').open");
    await owned(state);
    assert.equal(await execute('return document.documentElement.lang'), locale);
  };
  const reload = async state => {
    const loaded = once(win.webContents, 'did-finish-load');
    win.webContents.reload();
    await loaded;
    await open(state);
  };
  const capture = async () => {
    const rect = await execute([
      "const panel=$('localServiceSettings');panel.scrollIntoView({block:'center'});",
      'await document.fonts.ready;await new Promise(done=>requestAnimationFrame(()=>requestAnimationFrame(done)));',
      'const box=panel.getBoundingClientRect();',
      "if(box.top<0||box.bottom>innerHeight||panel.scrollWidth>panel.clientWidth+1)throw Error('Clipped panel');",
      'return {x:Math.floor(box.x),y:Math.floor(box.y),width:Math.ceil(box.width),height:Math.ceil(box.height)};',
    ].join(''));
    const image = await win.webContents.capturePage(rect, { stayHidden: true, stayAwake: true });
    assert.ok(!image.isEmpty());
    saveScreenshot('managed-service-' + locale + '.png', image.toPNG());
  };

  const origin = 'http://127.0.0.1:' + port;
  const status = () => execute('return api.status()');
  const preview = async (provider = 'ollama') => {
    const before = fake.launches.length;
    const binds = fake.binds;
    await until("!$('managedServiceProvider').disabled && !$('managedServicePort').disabled");
    await input('Provider', provider);
    await input('Port', port);
    const selected = provider === 'ollama' ? [files.ollama] : [files.llama, files.model];
    fake.picks.push(...selected);
    await click('managedServicePreview');
    await expect('ready');
    assert.ok(await execute("return document.activeElement===$('managedServiceCancel')"));
    const review = await execute("return $('managedServicePlan').innerText");
    for (const value of [...selected, origin, ...(provider === 'ollama' ?
      ['serve', 'OLLAMA_NO_CLOUD', 'OLLAMA_NOPRUNE'] : ['--model', '--offline', '--no-webui'])]) {
      assert.ok(review.includes(value), 'Incomplete launch review for ' + provider);
    }
    assert.ok(!review.includes(marker));
    assert.equal(fake.picks.length, 0);
    assert.equal(fake.launches.length, before);
    assert.equal(fake.binds, binds);
  };
  const launchOnce = async (provider = 'ollama') => {
    const before = fake.launches.length;
    const binds = fake.binds;
    await preview(provider);
    await execute("$('managedServiceStart').click();$('managedServiceStart').click()");
    await owned('running');
    assert.equal(fake.binds, binds + 2, 'Check the port before and after scanning');
    assert.equal(fake.launches.length, before + 1);
    const { file, args, options, child } = fake.launches.at(-1);
    assert.equal(file, provider === 'ollama' ? files.ollama : files.llama);
    assert.equal(options.cwd, path.dirname(file));
    assert.equal(options.shell, false);
    assert.equal(options.stdio, 'ignore');
    assert.equal(fake.probes.at(-1), child.pid);
    if (provider === 'ollama') {
      assert.deepEqual(args, ['serve']);
      assert.equal(options.env.OLLAMA_HOST, '127.0.0.1:' + port);
      assert.equal(options.env.OLLAMA_NO_CLOUD, '1');
      assert.equal(options.env.OLLAMA_NOPRUNE, '1');
    } else {
      assert.deepEqual(args, ['--model', files.model, '--host', '127.0.0.1', '--port', port, '--offline', '--no-webui']);
      assert.equal(options.env.OLLAMA_HOST, undefined);
    }
    const live = await status();
    assert.ok(live.sessionId);
    assert.equal(live.state, 'running');
    assert.equal(live.provider, provider);
    assert.equal(live.origin, origin);
    assert.ok(!JSON.stringify(live).includes(path.basename(root)));
    assert.ok(await execute("return $('managedServicePlan').hidden && !$('managedServiceOwned').hidden"));
    return live.sessionId;
  };
  const confirmStop = async apply => {
    await click('managedServiceStop');
    await until("$('managedServiceConfirm')?.open && document.activeElement===$('managedServiceKeep')");
    await click(apply ? 'managedServiceApply' : 'managedServiceKeep');
    await until("!$('managedServiceConfirm')?.open");
  };
  const foreignStop = async id => {
    const stops = fake.stops.length;
    const result = await execute('return api.stop(' + JSON.stringify(id) + ')');
    assert.equal(result.ok, false);
    assert.equal(result.reason, 'ownership');
    assert.equal((await status()).state, 'running');
    assert.equal(fake.stops.length, stops);
  };

  try {
    await open();
    await expect('idle');
    assert.equal(await execute("return $('managedServicePort').value"), '11434');
    await input('Port', '65536');
    await expect('port');
    assert.ok(await execute("return $('managedServicePreview').disabled"));
    await input('Port', port);
    fake.picks.push(null);
    await click('managedServicePreview');
    await expect('cancelled');
    await preview();
    await click('managedServiceCancel');
    await expect('cancelled');
    assert.ok(await execute("return $('managedServicePlan').hidden && $('managedServiceStart').disabled"));
    assert.equal(fake.launches.length, 0);
    assert.equal(fake.binds, 0);
    await preview();
    await input('Port', '9931');
    await expect('idle');
    assert.ok(await execute("return !$('managedServicePlan').childElementCount && $('managedServiceStart').disabled"));
    await preview('llama.cpp');
    await input('Provider', 'ollama');
    assert.equal(await execute("return $('managedServicePort').value"), '11434');
    assert.ok(await execute("return !$('managedServicePlan').childElementCount && $('managedServiceStart').disabled"));
    await preview();
    await click('closeSettings');
    await until("$('settingsView').hidden && !$('managedServicePanel').open");
    await open();
    assert.ok(await execute("return !$('managedServicePlan').childElementCount && $('managedServiceStart').disabled"));
    assert.equal(fake.launches.length, 0);
    assert.equal(fake.binds, 0);
    await preview();
    await click('managedServiceStart');
    await expect('occupied');
    assert.equal(fake.launches.length, 0);
    assert.equal(fake.binds, 1);
    await new Promise(resolve => reservation.close(resolve));

    // Pause the pre-scan process check to cancel deterministically via IPC.
    fake.pauseProbe = true;
    await preview('llama.cpp');
    await click('managedServiceStart');
    for (let n = 0; n < 100 && !fake.resume; n++) await pause(20);
    assert.equal(typeof fake.resume, 'function');
    await click('managedServiceAbort');
    assert.ok((await status()).preparing);
    fake.pauseProbe = false;
    fake.resume();
    await expect('cancelled');
    await owned('idle');
    assert.equal(fake.launches.length, 0);

    // Even valid same-size inputs are no longer approved following a change.
    for (const [provider, file] of [['ollama', files.ollama], ['llama.cpp', files.model]]) {
      await preview(provider);
      const data = fs.readFileSync(file);
      data[data.length - 1] ^= 1;
      fs.writeFileSync(file, data);
      await click('managedServiceStart');
      await expect('stale');
      assert.equal(fake.launches.length, 0);
      assert.ok(await execute("return $('managedServicePlan').hidden && $('managedServiceStart').disabled"));
    }

    // A pending approval dies on navigation. An already-started server survives.
    fake.picks.push(files.ollama);
    const pending = await execute("return api.choose('ollama','" + port + "')");
    assert.ok(pending.ok && pending.reviewId);
    await reload('idle');
    assert.equal((await execute('return api.launch(' + JSON.stringify(pending.reviewId) + ')')).reason, 'stale');
    assert.equal(fake.launches.length, 0);
    const first = await launchOnce();
    await foreignStop('00000000-0000-4000-8000-000000000001');
    assert.equal((await execute("return api.choose('ollama','" + port + "')")).reason, 'busy');
    assert.equal(fake.launches.length, 1);
    await reload('running');
    assert.equal((await status()).sessionId, first);
    assert.equal(fake.stops.length, 0);
    assert.ok(!(await execute("return $('managedServicePanel').innerText")).includes(path.basename(root)));
    const inspect = async path => {
      await click('managedServiceInspect');
      await until("!$('localServiceCheck').hidden && !$('localServiceCheck').disabled");
      assert.equal(await execute("return $('localServicePlan').querySelector('code').textContent"), 'GET ' + origin + path);
      assert.equal(fake.denied, 0);
    };
    await inspect('/api/tags');
    await capture();
    await confirmStop(false);
    assert.equal((await status()).sessionId, first);
    assert.equal(fake.stops.length, 0);
    const probes = fake.probes.length;
    await confirmStop(true);
    await owned('idle');
    assert.ok(await execute("return $('localServiceCheck').hidden && $('localServicePlan').hidden"));
    assert.ok(fake.probes.length > probes);
    assert.deepEqual(fake.stops, [fake.launches[0].child.pid]);

    const second = await launchOnce('llama.cpp');
    await inspect('/health');
    assert.notEqual(second, first);
    await foreignStop(first);
    const child = fake.launches[1].child;
    // A one-tick difference catches accidental rounding to JS milliseconds.
    child.ticks = (BigInt(child.ticks) + 1n).toString();
    await confirmStop(true);
    await owned('unverified');
    assert.ok(await execute("return $('localServiceCheck').hidden && $('localServicePlan').hidden"));
    assert.equal(fake.stops.length, 1, 'A different process creation time must prevent termination');
    assert.ok(await execute("return $('managedServiceStop').hidden || $('managedServiceStop').disabled"));
    child.exitCode = 0;
    child.emit('exit', 0, null);
    await owned('idle');
    assert.equal((await status()).state, 'idle');
    assert.equal(fake.launches.length, 2);
    assert.equal(fake.picks.length, 0);
    assert.equal(fake.denied, 0);
    const panel = await execute("return $('managedServicePanel').textContent");
    assert.ok(!panel.includes('ui.managedService.') && !panel.includes(marker));
    console.log('[managed] passed');
  } finally {
    if (reservation.listening) reservation.close();
  }
}

if (process.versions.electron) {
  const electron = (await import('electron')).default;
  void check(electron).then(() => electron.app.exit(0), error => { console.error(error); electron.app.exit(1); });
} else {
  launch(process.argv[2] ?? 'ko');
}
