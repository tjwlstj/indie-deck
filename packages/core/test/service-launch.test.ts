import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { planServiceLaunch, revalidateServiceLaunch } from '../src/service-launch.ts';

const windows = { skip: process.platform !== 'win32' };

// Synthetic headers only. No fixture contains code or usable model weights.
function pe() {
  const bytes = Buffer.alloc(1024);
  bytes.writeUInt16LE(0x5a4d);
  bytes.writeUInt32LE(0x80, 0x3c);
  bytes.writeUInt32LE(0x4550, 0x80);
  bytes.writeUInt16LE(0x8664, 0x84);
  bytes.writeUInt16LE(1, 0x86);
  bytes.writeUInt16LE(0xf0, 0x94);
  bytes.writeUInt16LE(0x22, 0x96);
  bytes.writeUInt16LE(0x20b, 0x98);
  return bytes;
}

function gguf() {
  const bytes = Buffer.alloc(128);
  bytes.write('GGUF');
  bytes.writeUInt32LE(3, 4);
  bytes.writeBigUInt64LE(1n, 8);
  bytes.writeBigUInt64LE(1n, 16);
  return bytes;
}

async function fixture(t: TestContext) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'indiedeck-plan-'));
  t.after(() => fs.rm(root, { recursive: true, force: true, maxRetries: 3 }));
  const bin = path.join(root, '테스트 폴더', 'bin');
  await fs.mkdir(bin, { recursive: true });
  const ollama = path.join(bin, 'ollama.exe');
  const llama = path.join(bin, 'llama-server.exe');
  const model = path.join(root, '선택한 모델.gguf');
  await fs.writeFile(ollama, pe());
  await fs.writeFile(llama, pe());
  await fs.writeFile(model, gguf());
  return { root, bin, ollama, llama, model };
}

test('reject invalid services and ambiguous ports before touching the filesystem', async () => {
  assert.deepEqual(await planServiceLaunch('other', '123', null), { ok: false, reason: 'provider' });
  for (const port of [null, 8080, '0', '65536', '0001', ' 80', '80 ', '1.0', '-1', '1e3', '8\n', ['8080']]) {
    assert.deepEqual(await planServiceLaunch('ollama', port, null), { ok: false, reason: 'port' });
  }
  if (process.platform !== 'win32') {
    assert.deepEqual(await planServiceLaunch('ollama', '8080', null), { ok: false, reason: 'unsupported' });
  }
});

test('previews bind immutable provider-specific loopback arguments without inheriting secrets', windows, async t => {
  const { root, bin, ollama, llama, model } = await fixture(t);
  const before = await fs.readdir(root, { recursive: true });
  const first = await planServiceLaunch('ollama', '1', ollama);
  const second = await planServiceLaunch('llama.cpp', '65535', llama, model);
  assert.ok(first.ok && second.ok);
  assert.deepEqual(first.plan, {
    provider: 'ollama', port: 1, origin: 'http://127.0.0.1:1', executable: ollama, cwd: bin, args: ['serve'],
    env: { OLLAMA_HOST: '127.0.0.1:1', OLLAMA_NO_CLOUD: '1', OLLAMA_NOPRUNE: '1' },
  });
  assert.deepEqual(second.plan, {
    provider: 'llama.cpp', port: 65535, origin: 'http://127.0.0.1:65535', executable: llama, cwd: bin, model,
    args: ['--model', model, '--host', '127.0.0.1', '--port', '65535', '--offline', '--no-webui'], env: {},
  });
  for (const { plan } of [first, second]) {
    for (const frozen of [plan, plan.env, plan.args]) assert.ok(Object.isFrozen(frozen));
    assert.equal(await revalidateServiceLaunch(JSON.parse(JSON.stringify(plan))), false);
    assert.equal(await revalidateServiceLaunch(plan), true);
  }
  assert.deepEqual(await fs.readdir(root, { recursive: true }), before);
});

test('only provider-specific ordinary local files are accepted', windows, async t => {
  const { root, bin, ollama, llama, model } = await fixture(t);
  for (const bad of [null, 1, {}, 'ollama.exe', '/ollama.exe', 'http://fixture-private/ollama.exe',
    '\\\\fixture-private\\share\\ollama.exe', '\\\\?\\' + ollama, ollama + ':stream', ollama + '.',
    bin + '\\..\\bin\\ollama.exe', bin + '\\.\\ollama.exe', bin + '\\nul\\ollama.exe', llama, model]) {
    assert.deepEqual(await planServiceLaunch('ollama', '80', bad), { ok: false, reason: 'executable' });
  }
  assert.deepEqual(await planServiceLaunch('ollama', '80', ollama, model), { ok: false, reason: 'model' });
  const split = path.join(root, 'part-00001-of-00002.gguf');
  await fs.writeFile(split, gguf());
  for (const bad of [undefined, '', 'model.gguf', ollama, split, model + ' ', model + ':file.gguf']) {
    assert.deepEqual(await planServiceLaunch('llama.cpp', '80', llama, bad), { ok: false, reason: 'model' });
  }
  const directory = path.join(root, 'directory.gguf');
  await fs.mkdir(directory);
  assert.deepEqual(await planServiceLaunch('llama.cpp', '80', llama, directory), { ok: false, reason: 'model' });
});

