#!/usr/bin/env node
import { createRequire } from 'node:module';
import path from 'node:path';
import process from 'node:process';
import { loadConfig, loadRegistry, setLocale, t } from '@indiedeck/core';
import { setColorEnabled } from './ansi.ts';
import { COMMANDS, commandMap, groupLabel, type CommandGroup } from './registry.ts';
import { c, pad, width } from './ui.ts';
import { cmdModInstallations, cmdModRecovery, type Flags } from './commands.ts';
import { pendingFailure } from './pending.ts';

const require = createRequire(import.meta.url);
const { version: VERSION } = require('../package.json') as { version: string };
const privateCommands = ['local-service', 'memory', 'service-launch', 'ocr-launch', 'mod-profiles'];

/**
 * Help is rendered from the command table, not hand-aligned - which is what
 * keeps it honest when a command is added, and lets it lay out correctly when
 * the summaries are translated into a language with double-width characters.
 */
function renderHelp(): string {
  const lines: string[] = ['', `${c.bold('indiedeck')} ${c.dim(`v${VERSION}`)} - ${t('cli.tagline', undefined, 'one launcher for Unity and other indie games')}`];

  const signature = (command: (typeof COMMANDS)[number]): string =>
    command.args ? `${command.name} ${command.args}` : command.name;
  const column = Math.max(...COMMANDS.map((command) => width(signature(command)))) + 2;
  const indent = ' '.repeat(column + 2);

  const groups: CommandGroup[] = ['library', 'translation', 'mods', 'registry'];
  for (const group of groups) {
    lines.push('', c.bold(groupLabel(group)));
    for (const command of COMMANDS.filter((x) => x.group === group)) {
      const summary = t(command.summaryKey, undefined, command.summary);
      lines.push(`  ${pad(signature(command), column)}${wrap(summary, indent)}`);
      if (command.flags) lines.push(`${indent}${c.dim(command.flags)}`);
    }
  }

  lines.push(
    '',
    c.bold(t('cli.section.global', undefined, 'GLOBAL')),
    `  ${pad('--locale <code>', column)}${t('cli.help.locale', undefined, 'Output language (en, ko). Defaults to the saved preference, then the system language.')}`,
    `  ${pad('--json', column)}${t('cli.help.json', undefined, 'Machine-readable output')}`,
    `  ${pad('--no-color', column)}${t('cli.help.noColor', undefined, 'Disable colour (or set NO_COLOR)')}`,
    `  ${pad('-h, --help', column)}${t('cli.help.help', undefined, 'This text')}`,
    `  ${pad('-v, --version', column)}${t('cli.help.version', undefined, 'Version')}`,
    '',
    c.dim(t('cli.help.dataDir', undefined, 'Data lives in ~/.indiedeck (override with INDIEDECK_HOME).')),
    c.dim(t('cli.help.registryDir', undefined, 'Registry lives in ./registry (override with INDIEDECK_REGISTRY).')),
    c.dim(t('cli.help.localesDir', undefined, 'Translations live in ./locales (override with INDIEDECK_LOCALES).')),
    '',
  );
  return lines.join('\n');
}

/** Wraps a summary at ~62 visible columns, continuing under the same indent. */
function wrap(text: string, indent: string, limit = 62): string {
  const words = text.split(' ');
  const lines: string[] = [];
  let current = '';
  for (const word of words) {
    if (current && width(current) + width(word) + 1 > limit) {
      lines.push(current);
      current = word;
    } else {
      current = current ? `${current} ${word}` : word;
    }
  }
  if (current) lines.push(current);
  return lines.join(`\n${indent}`);
}

export function parseArgs(argv: string[]): { command: string; args: string[]; flags: Flags } {
  const flags: Flags = Object.create(null);
  const args: string[] = [];
  let command = '';
  // Preserve duplicates (including short aliases) for strict mode validation.
  const addFlag = (key: string, value: string | boolean) => {
    const existing = flags[key];
    if (existing === undefined) flags[key] = value;
    else if (Array.isArray(existing)) existing.push(value);
    else flags[key] = [existing, value];
  };

  for (let i = 0; i < argv.length; i++) {
    const token = argv[i]!;
    if (token.startsWith('--')) {
      const [rawKey, inlineValue] = token.slice(2).split(/=(.*)/s);
      const key = rawKey!;
      let value: string | boolean;
      if (inlineValue !== undefined) {
        value = inlineValue;
      } else if (['json', 'no-color', 'color', 'dry-run', 'check-recovery'].includes(key) ||
          (command === 'mods' && args[0] === 'installations' && ['yes', 'game-closed', 'help'].includes(key)) ||
          (command === 'local-service' && ['check', 'help', 'version'].includes(key)) ||
          (command === 'mod-profiles' && key === 'switch') ||
          ((command === 'memory' || command === 'mod-profiles') && ['write', 'help', 'version'].includes(key)) ||
          ((command === 'service-launch' || command === 'ocr-launch') && ['help', 'version'].includes(key)) ||
          // A mistyped leading option must not swallow the command and
          // turn the next argument (potentially a private URL) into its name.
          // Preserve e.g. --name local-service mods add ...
          (!command && privateCommands.includes(argv[i + 1] ?? '') &&
            !(['name', 'engine', 'backend', 'loader', 'translator', 'variant', 'endpoint', 'from', 'lang'].includes(key) &&
              commandMap().has(argv[i + 2] ?? ''))) ||
          (command === 'config' && ['paths', 'compare-paths'].includes(key))) {
        value = true;
      } else {
        const next = argv[i + 1];
        if (next !== undefined && !next.startsWith('-')) {
          value = next;
          i += 1;
        } else {
          value = true;
        }
      }
      addFlag(key, value);
      continue;
    }
    if (token.startsWith('-') && token.length > 1) {
      const short: Record<string, string> = { h: 'help', v: 'version', j: 'json' };
      for (const ch of token.slice(1)) addFlag(short[ch] ?? ch, true);
      continue;
    }
    if (!command) {
      command = token;
      // Only --version <value> after install can select a package. Never
      // turn a leading launcher version request into a game modification.
      if (command === 'install' && typeof flags.version === 'string') flags.version = true;
    } else args.push(token);
  }
  return { command, args, flags };
}

