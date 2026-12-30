import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { checkSmoke, flowCheckpoints } from './markers.mjs';

const cli = [
  ['local-service', 34, '[local-service] Passed 34 CLI runs plus in-process SIGINT. No game, model or saved config used.'],
  ['service-launch', 30, '[service-launch] Passed 30 built CLI runs. No server, port probe or file changes.'],
  ['translation-memory', 57, '[memory] Passed 57 built CLI runs with an isolated index, no installed games and no external services.'],
  ['mod-target', 660, 'Mod targets OK (ko/en, 660 compiled CLI calls, isolated Unity fixture).'],
  ['mod-installations', 432, 'Mod installations OK (ko/en, 432 compiled CLI calls, 12 interrupted replacements, 4 mixed-loader reviews, 8 interrupted first installs and removal).'],
  ['mod-profiles', 129, 'Mod profiles OK (ko/en, 129 compiled CLI calls, isolated game and launcher profile).'],
  ['ocr', 38, '[ocr-launch] Passed 38 built CLI runs. No process, network, settings access or file changes.'],
];
const desktop = [
  ['local-service', '[service] ko passed. Preview, consent, cancellation, redaction and unchanged settings verified.'],
  ['managed-service', '[managed] ko passed. Synthetic processes, local port checks and unchanged settings verified.'],
  ['translation-memory', '[memory] ko desktop passed. Games and settings unchanged. No network calls.'],
  ['mod-target', '[mod-target] ko passed. Scoped toggles and installs, cancellation, stale targets, batch preflight and retry, font and translator removal, removal recovery, read-only review, scanned mixed restore and separate copy cleanup verified.'],
  ['mod-profiles', '[mod-profiles] ko passed. Dependency gates, cancellation, scanned switch, crash recovery and game isolation verified.'],
  ['mod-installations', '[mod-installations] ko passed. 12 interrupted replacements, 2 mixed-loader reviews, 4 interrupted first installs, link finalization, cancellation, stale approval, scanned restore and removal verified.'],
  ['ocr', '[ocr] ko passed. Link, preview, ownership, cancellation, isolation and no game writes verified.'],
];
function reject(result) {
  assert.equal(result.ok, false);
  assert.deepEqual(Object.keys(result).sort(), ['ok', 'reason']);
  assert.match(result.reason, /^[a-z-]{1,40}$/);
}

test('CLI counts must be positive safe decimal integers on a unique complete record', () => {
  for (const [id, calls, line] of cli) {
    const name = 'check-' + id + '-cli.mjs';
    assert.deepEqual(checkSmoke(name, [], line + '\r\n', ''), { ok: true, calls });
    for (const count of ['0', '01', '-1', '1.2', '2e3', '9007199254740992']) {
      reject(checkSmoke(name, [], line.replace(String(calls), count), ''));
    }
    for (const bad of ['', line.slice(0, -1), '"' + line + '"', ' ' + line, line + '\n' + line, line + ' FAIL']) {
      reject(checkSmoke(name, [], bad, ''));
    }
    reject(checkSmoke(name, ['ko'], line, ''));
    reject(checkSmoke(name, [], '', line));
  }
});

test('mod installation reports require first installs, mixed-loader coverage and separate link review', () => {
  reject(checkSmoke('check-mod-installations-cli.mjs', [],
    'Mod installations OK (ko/en, 300 compiled CLI calls, 12 interrupted replacements, 4 mixed-loader reviews and removal).', ''));
  reject(checkSmoke('check-mod-installations-desktop.mjs', ['ko'],
    '[mod-installations] ko passed. 12 interrupted installs, 2 mixed-loader reviews, link finalization, cancellation, stale approval, scanned restore and removal verified.', ''));
  reject(checkSmoke('check-mod-installations-cli.mjs', [],
    'Mod installations OK (ko/en, 288 compiled CLI calls, 12 interrupted replacements and 4 mixed-loader reviews).', ''));
  reject(checkSmoke('check-mod-installations-desktop.mjs', ['ko'],
    '[mod-installations] ko passed. 12 interrupted installs, 2 mixed-loader reviews, verified link finalization, cancellation, stale approval and scanned restore verified.', ''));
  reject(checkSmoke('check-mod-installations-cli.mjs', [],
    'Mod installations OK (ko/en, 216 compiled CLI calls, 12 interrupted replacements).', ''));
  reject(checkSmoke('check-mod-installations-desktop.mjs', ['ko'],
    '[mod-installations] ko passed. 12 interrupted installs, review, cancellation, stale approval and scanned restore verified.', ''));
});

