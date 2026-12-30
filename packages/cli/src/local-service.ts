import process from 'node:process';
import { checkLocalService, previewLocalService, t } from '@indiedeck/core';
import type { Ctx } from './commands.ts';

const usage = 'indiedeck local-service <ollama|llama.cpp> <origin> [--dry-run | --check] [--json]';
const label = (key: string) => t('cli.localService.' + key);

/** The only network operation is an explicit check of a validated core plan.
 * Never echo rejected arguments, exception text, headers or response bodies. */
export async function cmdLocalService({ args, flags, json }: Omit<Ctx, 'reg'>): Promise<number> {
  const reject = (reason: 'arguments' | 'provider' | 'address') => {
    if (json || Object.hasOwn(flags, 'json')) console.log(JSON.stringify({ ok: false, reason }));
    else console.error(label(reason) + '\n' + usage);
    return 2;
  };
  const valid = Object.entries(flags).every(([key, value]) => {
    if (key === 'locale') return typeof value === 'string' && ['en', 'ko', 'system'].includes(value);
    return ['check', 'dry-run', 'json', 'no-color', 'color', 'help'].includes(key) && value === true;
  });
  if (!valid || (flags.check && flags['dry-run']) || (flags.color && flags['no-color'])) return reject('arguments');
  if (flags.help) {
    if (args.length || flags.check || flags['dry-run'] || flags.json) return reject('arguments');
    console.log([usage, label('summary'), label('address'), label('scope')].join('\n'));
    return 0;
  }
  if (args.length !== 2) return reject('arguments');
  const preview = previewLocalService(args[0], args[1]);
  if (!preview.ok) return reject(preview.reason);
  const { plan } = preview;
  if (!json) {
    console.log(label(flags.check ? 'checking' : 'preview'));
    console.log(plan.method + ' ' + plan.url);
    console.log(label('scope'));
  }
  if (!flags.check) {
    if (json) console.log(JSON.stringify({ ok: true, plan }));
    return 0;
  }

  const controller = new AbortController();
  const cancel = () => controller.abort();
  process.once('SIGINT', cancel);
  try {
    const result = await checkLocalService(plan, controller.signal);
    const ok = result.status === 'compatible';
    if (json) console.log(JSON.stringify({ ok, plan, result }));
    else {
      console.log(label(result.status));
      if (result.modelCount !== undefined) console.log(t('cli.localService.count', { count: result.modelCount }));
    }
    return ok ? 0 : result.status === 'cancelled' ? 130 : 1;
  } finally {
    process.removeListener('SIGINT', cancel);
  }
}
