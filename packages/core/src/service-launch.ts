import path from 'node:path';
import type { LocalServiceProvider } from './local-service.ts';
import { inspectFile, localPath } from './util/launch-file.ts';

export type ServiceLaunchPlan = Readonly<{
  provider: LocalServiceProvider;
  port: number;
  origin: string;
  executable: string;
  cwd: string;
  model?: string;
  args: readonly string[];
  /** Fixed overrides only. Never copy the launcher's environment to a plan. */
  env: Readonly<Record<string, string>>;
}>;

type Preview = { ok: true; plan: ServiceLaunchPlan } |
  { ok: false; reason: 'provider' | 'port' | 'executable' | 'model' | 'unsupported' };
const witnesses = new WeakMap<ServiceLaunchPlan, { executable: string; model?: string }>();

/** Local preview only. No port probe, execution, environment discovery or writes. */
export async function planServiceLaunch(
  provider: unknown, port: unknown, executable: unknown, model?: unknown,
): Promise<Preview> {
  if (provider !== 'ollama' && provider !== 'llama.cpp') return { ok: false, reason: 'provider' };
  if (typeof port !== 'string' || !/^[1-9]\d{0,4}$/.test(port) || Number(port) > 65535) return { ok: false, reason: 'port' };
  if (process.platform !== 'win32') return { ok: false, reason: 'unsupported' };
  const file = localPath(executable);
  const ollama = provider === 'ollama';
  if (!file || path.basename(file).toLowerCase() !== (ollama ? 'ollama.exe' : 'llama-server.exe')) {
    return { ok: false, reason: 'executable' };
  }
  const gguf = localPath(model);
  // Split models can cause the server to open sibling shards that the user
  // never selected and which are not covered by this single-file review.
  if (ollama ? model !== undefined : !gguf || !/\.gguf$/i.test(gguf) || /-\d+-of-\d+\.gguf$/i.test(gguf)) {
    return { ok: false, reason: 'model' };
  }
  const image = await inspectFile(file, 'executable');
  if (!image) return { ok: false, reason: 'executable' };
  const weights = gguf && await inspectFile(gguf, 'model');
  if (!ollama && !weights) return { ok: false, reason: 'model' };
  const host = '127.0.0.1:' + port;
  const env: Record<string, string> = ollama ? { OLLAMA_HOST: host, OLLAMA_NO_CLOUD: '1', OLLAMA_NOPRUNE: '1' } : {};
  const plan: ServiceLaunchPlan = Object.freeze({
    provider, port: Number(port), origin: 'http://' + host, executable: file, cwd: path.dirname(file),
    ...(gguf ? { model: gguf } : {}),
    args: Object.freeze(ollama ? ['serve'] : ['--model', gguf!, '--host', '127.0.0.1', '--port', port, '--offline', '--no-webui']),
    env: Object.freeze(env),
  });
  witnesses.set(plan, { executable: image, model: weights });
  return { ok: true, plan };
}

/** Recheck the original main-process object after scanning and before spawn.
 * An IPC copy, reconstructed plan or previously failed check cannot authorize it. */
export async function revalidateServiceLaunch(plan: ServiceLaunchPlan): Promise<boolean> {
  const original = witnesses.get(plan);
  if (!original) return false;
  if ((plan.model && await inspectFile(plan.model, 'model') !== original.model) ||
      await inspectFile(plan.executable, 'executable') !== original.executable) {
    witnesses.delete(plan);
    return false;
  }
  return witnesses.get(plan) === original;
}