test('reject incomplete, renamed and unsupported PE or GGUF headers', windows, async t => {
  const { ollama, llama, model } = await fixture(t);
  const dll = pe(), unsupported = gguf(), missing = gguf(), wrongArch = pe();
  dll.writeUInt16LE(0x2022, 0x96);
  wrongArch.writeUInt16LE(0x14c, 0x84);
  unsupported.writeUInt32LE(9, 4);
  missing.writeBigUInt64LE(0n, 8);
  for (const bytes of [Buffer.from('MZ'), pe().subarray(0, 140), gguf(), dll, wrongArch]) {
    await fs.writeFile(ollama, bytes);
    assert.deepEqual(await planServiceLaunch('ollama', '80', ollama), { ok: false, reason: 'executable' });
  }
  for (const bytes of [Buffer.from('GGUF'), gguf().subarray(0, 24), pe(), unsupported, missing]) {
    await fs.writeFile(model, bytes);
    assert.deepEqual(await planServiceLaunch('llama.cpp', '80', llama, model), { ok: false, reason: 'model' });
  }
});

test('a changed executable or model invalidates the original preview permanently', windows, async t => {
  const { llama, model } = await fixture(t);
  for (const file of [llama, model]) {
    const result = await planServiceLaunch('llama.cpp', '81', llama, model);
    assert.ok(result.ok);
    const original = file + '.original';
    await fs.rename(file, original);
    await fs.copyFile(original, file);
    assert.equal(await revalidateServiceLaunch(result.plan), false);
    await fs.unlink(file);
    await fs.rename(original, file);
    assert.equal(await revalidateServiceLaunch(result.plan), false);
  }
  const review = await planServiceLaunch('llama.cpp', '81', llama, model);
  assert.ok(review.ok);
  await fs.appendFile(model, 'new bytes beyond the inspected header');
  assert.equal(await revalidateServiceLaunch(review.plan), false);
});

test('preview and revalidation each read only a bounded PE prefix and the fixed GGUF header', windows, async t => {
  const { llama, model } = await fixture(t);
  for (const file of [llama, model]) await fs.appendFile(file, Buffer.alloc(72 * 1024));
  const bytes = new Map<string, number>();
  const open = fs.open;
  t.mock.method(fs, 'open', async (...args: Parameters<typeof open>) => {
    const handle = await open(...args);
    const file = String(args[0]);
    const read = handle.read.bind(handle);
    t.mock.method(handle, 'read', async (buffer: Buffer, start: number, length: number, position: number) => {
      const result = await read(buffer, start, length, position);
      bytes.set(file, (bytes.get(file) ?? 0) + result.bytesRead);
      return result;
    });
    return handle;
  });
  const plan = await planServiceLaunch('llama.cpp', '81', llama, model);
  assert.ok(plan.ok);
  assert.equal(bytes.get(llama), 65536);
  assert.equal(bytes.get(model), 24);
  assert.equal(await revalidateServiceLaunch(plan.plan), true);
  assert.equal(bytes.get(llama), 2 * 65536);
  assert.equal(bytes.get(model), 2 * 24);
});

test('reject hardlinks and linked ancestors at planning and revalidation', windows, async t => {
  const { root, llama, model } = await fixture(t);
  const result = await planServiceLaunch('llama.cpp', '80', llama, model);
  assert.ok(result.ok);
  const link = path.join(root, 'alias.gguf');
  await fs.link(model, link);
  assert.equal(await revalidateServiceLaunch(result.plan), false);
  assert.deepEqual(await planServiceLaunch('llama.cpp', '80', llama, link), { ok: false, reason: 'model' });
  await fs.unlink(link);
  const original = path.join(root, '테스트 폴더');
  const renamed = path.join(root, 'moved');
  const next = await planServiceLaunch('llama.cpp', '80', llama, model);
  assert.ok(next.ok);
  await fs.rename(original, renamed);
  await fs.symlink(renamed, original, 'junction');
  assert.equal(await revalidateServiceLaunch(next.plan), false);
  assert.deepEqual(await planServiceLaunch('llama.cpp', '80', llama, model), { ok: false, reason: 'executable' });
});