export async function main(argv: string[]): Promise<number> {
  const { command, args, flags } = parseArgs(argv);
  const modRecovery = command === 'mods' && args[0] === 'recovery';
  const modInstallations = command === 'mods' && args[0] === 'installations';
  const privateCommand = modRecovery || modInstallations || privateCommands.includes(command);

  if (flags['no-color'] === true || flags['json'] === true) setColorEnabled(false);
  else if (flags['color'] === true) setColorEnabled(true);

  // Language: --locale wins, then the saved preference, then the environment.
  const localeFlag = typeof flags['locale'] === 'string' ? (flags['locale'] as string) : undefined;
  try {
    // Standalone offline commands do not need the launcher settings.
    setLocale(localeFlag ?? (modRecovery || modInstallations || commandMap().get(command)?.standalone ? undefined : (await loadConfig()).locale));
  } catch {
    setLocale(localeFlag);
  }

  const selection = Object.hasOwn(flags, 'select-host');
  const strictConfig = selection || Object.hasOwn(flags, 'check-recovery') || Object.hasOwn(flags, 'resolve-recovery');
  const jsonError = flags.json === true || (strictConfig && Array.isArray(flags.json) && flags.json.includes(true));
  if (!privateCommand && strictConfig && (command !== 'config' || flags['help'] !== undefined || flags['version'] !== undefined)) {
    const error = t(selection ? 'core.paths.selection.cliInvalid' : 'core.paths.invalid');
    if (jsonError) console.log(JSON.stringify({ error }));
    else console.error(error);
    return 1;
  }
  const launcherVersion = command === 'install' ? flags.version === true : flags.version;
  if (launcherVersion && (!privateCommand || (!args.length && Object.keys(flags).length === 1 && flags.version === true))) {
    console.log(VERSION);
    return 0;
  }
  if (!command || (flags['help'] && !privateCommand) || command === 'help') {
    console.log(renderHelp());
    return command && command !== 'help' ? 1 : 0;
  }

  const found = commandMap().get(command);
  if (!found) {
    console.error(`${c.red(t('cli.msg.unknownCommand', undefined, 'unknown command'))} "${command}" - run \`indiedeck --help\``);
    return 2;
  }

  try {
    const context = { args, flags, json: flags['json'] === true };
    if (modRecovery) return await cmdModRecovery(context);
    if (modInstallations) return await cmdModInstallations(context);
    if (found.standalone) return await found.run(context);
    let reg;
    try {
      reg = loadRegistry();
    } catch (err) {
      console.error(c.red((err as Error).message));
      return 3;
    }
    return await found.run({ ...context, reg });
  } catch (err) {
    // A save, switch or removal can also start after CLI preflight.
    const blocked = ['install', 'config', 'mods'].includes(command) ? pendingFailure(err) : undefined;
    const message = blocked ? blocked.error :
      modInstallations ? t('cli.modInstallations.unsafe') :
      modRecovery ? t('ui.modRemovalReview.issue.unreadable') :
      command === 'mod-profiles' ? t('cli.modProfiles.storage') :
      command === 'memory' ? t('cli.translationMemory.storage') :
      command === 'service-launch' ? t('cli.serviceLaunch.failed') :
      command === 'ocr-launch' ? t('cli.ocr.failed') :
      command === 'local-service' ? t('cli.localService.failed') : (err as Error).message;
    if (jsonError) {
      console.log(JSON.stringify(blocked ?? { error: message }, null, 2));
    } else console.error(`${c.red('error:')} ${message}`);
    if (flags['trace'] && !blocked && !strictConfig && !privateCommand) console.error(err);
    return 1;
  }
}

// True when this file is the process entry point, whether run as compiled JS,
// as TypeScript via node's type stripping, or through the `indiedeck` bin shim.
const entry = process.argv[1] ? path.resolve(process.argv[1]) : '';
const invokedDirectly = entry !== '' && path.resolve(import.meta.filename) === entry;

if (invokedDirectly) {
  main(process.argv.slice(2)).then(
    (code) => {
      process.exitCode = code;
    },
    (err) => {
      console.error(err);
      process.exitCode = 1;
    },
  );
}
