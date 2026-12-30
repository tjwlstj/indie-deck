import type { PluginDeclaration } from './dependencies.ts';

export const maxManifestBytes = 64 * 1024;
const object = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === 'object' && !Array.isArray(value);
const validId = (value: unknown): value is string => typeof value === 'string' && value === value.trim() &&
  /^[\p{L}\p{N}][\p{L}\p{N} ._()-]{0,127}$/u.test(value);

// JSON.parse accepts repeated keys. Scan tokens only after syntax validation,
// distinguish nested object scopes and treat escaped spellings as the same key.
function uniqueFields(text: string) {
  const stack: Set<string>[] = [];
  for (const token of text.matchAll(/"(?:[^"\\]|\\.)*"\s*:?|[[\]{}]/gu)) {
    const part = token[0];
    if (part === '{' || part === '[') {
      if (stack.length >= 32) return false;
      stack.push(new Set());
    } else if (part === '}' || part === ']') stack.pop();
    else if (part.endsWith(':')) {
      const key = JSON.parse(part.slice(0, -1)) as string;
      const keys = stack.at(-1)!;
      if (keys.has(key)) return false;
      keys.add(key);
    }
  }
  return true;
}

function usablePath(input: unknown, knownFiles: ReadonlySet<string>) {
  if (input == null) return true;
  if (typeof input !== 'string' || !input.length || input.length > 1024) return false;
  const file = input.replace(/\\/g, '/').replace(/^(?:\.\/)+/g, '');
  if (file.split('/').some(p => !p || p === '..' || p === '.' || /[:\0]/.test(p))) return false;
  // Never open a path from a manifest. Check only the regular files that
  // were already identified while walking this mod's directory.
  return knownFiles.has(file);
}

/** GDWeave v2.0.14 uses Id and a list of exact, case-sensitive dependency
 * strings. Metadata.Version does not impose version requirements. */
export function readGDWeaveMetadata(bytes: Uint8Array, knownFiles: ReadonlySet<string>): PluginDeclaration | undefined {
  if (!bytes.length || bytes.length > maxManifestBytes) return;
  try {
    const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    const data: unknown = JSON.parse(text);
    if (!object(data) || !uniqueFields(text) || !validId(data.Id)) return;
    const required = Object.hasOwn(data, 'Dependencies') ? data.Dependencies : [];
    if (!Array.isArray(required) || required.length > 128 || !required.every(validId) ||
        new Set(required).size !== required.length) return;
    if (!usablePath(data.AssemblyPath, knownFiles) || !usablePath(data.PackPath, knownFiles)) return;
    if (data.Metadata != null && !object(data.Metadata)) return;
    if (object(data.Metadata)) {
      for (const key of ['Name', 'Version', 'Description', 'Author', 'Homepage']) {
        if (data.Metadata[key] != null && typeof data.Metadata[key] !== 'string') return;
      }
    }
    const version = data.Metadata?.Version;
    return {
      id: data.Id, requires: required.map(id => ({ id })), conflicts: [],
      ...(typeof version === 'string' && /^v?\d{1,10}(?:\.\d{1,10}){1,3}$/.test(version) && { version }),
    };
  } catch {
    return;
  }
}
