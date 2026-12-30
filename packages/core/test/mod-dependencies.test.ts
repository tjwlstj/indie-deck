import assert from 'node:assert/strict';
import { test } from 'node:test';
import { reviewDependencies, type PluginDeclaration } from '../src/mods/dependencies.ts';
import { readGDWeaveMetadata, maxManifestBytes } from '../src/mods/gdweave-metadata.ts';
import type { ModProfileRow } from '../src/mods/profile-types.ts';

function entry(id: string, required: string[] = [], options: Partial<PluginDeclaration> = {}, loaderId = 'bepinex5') {
  const row: ModProfileRow = {
    loaderId, file: 'Mods/' + id + '.dll', name: id, enabled: true, savedEnabled: null,
    status: 'current', owner: 'user', savedOwner: null, version: '9.9.9', savedVersion: null,
  };
  return { row, metadata: { incomplete: false, declarations: [{ id, requires: required.map(id => ({ id })), conflicts: [], ...options }] } };
}
function check(items: ReturnType<typeof entry>[], proposed = false) {
  return reviewDependencies(items.map(item => item.row), items.map(item => item.metadata), proposed);
}

test('minimum versions compare System.Version components, never receipt versions or tags', () => {
  const consumer = entry('A', [], { requires: [{ id: 'B', min: '1.10.0' }] });
  for (const [version, expected] of [
    [undefined, 'unknownVersion'], ['local', 'unknownVersion'], ['1.10-rc', 'unknownVersion'],
    ['2147483648.0', 'unknownVersion'], ['1.9.9', 'version'], ['1.10', 'version'],
    ['1.10.0', undefined], ['1.10.0.0', undefined], ['2.0', undefined],
  ] as const) {
    const current = check([consumer, entry('B', [], { version })]);
    assert.equal(current.issues[0]?.kind, expected, version);
    assert.equal(current.total, expected ? 1 : 0);
  }
});

test('duplicate active GUIDs cannot silently satisfy a requirement and optional edges cannot block it', () => {
  const items = [entry('A', ['B']), entry('B'), entry('B'),
    entry('D', [], { requires: [{ id: 'Absent', optional: true }], conflicts: ['Absent'] })];
  assert.deepEqual(check(items).issues.map(i => i.kind), ['ambiguous', 'duplicate', 'duplicate']);
  items[2]!.row.enabled = false;
  assert.equal(check(items).total, 0);
  items[1]!.row.enabled = false;
  assert.equal(check(items).issues[0]?.kind, 'disabled');
});

test('dependencies stay within one loader and use exact IDs, incomplete evidence is scoped to that loader', () => {
  const items = [entry('A', ['B', 'c']), entry('C'), entry('B', [], {}, 'gdweave')];
  items[2]!.metadata.incomplete = true;
  assert.deepEqual(check(items).issues.map(i => i.kind), ['missing', 'missing']);
  items[1]!.metadata.incomplete = true;
  assert.deepEqual(check(items).issues.map(i => i.kind), ['incomplete', 'incomplete']);
  assert.equal(check(items).unchecked, 2);
});

test('cycles report only their own members, including a self edge and a second distinct component', () => {
  const items = [entry('A', ['B']), entry('B', ['C']), entry('C', ['B']), entry('Tail', ['A']),
    entry('Loop', ['Loop']), entry('D', ['E']), entry('E', ['D', 'A']), entry('Unrelated')];
  const result = check(items);
  assert.deepEqual(result.issues.filter(i => i.kind === 'cycle').map(i => [i.id, i.target]),
    [['B', 'C'], ['C', 'B'], ['Loop', 'Loop'], ['D', 'E'], ['E', 'D']]);
  assert.deepEqual(result.issues.filter(i => i.kind === 'blocked').map(i => [i.id, i.target]), [['A', 'B'], ['Tail', 'A']]);
});

test('estimate changes only eligible rows, preserves new plugins and rejects ambiguous providers as evidence', () => {
  const list = [entry('A', ['B'], { conflicts: ['C'] }), entry('B'), entry('C')];
  Object.assign(list[1]!.row, { status: 'enable', enabled: false, savedEnabled: true });
  list[2]!.row.status = 'added';
  assert.deepEqual(check(list).issues.map(i => i.kind), ['conflict', 'disabled']);
  assert.deepEqual(check(list, true).issues.map(i => i.kind), ['conflict']);
  list[1]!.row.status = 'changed';
  assert.deepEqual(check(list, true).issues.map(i => i.kind), ['conflict', 'disabled']);
  list[1]!.row.status = 'conflict';
  const estimate = check(list, true);
  assert.equal(estimate.unchecked, 1);
  assert.deepEqual(estimate.issues.map(i => i.kind), ['conflict', 'incomplete']);
  assert.equal(list[1]!.row.enabled, false);
});

test('long dependency chains are iterative and issue lists stay bounded without dropping total counts', () => {
  const items = Array.from({ length: 2048 }, (_, index) => entry(String(index), [String(index + 1)]));
  const report = check(items);
  assert.equal(report.plugins, 2048);
  assert.equal(report.issues.length, 200);
  assert.equal(report.total, 2048);
  assert.equal(report.issues[0]?.kind, 'missing');
  assert.equal(report.issues[1]?.kind, 'blocked');
  items[2047]!.metadata.declarations[0]!.requires = [{ id: '0' }];
  const cycle = check(items);
  assert.equal(cycle.total, 2048);
  assert.ok(cycle.issues.every(issue => issue.kind === 'cycle'));
});

const read = (source: string) => readGDWeaveMetadata(Buffer.from(source), new Set(['bin/plugin.dll', 'mod.pck']));
test('GDWeave parses only supported fields, resolves payload references against the known inventory', () => {
  assert.deepEqual(read(JSON.stringify({
    Id: 'Test-모드', Dependencies: ['A', 'B'], Metadata: { Version: '1.2.3', Description: 'private' },
    AssemblyPath: '.\\bin\\plugin.dll', PackPath: 'mod.pck', Conflicts: ['ignored'], URL: 'private',
  })), { id: 'Test-모드', version: '1.2.3', requires: [{ id: 'A' }, { id: 'B' }], conflicts: [] });
  assert.deepEqual(read('{"Id":"Solo"}'), { id: 'Solo', requires: [], conflicts: [] });
});

test('malformed, ambiguous and excessive manifests yield no partial declaration', () => {
  for (const text of [
    '{"id":"lowercase"}', '{"Id":"..\\\\test"}', '{"Id":"A","\\u0049d":"B"}', '{"Id":"A","Dependencies":null}',
    '{"Id":"A","Dependencies":["B","B"]}', '{"Id":"A","Dependencies":[{"Id":"B"}]}',
    '{"Id":"A","AssemblyPath":"../../bin/plugin.dll"}', '{"Id":"A","AssemblyPath":"missing.dll"}',
    '{"Id":"A","Metadata":{"Version":4}}', '{"Id":"A","Metadata":{"Version":"1","Version":"2"}}',
    JSON.stringify({ Id: 'A', Dependencies: Array.from({ length: 129 }, (_, i) => 'B' + i) }),
    '{"Id":"A","Other":' + '['.repeat(33) + ']'.repeat(33) + '}',
    '{"Id":"A"}' + ' '.repeat(maxManifestBytes),
  ]) assert.equal(read(text), undefined);
  assert.equal(readGDWeaveMetadata(Buffer.from([0xff, 0xfe]), new Set()), undefined);
});