test('mod target reports require font removal, batch preflight, retry, complete restore and separate cleanup checks', () => {
  for (const count of [250, 300, 312, 432, 540, 555, 556, 557, 617, 618, 619, 651, 652, 653, 659, 661]) {
    reject(checkSmoke('check-mod-target-cli.mjs', [],
      'Mod targets OK (ko/en, ' + count + ' compiled CLI calls, isolated Unity fixture).', ''));
  }
  reject(checkSmoke('check-mod-target-desktop.mjs', ['ko'],
    '[mod-target] ko passed. Scoped toggles and installs, cancellation, stale targets, removal recovery and read-only copy review verified.', ''));
  reject(checkSmoke('check-mod-target-desktop.mjs', ['ko'],
    '[mod-target] ko passed. Scoped toggles and installs, cancellation, stale targets, removal recovery, read-only review and confirmed copy cleanup verified.', ''));
  reject(checkSmoke('check-mod-target-desktop.mjs', ['ko'],
    '[mod-target] ko passed. Scoped toggles and installs, cancellation, stale targets, removal recovery, read-only review, confirmed restore and separate copy cleanup verified.', ''));
  reject(checkSmoke('check-mod-target-desktop.mjs', ['ko'],
    '[mod-target] ko passed. Scoped toggles and installs, cancellation, stale targets, removal recovery, read-only review, scanned mixed restore and separate copy cleanup verified.', ''));
  reject(checkSmoke('check-mod-target-desktop.mjs', ['ko'],
    '[mod-target] ko passed. Scoped toggles and installs, cancellation, stale targets, batch preflight and retry, removal recovery, read-only review, scanned mixed restore and separate copy cleanup verified.', ''));
});

test('desktop reports must be the correct outer script, exact locale and only checkpoint', () => {
  for (const [id, ko] of desktop) {
    const name = 'check-' + id + '-desktop.mjs';
    for (const locale of ['ko', 'en']) {
      const line = ko.replace(' ko ', ' ' + locale + ' ');
      const wrong = locale === 'ko' ? 'en' : 'ko';
      assert.deepEqual(checkSmoke(name, [locale], '\n' + line + '\n', ''), { ok: true });
      reject(checkSmoke(name, [wrong], line, ''));
      reject(checkSmoke(name, [locale, '--settings'], line, ''));
      const inner = line.split(' ')[0] + ' passed';
      for (const bad of [inner, 'log ' + line, line + 'FAIL', line + '\r\n' + line, line.replace('passed', 'skipped')]) {
        reject(checkSmoke(name, [locale], bad, ''));
      }
      for (const unexpected of ['[renderer:error] private', 'FATAL', '✖ FAIL', 'Error: permission denied in offline install fixture']) {
        reject(checkSmoke(name, [locale], line + '\n\n' + unexpected, ''));
        reject(checkSmoke(name, [locale], line, unexpected));
        reject(checkSmoke(name, [locale], unexpected + '\n' + line, ''));
      }
    }
  }
});

test('unrecognized scripts, invalid argument types and unrelated diagnostics cannot authorize a check', () => {
  const line = desktop.at(-1)[1];
  const name = 'check-ocr-desktop.mjs';
  for (const id of [null, '__proto__', 'constructor', 'foo.mjs', './scripts/' + name]) {
    reject(checkSmoke(id, ['ko'], line, ''));
  }
  for (const args of [undefined, {}, 'ko', [], ['ko', 'en'], ['.*']]) reject(checkSmoke(name, args, line, ''));
  reject(checkSmoke(name, ['ko'], null, ''));
  reject(checkSmoke(name, ['ko'], line, undefined));
  const warning = '(node:123) ExperimentalWarning: Type Stripping is an experimental feature and might change at any time\n' +
    '(Use \x60node --trace-warnings ...\x60 to show where the warning was created)';
  assert.deepEqual(checkSmoke(name, ['ko'], line, warning), { ok: true });
  reject(checkSmoke(name, ['ko'], line, warning + '\nError: unexpected'));
  reject(checkSmoke(name, ['ko'], line, warning.replace('Type Stripping', 'Other')));
});

