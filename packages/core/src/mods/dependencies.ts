import type { ModDependencyIssue, ModDependencyReport, ModProfileRow } from './profile-types.ts';

/** Runtime declarations are transient. An installation receipt's version can
 * describe a package with many plugins and is never a substitute for these. */
export interface PluginDeclaration {
  id: string;
  version?: string;
  requires: { id: string; min?: string; optional?: boolean }[];
  conflicts: string[];
}

export interface PluginEvidence {
  declarations: PluginDeclaration[];
  incomplete: boolean;
}

type Plugin = PluginDeclaration & { loaderId: string; file: string };
type Graph = Map<Plugin, Plugin[]>;
const key = (loaderId: string, id: string) => loaderId + '\0' + id;
const limit = 200;

// System.Version treats omitted components as older than zero. Unrecognized
// numbers or tags must never be converted into a satisfied minimum.
function parts(version: string | undefined) {
  if (!version || !/^\d{1,10}(?:\.\d{1,10}){1,3}$/.test(version)) return;
  const result = version.split('.').map(Number);
  if (result.every(v => v <= 2147483647)) return result;
}
function meets(actual: string | undefined, required: string) {
  const a = parts(actual), b = parts(required);
  if (!a || !b) return;
  for (let i = 0; i < 4; ++i) {
    const difference = (a[i] ?? -1) - (b[i] ?? -1);
    if (difference) return difference > 0;
  }
  return true;
}

// Iterative Kosaraju traversal. An upstream consumer of a cycle is blocked,
// but only members of the strongly connected component are cycle members.
function components(edges: Graph, reverse: Graph) {
  const order: Plugin[] = [];
  const visited = new Set<Plugin>();
  for (const start of edges.keys()) {
    if (visited.has(start)) continue;
    const stack = [{ node: start, next: 0 }];
    visited.add(start);
    while (stack.length) {
      const top = stack[stack.length - 1]!;
      const next = edges.get(top.node)![top.next++];
      if (!next) {
        order.push(top.node);
        stack.pop();
      } else if (!visited.has(next)) {
        visited.add(next);
        stack.push({ node: next, next: 0 });
      }
    }
  }
  const groups = new Map<Plugin, Plugin>();
  for (const start of order.reverse()) {
    if (groups.has(start)) continue;
    groups.set(start, start);
    const stack = [start];
    while (stack.length) {
      for (const parent of reverse.get(stack.pop()!)!) {
        if (groups.has(parent)) continue;
        groups.set(parent, start);
        stack.push(parent);
      }
    }
  }
  return groups;
}

export function reviewDependencies(rows: readonly ModProfileRow[], evidence: readonly PluginEvidence[],
  proposed = false): ModDependencyReport {
  const report: ModDependencyReport = { plugins: 0, unchecked: 0, total: 0, issues: [] };
  const uncertain = new Set<string>();
  const disabled = new Set<string>();
  const active = new Map<string, Plugin[]>();
  const edges: Graph = new Map(), reverse: Graph = new Map();
  // The first rows correspond to the current inventory. Saved-only rows
  // have no live evidence, and may not introduce a plugin or file path.
  for (const [index, row] of rows.entries()) {
    if (row.enabled === null) continue;
    const meta = evidence[index];
    if (!meta || meta.incomplete || row.status === 'conflict') {
      report.unchecked++;
      uncertain.add(row.loaderId);
    }
    if (!meta || row.status === 'conflict') continue;
    const enabled = proposed && (row.status === 'enable' || row.status === 'disable') ? row.savedEnabled : row.enabled;
    for (const decl of meta.declarations) {
      const id = key(row.loaderId, decl.id);
      if (!enabled) { disabled.add(id); continue; }
      const plugin = { ...decl, loaderId: row.loaderId, file: row.file };
      const providers = active.get(id) ?? [];
      providers.push(plugin);
      active.set(id, providers);
      edges.set(plugin, []);
      reverse.set(plugin, []);
    }
  }
  report.plugins = edges.size;
  const problems = new Set<Plugin>();
  function issue(plugin: Plugin, kind: ModDependencyIssue['kind'], target?: string, min?: string, version?: string) {
    problems.add(plugin);
    if (++report.total > limit) return;
    const { id, loaderId, file } = plugin;
    report.issues.push({ kind, loaderId, id, file, ...(target && { target }), ...(min && { min }), ...(version && { version }) });
  }
  for (const plugin of edges.keys()) {
    const { loaderId, id } = plugin;
    if (active.get(key(loaderId, id))!.length > 1) {
      issue(plugin, 'duplicate');
      continue;
    }
    for (const target of new Set(plugin.conflicts)) {
      if (active.has(key(loaderId, target))) issue(plugin, 'conflict', target);
    }
    const seen = new Set<string>();
    for (const dependency of plugin.requires) {
      if (dependency.optional) continue;
      const { id: target, min } = dependency;
      const marker = key(target, min ?? '');
      if (seen.has(marker)) continue;
      seen.add(marker);
      const identifier = key(loaderId, target);
      const providers = active.get(identifier);
      if (!providers) {
        issue(plugin, uncertain.has(loaderId) ? 'incomplete' : disabled.has(identifier) ? 'disabled' : 'missing', target, min);
        continue;
      }
      if (providers.length > 1) { issue(plugin, 'ambiguous', target, min); continue; }
      const provider = providers[0]!;
      edges.get(plugin)!.push(provider);
      reverse.get(provider)!.push(plugin);
      if (min !== undefined) {
        const ok = meets(provider.version, min);
        if (ok !== true) issue(plugin, ok === false ? 'version' : 'unknownVersion', target, min, provider.version);
      }
    }
  }
  const groups = components(edges, reverse);
  for (const [plugin, required] of edges) {
    const peer = required.find(p => groups.get(p) === groups.get(plugin));
    if (peer) issue(plugin, 'cycle', peer.id);
  }
  // Propagate only along required edges. Report the nearest affected
  // provider once instead of expanding every path to each root cause.
  const queue = [...problems];
  for (let i = 0; i < queue.length; ++i) {
    const cause = queue[i]!;
    for (const plugin of reverse.get(cause)!) {
      if (problems.has(plugin)) continue;
      issue(plugin, 'blocked', cause.id);
      queue.push(plugin);
    }
  }
  return report;
}
