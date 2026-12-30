import path from 'node:path';
import { fileURLToPath } from 'node:url';

// Check the *outer* scripts' reports. Inner Electron "passed" messages do not
// prove the script finished validating its profile and unchanged fixture bytes.
// Exit status, timeout and stream completion are checked by the caller.
const cli = {
  'check-local-service-cli.mjs': /^\[local-service\] Passed ([1-9]\d*) CLI runs plus in-process SIGINT\. No game, model or saved config used\.$/,
  'check-service-launch-cli.mjs': /^\[service-launch\] Passed ([1-9]\d*) built CLI runs\. No server, port probe or file changes\.$/,
  'check-translation-memory-cli.mjs': /^\[memory\] Passed ([1-9]\d*) built CLI runs with an isolated index, no installed games and no external services\.$/,
  'check-mod-target-cli.mjs': /^Mod targets OK \(ko\/en, (660) compiled CLI calls, isolated Unity fixture\)\.$/,
  'check-mod-installations-cli.mjs': /^Mod installations OK \(ko\/en, (432) compiled CLI calls, 12 interrupted replacements, 4 mixed-loader reviews, 8 interrupted first installs and removal\)\.$/,
  'check-mod-profiles-cli.mjs': /^Mod profiles OK \(ko\/en, (129) compiled CLI calls, isolated game and launcher profile\)\.$/,
  'check-ocr-cli.mjs': /^\[ocr-launch\] Passed ([1-9]\d*) built CLI runs\. No process, network, settings access or file changes\.$/,
};
const desktop = {
  'check-local-service-desktop.mjs': '[service] {lang} passed. Preview, consent, cancellation, redaction and unchanged settings verified.',
  'check-managed-service-desktop.mjs': '[managed] {lang} passed. Synthetic processes, local port checks and unchanged settings verified.',
  'check-translation-memory-desktop.mjs': '[memory] {lang} desktop passed. Games and settings unchanged. No network calls.',
  'check-mod-target-desktop.mjs': '[mod-target] {lang} passed. Scoped toggles and installs, cancellation, stale targets, batch preflight and retry, font and translator removal, removal recovery, read-only review, scanned mixed restore and separate copy cleanup verified.',
  'check-mod-profiles-desktop.mjs': '[mod-profiles] {lang} passed. Dependency gates, cancellation, scanned switch, crash recovery and game isolation verified.',
  'check-mod-installations-desktop.mjs': '[mod-installations] {lang} passed. 12 interrupted replacements, 2 mixed-loader reviews, 4 interrupted first installs, link finalization, cancellation, stale approval, scanned restore and removal verified.',
  'check-ocr-desktop.mjs': '[ocr] {lang} passed. Link, preview, ownership, cancellation, isolation and no game writes verified.',
};

function paths(locale, settings) {
  const lines = [
    '[paths] CLI JSON, text, rejected options and unchanged fixture bytes passed',
    '[paths] ' + locale + ' desktop and CLI agree on all 13 fixtures. Game trees unchanged.',
  ];
  if (settings) lines.push(
    '[recovery] Cancel, confirmed restore and keep verified with all three original files preserved.',
    '[settings] MelonMod UI and IPA CLI saved only reviewed files, with exact backups.',
    '[selection] Dual-host fixture verified. Only the approved MelonMod INI and its backup changed.',
  );
  return lines;
}

// Fixed fixture contract shared with the negative tests. Include every
// checkpoint in order, even when the old smoke runner checks only a prefix.
export const flowCheckpoints = Object.freeze([
  '[smoke] startup verified {"fullscreenRequested":false,"nativeFullscreen":false,"rendererGamingMode":false}',
  '[smoke] detail for "Aster Test Game": 6 facts, 9 translator plans, 0 config sections / 0 settings',
  '[smoke] bundled browser companion exported and version verified; no browser profile was changed',
  '[smoke] mocked security gates: scoped scan → reload/cancel → attention/error game and mod activation blocked → foreign IPC rejected → explicit signature update; unchanged game bytes, no real scan/update/game process',
  '[smoke] live installation log retained across streamed progress, reload and completion',
  '[smoke] translation form preview/save → persistent feedback → non-secret provider boolean → fallback controls → independent launcher defaults passed',
  '[smoke] targeted translation settings repair preview and apply passed',
  '[smoke] font evidence, runtime recheck and message priority verified',
  '[smoke] one hold notice after recheck, other priorities, cancel, game switch, reload and focusable backup log verified',
  '[smoke] managed BepInEx + MelonLoader + nested IPA cleanup, target and retained user files passed',
  '[smoke] duplicate translator invalidated preview and preserved conflicting settings',
  '[smoke] exact-file confirmation → duplicate cleanup/reinstall → retained backup and unchanged loader/mod/config/translation/font passed',
  '[smoke] old/current options → registered schema reference → reinstall preservation → retained comparison and old-version option introduction review passed',
  '[smoke] manual dual-loader reinstall → cancel MelonLoader → select BepInEx → backup and removal passed',
  '[smoke] nested manual plugin → cancel → confirm → recoverable backup and refresh passed',
  '[smoke] pending save, mod switch and removal blocked install, font, cleanup and fresh actions; late reinstall refused, game unchanged and controls rechecked',
  '[smoke] settings preview and discard available, mod writes held before scanning and recovery priority rechecked',
  '[smoke] fresh translator install after forced cleanup → redetect → uninstall; original config, mod and quarantine preserved',
  '[smoke] translation file access → detect new output → reveal generated file, open text and language folders; manual translation preserved',
  '[smoke] fresh install conflict → review/cancel → verified backup and force install → original provider restored',
  '[smoke] fresh font scan failure → font-only retry; force confirmation → TMP atlas and fallback → original INI restored',
  '[smoke] font opt-out → translator install → reload → standalone font + config/receipt refresh → ordered removal → integrated font install/removal passed',
  '[smoke] existing external TMP atlas → translator-only install → manual link available → uninstall preserved original bytes',
  '[smoke] RPG Maker → mocked single-exe handoff → tool-only fallback → external file refresh → live status invalidation/restoration → disconnect and IPC authority checks passed; no real MTool/game process was started',
  '[smoke] ZIP → explicit product/edition grouping → preserved active copy → version activation/reload/revert → library refresh; original archives and predecessor preserved',
  '[smoke] browser companion metadata → explicit managed-product reference → fixed browser/client handoff → reload/removal; no authentication claims or payload changes',
  '[smoke] library keyboard focus and settings navigation retained the active row, favorite, language draft and collapsed guide',
  '[smoke] selected game readable during full scan',
  '[smoke] quick results → renderer reload → cancel/retained revision → drive quota → continue → complete',
  '[smoke] offline Steam artwork search → explicit choice → saved mapping → renderer reload passed',
  '[smoke] manual cover picker and native File drop → launcher-owned persistence/reload → reset fallback → ordinary game product link passed',
  '[smoke] product artwork metadata → explicit preview → installed-game-only apply → independent connection save → persisted reload passed; offline CDN fixture only',
  '[smoke] read-only candidate preview → hidden list image without image nodes → explicit adult and purchase labels → combined filters → persisted renderer reload passed',
  '[smoke] gaming mode and guarded owned-game lifecycle → single keyboard activation and modal boundary → duplicate/write gates → opaque second-instance shortcut → native lnk verified; synthetic children only, no Xbox/Steam registration or process priority change',
  '[smoke] launcher update mock flow: explicit download/progress → renderer reload recovery → busy restart rejected → native failure unlocked → retry/reservation passed; no real updater download/install/restart',
]);

