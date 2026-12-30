import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readBepInExMetadata as read, type BepPlugin } from '../src/mods/bepinex-metadata.ts';
import { makeBepDll } from './fixtures/bepinex-dll.ts';

const sample: BepPlugin = {
  id: 'org.example.Test_1-main', version: '1.2.3.4',
  requires: [{ id: 'hard' }, { id: 'versioned', min: '2.10' }, { id: 'soft', optional: true }],
  conflicts: ['other.plugin', 'other2'],
};
const simple: BepPlugin = { id: 'second', version: '0.0', requires: [], conflicts: [] };

test('bep metadata groups out-of-order attributes by TypeDef and handles both PE layouts', () => {
  for (const pePlus of [true, false]) {
    const fixture = makeBepDll([sample, simple], { pePlus, displayName: '테스트'.repeat(25) });
    const bytes = Buffer.concat([Buffer.alloc(7), fixture, Buffer.alloc(9)]);
    const view = new Uint8Array(bytes.buffer, bytes.byteOffset + 7, fixture.length);
    assert.deepEqual(read(view), [sample, simple]);
    assert.deepEqual(Buffer.from(view), fixture);
  }
});

test('bep metadata handles wide heap and coded-index boundaries independently', () => {
  assert.deepEqual(read(makeBepDll([sample], { wideHeaps: true })), [sample]);
  assert.deepEqual(read(makeBepDll([sample, simple], { wideTables: true })), [sample, simple]);
});

test('bep metadata ignores unreferenced bytes, another assembly and non-TypeDef owners', () => {
  const misleading = Buffer.from('BepInEx BepInPlugin plugin.id 2.3.4 BepInDependency BepInIncompatibility');
  assert.equal(read(misleading), undefined);
  assert.deepEqual(read(Buffer.concat([makeBepDll([]), misleading])), []);
  assert.deepEqual(read(makeBepDll([sample], { assembly: 'Unrelated' })), []);
  assert.deepEqual(read(makeBepDll([sample], { owner: 32 + 14 })), []); // Assembly #1, not the class
  const image = makeBepDll([simple], { displayName: misleading.toString() });
  assert.deepEqual(read(image), [simple]);
});

test('bep metadata fails closed on unresolved base types, unsupported constructors and malformed flags', () => {
  for (const bytes of [
    makeBepDll([sample], { base: 'IntermediatePlugin' }),
    makeBepDll([sample], { major: 6 }),
    makeBepDll([sample], { duplicate: true }),
    makeBepDll([sample], { enumName: 'OtherFlags' }),
    makeBepDll([sample], { flags: 0 }),
    makeBepDll([sample], { flags: 3 }),
    makeBepDll([sample], { signature: [0x20, 3, 1, 14, 14, 8] }),
    makeBepDll([sample], { owner: 0xffff }),
    makeBepDll([sample], { pluginValue: Buffer.from([1, 0, 255, 0, 0]) }),
    makeBepDll([sample], { pluginValue: Buffer.from([1, 0, 1, 0xff, 0, 3, 49, 46, 50, 0, 0]) }),
    makeBepDll([sample], { pluginValue: Buffer.from([1, 0, 1, 97, 0, 3, 49, 46, 50, 1, 0]) }),
    makeBepDll([sample], { pluginValue: Buffer.from([1, 0, 1, 97, 0, 3, 49, 46, 50, 0, 0, 0]) }),
  ]) assert.equal(read(bytes), undefined);
});

test('bep metadata rejects ambiguous IDs and invalid System.Version values without partial results', () => {
  for (const id of ['', 'a/b', 'a b', 'id\u202e', 'a'.repeat(129)]) {
    assert.equal(read(makeBepDll([simple, { ...sample, id }])), undefined);
  }
  for (const version of ['', '1', 'v1.0', '1.2.3-beta', '1..2', '2. 0', '-1.0', '1.2.3.4.5', '2147483648.0']) {
    assert.equal(read(makeBepDll([simple, { ...sample, version }])), undefined);
    assert.equal(read(makeBepDll([{ ...sample, requires: [{ id: 'other', min: version }] }])), undefined);
  }
  const edge = { ...simple, version: '2147483647.0.1' };
  assert.deepEqual(read(makeBepDll([edge])), [edge]);
});

test('bep metadata bounds section, stream, table and heap accesses', () => {
  const original = makeBepDll([sample]);
  const tables = 584 + original.readUInt32LE(original.indexOf('#~\0') - 8);
  const firstRows = tables + 24 + 7 * 4; // Module, TypeRef, TypeDef, MemberRef, CA, Assembly, AssemblyRef
  const firstMember = firstRows + 10 + 5 * 6 + 2 * 14;
  const firstAttribute = firstMember + 4 * 6;
  for (const [offset, size, value] of [
    [0, 2, 0], [60, 4, 0xffffffff], [128, 4, 0], [134, 2, 97], [152, 2, 0],
    [360, 4, 0xfffffff0], [396, 4, 0xfffffff0], [520, 4, 0], [524, 4, 0xffffffff],
    [584, 4, 0], [596, 4, 0xffffffff], [original.indexOf('#Blob\0') - 8, 4, 0],
    [original.indexOf('#~\0') + 1, 1, 45], [tables + 24 + 4, 4, 0xffffffff],
    [firstRows + 4, 2, 3], [firstRows + 10 + 5 * 6 + 14, 4, 0x80],
    [firstRows + 10 + 5 * 6 + 14 + 4, 2, 0xffff],
    [firstMember + 2, 2, 65535], [firstMember + 4, 2, 65535],
    [firstAttribute, 2, 0], [firstAttribute + 2, 2, 0], [firstAttribute + 4, 2, 65535],
  ] as const) {
    const bytes = Buffer.from(original);
    bytes.writeUIntLE(value, offset, size);
    assert.equal(read(bytes), undefined, 'offset ' + offset);
  }
  for (const size of [0, 63, 152, 511, 610, original.length - 1]) {
    assert.equal(read(original.subarray(0, size)), undefined);
  }
});

test('a value inside another blob cannot be mistaken for an attribute record', () => {
  const target = Buffer.from([1, 0, 1, 97, 0, 3, 49, 46, 50, 0, 0]);
  const wrapped = Buffer.concat([Buffer.from([target.length]), target]);
  const image = makeBepDll([simple], { pluginValue: wrapped });
  const tables = 584 + image.readUInt32LE(image.indexOf('#~\0') - 8);
  const firstAttribute = tables + 24 + 7 * 4 + 10 + 5 * 6 + 2 * 14 + 4 * 6;
  const heap = 584 + image.readUInt32LE(image.indexOf('#Blob\0') - 8);
  const position = image.readUInt16LE(firstAttribute + 4);
  assert.deepEqual(image.subarray(heap + position + 1, heap + position + 1 + wrapped.length), wrapped);
  image.writeUInt16LE(position + 1, firstAttribute + 4);
  assert.equal(read(image), undefined);
});

test('bep metadata applies independent file, plugin and dependency budgets', () => {
  assert.equal(read(Buffer.alloc(32 * 1024 * 1024 + 1)), undefined);
  const many = Array.from({ length: 65 }, (_, i) => ({ ...simple, id: 'plugin' + i }));
  assert.equal(read(makeBepDll(many)), undefined);
  assert.equal(read(makeBepDll([{ ...simple, conflicts: many.map(p => p.id) }])), undefined);
  assert.equal(read(makeBepDll([{ ...simple, requires: many.map(p => ({ id: p.id })) }])), undefined);
});
