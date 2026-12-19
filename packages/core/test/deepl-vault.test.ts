import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { DeepLVault } from '../../desktop/src/deepl-vault.ts';

const first = 'mock-primary:fx', second = 'mock-secondary';

async function fixture(t: TestContext) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'indiedeck-vault-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const dir = path.join(root, 'data'), file = path.join(dir, 'deepl-vault.bin');
  // Only opaque tokens leave this fake protector. No OS secrets or network access.
  const tokens = new Map<string, string>();
  const protector = {
    isEncryptionAvailable: () => true,
    encryptString(text: string) {
      const token = randomUUID();
      tokens.set(token, text);
      return Buffer.from(token);
    },
    decryptString(bytes: Buffer) {
      const text = tokens.get(bytes.toString());
      if (!text) throw new Error(`private diagnostic ${first} ${dir}`);
      return text;
    },
  };
  return { dir, file, root, protector, vault: new DeepLVault(dir, protector) };
}

test('DeepL protects the entire collection, lists metadata and preserves exact duplicates across restarts', async t => {
  const { dir, file, vault, protector } = await fixture(t);
  assert.deepEqual(await vault.list(), []);
  const added = await vault.add(' 개인용 ', first, true);
  const { id } = added.item;
  const expected = { id, name: '개인용', free: true, isDefault: true };
  assert.deepEqual(added, { item: expected, duplicate: false });
  const bytes = await fs.readFile(file);
  for (const field of [first, id, expected.name, 'isDefault']) assert.ok(!bytes.includes(field));
  assert.deepEqual(await fs.readdir(dir), [path.basename(file)]);
  const reopened = new DeepLVault(dir, protector);
  assert.deepEqual(await reopened.add('새 별명', first, false), { item: expected, duplicate: true });
  assert.deepEqual(await fs.readFile(file), bytes);
  assert.deepEqual(await reopened.list(), [expected]);
  assert.deepEqual(await reopened.get(id), { ...expected, key: first });
});

test('DeepL serializes concurrent updates, changes defaults and refuses missing or malformed IDs', async t => {
  const { vault, dir, protector, file } = await fixture(t);
  const other = new DeepLVault(dir, protector);
  const [a, b, duplicate] = await Promise.all([
    vault.add('A', first, true), other.add('B', second, false), vault.add('C', second, true),
  ]);
  assert.deepEqual(duplicate, { item: b.item, duplicate: true });
  assert.deepEqual(await vault.list(), [a.item, b.item]);
  await vault.setDefault(b.item.id);
  assert.deepEqual(await other.list(), [{ ...a.item, isDefault: false }, { ...b.item, isDefault: true }]);
  const saved = await fs.readFile(file);
  for (const action of ['get', 'setDefault', 'remove'] as const) {
    await assert.rejects(vault[action]('../private'), { message: 'invalid' });
    await assert.rejects(vault[action](randomUUID()), { message: 'missing' });
  }
  assert.deepEqual(await fs.readFile(file), saved);
  await other.remove(b.item.id);
  assert.deepEqual(await vault.list(), [a.item]);
  await assert.rejects(vault.remove(b.item.id), { message: 'missing' });
  await vault.remove(a.item.id);
  assert.deepEqual(await other.list(), []);
  assert.equal((await vault.add('C', first, true)).item.isDefault, true);
});

test('DeepL rejects multiline values, key-shaped labels and aliases containing any saved key', async t => {
  const { vault } = await fixture(t);
  for (const key of ['', 'a b c', ' mock', 'mock\n', 'mock\r[Other]', 'mock=key', 'mock\0key', 'a'.repeat(257)]) {
    await assert.rejects(vault.add('별명', key, true), { message: 'invalid' });
  }
  for (const label of [' ', 'a\nb', 'a\u2028b', 'a\rb', randomUUID(), '0'.repeat(32),
    'X:fx', 'mock-primary', `개인 ${first}`, '가'.repeat(65)]) {
    await assert.rejects(vault.add(label, first, true), { message: 'invalid' });
  }
  await vault.add('Personal', first, true);
  for (const label of ['PERSONAL', `별명 ${first}`]) {
    await assert.rejects(vault.add(label, second, false), { message: 'invalid' });
  }
  await assert.rejects(vault.add('새 별명', 'personal', true), { message: 'invalid' });
  assert.equal((await vault.list()).length, 1);
});

test('DeepL never falls back to plaintext and sanitizes protector failures', async t => {
  const { vault, dir, file, protector } = await fixture(t);
  protector.isEncryptionAvailable = () => false;
  await assert.rejects(vault.add('A', first, true), { message: 'unavailable' });
  await assert.rejects(vault.list(), { message: 'unavailable' });
  await assert.rejects(fs.stat(dir), { code: 'ENOENT' });
  protector.isEncryptionAvailable = () => true;
  const { item } = await vault.add('A', first, true);
  const saved = await fs.readFile(file);
  protector.encryptString = text => { throw new Error(text); };
  await assert.rejects(vault.add('B', second, false), { message: 'failed' });
  assert.deepEqual(await fs.readFile(file), saved);
  assert.equal((await vault.get(item.id)).key, first);
});

test('DeepL refuses to overwrite unreadable ciphertext or malformed collections', async t => {
  const { vault, file, protector } = await fixture(t);
  const { item } = await vault.add('A', first, true);
  const entry = { ...item, key: first };
  const encode = (items: unknown[]) => protector.encryptString(JSON.stringify({ version: 1, items }));
  for (const bytes of [Buffer.alloc(0), Buffer.from('unreadable'), Buffer.alloc(1024 * 1024 + 1),
    protector.encryptString(first), encode([{ ...entry, isDefault: false }]), encode([{ ...entry, name: first }]),
    encode([entry, { ...entry, id: randomUUID(), name: 'B', isDefault: false }]),
    encode([entry, { ...entry, key: second, name: 'B', isDefault: false }])]) {
    await fs.writeFile(file, bytes);
    await assert.rejects(vault.list(), { message: 'corrupt' });
    await assert.rejects(vault.add('B', second, false), { message: 'corrupt' });
    assert.deepEqual(await fs.readFile(file), bytes);
  }
});

test('DeepL blocks directory junctions and hard-linked vaults without modifying the target', async t => {
  const { dir, file, root, vault, protector } = await fixture(t);
  const outside = path.join(root, 'outside'), target = path.join(outside, path.basename(file));
  await fs.mkdir(outside);
  const saved = protector.encryptString(JSON.stringify({ version: 1, items: [] }));
  await fs.writeFile(target, saved);
  await fs.symlink(outside, dir, process.platform === 'win32' ? 'junction' : 'dir');
  await assert.rejects(vault.list(), { message: 'corrupt' });
  await assert.rejects(new DeepLVault(path.join(dir, 'nested'), protector).add('A', first, true), { message: 'corrupt' });
  await fs.unlink(dir);
  await fs.mkdir(dir);
  await fs.link(target, file);
  await assert.rejects(vault.list(), { message: 'corrupt' });
  await assert.rejects(vault.add('A', first, true), { message: 'corrupt' });
  assert.deepEqual(await fs.readFile(target), saved);
  assert.deepEqual(await fs.readdir(outside), [path.basename(file)]);
});
