import { groups, skipIpa, excludedIpa } from './xunity.mjs';

// No commands, file paths or arguments are ever taken from a previous report.
const languages = ['ko', 'en'];
const seconds = 1000;
const stage = (id, kind, args, timeout = 240) => ({ id, kind, args, timeoutMs: timeout * seconds });
const source = (id, tests, extras = []) => stage(id, 'tests', [
  '--test', '--test-concurrency=1', '--experimental-strip-types',
  '--test-reporter=./scripts/offline/reporter.mjs', ...extras, ...tests,
], 480);
const core = names => names.map(name => 'packages/core/test/' + name + '.test.ts');
const smoke = (id, script, ...args) => ({
  ...stage(id, 'smoke', ['--experimental-strip-types', 'scripts/' + script, ...args], script === 'check-desktop-flow.mjs' ? 450 : 300),
  script, parameters: args,
});
const locales = (id, script, ...args) => languages.map(lang => smoke(id + '.' + lang, script, lang, ...args));

function feature(group, name, tests, cli = name) {
  const id = group + '.' + name;
  return [
    source(id + '.source', core(tests)),
    smoke(id + '.cli', 'check-' + cli + '-cli.mjs'),
    ...locales(id, 'check-' + name + '-desktop.mjs'),
  ];
}

export function matrix(version) {
  return [
    stage('build', 'build', ['node_modules/typescript/bin/tsc', '--build', '--force', '--pretty', 'false']),
    stage('metadata', 'metadata', ['scripts/check-release.mjs', 'v' + version]),
    stage('registry', 'registry', ['packages/cli/dist/index.js', 'registry', 'check', '--json', '--locale', 'en']),
    source('verifier', ['scripts/offline/markers.test.mjs', 'scripts/offline/reporter.test.mjs', 'scripts/offline/runner.test.mjs',
      'scripts/offline/execution.test.mjs']),
    ...Object.entries(groups).map(([group, names]) => {
      const ipa = group === 'installation';
      return { ...source('p0.' + group, core(names), ipa ? [skipIpa] : []), excluded: ipa ? [excludedIpa] : [] };
    }),
    // --settings includes the entire read-only CLI/desktop comparison first.
    ...locales('p0.paths', 'check-xunity-paths.mjs', '--settings'),
    ...feature('p1', 'local-service', ['local-service', 'local-service-reviews']),
    ...feature('p1', 'managed-service', ['service-launch', 'managed-service', 'security-controller'], 'service-launch'),
    ...feature('p1', 'translation-memory', ['translation-memory']),
    ...feature('p2', 'mod-target', ['mod-target', 'mod-concurrency', 'mod-concurrency-registry', 'mod-removal', 'mod-recovery-review', 'mod-recovery-crash', 'mod-removal-progress', 'mod-removal-cleanup', 'mod-removal-restore', 'mod-removal-mixed-restore', 'mod-removal-batch', 'component-removal-batch', 'component-backup']),
    ...feature('p2', 'mod-installations', ['mod-installations', 'mod-receipt-publication', 'mod-first-install']),
    ...feature('p2', 'mod-profiles', ['mod-profiles', 'mod-dependencies', 'bepinex-metadata', 'mod-switch-crash']),
    ...feature('p3', 'ocr', ['ocr-launch', 'ocr-tools']),
    ...locales('flow', 'check-desktop-flow.mjs'),
  ];
}

export const validId = id => typeof id === 'string' && /^\d{8}T\d{9}Z-[a-f0-9]{12}$/.test(id);
export function parseOptions(args) {
  const result = {};
  for (let i = 0; i < args.length; i++) {
    const flag = args[i];
    const key = flag.slice(2);
    if (Object.hasOwn(result, key)) throw Error('duplicate-option');
    if (['--list', '--strict', '--json', '--help'].includes(flag)) result[key] = true;
    else if (flag === '--retry' && validId(args[i + 1])) result.retry = args[++i];
    else if (flag === '--only' && /^[a-z0-9-]+(?:[.,][a-z0-9-]+)*$/.test(args[i + 1] ?? '')) {
      result.only = args[++i].split(',');
    } else throw Error('invalid-option');
  }
  if ((result.retry && result.only) || (result.help && args.length !== 1)) throw Error('conflicting-options');
  return result;
}

export function selection(all, options, prior) {
  if (options.retry) {
    if (!prior || prior.id !== options.retry || prior.format !== 1 ||
        !Array.isArray(prior.stages) || prior.state !== 'finished' || prior.invalidated) throw Error('invalid-retry');
    const retry = new Set();
    const seen = new Set();
    for (const row of prior.stages) {
      if (!row || !all.some(s => s.id === row.id) || seen.has(row.id)) throw Error('invalid-retry');
      seen.add(row.id);
      if (['failed', 'blocked', 'timeout', 'cancelled', 'error'].includes(row.status)) retry.add(row.id);
      else if (!['passed', 'partial'].includes(row.status)) throw Error('invalid-retry');
    }
    if (!retry.size) throw Error('no-failed-stages');
    return all.filter(s => s.id === 'build' || retry.has(s.id));
  }
  if (!options.only) return all;
  const ids = new Set(['build']);
  for (const prefix of options.only) {
    const matches = all.filter(s => s.id === prefix || s.id.startsWith(prefix + '.'));
    if (!matches.length) throw Error('unknown-stage');
    for (const s of matches) ids.add(s.id);
  }
  return all.filter(s => ids.has(s.id));
}
