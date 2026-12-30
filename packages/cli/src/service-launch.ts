import { planServiceLaunch, t } from '@indiedeck/core';
import type { Ctx } from './commands.ts';

const usage = 'indiedeck service-launch <ollama|llama.cpp> <port> --exe <path> [--model <path>] [--dry-run] [--json]';
const label = (key: string) => t('cli.serviceLaunch.' + key);

/** Output is a description only. There is deliberately no CLI start mode. */
export async function cmdServiceLaunch({ args, flags, json }: Omit<Ctx, 'reg'>): Promise<number> {
  const reject = (reason: string) => {
    if (json || Object.hasOwn(flags, 'json')) console.log(JSON.stringify({ ok: false, reason }));
    else console.error(label(reason) + '\n' + usage);
    return reason === 'unsupported' ? 1 : 2;
  };
  const valid = Object.entries(flags).every(([key, value]) => {
    if (key === 'locale') return typeof value === 'string' && ['en', 'ko', 'system'].includes(value);
    if (key === 'exe' || key === 'model') return typeof value === 'string' && value.length > 0;
    return ['dry-run', 'json', 'no-color', 'color', 'help'].includes(key) && value === true;
  });
  if (!valid || (flags.color && flags['no-color'])) return reject('arguments');
  if (flags.help) {
    if (args.length || flags.exe || flags.model || flags['dry-run'] || flags.json) return reject('arguments');
    console.log([usage, label('summary'), label('executable'), label('model'), label('scope')].join('\n'));
    return 0;
  }
  if (args.length !== 2 || !flags.exe) return reject('arguments');
  const result = await planServiceLaunch(args[0], args[1], flags.exe, flags.model);
  if (!result.ok) return reject(result.reason);
  const { plan } = result;
  if (json) console.log(JSON.stringify({ ok: true, dryRun: true, plan }));
  else {
    console.log(label('summary'));
    console.log(plan.provider + '  ' + plan.origin);
    console.log(label('file') + '  ' + plan.executable);
    console.log(label('cwd') + '  ' + plan.cwd);
    console.log(label('args') + '  ' + JSON.stringify(plan.args));
    console.log(label('env') + '  ' + JSON.stringify(plan.env));
    console.log(label('scope'));
  }
  return 0;
}
