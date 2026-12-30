import path from 'node:path';
import { inspectFile, localPath } from './util/launch-file.ts';

export type OcrProvider = 'mort' | 'lunatranslator';
export type OcrLaunchPlan = Readonly<{
  provider: OcrProvider;
  executable: string;
  cwd: string;
  args: readonly [];
  /** This only describes IndieDeck's actions. The selected app is independent. */
  scope: 'indiedeck';
  capabilities: Readonly<{ screen: false; clipboard: false; network: false }>;
  externalAccess: 'independent';
  recognition: 'unverified';
}>;

type Preview = { ok: true; plan: OcrLaunchPlan } |
  { ok: false; reason: 'provider' | 'executable' | 'unsupported' };
const witnesses = new WeakMap<OcrLaunchPlan, string>();

/** Validate stored or newly selected paths before any file-system access. */
export function ocrFilePath(provider: OcrProvider, input: unknown): string | undefined {
  if (process.platform !== 'win32' || (provider !== 'mort' && provider !== 'lunatranslator')) return;
  const file = localPath(input);
  if (file && path.basename(file).toLowerCase() === provider + '.exe') return file;
}

/** Inspect at most the first 64 KiB of the selected executable. A file name
 * and a valid header cannot establish publisher identity or OCR readiness. */
export async function planOcrLaunch(provider: unknown, executable: unknown): Promise<Preview> {
  if (provider !== 'mort' && provider !== 'lunatranslator') return { ok: false, reason: 'provider' };
  if (process.platform !== 'win32') return { ok: false, reason: 'unsupported' };
  const file = ocrFilePath(provider, executable);
  if (!file) return { ok: false, reason: 'executable' };
  const witness = await inspectFile(file, 'ocr');
  if (!witness) return { ok: false, reason: 'executable' };
  const plan: OcrLaunchPlan = Object.freeze({
    provider, executable: file, cwd: path.dirname(file), args: Object.freeze([] as const),
    scope: 'indiedeck', capabilities: Object.freeze({ screen: false, clipboard: false, network: false }),
    externalAccess: 'independent', recognition: 'unverified',
  });
  witnesses.set(plan, witness);
  return { ok: true, plan };
}

/** Identifies the inspected file and its ancestors. Only the original plan
 * carries this evidence. A saved witness by itself never approves a launch. */
export function ocrWitness(plan: OcrLaunchPlan): string | undefined {
  return witnesses.get(plan);
}

export async function revalidateOcrLaunch(plan: OcrLaunchPlan): Promise<boolean> {
  const original = witnesses.get(plan);
  if (!original) return false;
  if (await inspectFile(plan.executable, 'ocr') !== original) {
    witnesses.delete(plan);
    return false;
  }
  return witnesses.get(plan) === original;
}