test('XUnity requires path inspection before settings, recovery, backup and selection reports', () => {
  const lines = [
    '[paths] CLI JSON, text, rejected options and unchanged fixture bytes passed',
    '[paths] ko desktop and CLI agree on all 13 fixtures. Game trees unchanged.',
    '[recovery] Cancel, confirmed restore and keep verified with all three original files preserved.',
    '[settings] MelonMod UI and IPA CLI saved only reviewed files, with exact backups.',
    '[selection] Dual-host fixture verified. Only the approved MelonMod INI and its backup changed.',
  ];
  const check = (rows, ...args) => checkSmoke('check-xunity-paths.mjs', ['ko', ...args], rows.join('\r\n'), '');
  assert.deepEqual(check(lines.slice(0, 2)), { ok: true });
  assert.deepEqual(check(lines, '--settings'), { ok: true });
  reject(check(lines));
  reject(check(lines.slice(0, 2), '--settings'));
  reject(check(lines, '--settings', '--settings'));
  reject(check(lines.with(1, lines[1].replace('ko', 'en')), '--settings'));
  reject(check(lines.with(1, lines[1].replace('13', '12')), '--settings'));
  reject(check(lines.with(2, lines[3]).with(3, lines[2]), '--settings'));
  for (let i = 0; i < lines.length; i++) {
    reject(check(lines.toSpliced(i, 1), '--settings'));
    reject(check(lines.toSpliced(i, 0, lines[i]), '--settings'));
    reject(check(lines.with(i, 'quoted ' + lines[i]), '--settings'));
  }
});

const bootstrap = new URL('../desktop-flow-bootstrap.mjs', import.meta.url).href;
const fault = [
  'Error: Error: permission denied in offline install fixture',
  '    at Timeout._onTimeout (' + bootstrap + ':55:44)',
  '    at listOnTimeout (node:internal/timers:685:17)',
  '    at process.processTimers (node:internal/timers:618:7)',
];
function flow(locale) {
  const count = locale === 'ko' ? '3개 중 3개' : '3 of 3 games';
  const shot = fileURLToPath(new URL('../../out/desktop-flow-' + locale + '.png', import.meta.url));
  return [
    '[smoke] rendered 3 game rows, 3 engine filters - ' + count,
    ...flowCheckpoints,
    '[desktop-flow] ' + locale + ' passed; screenshot: ' + shot,
  ];
}
const checkFlow = (rows, errors = fault, locale = 'en') =>
  checkSmoke('check-desktop-flow.mjs', [locale], rows.join('\n'), errors.join('\r\n'));

test('full flow requires each ordered checkpoint, one locale-specific summary and the expected screenshot target', () => {
  const rows = flow('en');
  assert.equal(rows.length, 37);
  assert.equal(rows.filter(line => line.startsWith('[smoke] pending save, mod switch and removal ')).length, 1);
  assert.equal(rows.filter(line => line.startsWith('[smoke] settings preview and discard ')).length, 1);
  assert.equal(rows.filter(line => line.startsWith('[smoke] one hold notice after recheck, ')).length, 1);
  assert.deepEqual(checkFlow(rows), { ok: true });
  assert.deepEqual(checkFlow(flow('ko'), fault, 'ko'), { ok: true });
  reject(checkFlow(rows, fault, 'ko'));
  reject(checkFlow(rows.with(-1, rows.at(-1).replace(/screenshot: .+/, 'screenshot: unexpected.png'))));
  reject(checkFlow(rows.with(-1, rows.at(-1).replace('passed;', 'passedButFailed;'))));
  reject(checkFlow(rows.with(1, rows[1].replace('false', 'false,"nativeFullscreen":false'))));
  reject(checkFlow(rows.with(4, rows[5]).with(5, rows[4])));
  reject(checkFlow([...rows, '[renderer:error] late failure']));
  for (let i = 0; i < rows.length; i++) {
    reject(checkFlow(rows.toSpliced(i, 1)));
    reject(checkFlow(rows.toSpliced(i, 0, rows[i])));
    reject(checkFlow(rows.with(i, '  ' + rows[i])));
    reject(checkFlow(rows.with(i, rows[i].slice(0, -1))));
  }
});

test('only the exact, single expected updater fault is admissible in a completed full flow', () => {
  const rows = flow('en');
  const combined = rows.toSpliced(-2, 0, ...fault);
  assert.deepEqual(checkFlow(combined, []), { ok: true });
  reject(checkFlow(combined, fault));
  reject(checkFlow(rows, []));
  reject(checkFlow(rows.toSpliced(-1, 0, ...fault), []));
  reject(checkFlow([...rows, ...fault], []));
  reject(checkFlow(rows, [...fault, 'panic']));
  reject(checkFlow(rows, [...fault, ...fault]));
  reject(checkFlow(rows, fault.slice(0, 1)));
  reject(checkFlow(rows, fault.with(0, fault[0] + ' unknown')));
  reject(checkFlow(rows, fault.with(1, fault[1].replace(bootstrap, 'file:///private'))));
  reject(checkFlow(rows, fault.with(3, fault[3] + ' FATAL')));
});
