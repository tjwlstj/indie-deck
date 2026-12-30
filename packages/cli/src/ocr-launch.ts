import { planOcrLaunch, t } from '@indiedeck/core';
import type { Ctx } from './commands.ts';

const usage = 'indiedeck ocr-launch <mort|lunatranslator> --exe <path> [--dry-run] [--json]';
const label = (key: string) => t('cli.ocr.' + key);

/** Offline preview only. No game, persisted link or process authority. */
export async function cmdOcrLaunch({ args, flags, json }: Omit<Ctx, 'reg'>): Promise<number> {
  const reject = (reason: string) => {
    if (json || Object.hasOwn(flags, 'json')) console.log(JSON.stringify({ ok: false, reason }));
    else console.error(label(reason) + '\n' + usage);
    return reason === 'unsupported' ? 1 : 2;
  };
  const valid = Object.entries(flags).every(([key, value]) => {
    if (key === 'locale') return typeof value === 'string' && ['en', 'ko', 'system'].includes(value);
    if (key === 'exe') return typeof value === 'string' && value.length > 0;
    return ['dry-run', 'json', 'no-color', 'color', 'help'].includes(key) && value === true;
  });
  if (!valid || (flags.color && flags['no-color'])) return reject('arguments');
  if (flags.help) {
    if (args.length || flags.exe || flags['dry-run'] || flags.json) return reject('arguments');
    console.log([usage, label('summary'), label('executable'), label('scope'), label('external')].join('\n'));
    return 0;
  }
  if (args.length !== 1 || !flags.exe) return reject('arguments');
  const result = await planOcrLaunch(args[0], flags.exe);
  if (!result.ok) return reject(result.reason);
  const { plan } = result;
  if (json) console.log(JSON.stringify({ ok: true, dryRun: true, plan }));
  else {
    console.log(label('summary'));
    console.log(plan.provider === 'mort' ? 'MORT' : 'LunaTranslator');
    console.log(label('file') + '  ' + plan.executable);
    console.log(label('cwd') + '  ' + plan.cwd);
    console.log(label('scope'));
    console.log(label('external'));
    console.log(label('recognition'));
  }
  return 0;
}
