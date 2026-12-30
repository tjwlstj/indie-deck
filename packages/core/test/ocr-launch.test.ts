import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { ocrFilePath, ocrWitness, planOcrLaunch, revalidateOcrLaunch } from '../src/ocr-launch.ts';
import { planServiceLaunch } from '../src/service-launch.ts';
import { ocrImage } from './fixtures/ocr-image.ts';

const windows = { skip: process.platform !== 'win32' };
const denied = { ok: false, reason: 'executable' };

async function fixture(t: TestContext) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'indiedeck-ocr-'));
  t.after(() => fs.rm(root, { recursive: true, force: true, maxRetries: 3 }));
  const bin = path.join(root, '한글 공백 & (OCR)');
  await fs.mkdir(bin);
  const mort = path.join(bin, 'MORT.exe');
  const luna = path.join(bin, 'LunaTRANSLATOR.EXE');
  await fs.writeFile(mort, ocrImage('x86'));
  await fs.writeFile(luna, ocrImage('x64'));
  return { root, bin, mort, luna };
}

test('OCR provider names, local Windows paths and provider file names are checked before disk access', async t => {
  const disk = t.mock.method(fs, 'lstat', async () => { throw Error('Unexpected disk access'); });
  for (const provider of [null, 'other', 'MORT', 'mort.exe', ['mort'], { provider: 'mort' }]) {
    assert.deepEqual(await planOcrLaunch(provider, 'C:\\MORT.exe'), { ok: false, reason: 'provider' });
  }
  if (process.platform !== 'win32') {
    assert.equal(ocrFilePath('mort', 'C:\\MORT.exe'), undefined);
    assert.deepEqual(await planOcrLaunch('mort', 'C:\\MORT.exe'), { ok: false, reason: 'unsupported' });
  } else {
    assert.equal(ocrFilePath('mort', 'D:/Tools/MORT.exe'), 'D:\\Tools\\MORT.exe');
    for (const file of [null, {}, 1, 'MORT.exe', 'C:MORT.exe', 'C:/LunaTranslator.exe', 'C:/MORT.exe.lnk',
      'D:/TOOLS/../MORT.exe', 'D:/.\u202e/MORT.exe', 'D:/NUL/MORT.exe', 'D:/TOOLS.exe:MORT.exe',
      'D:/Tools /MORT.exe', 'D:/MORT.exe --hook', 'https://fixture-private/MORT.exe',
      '\\\\fixture-private\\share\\MORT.exe', '\\\\?\\D:\\MORT.exe']) {
      assert.equal(ocrFilePath('mort', file), undefined);
      assert.deepEqual(await planOcrLaunch('mort', file), denied);
    }
  }
  assert.equal(disk.mock.callCount(), 0);
});

test('OCR plans do not pass a game, grant capture or claim recognition, including PE32 and ARM64', windows, async t => {
  const { bin, mort, luna } = await fixture(t);
  for (const [provider, executable, arch] of [['mort', mort, 'x86'], ['lunatranslator', luna, 'x64'],
    ['lunatranslator', luna, 'x86'], ['mort', mort, 'arm64']] as const) {
    await fs.writeFile(executable, ocrImage(arch));
    const result = await planOcrLaunch(provider, executable);
    assert.ok(result.ok);
    const { plan } = result;
    assert.deepEqual(plan, {
      provider, executable, cwd: bin, args: [], scope: 'indiedeck',
      capabilities: { screen: false, clipboard: false, network: false },
      externalAccess: 'independent', recognition: 'unverified',
    });
    for (const item of [plan, plan.args, plan.capabilities]) assert.ok(Object.isFrozen(item));
    assert.match(ocrWitness(plan)!, /^[a-f0-9]{64}$/);
    const second = await planOcrLaunch(provider, executable);
    assert.ok(second.ok);
    assert.equal(ocrWitness(plan), ocrWitness(second.plan));
    assert.equal(ocrWitness(structuredClone(plan)), undefined);
    assert.equal(await revalidateOcrLaunch(structuredClone(plan)), false);
    assert.equal(await revalidateOcrLaunch(plan), true);
  }
});

test('reject missing files, directories, DLLs and inconsistent headers without enabling PE32 servers', windows, async t => {
  const { bin, mort } = await fixture(t);
  const server = path.join(bin, 'ollama.exe');
  await fs.writeFile(server, ocrImage('x86'));
  assert.deepEqual(await planServiceLaunch('ollama', '11434', server), denied);
  const dll = ocrImage('x86'), mismatch = ocrImage('x64'), short = ocrImage('x86');
  dll.writeUInt16LE(0x2022, 0x96);
  mismatch.writeUInt16LE(0x10b, 0x98);
  short.writeUInt16LE(95, 0x94);
  for (const invalid of [Buffer.from('MZ'), ocrImage('x86').subarray(0, 220), dll, mismatch, short]) {
    await fs.writeFile(mort, invalid);
    assert.deepEqual(await planOcrLaunch('mort', mort), denied);
  }
  await fs.unlink(mort);
  assert.deepEqual(await planOcrLaunch('mort', mort), denied);
  await fs.mkdir(mort);
  assert.deepEqual(await planOcrLaunch('mort', mort), denied);
});

test('replacing an OCR file with identical bytes invalidates both the link witness and the original review', windows, async t => {
  const { mort } = await fixture(t);
  const before = await planOcrLaunch('mort', mort);
  assert.ok(before.ok);
  const old = mort + '.old';
  await fs.rename(mort, old);
  await fs.copyFile(old, mort);
  const after = await planOcrLaunch('mort', mort);
  assert.ok(after.ok);
  assert.notEqual(ocrWitness(before.plan), ocrWitness(after.plan));
  assert.equal(await revalidateOcrLaunch(before.plan), false);
  assert.equal(ocrWitness(before.plan), undefined);
  await fs.unlink(mort);
  await fs.rename(old, mort);
  assert.equal(await revalidateOcrLaunch(before.plan), false);
  assert.equal(await revalidateOcrLaunch(after.plan), false);
});

test('OCR recheck fails closed on denied reads even if the file later becomes accessible', windows, async t => {
  const { mort } = await fixture(t);
  const before = await planOcrLaunch('mort', mort);
  assert.ok(before.ok);
  const block = t.mock.method(fs, 'open', async () => { throw Object.assign(Error('private'), { code: 'EACCES' }); });
  assert.deepEqual(await planOcrLaunch('mort', mort), denied);
  assert.equal(await revalidateOcrLaunch(before.plan), false);
  block.mock.restore();
  assert.equal(await revalidateOcrLaunch(before.plan), false);
  assert.ok((await planOcrLaunch('mort', mort)).ok);
});

test('OCR rejects hardlinks and redirected parent folders before and after approval', windows, async t => {
  const { root, bin, luna } = await fixture(t);
  const first = await planOcrLaunch('lunatranslator', luna);
  assert.ok(first.ok);
  const alias = path.join(root, 'LunaTranslator.exe');
  await fs.link(luna, alias);
  assert.deepEqual(await planOcrLaunch('lunatranslator', alias), denied);
  assert.equal(await revalidateOcrLaunch(first.plan), false);
  await fs.unlink(alias);
  const next = await planOcrLaunch('lunatranslator', luna);
  assert.ok(next.ok);
  const moved = path.join(root, 'moved');
  await fs.rename(bin, moved);
  await fs.symlink(moved, bin, 'junction');
  assert.deepEqual(await planOcrLaunch('lunatranslator', luna), denied);
  assert.equal(await revalidateOcrLaunch(next.plan), false);
});