function matchesFixtureError(lines) {
  const location = '    at Timeout._onTimeout (' + new URL('../desktop-flow-bootstrap.mjs', import.meta.url).href + ':';
  return lines.length === 4 &&
    lines[0] === 'Error: Error: permission denied in offline install fixture' &&
    lines[1].startsWith(location) && /^[1-9]\d*:[1-9]\d*\)$/.test(lines[1].slice(location.length)) &&
    /^    at listOnTimeout \(node:internal\/timers:\d+:\d+\)$/.test(lines[2]) &&
    /^    at process\.processTimers \(node:internal\/timers:\d+:\d+\)$/.test(lines[3]);
}

const fail = reason => ({ ok: false, reason });
const linesOf = text => text.split(/\r?\n/).filter(line => line !== '');
function compare(lines, expected) {
  if (lines.length !== expected.length) return fail('marker-count');
  return expected.every((value, i) => value === lines[i]) ? { ok: true } : fail('marker-mismatch');
}

function desktopFlow(locale, lines, err, screens) {
  const count = locale === 'ko' ? '3개 중 3개' : '3 of 3 games';
  const screenshot = path.join(screens ?? fileURLToPath(new URL('../../out', import.meta.url)), 'desktop-flow-' + locale + '.png');
  // The offline bootstrap deliberately denies one native install. The stack
  // may be delivered on stderr or forwarded in the Electron stdout stream.
  // An error after the update checkpoint or a second stack is not expected.
  const fault = err.length ? err : lines.splice(flowCheckpoints.length, 4);
  if (!matchesFixtureError(fault)) return fail('fixture-error');
  return compare(lines, [
    '[smoke] rendered 3 game rows, 3 engine filters - ' + count,
    ...flowCheckpoints,
    '[desktop-flow] ' + locale + ' passed; screenshot: ' + screenshot,
  ]);
}

export function checkSmoke(script, args, stdout, stderr, screens) {
  if (typeof script !== 'string' || !Array.isArray(args) || typeof stdout !== 'string' || typeof stderr !== 'string') {
    return fail('invalid-input');
  }
  const lines = linesOf(stdout);
  const err = linesOf(stderr);
  // Node 22 emits this exact diagnostic when importing a TypeScript fixture.
  if (/^\(node:\d+\) ExperimentalWarning: Type Stripping is an experimental feature and might change at any time$/.test(err[0]) &&
      err[1] === '(Use \x60node --trace-warnings ...\x60 to show where the warning was created)') {
    err.splice(0, 2);
  }
  if (script !== 'check-desktop-flow.mjs' && err.length) return fail('unexpected-stderr');
  if (Object.hasOwn(cli, script)) {
    if (args.length) return fail('arguments');
    if (lines.length !== 1) return fail('marker-count');
    const match = cli[script].exec(lines[0]);
    if (!match || !Number.isSafeInteger(Number(match[1]))) return fail('marker-mismatch');
    return { ok: true, calls: Number(match[1]) };
  }
  const [locale] = args;
  const settings = script === 'check-xunity-paths.mjs' && args.length === 2 && args[1] === '--settings';
  if ((locale !== 'ko' && locale !== 'en') || (args.length !== 1 && !settings)) return fail('arguments');
  if (script === 'check-desktop-flow.mjs') return desktopFlow(locale, lines, err, screens);
  if (script === 'check-xunity-paths.mjs') return compare(lines, paths(locale, settings));
  if (!Object.hasOwn(desktop, script)) return fail('unknown-script');
  return compare(lines, [desktop[script].replace('{lang}', locale)]);
}
