import process from 'node:process';
import type { Flags } from './commands.ts';

// Duplicates arrive as arrays. Neither duplicates nor --write=<value>
// count as an explicit request to persist the supplied JSON.
export function validPipeFlags(flags: Flags): boolean {
  if (flags.color && flags['no-color']) return false;
  return Object.entries(flags).every(([key, value]) => {
    if (key === 'locale') return typeof value === 'string' && ['en', 'ko', 'system'].includes(value);
    return ['write', 'json', 'no-color', 'color', 'help'].includes(key) && value === true;
  });
}

// One bounded UTF-8 object. The default covers two fully escaped memory strings.
export async function requestFromPipe(
  empty?: Record<string, string>,
  maxBytes = 128 * 1024,
): Promise<Record<string, string> | undefined> {
  if (process.stdin.isTTY) return empty;
  const chunks: Buffer[] = [];
  let size = 0;
  try {
    for await (const bytes of process.stdin) {
      size += bytes.length;
      if (size > maxBytes) return;
      chunks.push(bytes);
    }
    const text = new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks));
    if (!text.trim()) return empty;
    const request: unknown = JSON.parse(text);
    if (!request || typeof request !== 'object' || Array.isArray(request) ||
        Object.values(request).some(field => typeof field !== 'string')) return;
    // JSON.parse silently takes the last duplicate action or revision. Count
    // keys in this flat object, respecting quoted text and escaped quotes.
    const tokens = text.match(/"(?:[^"\\]|\\.)*"\s*:?/gu) ?? [];
    if (tokens.filter(token => token.endsWith(':')).length !== Object.keys(request).length) return;
    return request as Record<string, string>;
  } catch { return; }
}

// Preserve exact strings for JSON consumers without letting stored text
// inject terminal controls or override the order of the surrounding output.
export const quoted = (value: unknown) => JSON.stringify(value).replace(
  /[\u007f-\u009f\u061c\u200e\u200f\u2028-\u202e\u2066-\u2069]/g,
  ch => '\\u' + ch.charCodeAt(0).toString(16).padStart(4, '0'),
);
